/** AGW-04.1 运行时能力就绪投影与 AGW-04.2 读写冷热执行通道协调器。
 * 负责：模板/企业配置/员工权限三方交集投影、6 态就绪语义、read/simulate 只读快通道、
 * 原草稿事务与正式提交通道隔离、审批/检查点/幂等键强门禁，以及停用后的原键 reconcileRead 保留。
 * 不负责：直接持 Prisma 连接、修改业务 Core 规则、绕过原 Auth/Guard/审批或编造执行收据。 */
import { createHash } from 'node:crypto';
import { hasEffectivePermission } from '@rental-os/platform-server/permission-match';
import { isAiExtensibleProposalTarget } from '@rental-os/platform-contracts';
import { isAiTaskPlanVersion, type AiGoalDelegationDraft, type AiTaskPlanVersionDraft } from '@rental-os/platform-contracts/ai-goal-plan';
import { validateAiDelegationMandateDraft, type AiDelegationMandateDraft } from '@rental-os/platform-contracts/ai-delegation-mandate';
import type { DelegationMandateService } from '../delegation/delegation-mandate.service';
import { readDelegationWakeupOn } from '../delegation/prisma-delegation-mandate.store';
import type { AiTaskRunnerLease } from '@rental-os/platform-server/ai-runtime';
import type { AiExecutionContext } from '@rental-os/platform-contracts/ai-gateway';
import { readCurrentAiTaskFirstEffectIn } from '../task-measured-effects';
import type { AutomationTransaction } from '@rental-os/platform-server/automation';
import { PostgresCollaborationStore } from '@rental-os/platform-server/collaboration';
import { CROSS_CORE_MAPPING_CHECKPOINT, matchesCrossCoreMapping, selectCrossCoreMapping,
  type CrossCoreActionEvidence } from './cross-core-candidate-link';

export type RuntimeCapabilityEffectLevel = 'read' | 'simulate' | 'draft' | 'commit';
export type RuntimeCapabilityApprovalPolicy = 'none' | 'policy_conditional' | 'mandatory_proposal';
export type RuntimeExecutionChannel = 'fast_path' | 'draft_path' | 'commit_path';

export type RuntimeCapabilityRef = Readonly<{
  id: string;
  version: string;
}>;

export type RuntimeCapabilityDescriptor = Readonly<{
  coreId: string;
  id: string;
  version: string;
  effectLevel: RuntimeCapabilityEffectLevel;
  tool: Readonly<{ code: string; version: string }>;
  permissions: readonly string[];
  scopeKinds?: readonly ('tenant' | 'container')[];
  projectionPolicy: string;
  preconditions: readonly string[];
  approvalPolicy: RuntimeCapabilityApprovalPolicy;
  /** Exact Core version opt-in. Never inferred from the approval policy. */
  delegatedLowRisk?: true;
  idempotencyPolicy?: string;
  reconcileRead?: RuntimeCapabilityRef;
  proposalTarget?: string;
}>;

export type RuntimePresetDescriptor = Readonly<{
  coreId: string;
  presetId: string;
  templateVersion: string;
  templateDigest?: string;
  permissions: readonly string[];
  capabilities: readonly RuntimeCapabilityRef[];
  requireApprovalFor: readonly RuntimeCapabilityRef[];
}>;

export type RuntimeTenantConfigurationSnapshot = Readonly<{
  /** Project from the owning tenant row. Older snapshots are display-only. */
  tenantId?: string;
  templateDigest?: string;
  coreId: string;
  presetId: string;
  templateVersion: string;
  enabled: boolean;
  revision: number;
  assignees: Readonly<{ users: readonly string[]; roles: readonly string[] }>;
  allowedCapabilities?: readonly RuntimeCapabilityRef[];
  requireApprovalFor?: readonly RuntimeCapabilityRef[];
}>;

export type RuntimePrincipalSnapshot = Readonly<{
  tenantId: string;
  userId: string;
  /** Original server authority's current actor/audience represented by this
   * member in this scope. A delegated identity requires the original live
   * relationship/policy check; never echo a Task or request to supply it.
   * Missing evidence cannot bind formal commit/receipt authority. */
  executionIdentity?: Readonly<Pick<AiExecutionContext, 'audience' | 'actor'>>;
  roleIds: readonly string[];
  effectivePermissions: readonly string[];
  workspaceId?: string;
  /** Resolved by the host for this request, independently of login workspace. */
  businessScope?: Readonly<{ kind: 'tenant' } | { kind: 'container'; type: string; id: string }>;
}>;

export type RuntimeHostReadiness = Readonly<{
  assembledCapabilities: readonly RuntimeCapabilityRef[];
  runtimeReady: boolean;
  dataReady: boolean;
  modelReady: boolean;
}>;

/** AGW-04.1 要求的六态就绪语义：清楚区分已登记、已装配、已启用、当前有权、仅预览与可执行。 */
export type CapabilityReadinessState =
  | 'unregistered'
  | 'registered'
  | 'assembled'
  | 'enabled'
  | 'preview_only'
  | 'executable';

export type CapabilityReadinessProjection = Readonly<{
  capabilityId: string;
  version: string;
  coreId: string;
  effectLevel: RuntimeCapabilityEffectLevel;
  channel: RuntimeExecutionChannel;
  state: CapabilityReadinessState;
  flags: Readonly<{
    registered: boolean;
    assembled: boolean;
    enabled: boolean;
    authorized: boolean;
    previewOnly: boolean;
    executable: boolean;
  }>;
  approvalRequired: boolean;
  reconcileRead?: RuntimeCapabilityRef;
  unavailableReason?:
    | 'not_registered'
    | 'not_assembled'
    | 'tenant_disabled'
    | 'not_in_tenant_restriction'
    | 'missing_reconcile_read'
    | 'member_not_assigned'
    | 'permission_denied'
    | 'runtime_not_ready'
    | 'data_not_ready'
    | 'model_not_ready';
}>;

export type CapabilityCheckpointEvidence = Readonly<{
  checkpointId: string;
  evidenceRef: string;
  verifiedAt: string;
}>;

export type CapabilityApprovalProof = Readonly<{
  approvalId: string;
  target: string;
  /** Original C05 targets use strings; numeric projections remain draft-only. */
  targetVersion: string | number;
  /** Canonical business input hash, distinct from the approved proposal hash. */
  payloadHash: string;
  status: 'approved';
  decidedBy: string;
  decidedAt: string;
  /** All required for new commits, optional only for legacy draft projections. */
  proposalId?: string;
  proposalRevision?: number;
  proposalPayloadHash?: string;
  actionId?: string;
  targetResourceId?: string;
}>;

export type OriginalCommitApprovalBinding = Readonly<{
  approvalId: string;
  proposalId: string;
  proposalRevision: number;
  proposalPayloadHash: string;
  actionId: string;
  target: Readonly<{ resourceType: string; resourceId: string; version: string }>;
}>;
type OriginalFirstEffect = NonNullable<Awaited<ReturnType<typeof readCurrentAiTaskFirstEffectIn>>>;
// One process-local callback slot, not a durable execution or billing ledger.
// Never clear on error; the original marker and Core receipt own later recovery.
const consumedCommitCallbacks = new WeakMap<object, Set<string>>();
export function isOriginalCommitCallbackConsumed(transaction: object, markerId: string): boolean {
  return consumedCommitCallbacks.get(transaction)?.has(markerId) === true;
}

async function requireCommitFirstEffectIn(transaction: object, binding: CommitStepBinding,
  descriptor: RuntimeCapabilityDescriptor): Promise<OriginalFirstEffect> {
  const first = await readCurrentAiTaskFirstEffectIn(transaction as Parameters<typeof readCurrentAiTaskFirstEffectIn>[0],
    { taskId: binding.taskId, runId: binding.runId, stepId: binding.stepId, stepRevision: binding.stepRevision,
      actionId: binding.actionId }, binding.lease);
  if (!first || isOriginalCommitCallbackConsumed(transaction, first.markerId)
    || first.toolCode !== descriptor.tool.code || first.toolVersion !== descriptor.tool.version)
    throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少本次原计量回调的一次性执行依据，须核对原收据');
  return first;
}

export class CapabilityChannelError extends Error {
  constructor(
    readonly code:
      | 'AI_CAPABILITY_UNREGISTERED'
      | 'AI_CAPABILITY_DISABLED'
      | 'AI_ACCESS_DENIED'
      | 'AI_CHANNEL_MISMATCH'
      | 'AI_APPROVAL_REQUIRED'
      | 'AI_APPROVAL_MISMATCH'
      | 'AI_CHECKPOINT_UNSATISFIED'
      | 'AI_IDEMPOTENCY_REQUIRED'
      | 'AI_RECONCILE_UNAVAILABLE'
      | 'AI_CONCURRENCY_EXCEEDED'
      | 'AI_REVISION_CONFLICT',
    message: string,
  ) {
    super(message);
    this.name = 'CapabilityChannelError';
  }
}

/** Shape/binding check only. The original C05 service must still read the
 * decision, current authority and immutable action/input in the same Native.
 * Never relabel the business input hash as the approved proposal's hash. */
export function requireOriginalCommitApprovalBinding(proof: CapabilityApprovalProof | undefined, expected: Readonly<{
  actionId: string; payloadHash: string; targetVersion: string;
}>): OriginalCommitApprovalBinding {
  if (!proof || proof.status !== 'approved')
    throw new CapabilityChannelError('AI_APPROVAL_REQUIRED', '正式提交需要原审批决定');
  const validId = (value: unknown): value is string => typeof value === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(value);
  if (!validId(proof.approvalId) || !validId(proof.proposalId) || !validId(proof.actionId)
    || !validId(proof.targetResourceId) || !validId(proof.targetVersion)
    || !isAiExtensibleProposalTarget(proof.target)
    || !Number.isSafeInteger(proof.proposalRevision) || proof.proposalRevision! < 1
    || typeof proof.proposalPayloadHash !== 'string' || !/^[a-f0-9]{64}$/u.test(proof.proposalPayloadHash)
    || proof.actionId !== expected.actionId || proof.targetVersion !== expected.targetVersion
    || proof.payloadHash !== expected.payloadHash)
    throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '原提案、动作、目标或输入定位不完整或已变化');
  return Object.freeze({ approvalId: proof.approvalId, proposalId: proof.proposalId,
    proposalRevision: proof.proposalRevision!, proposalPayloadHash: proof.proposalPayloadHash,
    actionId: proof.actionId, target: Object.freeze({ resourceType: proof.target,
      resourceId: proof.targetResourceId, version: proof.targetVersion }) });
}

function refKey(ref: RuntimeCapabilityRef): string {
  return `${ref.id}@${ref.version}`;
}

function uniqueDescriptor(registry: readonly RuntimeCapabilityDescriptor[], coreId: string, ref: RuntimeCapabilityRef) {
  const matches = registry.filter(item => item.coreId === coreId && item.id === ref.id && item.version === ref.version);
  if (matches.length !== 1 || !ref.id.startsWith(coreId + '.')) return undefined;
  const [descriptor] = matches;
  return registry.some(item => item !== descriptor && item.coreId === coreId
    && item.tool.code === descriptor.tool.code && item.tool.version === descriptor.tool.version) ? undefined : descriptor;
}

const includesOnce = (refs: readonly RuntimeCapabilityRef[], target: RuntimeCapabilityRef) =>
  refs.filter(item => item.id === target.id && item.version === target.version).length === 1;

/** New work and original reads share the same immutable reader chain. Only
 * new work additionally depends on today's assembly and tenant enablement. */
function reconcileReaders(registry: readonly RuntimeCapabilityDescriptor[], descriptor: RuntimeCapabilityDescriptor) {
  const readers: RuntimeCapabilityDescriptor[] = [];
  const seen = new Set([descriptor]);
  for (let ref = descriptor.reconcileRead; ref; ) {
    const reader = uniqueDescriptor(registry, descriptor.coreId, ref);
    if (!reader) return new CapabilityChannelError('AI_CAPABILITY_UNREGISTERED', '原结果读取能力未唯一登记');
    if (reader.effectLevel !== 'read') return new CapabilityChannelError('AI_CHANNEL_MISMATCH', 'reconcileRead 必须指向只读能力');
    if (seen.has(reader)) return new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原结果读取路径未闭合');
    seen.add(reader);
    readers.push(reader);
    ref = reader.reconcileRead;
  }
  return readers;
}

function inScope(item: RuntimeCapabilityDescriptor, principal: RuntimePrincipalSnapshot) {
  const scope = principal.businessScope;
  return !!scope && (scope.kind === 'tenant' || scope.kind === 'container' && !!scope.type?.trim() && !!scope.id?.trim())
    && item.scopeKinds?.includes(scope.kind) === true;
}

export function classifyExecutionChannel(effectLevel: RuntimeCapabilityEffectLevel): RuntimeExecutionChannel {
  switch (effectLevel) {
    case 'read':
    case 'simulate': return 'fast_path';
    case 'draft': return 'draft_path';
    case 'commit': return 'commit_path';
    default: throw new CapabilityChannelError('AI_CHANNEL_MISMATCH', '无法确定能力的实际效果');
  }
}

export function computeCanonicalPayloadHash(payload: unknown): string {
  const canonicalize = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  };
  return createHash('sha256').update(JSON.stringify(canonicalize(payload))).digest('hex');
}

function principalMatchesAssignees(
  principal: RuntimePrincipalSnapshot,
  assignees: RuntimeTenantConfigurationSnapshot['assignees'],
): boolean {
  if (assignees.users.includes(principal.userId)) return true;
  return principal.roleIds.some(role => assignees.roles.includes(role));
}

function principalHasAllPermissions(
  principal: RuntimePrincipalSnapshot,
  required: readonly string[],
): boolean {
  return required.every(perm => hasEffectivePermission(principal.effectivePermissions, perm));
}

/** 计算单个能力的运行时就绪投影（模板 ∩ 企业配置 ∩ 员工权限 ∩ 宿主就绪）。
 * 纯声明不授予执行权；仅当五道门禁全部满足才返回 executable。 */
export function projectRuntimeCapabilityReadiness(input: {
  registeredCapabilities: readonly RuntimeCapabilityDescriptor[];
  preset: RuntimePresetDescriptor;
  tenantConfig: RuntimeTenantConfigurationSnapshot | null;
  principal: RuntimePrincipalSnapshot;
  hostReadiness: RuntimeHostReadiness;
  target: RuntimeCapabilityRef;
  /** Present only for the exact capability version with a transaction and receipt authority. */
  draftReady?: boolean;
}): CapabilityReadinessProjection {
  const { registeredCapabilities, preset, tenantConfig, principal, hostReadiness, target } = input;
  const targetKey = refKey(target);
  const descriptor = uniqueDescriptor(registeredCapabilities, preset.coreId, target);
  if (!descriptor) {
    return Object.freeze({
      capabilityId: target.id,
      version: target.version,
      coreId: preset.coreId,
      effectLevel: 'read',
      channel: 'fast_path',
      state: 'unregistered',
      flags: Object.freeze({
        registered: false,
        assembled: false,
        enabled: false,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired: false,
      unavailableReason: 'not_registered',
    });
  }

  const channel = classifyExecutionChannel(descriptor.effectLevel);
  const assembledFor = (ref: RuntimeCapabilityRef) => includesOnce(preset.capabilities, ref)
    && includesOnce(hostReadiness.assembledCapabilities, ref);
  const assembled = assembledFor(target);
  // Catalogue readiness is not a live decision for an individual delegation.
  const approvalRequired = descriptor.effectLevel === 'commit'
    || descriptor.approvalPolicy === 'mandatory_proposal'
    || preset.requireApprovalFor.some(r => refKey(r) === targetKey)
    || Boolean(tenantConfig?.requireApprovalFor?.some(r => refKey(r) === targetKey));

  if (!assembled) {
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'registered',
      flags: Object.freeze({
        registered: true,
        assembled: false,
        enabled: false,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason: 'not_assembled',
    });
  }

  if (!tenantConfig || tenantConfig.enabled !== true || tenantConfig.coreId !== descriptor.coreId
    || !principal.tenantId || tenantConfig.tenantId !== principal.tenantId
    || tenantConfig.presetId !== preset.presetId || tenantConfig.templateVersion !== preset.templateVersion
    || !preset.templateDigest || !/^[a-f0-9]{64}$/u.test(preset.templateDigest)
    || tenantConfig.templateDigest !== preset.templateDigest
    || !Number.isSafeInteger(tenantConfig.revision) || tenantConfig.revision < 1) {
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'assembled',
      flags: Object.freeze({
        registered: true,
        assembled: true,
        enabled: false,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason: 'tenant_disabled',
    });
  }

  const allowedByTenant = tenantConfig.allowedCapabilities ?? preset.capabilities;
  const inTenantSubset = includesOnce(allowedByTenant, target);
  if (!inTenantSubset) {
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'assembled',
      flags: Object.freeze({
        registered: true,
        assembled: true,
        enabled: false,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason: 'not_in_tenant_restriction',
    });
  }

  // Every edge must resolve in the same Core, preset version, assembly and
  // tenant subset. A bare reference in a configuration grants no read access.
  const readers = reconcileReaders(registeredCapabilities, descriptor);
  const write = descriptor.effectLevel === 'draft' || descriptor.effectLevel === 'commit';
  if (readers instanceof CapabilityChannelError || write && (!descriptor.idempotencyPolicy?.trim() || !readers.length)
    || readers.some(reader => !assembledFor(reader) || !includesOnce(allowedByTenant, reader))) {
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'assembled',
      flags: Object.freeze({
        registered: true,
        assembled: true,
        enabled: false,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason: 'missing_reconcile_read',
    });
  }

  const assigned = principalMatchesAssignees(principal, tenantConfig.assignees);
  if (!assigned) {
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'enabled',
      flags: Object.freeze({
        registered: true,
        assembled: true,
        enabled: true,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason: 'member_not_assigned',
    });
  }

  if (!principal.userId || principal.workspaceId !== undefined && !principal.workspaceId.trim()
    || !principalHasAllPermissions(principal, preset.permissions)
    || [descriptor, ...readers].some(item => !inScope(item, principal) || !item.permissions.length
      || !principalHasAllPermissions(principal, item.permissions))) {
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'enabled',
      flags: Object.freeze({
        registered: true,
        assembled: true,
        enabled: true,
        authorized: false,
        previewOnly: false,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason: 'permission_denied',
    });
  }

  const runtimeReady = hostReadiness.runtimeReady === true && (channel !== 'draft_path' || input.draftReady === true);
  if (!runtimeReady || hostReadiness.dataReady !== true || hostReadiness.modelReady !== true) {
    const unavailableReason = !runtimeReady
      ? 'runtime_not_ready'
      : hostReadiness.dataReady !== true
        ? 'data_not_ready'
        : 'model_not_ready';
    return Object.freeze({
      capabilityId: descriptor.id,
      version: descriptor.version,
      coreId: descriptor.coreId,
      effectLevel: descriptor.effectLevel,
      channel,
      state: 'preview_only',
      flags: Object.freeze({
        registered: true,
        assembled: true,
        enabled: true,
        authorized: true,
        previewOnly: true,
        executable: false,
      }),
      approvalRequired,
      reconcileRead: descriptor.reconcileRead,
      unavailableReason,
    });
  }

  return Object.freeze({
    capabilityId: descriptor.id,
    version: descriptor.version,
    coreId: descriptor.coreId,
    effectLevel: descriptor.effectLevel,
    channel,
    state: 'executable',
    flags: Object.freeze({
      registered: true,
      assembled: true,
      enabled: true,
      authorized: true,
      previewOnly: false,
      executable: true,
    }),
    approvalRequired,
    reconcileRead: descriptor.reconcileRead,
  });
}

export type FastPathExecutionRequest<Input> = Readonly<{
  capability: RuntimeCapabilityRef;
  input: Input;
  idempotencyKey?: string;
  expectedRevision?: number;
  satisfiedCheckpoints?: readonly CapabilityCheckpointEvidence[];
  approvalProof?: CapabilityApprovalProof;
  signal?: AbortSignal;
}>;

export type FastPathExecutionResult<Output> = Readonly<{
  status: 'ok';
  channel: 'fast_path';
  effectLevel: 'read' | 'simulate';
  capability: RuntimeCapabilityRef;
  projectionPolicy: string;
  output: Output;
}>;

/** Original plan coordinates, not a grant. A delegated run may still require C05. */
export type CommitDelegation = Readonly<AiGoalDelegationDraft & {
  approval: 'delegated_low_risk' | 'original_proposal_required';
}>;

/** Only carried between the two server gates in the original callback. */
export type CurrentCommitDelegation = Readonly<{
  delegation: CommitDelegation; target: OriginalCommitApprovalBinding['target']; validFrom: number; until: number;
}>;

export type CommitStepBinding = Readonly<{
  tenantId: string;
  taskId: string;
  runId: string;
  stepId: string;
  /** Original AI registration identity; never the Core business operation key. */
  actionId: string;
  stepRevision: number;
  planRevision: number;
  planVersion: AiTaskPlanVersionDraft;
  lease: AiTaskRunnerLease;
  delegation?: CommitDelegation;
}>;

export type CommitPathExecutionRequest<Input> = Readonly<{
  capability: RuntimeCapabilityRef;
  input: Input;
  idempotencyKey: string;
  /** Revision of the approved target, independent of Step and PlanGraph. */
  expectedRevision: string;
  commitStep: CommitStepBinding;
  satisfiedCheckpoints: readonly CapabilityCheckpointEvidence[];
  approvalProof?: CapabilityApprovalProof;
  signal?: AbortSignal;
}>;

export type CommitPathExecutionResult<Output> =
  | Readonly<{
      status: 'committed';
      channel: 'commit_path';
      capability: RuntimeCapabilityRef;
      idempotencyKey: string;
      reconcileRead: RuntimeCapabilityRef;
      output: Output;
    }>
  | Readonly<{
      status: 'AI_RESULT_UNKNOWN';
      channel: 'commit_path';
      capability: RuntimeCapabilityRef;
      idempotencyKey: string;
      reconcileRead: RuntimeCapabilityRef;
      reason: string;
    }>;

export type ReconcileReadRequest = Readonly<{
  commitCapability: RuntimeCapabilityRef;
  idempotencyKey: string;
  signal?: AbortSignal;
}>;

export type ReconcileReadResult<Output> = Readonly<{
  status: 'reconciled';
  channel: 'fast_path';
  commitCapability: RuntimeCapabilityRef;
  reconcileRead: RuntimeCapabilityRef;
  idempotencyKey: string;
  output: Output;
}>;

export type OriginalReceiptObservation<Output> =
  | Readonly<{ state: 'committed'; output: Output }>
  | Readonly<{ state: 'not_found' }>
  | Readonly<{ state: 'ambiguous'; reason: string }>;

/** The measured Runner supplies this from its held Task, original Step and
 * current PlanGraph. The caller cannot substitute another tool or revision. */
export type DraftStepBinding = Omit<CommitStepBinding, 'planVersion' | 'lease' | 'delegation'> & Readonly<{
  userId: string;
  workspaceId: string | null;
  inputRef: string;
  fingerprint: string;
  capability: RuntimeCapabilityRef;
  approvalRequired: boolean;
  checkpoints: readonly string[];
}>;

/** A legacy Run may lack a GoalSpec. Its exact tool and input still belong
 * to the registered Step; never invent a PlanGraph revision or an approval. */
export type FastStepBinding = Omit<DraftStepBinding, 'planRevision'> & Readonly<{
  planRevision: number | null;
  audience: AiExecutionContext['audience'];
}>;

/** Business operation and Step identifiers need not be identical. A Core
 * resolves the business key and the base revision from its frozen input. */
export type DraftSaveBasis = Readonly<{
  idempotencyKey: string;
  expectedRevision: number;
  payloadHash: string;
}>;
export type DraftReceipt = DraftSaveBasis & Readonly<{ draftId: string; revision: number }>;

export interface DraftExecutionPort<Tx extends object> {
  readonly capability: RuntimeCapabilityRef;
  /** Verify current object/field rights, original input and Step fingerprint.
   * The original service must enforce key, base and source CAS when saving. */
  readInputIn(tx: Tx, step: DraftStepBinding, principal: RuntimePrincipalSnapshot): Promise<Readonly<{
    input: unknown;
    idempotencyKey: string;
    expectedRevision: number;
    satisfiedCheckpoints: readonly CapabilityCheckpointEvidence[];
    approvalProof?: CapabilityApprovalProof;
  }>>;
  /** Read the original Core receipt under the current principal, never retry. */
  readReceiptIn(tx: Tx, step: DraftStepBinding, basis: DraftSaveBasis,
    principal: RuntimePrincipalSnapshot): Promise<OriginalReceiptObservation<DraftReceipt>>;
}

/** Same-Native participants. decideIn reopens the original operation, checks
 * the current subject, object/field permissions, trigger and per-wakeup holds,
 * then returns the effective policy's decision for that exact action. Both
 * reads must hold their protections through the write and never reserve again. */
export interface CommitDelegationAuthority<Tx> {
  mandates: Pick<DelegationMandateService<Tx>, 'authorizeMandateDispatchIn'>;
  decideIn(tx: Tx, request: Readonly<{
    mandate: AiDelegationMandateDraft; step: CommitStepBinding; firstEffect: OriginalFirstEffect;
    descriptor: RuntimeCapabilityDescriptor; principal: RuntimePrincipalSnapshot;
    configurationRevision: number; idempotencyKey: string; payloadHash: string; expectedRevision: string;
  }>): Promise<Readonly<{
    decision: CommitDelegation['approval']; eventKey: string; expiresAt: string;
    policyRevision: number; policyHash: string; configurationRevision: number;
    actionId: string; idempotencyKey: string; payloadHash: string; capability: RuntimeCapabilityRef;
    target: OriginalCommitApprovalBinding['target'];
  }>>;
}

export interface CapabilityExecutionPorts<CommitTx extends object = object> {
  /** Required only for new work in an automation plan, including approved nodes. */
  readonly delegation?: CommitDelegationAuthority<CommitTx>;
  /** The same wall clock as the operation authority. */
  readonly clock?: () => Date;
  readonly registeredCapabilities: readonly RuntimeCapabilityDescriptor[];
  readonly drafts?: readonly DraftExecutionPort<CommitTx>[];
  /** 原计量入口辨认协作草稿，在所属 Core 保存前复核原派发和办理责任。 */
  assertDraftOwnerIn?(tx: CommitTx, step: DraftStepBinding, basis: DraftSaveBasis, descriptor: RuntimeCapabilityDescriptor,
    preset: RuntimePresetDescriptor, principal: RuntimePrincipalSnapshot, proof?: CapabilityApprovalProof): Promise<(() => void) | undefined>;
  readonly preset: RuntimePresetDescriptor;
  readCurrentTenantConfig(tx?: CommitTx): Promise<RuntimeTenantConfigurationSnapshot | null>;
  readCurrentPrincipal(tx?: CommitTx): Promise<RuntimePrincipalSnapshot>;
  readHostReadiness(tx?: CommitTx): Promise<RuntimeHostReadiness>;
  /** Required for guarded Runner reads. Resolve the original input and its
   * proofs under current object/field rights. No write or second dispatch. */
  readFastInput?(step: FastStepBinding, principal: RuntimePrincipalSnapshot, signal?: AbortSignal):
    Promise<Omit<FastPathExecutionRequest<unknown>, 'capability' | 'signal'>>;
  /** Read the original decision and checkpoint records using current authority.
   * For conditional policies the owner also evaluates whether approval applies.
   * Throws on missing, revoked, stale or mismatched evidence. For a declared
   * collaboration.mapping write return the original action's pinned pair and
   * participants. The channel keeps both authorizations around the write. */
  assertActionEvidence?(context: Readonly<{
    descriptor: RuntimeCapabilityDescriptor;
    principal: RuntimePrincipalSnapshot;
    preset: RuntimePresetDescriptor;
    configurationRevision: number;
    payloadHash: string;
    idempotencyKey?: string;
    expectedRevision?: number | string;
    approvalRequired: boolean;
    fastStep?: FastStepBinding;
    draftStep?: DraftStepBinding;
    commitStep?: CommitStepBinding;
    originalApproval?: OriginalCommitApprovalBinding;
    /** Original meter witness only; never approval or business permission. */
    firstEffect?: OriginalFirstEffect;
    approvalProof?: CapabilityApprovalProof;
    checkpoints: readonly CapabilityCheckpointEvidence[];
  }>, tx?: CommitTx): Promise<void | CrossCoreActionEvidence<CommitTx>>;
  /** 仅用于正式提交。草稿保存使用所属 Core 的原事务。 */
  withCommitTransaction?<T>(
    context: Readonly<{ capability: RuntimeCapabilityRef; idempotencyKey: string; expectedRevision: string; commitStep: CommitStepBinding }>,
    run: (tx: CommitTx) => Promise<T>,
  ): Promise<T>;
  /** 识别超时、断线、传输未知等不确定结果；命中后一律落 AI_RESULT_UNKNOWN 走原键 reconcile。 */
  isUncertainCommitError?(error: unknown): boolean;
  readonly maxFastPathConcurrent?: number;
}

function defaultUncertainCommitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: unknown }).name) : '';
  const code = 'code' in error ? String((error as { code?: unknown }).code) : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message) : '';
  return name === 'AbortError'
    || code === 'ETIMEDOUT'
    || code === 'ECONNRESET'
    || code === 'AI_RESULT_UNKNOWN'
    || /timeout|aborted|disconnect|unknown/i.test(message);
}

/** 创建冷热分层执行协调器（AGW-04.2）。
 * - read/simulate 走只读快通道，draft 只进入原草稿事务；
 * - commit 强制现场复核授权、刚性检查点、命名空间审批哈希与幂等键，并进入提交事务铁笼；
 * - 即使写入能力被租户后续停用，原键 reconcileRead 仍按当前读权可用，避免历史/unknown 悬空。 */
export function createCapabilityExecutionCoordinator<CommitTx extends object = object>(
  ports: CapabilityExecutionPorts<CommitTx>,
) {
  const maxFastPath = ports.maxFastPathConcurrent ?? 8;
  if (!Number.isSafeInteger(maxFastPath) || maxFastPath < 1)
    throw new CapabilityChannelError('AI_CONCURRENCY_EXCEEDED', '快通道并发限额无效');
  const registeredCapabilities = structuredClone(ports.registeredCapabilities);
  const preset = structuredClone(ports.preset);
  let activeFastPathCount = 0;
  const drafts = new Map<string, DraftExecutionPort<CommitTx>>();
  for (const entry of ports.drafts ?? []) {
    const descriptor = uniqueDescriptor(registeredCapabilities, preset.coreId, entry.capability);
    const key = refKey(entry.capability);
    if (descriptor?.effectLevel !== 'draft' || drafts.has(key))
      throw new CapabilityChannelError('AI_CHANNEL_MISMATCH', '草稿服务与能力版本不符或重复登记');
    if (typeof entry.readInputIn !== 'function' || typeof entry.readReceiptIn !== 'function')
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '原草稿输入和收据读取未接入');
    drafts.set(key, { capability: { id: descriptor.id, version: descriptor.version },
      readInputIn: entry.readInputIn.bind(entry), readReceiptIn: entry.readReceiptIn.bind(entry) });
  }

  const findDescriptor = (ref: RuntimeCapabilityRef): RuntimeCapabilityDescriptor => {
    const descriptor = uniqueDescriptor(registeredCapabilities, preset.coreId, ref);
    if (!descriptor) {
      throw new CapabilityChannelError('AI_CAPABILITY_UNREGISTERED', `能力未登记: ${refKey(ref)}`);
    }
    return descriptor;
  };

  async function resolveCurrentProjection(ref: RuntimeCapabilityRef, tx?: CommitTx) {
    const descriptor = findDescriptor(ref);
    const principal = structuredClone(await ports.readCurrentPrincipal(tx));
    const tenantConfig = structuredClone(await ports.readCurrentTenantConfig(tx));
    const hostReadiness = structuredClone(await ports.readHostReadiness(tx));
    const projection = projectRuntimeCapabilityReadiness({
      registeredCapabilities,
      preset,
      tenantConfig,
      principal,
      hostReadiness,
      target: ref,
      draftReady: drafts.has(refKey(ref)),
    });
    const needsAuthority = descriptor.effectLevel === 'commit' || projection.approvalRequired || descriptor.approvalPolicy === 'policy_conditional'
      || descriptor.preconditions.length > 0;
    if (projection.flags.executable && needsAuthority && typeof ports.assertActionEvidence !== 'function') {
      return { descriptor, principal, revision: tenantConfig?.revision, projection: {
        ...projection, state: 'preview_only' as const, unavailableReason: 'runtime_not_ready' as const,
        flags: { ...projection.flags, executable: false, previewOnly: true }
      } };
    }
    const delegationEligible = descriptor.effectLevel === 'commit' && descriptor.delegatedLowRisk === true
      && (descriptor.approvalPolicy === 'none' || descriptor.approvalPolicy === 'policy_conditional')
      && !preset.requireApprovalFor.some(r => refKey(r) === refKey(ref))
      && !tenantConfig?.requireApprovalFor?.some(r => refKey(r) === refKey(ref));
    return { descriptor, projection, principal, revision: tenantConfig?.revision, delegationEligible };
  }

  type Selection = Awaited<ReturnType<typeof resolveCurrentProjection>>;
  const samePrincipal = (a: RuntimePrincipalSnapshot, b: RuntimePrincipalSnapshot) =>
    a.tenantId === b.tenantId && a.userId === b.userId && a.workspaceId === b.workspaceId
    && computeCanonicalPayloadHash(a.executionIdentity ?? null) === computeCanonicalPayloadHash(b.executionIdentity ?? null)
    && a.businessScope?.kind === b.businessScope?.kind
    && (a.businessScope?.kind !== 'container' || b.businessScope?.kind === 'container'
      && a.businessScope.type === b.businessScope.type && a.businessScope.id === b.businessScope.id);
  async function revalidate(selection: Selection, ref: RuntimeCapabilityRef, tx?: CommitTx) {
    const current = await resolveCurrentProjection(ref, tx);
    if (current.projection.state !== 'executable' || !samePrincipal(selection.principal, current.principal)
      || current.revision !== selection.revision || current.delegationEligible !== selection.delegationEligible
      || current.projection.approvalRequired !== selection.projection.approvalRequired)
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '当前主体、业务范围或能力配置已变化');
    return current;
  }

  function assertLive(signal?: AbortSignal) {
    if (signal?.aborted) throw new CapabilityChannelError('AI_ACCESS_DENIED', '请求已取消');
  }
  const uncertain = (error: unknown) => defaultUncertainCommitError(error) || ports.isUncertainCommitError?.(error) === true;
  async function verifyEvidence(selection: Selection, request: Omit<FastPathExecutionRequest<unknown>, 'expectedRevision'>
    & Readonly<{ expectedRevision?: number | string }>, tx?: CommitTx,
    binding: { draftStep?: DraftStepBinding; commitStep?: CommitStepBinding; fastStep?: FastStepBinding } = {}) {
    const { draftStep, commitStep, fastStep } = binding;
    const { descriptor, projection, principal, revision } = selection;
    const checkpoints = request.satisfiedCheckpoints ?? [];
    const proof = request.approvalProof;
    const step = draftStep ?? fastStep;
    const automatic = commitStep?.delegation?.approval === 'delegated_low_risk';
    if (automatic && (!selection.delegationEligible || proof !== undefined))
      throw new CapabilityChannelError('AI_APPROVAL_REQUIRED', '当前能力或企业政策未明确允许低风险受托执行');
    const approvalRequired = !automatic && (projection.approvalRequired || step?.approvalRequired === true);
    const required = step ? [...descriptor.preconditions, ...step.checkpoints] : descriptor.preconditions;
    if (!commitStep && !required.length && !approvalRequired
      && descriptor.approvalPolicy === 'none' && !proof && !checkpoints.length) return;
    const ids = new Set(checkpoints.map(item => item.checkpointId));
    if (ids.size !== checkpoints.length || checkpoints.some(item => !item.evidenceRef.trim() || !item.checkpointId.trim())
      || required.some(id => !ids.has(id)))
      throw new CapabilityChannelError('AI_CHECKPOINT_UNSATISFIED', '前置检查点证据不完整或重复');
    if (approvalRequired && !proof)
      throw new CapabilityChannelError('AI_APPROVAL_REQUIRED', '本次操作需要原审批决定');
    const payloadHash = computeCanonicalPayloadHash(request.input);
    const originalApproval = commitStep && !automatic && typeof request.expectedRevision === 'string'
      ? requireOriginalCommitApprovalBinding(proof, { actionId: commitStep.actionId,
        payloadHash, targetVersion: request.expectedRevision }) : undefined;
    if (commitStep && !automatic && !originalApproval)
      throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '正式提交缺少原目标字符串版本');
    if (proof) {
      if (proof.status !== 'approved' || !proof.approvalId.trim() || !isAiExtensibleProposalTarget(proof.target)
        || proof.target.startsWith('core:') && !proof.target.startsWith(`core:${descriptor.coreId}:`)
        || descriptor.proposalTarget !== undefined && proof.target !== descriptor.proposalTarget
        || !originalApproval && (typeof proof.targetVersion !== 'number' || !Number.isSafeInteger(proof.targetVersion) || proof.targetVersion < 1)
        || proof.payloadHash !== payloadHash)
        throw new CapabilityChannelError('AI_APPROVAL_MISMATCH', '审批决定与本次操作不符');
      if (request.expectedRevision !== undefined && proof.targetVersion !== request.expectedRevision)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '审批版本与提交版本不一致');
    }
    if (!ports.assertActionEvidence || revision === undefined)
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原审批、策略或检查点核验服务');
    if (commitStep && !tx) throw new CapabilityChannelError('AI_ACCESS_DENIED', '正式提交缺少原 Native');
    const firstEffect = commitStep && tx ? await requireCommitFirstEffectIn(tx, commitStep, descriptor) : undefined;
    const evidence = await ports.assertActionEvidence(structuredClone({ descriptor, principal, preset, configurationRevision: revision,
      payloadHash, expectedRevision: request.expectedRevision, idempotencyKey: request.idempotencyKey,
      approvalRequired, approvalProof: proof, checkpoints, ...(draftStep ? { draftStep } : {}),
      ...(fastStep ? { fastStep } : {}),
      ...(originalApproval ? { originalApproval } : {}),
      ...(firstEffect ? { firstEffect } : {}),
      ...(commitStep ? { commitStep } : {}) }), tx);
    const checkpoint = checkpoints.find(item => item.checkpointId === CROSS_CORE_MAPPING_CHECKPOINT);
    if (!checkpoint && evidence === undefined) return;
    if (!checkpoint || !descriptor.preconditions.includes(CROSS_CORE_MAPPING_CHECKPOINT) || !evidence || !tx
      || !commitStep && !draftStep)
      throw new CapabilityChannelError('AI_CHECKPOINT_UNSATISFIED', '缺少原动作登记的正式关联依据');
    const bindingPair = selectCrossCoreMapping(evidence, checkpoint.evidenceRef, principal.tenantId, descriptor.coreId);
    if (!bindingPair) throw new CapabilityChannelError('AI_CHECKPOINT_UNSATISFIED', '所选关联与原检查点不符');
    return bindingPair;
  }

  // A wakeup ID is a locator, not permission. Reuse the locked mandate head
  // and the original event marker; never manufacture a C05 consumption.
  async function authorizeDelegation(tx: CommitTx, selection: Selection, request: CommitPathExecutionRequest<unknown>,
    firstEffect: OriginalFirstEffect) {
    const { commitStep: step, idempotencyKey, expectedRevision } = request;
    const locator = step.delegation, authority = ports.delegation;
    const { descriptor, principal, revision } = selection;
    const identity = principal.executionIdentity, actor = identity?.actor;
    const denied = () => new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原委托、有效政策或本次获权办理依据');
    if (!locator || !authority || !revision || !('$queryRaw' in tx) || '$transaction' in tx
      || actor?.kind !== 'automation' || identity?.audience !== 'automation' || actor.subjectId !== principal.userId
      || actor.policyId !== locator.mandateId || actor.policyRevision !== locator.mandateRevision) throw denied();
    const gate = await authority.mandates.authorizeMandateDispatchIn(tx, {
      tenantId: principal.tenantId, mandateId: locator.mandateId,
      requiredCapabilities: [{ id: descriptor.id, version: descriptor.version }],
    });
    if (gate?.allowed !== true || !gate.budgetPeriod || !(gate.remainingPeriodCalls > 0) || !(gate.wakeupLimit?.maxCalls > 0)) throw denied();
    const m = structuredClone(gate.mandate), scope = principal.businessScope;
    if (!validateAiDelegationMandateDraft(m) || m.status !== 'active' || m.revokedAt !== null || m.autonomyBoundary !== 'commit'
      || m.tenantId !== principal.tenantId || m.mandateId !== locator.mandateId || m.revision !== locator.mandateRevision
      || m.policy?.revision !== locator.policyRevision || m.policy.sourceHash !== locator.policyHash
      || Date.parse(actor.expiresAt) !== Date.parse(m.expiresAt) || m.principal.userId !== principal.userId
      || m.presetRef.coreId !== descriptor.coreId || m.presetRef.presetId !== preset.presetId
      || m.presetRef.templateVersion !== preset.templateVersion || m.presetRef.templateDigest !== preset.templateDigest
      || !includesOnce(m.allowedCapabilities, descriptor) || !scope || scope.kind !== m.scope.kind
      || !m.target || m.target.coreId !== descriptor.coreId || m.target.revision !== expectedRevision
      || (scope.kind === 'tenant' ? !!m.target.container : m.scope.kind !== 'container' || m.scope.coreId !== descriptor.coreId
        || m.scope.containerType !== scope.type || m.scope.containerId !== scope.id
        || m.target.container?.type !== scope.type || m.target.container.id !== scope.id)) throw denied();
    const payloadHash = computeCanonicalPayloadHash(request.input);
    const result = structuredClone(await authority.decideIn(tx, structuredClone({ mandate: m, step, firstEffect,
      descriptor, principal, configurationRevision: revision, idempotencyKey, payloadHash, expectedRevision })));
    const target = result?.target;
    if (!result || result.configurationRevision !== revision || result.policyRevision !== locator.policyRevision
      || result.policyHash !== locator.policyHash || result.capability?.id !== descriptor.id
      || result.capability.version !== descriptor.version || result.actionId !== step.actionId
      || result.idempotencyKey !== idempotencyKey || result.payloadHash !== payloadHash
      || !target || target.version !== expectedRevision || target.resourceId !== m.target.objectId
      || target.resourceType !== m.target.objectType || !result.eventKey
      || descriptor.proposalTarget !== undefined && target.resourceType !== descriptor.proposalTarget) throw denied();
    if (locator.approval === 'delegated_low_risk') {
      if (result.decision !== 'delegated_low_risk')
        throw new CapabilityChannelError('AI_APPROVAL_REQUIRED', '当前政策需要原逐笔审批');
    } else if (locator.approval !== 'original_proposal_required' || result.decision !== 'original_proposal_required'
      || request.approvalProof?.targetResourceId !== target.resourceId || request.approvalProof.target !== target.resourceType) throw denied();
    const record = await readDelegationWakeupOn(tx as CommitTx & Parameters<typeof readDelegationWakeupOn>[0], m, result.eventKey);
    if (record?.status !== 'dispatched' || record.batchId !== undefined
      || record.wakeupId !== locator.wakeupId || record.dispatchKey !== locator.dispatchKey
      || !record.occurredAt || !(Date.parse(record.occurredAt) >= Math.max(Date.parse(m.validFrom), Date.parse(m.updatedAt)))) throw denied();
    const validFrom = Math.max(Date.parse(record.occurredAt), Date.parse(gate.budgetPeriod.start));
    const until = Math.min(Date.parse(m.expiresAt), Date.parse(gate.budgetPeriod.end), Date.parse(result.expiresAt));
    const check = () => {
      const time = (ports.clock?.() ?? new Date()).getTime();
      if (!(time >= validFrom && time < until)) throw denied();
    };
    check();
    return { binding: { delegation: locator, target, validFrom, until }, check };
  }

  // 双方参加者只在 withPair 回调内保证对象及字段权。映射行沿同一
  // Native 锁定，不能交出一次授权结论让调用方在回调外另行写入。
  async function withMapping<T>(tx: CommitTx, principal: RuntimePrincipalSnapshot,
    pair: Awaited<ReturnType<typeof verifyEvidence>>, write: (check?: () => Promise<void>) => Promise<T>): Promise<T> {
    if (!pair) return write();
    const { tenantId, userId, executionIdentity, businessScope } = principal;
    const { selection, definition, withPair } = pair;
    const { sourceRef, targetRef } = selection;
    const denied = () => new CapabilityChannelError('AI_ACCESS_DENIED', '当前主体无权使用所选关联');
    const changed = () => new CapabilityChannelError('AI_REVISION_CONFLICT', '原关联或双方对象版本已变化');
    if (executionIdentity?.audience !== 'operator' || executionIdentity.actor.kind !== 'user'
      || executionIdentity.actor.userId !== userId || !businessScope
      || (businessScope.kind === 'tenant' ? targetRef.container !== undefined
        : targetRef.container?.type !== businessScope.type || targetRef.container.id !== businessScope.id)
      || '$transaction' in tx || !('$queryRaw' in tx) || !('$executeRaw' in tx)
      || typeof tx.$queryRaw !== 'function' || typeof tx.$executeRaw !== 'function') throw denied();
    const store = new PostgresCollaborationStore(tx as CommitTx & AutomationTransaction, tenantId);
    const check = async () => {
      const current = await store.uniqueActiveSource({ definitionId: selection.definitionId,
        definitionVersion: selection.definitionVersion, source: sourceRef });
      if (!current?.active || !matchesCrossCoreMapping({ tenantId, ...selection }, current)) throw changed();
    };
    await check();
    let entered = false, finished = false, open = true;
    let value!: T;
    try {
      await withPair(tx, definition, { tenantId, userId, audience: 'operator' },
        structuredClone({ source: sourceRef, target: targetRef }), 'business', 'execute', async observed => {
          if (entered || !open) throw denied();
          entered = true;
          if (computeCanonicalPayloadHash(observed.source.reference) !== computeCanonicalPayloadHash(sourceRef)
            || computeCanonicalPayloadHash(observed.target.reference) !== computeCanonicalPayloadHash(targetRef)) throw changed();
          await check();
          if (!open) throw denied();
          value = await write(check);
          finished = true;
        }, true);
      if (!finished) throw denied();
      return value;
    } catch (error) {
      if (!entered && !(error instanceof CapabilityChannelError)) throw denied();
      throw error;
    } finally { open = false; }
  }

  type CommitExecutor<Input, Output> = (tx: CommitTx, args: Readonly<{ input: Input; idempotencyKey: string;
    assertMappingCurrent?: () => Promise<void>;
    currentDelegation?: CurrentCommitDelegation;
    principal: RuntimePrincipalSnapshot;
    expectedRevision: string; projectionPolicy: string; signal?: AbortSignal }>) => Promise<Output>;
  async function executeCommit<Input, Output>(request: CommitPathExecutionRequest<Input>,
    executor: CommitExecutor<Input, Output>, currentTransaction?: CommitTx): Promise<CommitPathExecutionResult<Output>> {
    const { signal, ...data } = request;
    assertLive(signal);
    request = { ...structuredClone(data), signal };
    const selection = await resolveCurrentProjection(request.capability, currentTransaction);
    const { descriptor, projection } = selection;
    if (descriptor.effectLevel !== 'commit') {
      throw new CapabilityChannelError('AI_CHANNEL_MISMATCH', `非 commit 能力无需走重型提交通道: ${refKey(request.capability)}`);
    }
    const binding = request.commitStep;
    if (binding?.delegation && !currentTransaction)
      throw new CapabilityChannelError('AI_ACCESS_DENIED', '后台办理只能加入原计量事务');
    if (!binding || binding.tenantId !== selection.principal.tenantId
      || [binding.taskId, binding.runId, binding.stepId, binding.actionId]
        .some(value => typeof value !== 'string' || !value.trim() || value.length > 191)
      || typeof request.expectedRevision !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(request.expectedRevision)
      || [binding.stepRevision, binding.planRevision].some(value => !Number.isSafeInteger(value) || value < 1)
      || !binding.lease || binding.lease.taskId !== binding.taskId || binding.lease.runId !== binding.runId
      || !isAiTaskPlanVersion(binding.planVersion) || binding.planVersion.taskId !== binding.taskId
      || binding.planVersion.runId !== binding.runId || binding.planVersion.planRevision !== binding.planRevision)
      throw new CapabilityChannelError('AI_REVISION_CONFLICT', '提交缺少当前租户的计划、步骤和目标版本');
    if (!request.idempotencyKey || !request.idempotencyKey.trim()) {
      throw new CapabilityChannelError('AI_IDEMPOTENCY_REQUIRED', 'commit 写入必须携带不可变幂等键');
    }
    if (!descriptor.reconcileRead) {
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', `commit 能力缺少原结果核对口: ${refKey(request.capability)}`);
    }
    if (projection.state !== 'executable') {
      const code = projection.unavailableReason === 'tenant_disabled' || projection.unavailableReason === 'not_in_tenant_restriction'
        ? 'AI_CAPABILITY_DISABLED'
        : 'AI_ACCESS_DENIED';
      throw new CapabilityChannelError(code, `commit 能力当前不可执行 (${projection.state}/${projection.unavailableReason ?? 'unknown'})`);
    }

    if (!currentTransaction && !ports.withCommitTransaction)
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '正式提交事务未接入');
    // Snapshot first. Approval and checkpoint authority is re-read inside
    // the original transaction, bound to the exact input passed to executor.
    assertLive(signal);
    let started = false, returned = false;
    try {
      const inTransaction: NonNullable<CapabilityExecutionPorts<CommitTx>['withCommitTransaction']> = currentTransaction
        ? (_context, run) => run(currentTransaction) : ports.withCommitTransaction!;
      const output = await inTransaction(
        {
          capability: structuredClone(request.capability),
          commitStep: structuredClone(binding),
          idempotencyKey: request.idempotencyKey,
          expectedRevision: request.expectedRevision,
        },
        async tx => {
          if (started) throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原操作已派发，请先核对原收据');
          assertLive(signal);
          const current = await revalidate(selection, request.capability, tx);
          const pair = await verifyEvidence(current, request, tx, { commitStep: binding });
          const executing = await revalidate(current, request.capability, tx);
          assertLive(signal);
          if (started) throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原操作已派发，请先核对原收据');
          const first = await requireCommitFirstEffectIn(tx, binding, descriptor);
          const delegated = binding.delegation ? await authorizeDelegation(tx, executing, request, first) : undefined;
          const consumed = consumedCommitCallbacks.get(tx) ?? new Set<string>();
          if (consumed.has(first.markerId))
            throw new CapabilityChannelError('AI_REVISION_CONFLICT', '本次原回调已派发，只能核对原收据');
          return withMapping(tx, executing.principal, pair, async assertMappingCurrent => {
            assertLive(signal);
            if (delegated) {
              await revalidate(executing, request.capability, tx);
              assertLive(signal);
              delegated.check();
            }
            if (isOriginalCommitCallbackConsumed(tx, first.markerId))
              throw new CapabilityChannelError('AI_REVISION_CONFLICT', '本次原回调已派发，只能核对原收据');
            consumed.add(first.markerId); consumedCommitCallbacks.set(tx, consumed);
            started = true;
            const result = await executor(tx, {
              principal: structuredClone(executing.principal),
              input: request.input,
              idempotencyKey: request.idempotencyKey,
              expectedRevision: request.expectedRevision,
              projectionPolicy: descriptor.projectionPolicy,
              ...(assertMappingCurrent && { assertMappingCurrent }),
              ...(delegated && { currentDelegation: structuredClone(delegated.binding) }),
              signal: request.signal,
            });
            // An expired policy cannot release a result as a fresh commit.
            // Throw inside the original capture so its owner rolls back.
            delegated?.check();
            returned = true;
            return result;
          });
        },
      );
      if (!returned) throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '未取得原操作结果');
      assertLive(signal);
      await revalidate(selection, request.capability, currentTransaction);
      assertLive(signal);
      return Object.freeze({
        status: 'committed' as const,
        channel: 'commit_path' as const,
        capability: request.capability,
        idempotencyKey: request.idempotencyKey,
        reconcileRead: structuredClone(descriptor.reconcileRead),
        output,
      });
    } catch (error) {
      if (started && (returned || signal?.aborted || uncertain(error))) {
        // 超时/断线/未知结果一律落 AI_RESULT_UNKNOWN，绝不换幂等键重试或假设已回滚
        return Object.freeze({
          status: 'AI_RESULT_UNKNOWN' as const,
          channel: 'commit_path' as const,
          capability: request.capability,
          idempotencyKey: request.idempotencyKey,
          reconcileRead: structuredClone(descriptor.reconcileRead),
          reason: 'commit_outcome_uncertain',
        });
      }
      throw error;
    }
  }

  function reconcileDescriptors(capability: RuntimeCapabilityRef) {
    const commitDescriptor = findDescriptor(capability);
    if (!['draft', 'commit'].includes(commitDescriptor.effectLevel) || !commitDescriptor.reconcileRead)
      throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', `能力未声明原结果核对口: ${refKey(capability)}`);
    const readers = reconcileReaders(registeredCapabilities, commitDescriptor);
    if (readers instanceof CapabilityChannelError) throw readers;
    return { commitDescriptor, readers, reconcileRead: commitDescriptor.reconcileRead };
  }
  const canReconcileRead = (readers: readonly RuntimeCapabilityDescriptor[], principal: RuntimePrincipalSnapshot) =>
    !!principal.tenantId && !!principal.userId && readers.length > 0 && readers.every(reader => inScope(reader, principal)
      && reader.permissions.length > 0 && principalHasAllPermissions(principal, reader.permissions));

  return Object.freeze({
    activeFastPathCount: () => activeFastPathCount,

    async inspectReadiness(ref: RuntimeCapabilityRef): Promise<CapabilityReadinessProjection> {
      const { projection } = await resolveCurrentProjection(structuredClone(ref));
      return structuredClone(projection);
    },

    /** Only exact installed registrations participate. Never infer a read from
     * tool naming, operation alone, or another version of the same tool. */
    fastForTool(code: string, version: string) {
      const candidate = registeredCapabilities.find(item => item.coreId === preset.coreId
        && item.tool.code === code && item.tool.version === version
        && (item.effectLevel === 'read' || item.effectLevel === 'simulate'));
      if (!candidate) return undefined;
      const { id, version: capabilityVersion, coreId, effectLevel } = findDescriptor(candidate);
      return { id, version: capabilityVersion, coreId, effectLevel };
    },

    async executeFastPath<Input, Output>(
      request: FastPathExecutionRequest<Input>,
      executor: (args: Readonly<{ input: Input; projectionPolicy: string; idempotencyKey?: string; expectedRevision?: number; signal?: AbortSignal }>) => Promise<Output>,
      measured?: { step: FastStepBinding; assertCurrent(): Promise<void> },
    ): Promise<FastPathExecutionResult<Output>> {
      const { signal, ...data } = request;
      assertLive(signal);
      const fastStep = measured && structuredClone(measured.step);
      request = { ...structuredClone(data), signal };
      const selection = await resolveCurrentProjection(request.capability);
      const { descriptor, projection } = selection;
      if (descriptor.effectLevel !== 'read' && descriptor.effectLevel !== 'simulate') {
        throw new CapabilityChannelError('AI_CHANNEL_MISMATCH', `持久化能力禁止走快通道: ${refKey(request.capability)}`);
      }
      if (projection.state !== 'executable') {
        const code = projection.unavailableReason === 'tenant_disabled' || projection.unavailableReason === 'not_in_tenant_restriction'
          ? 'AI_CAPABILITY_DISABLED'
          : 'AI_ACCESS_DENIED';
        throw new CapabilityChannelError(code, `能力当前不可执行 (${projection.state}/${projection.unavailableReason ?? 'unknown'})`);
      }
      if (activeFastPathCount >= maxFastPath) {
        throw new CapabilityChannelError('AI_CONCURRENCY_EXCEEDED', `快通道并发已达上限 (${maxFastPath})`);
      }

      activeFastPathCount += 1;
      try {
        const { principal } = selection;
        if (fastStep && (fastStep.capability.id !== descriptor.id || fastStep.capability.version !== descriptor.version
          || principal.tenantId !== fastStep.tenantId || (principal.workspaceId ?? null) !== fastStep.workspaceId
          || principal.userId !== fastStep.userId || principal.executionIdentity?.audience !== fastStep.audience
          || principal.executionIdentity.actor.kind !== 'user' || principal.executionIdentity.actor.userId !== fastStep.userId))
          throw new CapabilityChannelError('AI_ACCESS_DENIED', '原任务与当前查询主体或范围不符');
        if (fastStep && (fastStep.approvalRequired || projection.approvalRequired || descriptor.approvalPolicy !== 'none'
          || fastStep.checkpoints.length || descriptor.preconditions.length)) {
          if (!ports.readFastInput || !ports.assertActionEvidence)
            throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原查询输入或检查依据');
          assertLive(signal);
          const source = structuredClone(await ports.readFastInput(structuredClone(fastStep), structuredClone(principal), signal));
          assertLive(signal);
          if (source?.input === undefined) throw new CapabilityChannelError('AI_ACCESS_DENIED', '缺少原查询输入');
          await verifyEvidence(selection, { ...source, capability: request.capability }, undefined, { fastStep });
        } else await verifyEvidence(selection, request);
        // The original task or its data scope may change during a proof read.
        // Recheck them before the last capability observation and on delivery.
        if (measured) await measured.assertCurrent();
        await revalidate(selection, request.capability);
        assertLive(signal);
        const output = await executor({
          input: request.input,
          projectionPolicy: descriptor.projectionPolicy,
          idempotencyKey: request.idempotencyKey,
          expectedRevision: request.expectedRevision,
          signal: request.signal,
        });
        // Reads may have waited on another service. A lost grant prevents
        // delivery. Never dispatch the operation again on a delivery failure.
        if (measured) await measured.assertCurrent();
        await revalidate(selection, request.capability);
        assertLive(signal);
        return Object.freeze({
          status: 'ok' as const,
          channel: 'fast_path' as const,
          effectLevel: descriptor.effectLevel,
          capability: request.capability,
          projectionPolicy: descriptor.projectionPolicy,
          output,
        });
      } finally {
        activeFastPathCount -= 1;
      }
    },

    /** Match the exact server tool, including versions with a missing adapter.
     * An incomplete registration must never fall through to ordinary execution. */
    draftForTool(code: string, version: string): RuntimeCapabilityRef | undefined {
      const candidate = registeredCapabilities.find(item => item.coreId === preset.coreId && item.effectLevel === 'draft'
        && item.tool.code === code && item.tool.version === version);
      if (!candidate) return undefined;
      const draft = drafts.get(refKey(candidate));
      if (!draft) throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '草稿能力缺少原输入或收据读取');
      return structuredClone(draft.capability);
    },

    /** Only the measured Runner enters here after claiming its first attempt.
     * Save, original receipt and result measurement share the caller's Native.
     * Throwing aborts that transaction. Recovery never calls the writer. */
    async executeDraftIn(tx: CommitTx, step: DraftStepBinding, signal: AbortSignal,
      save: (basis: DraftSaveBasis) => Promise<unknown>): Promise<DraftReceipt> {
      assertLive(signal);
      step = structuredClone(step);
      const { capability } = step;
      const draft = drafts.get(refKey(capability));
      if (!tx || !draft || typeof save !== 'function')
        throw new CapabilityChannelError('AI_CHANNEL_MISMATCH', '草稿须由已登记的事务步骤保存');
      if ([step.taskId, step.runId, step.stepId, step.inputRef, step.actionId].some(value => !value?.trim())
        || !/^[a-f0-9]{64}$/u.test(step.fingerprint) || !Number.isSafeInteger(step.stepRevision) || step.stepRevision < 1
        || !Number.isSafeInteger(step.planRevision) || step.planRevision < 1)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '缺少原任务、输入或步骤版本');
      const selection = await resolveCurrentProjection(capability, tx);
      const { descriptor, principal, projection } = selection;
      if (descriptor.effectLevel !== 'draft' || !projection.flags.executable
        || principal.userId !== step.userId || principal.tenantId !== step.tenantId || (principal.workspaceId ?? null) !== step.workspaceId)
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '当前主体、范围或草稿能力不可用');
      const source = structuredClone(await draft.readInputIn(tx, structuredClone(step), structuredClone(principal)));
      const { idempotencyKey, expectedRevision } = source;
      if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 191)
        throw new CapabilityChannelError('AI_IDEMPOTENCY_REQUIRED', '草稿缺少原业务操作键');
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '草稿缺少有效基版');
      const basis = { idempotencyKey, expectedRevision, payloadHash: computeCanonicalPayloadHash(source.input) };
      const read = () => draft.readReceiptIn(tx, structuredClone(step), { ...basis }, structuredClone(principal));
      const receiptOf = (value: unknown): DraftReceipt => {
        const receipt = value as Partial<DraftReceipt> | null;
        if (typeof receipt?.draftId !== 'string' || !receipt.draftId.trim() || receipt.draftId.length > 191
          || receipt.idempotencyKey !== idempotencyKey || receipt.payloadHash !== basis.payloadHash
          || receipt.expectedRevision !== expectedRevision || typeof receipt.revision !== 'number'
          || !Number.isSafeInteger(receipt.revision) || receipt.revision <= expectedRevision)
          throw new CapabilityChannelError('AI_REVISION_CONFLICT', '原草稿收据与本次保存不符');
        return { ...basis, draftId: receipt.draftId, revision: receipt.revision };
      };
      assertLive(signal);
      const previous = await read();
      assertLive(signal);
      if (previous.state === 'committed') {
        const receipt = receiptOf(previous.output);
        await revalidate(selection, capability, tx);
        assertLive(signal);
        return receipt;
      }
      if (previous.state !== 'not_found')
        throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '草稿结果待核，只能按原键查询');
      const pair = await verifyEvidence(selection, { ...source, capability }, tx, { draftStep: step });
      await revalidate(selection, capability, tx);
      assertLive(signal);
      const saved = receiptOf(await withMapping(tx, principal, pair, async () => {
        assertLive(signal);
        const checkTime = await ports.assertDraftOwnerIn?.(tx, structuredClone(step), { ...basis }, structuredClone(descriptor),
          structuredClone(preset), structuredClone(principal), structuredClone(source.approvalProof));
        assertLive(signal);
        checkTime?.();
        return save({ ...basis });
      }));
      assertLive(signal);
      const original = await read();
      if (original.state !== 'committed')
        throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '草稿保存后未核回原收据');
      const confirmed = receiptOf(original.output);
      if (confirmed.draftId !== saved.draftId || confirmed.revision !== saved.revision)
        throw new CapabilityChannelError('AI_REVISION_CONFLICT', '草稿保存结果与原收据不一致');
      await revalidate(selection, capability, tx);
      assertLive(signal);
      return confirmed;
    },

    executeCommitPath<Input, Output>(request: CommitPathExecutionRequest<Input>, executor: CommitExecutor<Input, Output>) {
      return executeCommit(request, executor);
    },

    /** Reuse the original measured callback Native; never open another transaction. */
    executeCommitIn<Input, Output>(tx: CommitTx, request: CommitPathExecutionRequest<Input>, executor: CommitExecutor<Input, Output>) {
      return executeCommit(request, executor, tx);
    },

    /** One current read-only projection for all bodies about to be delivered.
     * No new-work configuration, approval or execution authority is acquired. */
    async readReconcileReadAuthority(capabilities: readonly RuntimeCapabilityRef[], signal?: AbortSignal, transaction?: CommitTx) {
      assertLive(signal);
      if (!capabilities.length || capabilities.length > 1000)
        throw new CapabilityChannelError('AI_RECONCILE_UNAVAILABLE', '结果交付的读取能力须非空且有界');
      const descriptors = structuredClone(capabilities).map(capability => reconcileDescriptors(capability));
      const principal = structuredClone(await ports.readCurrentPrincipal(transaction));
      assertLive(signal);
      return { principal, readableCapabilities: descriptors.filter(({ readers }) => canReconcileRead(readers, principal))
        .map(({ commitDescriptor }) => ({ id: commitDescriptor.id, version: commitDescriptor.version })) };
    },

    /** 历史/unknown 结果核对口：即使原 commit 能力被租户后续停用，只要当前主体仍具备
     * reconcileRead 所需读权限，仍可按原幂等键只读对账，避免结果被误删或悬空。 */
    async executeReconcileRead<Output>(
      request: ReconcileReadRequest,
      reader: (args: Readonly<{
        idempotencyKey: string;
        reconcileRead: RuntimeCapabilityRef;
        projectionPolicy: string;
        principal: RuntimePrincipalSnapshot;
        signal?: AbortSignal;
      }>) => Promise<Output>,
      transaction?: CommitTx,
    ): Promise<ReconcileReadResult<Output>> {
      const { signal, ...data } = request;
      assertLive(signal);
      request = { ...structuredClone(data), signal };
      if (!request.idempotencyKey || !request.idempotencyKey.trim()) {
        throw new CapabilityChannelError('AI_IDEMPOTENCY_REQUIRED', '原结果核对必须提供原幂等键');
      }
      const { readers, reconcileRead } = reconcileDescriptors(request.commitCapability);
      const principal = structuredClone(await ports.readCurrentPrincipal(transaction));
      const canRead = (snapshot: RuntimePrincipalSnapshot) => canReconcileRead(readers, snapshot);
      if (!canRead(principal)) {
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '当前主体缺少原结果核对读权限');
      }
      assertLive(signal);
      const output = await reader({
        principal: structuredClone(principal),
        idempotencyKey: request.idempotencyKey,
        reconcileRead: structuredClone(reconcileRead),
        projectionPolicy: readers[0].projectionPolicy,
        signal: request.signal,
      });
      const latest = await ports.readCurrentPrincipal(transaction);
      assertLive(signal);
      if (!samePrincipal(principal, latest) || !canRead(latest))
        throw new CapabilityChannelError('AI_ACCESS_DENIED', '原结果读取范围已变化');
      return Object.freeze({
        status: 'reconciled' as const,
        channel: 'fast_path' as const,
        commitCapability: request.commitCapability,
        reconcileRead: structuredClone(reconcileRead),
        idempotencyKey: request.idempotencyKey,
        output,
      });
    },
  });
}
