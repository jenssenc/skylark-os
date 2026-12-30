/** Original durable effect measurement for a public Runner host. Registered
 * executors own real tool calls; models use the same Gateway and its original
 * dispatch records. Nothing here registers HTTP or starts a provider. */
import type { Prisma } from '@prisma/client';
import type { CoreScopeReference } from '@rental-os/core-contracts';
import type { CoreAiConversationBinding } from '@rental-os/core-contracts/ai';
import type { CollaborationMapping } from '@rental-os/core-contracts/collaboration';
import type { PlatformCollaborationRuntime } from '@rental-os/platform-server/collaboration';
import type { AiTaskRunnerPlan, AiTaskRunnerStepPlan } from '@rental-os/platform-server/ai-runtime';
import { requestFingerprint } from '@rental-os/platform-contracts/request-fingerprint';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction } from './task-transactions';
import { createCapabilityExecutionCoordinator, type CapabilityExecutionPorts, type DraftExecutionPort, type DraftReceipt, type RuntimeCapabilityRef, type RuntimePrincipalSnapshot } from './runtime/capability-execution-channel';
import { CROSS_CORE_MAPPING_CHECKPOINT } from './runtime/cross-core-candidate-link';
import { createApprovedCommitDispatcher, type ApprovedCommitStep, type OriginalCommitOperationReference } from './runtime/goal-delivery-coordinator';
import { createPrismaOriginalCommitOperationSource, type CoreOriginalCommitReceiptPort,
  type PrismaOriginalCommitOperationPorts } from './runtime/prisma-commit-operation-authority';
import { createPublicAiTaskRunnerResources } from './task-runner-resources';
import { AiTaskExecutionBudgetError } from './task-resource-ledger';
import { aiTaskAccessFromContext, TaskPersistenceRepository, type AiTaskRepositoryAuthority } from './runtime/task-persistence.repository';
import { delegatedReceiptBindingIn, TaskRunEvidenceRepository, type TaskCommitStepBinding, type TaskOriginalResultBinding } from './runtime/runner/task-run-evidence.repository';
import { TaskMeasuredEffects, type TaskInputAnswer, type TaskRegisteredExecutor,
  originalTaskMeasuredEffectObservation, type EffectReadDiagnostic, type AiTaskExecutionAuthorization,
  type TaskCommitExecution, type TaskOriginalResultReader } from './runtime/runner/task-measured-effects';
import type { GatewayDispatchEvidenceSource } from './runtime/budget/gateway-dispatch-evidence.ports';
import type { TaskInputReader } from './runtime/task-input/task-input-context.ports';
import { assertCollaborationWriteOn, draftCollaborationActionOn, type AiCollaborationActionAuthority } from './runtime/collaboration-action';
export { createAiCollaborationActionAuthority, type AiCollaborationActionAuthority, type AiCollaborationActionPorts,
  type AiCollaborationIntent } from './runtime/collaboration-action';
import { createPrismaGuiFenceStore } from './runtime/gui-takeover-fence';

export type { TaskRegisteredExecutor, AiTaskExecutionAuthorization };
export type { TaskCommitBasis } from './runtime/runner/task-measured-effects';
export { readCurrentAiTaskFirstEffectIn, type CurrentTaskFirstEffectReference } from './runtime/runner/task-run-evidence.repository';
export type { TaskCommitStepBinding };
export type { TaskOriginalResultBinding };
export type { TaskOriginalResultRead } from './runtime/runner/task-measured-effects';
export type { GatewayDispatchEvidenceSource, BudgetEvidenceBinding } from './runtime/budget/gateway-dispatch-evidence.ports';
export type { AiTaskRunnerObservedResult } from './runtime/runner/task-observed-result';

type Resources = Omit<Parameters<typeof createPublicAiTaskRunnerResources>[0], 'tasks' | 'bindEffectEvidence'>;
type DispatcherPorts = Parameters<typeof createApprovedCommitDispatcher>[0];
type TaskCapabilities = CapabilityExecutionPorts<Prisma.TransactionClient>;
type BoundCapabilities = Pick<TaskCapabilities, 'registeredCapabilities' | 'preset' | 'readCurrentPrincipal'
  | 'readCurrentTenantConfig' | 'assertActionEvidence'>;

/** Structural input from the selected Core host. Bind the original task here,
 * without loading a host package or installing a second execution path. */
export type TaskCoreCapabilities = Omit<TaskCapabilities, keyof BoundCapabilities> & {
  configuration: {
    bindTaskRuntime(binding: CoreAiConversationBinding, source: TaskCoreCapabilities['source'],
      actions?: TaskCoreCapabilities['actions']): BoundCapabilities;
  };
  binding: CoreAiConversationBinding;
  source: {
    readBindingIn(tx: Prisma.TransactionClient): Promise<unknown>;
    readScopeIn(tx: Prisma.TransactionClient, binding: CoreAiConversationBinding): Promise<{ scope: CoreScopeReference; workspaceId?: string }>;
  };
  actions?: {
    assertActionEvidence(...args: Parameters<NonNullable<TaskCapabilities['assertActionEvidence']>>):
      Promise<void | { evidenceRef: string; mapping: CollaborationMapping }>;
    collaboration?: Pick<PlatformCollaborationRuntime<Prisma.TransactionClient>, 'bindMappingIn'>;
  };
};

/** An exact installed commit capability's original input and receipt readers.
 * No second writer: the registered commitWithResult tool consumes this basis. */
export interface TaskApprovedCommitPort {
  capability: RuntimeCapabilityRef;
  /** Only a low-risk node of the original mandate omits approvalProof. */
  readInputIn(transaction: Prisma.TransactionClient, step: TaskCommitStepBinding): Promise<
    Pick<ApprovedCommitStep<unknown>, 'input' | 'idempotencyKey' | 'satisfiedCheckpoints' | 'evidenceSnapshots' | 'approvalProof'>
    & { expectedRevision: string }>;
  coreReceipts: CoreOriginalCommitReceiptPort<Prisma.InputJsonValue>;
  /** Read the persisted original business locator under current read rights.
   * Required for new commits; omission keeps old authorized reads available.
   * Never reuse readInputIn's work/approval authority or derive a new key. */
  readReferenceIn?(transaction: Prisma.TransactionClient, step: TaskOriginalResultBinding): Promise<OriginalCommitOperationReference>;
}
export type TaskApprovedCommitConfiguration = Required<Pick<DispatcherPorts, 'fence' | 'fenceInTransaction'>> & {
  ports: readonly TaskApprovedCommitPort[];
  resolveExecutionContext: PrismaOriginalCommitOperationPorts<unknown>['resolveExecutionContext'];
  /** Original live server authority for a member representing another actor.
   * Reads and new commits retain the original operation and same Native. */
  assertPrincipalRelationship?: PrismaOriginalCommitOperationPorts<unknown>['assertPrincipalRelationship'];
  /** Current member and original event read authority, independent of worker expiry. */
  delegatedReceipts?: PrismaOriginalCommitOperationPorts<unknown>['delegatedReceipts'];
};

/** Compose resource and effect participants with the same database, clock and
 * transaction. Start/capture requires current work authority; reading and
 * recording an original result keep their separate permissions. */
export function createPublicAiTaskMeasuredRunnerPorts<Answer = TaskInputAnswer>(input: Resources & {
  actions: AiTaskRepositoryAuthority;
  execution: AiTaskExecutionAuthorization;
  tools: TaskRegisteredExecutor<Answer>;
  /** Exact registered read/simulate tools must use readonly. The original
   * executor enforces object/field access and the supplied projectionPolicy.
   * For checkpoints or approval provide readFastInput and assertActionEvidence;
   * neither may execute the tool. Unregistered tools retain their own route. */
  capabilities?: TaskCapabilities | TaskCoreCapabilities;
  /** Only selected formal commits can use C05 or an explicit low-risk mandate.
   * Both require original input, receipt and same-Native control/read authority. */
  commits?: TaskApprovedCommitConfiguration;
  /** 仅通用协作写入需要。每次按原派发和当前主体重新绑定，不接受模型或 HTTP 传入。 */
  collaborationActions?: AiCollaborationActionAuthority;
  dispatchEvidence?: GatewayDispatchEvidenceSource;
  inputs?: TaskInputReader<Answer>;
  /** Explicit non-model/non-confirmation static tools, using the same bound
   * public tenant actionOn authority for each independent Native read. */
  nativeEffectReads?: { authority: object; tools: readonly { code: string; version: string }[] };
  effectDiagnostic?(event: EffectReadDiagnostic): void;
}) {
  if (!isStrictAiTaskTransactionBoundary(input?.transactions) || typeof input.actions?.resolve !== 'function'
    || typeof input.execution?.authorize !== 'function' || typeof input.tools?.resolve !== 'function'
    || typeof input.planAuthority?.authorize !== 'function' || typeof input.planAuthority.authorizePreparation !== 'function'
    || input.invocations && typeof input.dispatchEvidence?.readDispatch !== 'function')
    throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const { db, scopes, transactions, controlResourceOrigin, monotonic, dispatchEvidence } = input;
  const { collaborationActions } = input;
  const selection = input.capabilities, wall = input.wall ?? (() => new Date());
  // An already bound host may have its own private configuration field. Only
  // the unbound form delegates the exact Task to the selected Core service.
  const core = selection && !('registeredCapabilities' in selection) ? selection : undefined;
  const configuredChannel = selection && ('registeredCapabilities' in selection ? selection
    : selection.configuration?.bindTaskRuntime?.(selection.binding, selection.source, selection.actions));
  if (selection && !configuredChannel) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  const capabilityKey = (item: RuntimeCapabilityRef) => JSON.stringify([item.id, item.version]);
  const declared = configuredChannel?.registeredCapabilities.filter(item => item.coreId === configuredChannel.preset.coreId) ?? [];
  const presetApprovals = new Set(configuredChannel?.preset.requireApprovalFor.map(capabilityKey));
  // Static gaps stop only the affected writes before work/preparation charges.
  // Current decisions, mapping versions and both ACLs still belong to the Native.
  const incompleteWrites = new Set(declared.filter(item => {
    if (item.effectLevel !== 'draft' && item.effectLevel !== 'commit') return false;
    if (core && item.preconditions.includes(CROSS_CORE_MAPPING_CHECKPOINT)
      && typeof core.actions?.collaboration?.bindMappingIn !== 'function') return true;
    const guarded = item.effectLevel === 'commit' || item.preconditions.length > 0
      || item.approvalPolicy !== 'none' || presetApprovals.has(capabilityKey(item));
    return guarded && typeof configuredChannel?.assertActionEvidence !== 'function';
  }).map(item => JSON.stringify([item.tool.code, item.tool.version])));
  const draftReads = new Map<string, DraftExecutionPort<Prisma.TransactionClient>['readReceiptIn']>();
  const installedDrafts: DraftExecutionPort<Prisma.TransactionClient>[] = [], draftKeys = new Set<string>();
  for (const port of selection?.drafts ?? []) {
    const capability = port?.capability;
    if (!capability) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    const matches = declared.filter(item => item.id === capability.id && item.version === capability.version);
    const key = capabilityKey(capability);
    if (matches.length !== 1 || matches[0].effectLevel !== 'draft'
      || !matches[0].id.startsWith(matches[0].coreId + '.') || draftKeys.has(key))
      throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    draftKeys.add(key);
    const readInputIn = typeof port.readInputIn === 'function' ? port.readInputIn.bind(port) : undefined,
      readReceiptIn = typeof port.readReceiptIn === 'function' ? port.readReceiptIn.bind(port) : undefined;
    // A missing writer input closes new saves, not an independently usable
    // historical receipt reader. Only complete ports enter the save channel.
    if (readReceiptIn) draftReads.set(key, async (tx, step, basis, principal) => {
      await draftCollaborationActionOn(tx, step, basis);
      return readReceiptIn(tx, step, basis, principal);
    });
    if (readInputIn && readReceiptIn) installedDrafts.push({ capability: { id: capability.id, version: capability.version },
      readInputIn, readReceiptIn: draftReads.get(key)! });
  }
  const readPrincipal = typeof configuredChannel?.readCurrentPrincipal === 'function'
    ? configuredChannel.readCurrentPrincipal.bind(configuredChannel) : undefined;
  const readTenant = typeof configuredChannel?.readCurrentTenantConfig === 'function'
    ? configuredChannel.readCurrentTenantConfig.bind(configuredChannel) : undefined;
  const readHost = typeof selection?.readHostReadiness === 'function'
    ? selection.readHostReadiness.bind(selection) : undefined;
  // Bind once for both channels. New work requires every port; original reads
  // use only current identity, never a fabricated tenant policy or readiness.
  const unavailable = () => { throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE'); };
  const readers: Pick<CapabilityExecutionPorts<Prisma.TransactionClient>,
    'readCurrentPrincipal' | 'readCurrentTenantConfig' | 'readHostReadiness'> = {
    readCurrentPrincipal: readPrincipal ?? (() => { throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED'); }),
    readCurrentTenantConfig: readTenant ?? unavailable, readHostReadiness: readHost ?? unavailable };
  const authority = selection?.delegation;
  const delegation = authority && typeof authority.mandates?.authorizeMandateDispatchIn === 'function'
    && typeof authority.decideIn === 'function' ? { mandates: authority.mandates, decideIn: authority.decideIn.bind(authority) } : undefined;
  const receiptAuthority = input.commits?.delegatedReceipts;
  const assertPrincipalRelationship = typeof input.commits?.assertPrincipalRelationship === 'function'
    ? input.commits.assertPrincipalRelationship.bind(input.commits) : undefined;
  const delegatedReceipts = receiptAuthority && typeof receiptAuthority.mandates?.authorizeMandateReceiptReadIn === 'function'
    && typeof receiptAuthority.resolveOriginalIn === 'function' ? { mandates: receiptAuthority.mandates,
      resolveOriginalIn: receiptAuthority.resolveOriginalIn.bind(receiptAuthority) } : undefined;
  const channel = configuredChannel && createCapabilityExecutionCoordinator({
    registeredCapabilities: configuredChannel.registeredCapabilities, preset: configuredChannel.preset, drafts: installedDrafts,
    ...readers, delegation, clock: wall,
    async assertDraftOwnerIn(tx, step, basis, descriptor, preset, principal, proof) {
      const bound = await draftCollaborationActionOn(tx, step, basis);
      if (bound) return assertCollaborationWriteOn(tx, collaborationActions, bound.original, bound.step,
        descriptor, preset, principal, proof, wall);
    },
    readFastInput: selection?.readFastInput?.bind(selection),
    assertActionEvidence: configuredChannel.assertActionEvidence?.bind(configuredChannel),
    withCommitTransaction: selection?.withCommitTransaction?.bind(selection),
    isUncertainCommitError: selection?.isUncertainCommitError?.bind(selection),
    maxFastPathConcurrent: selection?.maxFastPathConcurrent });
  let commits: TaskCommitExecution | undefined;
  const declaredCommitTools = new Set(declared.filter(item => item.effectLevel === 'commit')
    .map(item => JSON.stringify([item.tool.code, item.tool.version])));
  const lowRisk = new Set(declared.filter(item => item.effectLevel === 'commit' && item.delegatedLowRisk === true
    && (item.approvalPolicy === 'none' || item.approvalPolicy === 'policy_conditional')
    && !presetApprovals.has(capabilityKey(item))).map(capabilityKey));
  const declaredTools = new Set(declared.map(item => JSON.stringify([item.tool.code, item.tool.version])));
  const declaredReads = new Set(declared.filter(item => item.effectLevel === 'read' || item.effectLevel === 'simulate')
    .map(capabilityKey));
  const assertEffectAdmission = (steps: readonly AiTaskRunnerStepPlan[], goal?: AiTaskRunnerPlan['goalPlan']) => {
    const graph = goal?.graph;
    const nodes = graph && new Map(graph.nodes.map(node => [node.id, node]));
    for (const [index, step] of steps.entries()) {
      const tool = JSON.stringify([step.toolCode, step.toolVersion]);
      if (incompleteWrites.has(tool) || (!readPrincipal || !readTenant || !readHost) && declaredTools.has(tool))
        throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      // Match in both directions: a plan cannot relabel a registered read or
      // point that capability at an ordinary tool to bypass its restrictions.
      const fast = channel?.fastForTool(step.toolCode, step.toolVersion);
      const node = graph && nodes?.get(graph.executionNodeIds[index]);
      if (fast || node && declaredReads.has(capabilityKey(node.capability))) {
        if (!fast || step.operation !== 'readonly' || graph && (!node || node.capability.coreId !== fast.coreId
          || node.capability.id !== fast.id || node.capability.version !== fast.version || node.effectLevel !== fast.effectLevel))
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      }
      channel?.draftForTool(step.toolCode, step.toolVersion);
      const selected = commits?.forTool(step.toolCode, step.toolVersion);
      if (!selected && declaredCommitTools.has(tool))
        throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      if (goal?.goal.delegation && (selected || node?.effectLevel === 'commit')) {
        if (!selected || !delegation || !delegatedReceipts || !assertPrincipalRelationship)
          throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
        if (node?.effectLevel !== 'commit' || node.capability.coreId !== configuredChannel?.preset.coreId
          || capabilityKey(node.capability) !== capabilityKey(selected)
          || node.approval === 'delegated_low_risk' && !lowRisk.has(capabilityKey(selected)))
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      }
    }
  };
  const originalAuthority = input.planAuthority;
  const authorize = originalAuthority.authorize.bind(originalAuthority),
    authorizePreparation = originalAuthority.authorizePreparation.bind(originalAuthority);
  // The Runner reserves time/step charges before entering the effect adapter.
  // Apply assembly admission at the original work/preparation proof, while
  // accounting and historical receipt reads keep their original-only route.
  const planAuthority: Resources['planAuthority'] = { ...originalAuthority,
    async authorize(...args) { assertEffectAdmission(args[0].steps, args[0].goalPlan); return authorize(...args); },
    async authorizePreparation(...args) { assertEffectAdmission(args[0].steps); return authorizePreparation(...args); },
    prepareGoalPlan: originalAuthority.prepareGoalPlan?.bind(originalAuthority),
    authorizeGoalPlan: originalAuthority.authorizeGoalPlan?.bind(originalAuthority),
    authorizeReplan: originalAuthority.authorizeReplan?.bind(originalAuthority) };
  const tasks = new TaskPersistenceRepository(db, input.actions, wall, transactions);
  const evidence = new TaskRunEvidenceRepository(db, scopes, planAuthority, wall, monotonic,
    dispatchEvidence, controlResourceOrigin, transactions, true);
  const { plans, resources } = createPublicAiTaskRunnerResources({ ...input, planAuthority, wall, tasks, bindEffectEvidence(observe) {
    evidence.bindToolActivityObserver(observe);
    return evidence;
  } });
  const originalCommitReads = new Map<string, Pick<Required<TaskApprovedCommitPort>, 'readReferenceIn'> & {
    coreReceipts: TaskApprovedCommitPort['coreReceipts'];
    resolveExecutionContext: TaskApprovedCommitConfiguration['resolveExecutionContext'];
    assertPrincipalRelationship?: TaskApprovedCommitConfiguration['assertPrincipalRelationship'];
    fence: TaskApprovedCommitConfiguration['fence'];
  }>();
  const resolveExecutionContext = typeof input.commits?.resolveExecutionContext === 'function'
    ? input.commits.resolveExecutionContext.bind(input.commits) : undefined;
  if (input.commits) {
    const configured = input.commits;
    if (!channel || !Array.isArray(configured.ports) || !configured.ports.length || configured.ports.length > 64)
      throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
    const fence = configured.fence, fenceInTransaction = typeof configured.fenceInTransaction === 'function'
      ? configured.fenceInTransaction.bind(configured) : undefined;
    const ready = !!resolveExecutionContext && !!fenceInTransaction && typeof fence?.assertDispatchAllowed === 'function'
      && typeof fence.assertEvidenceFreshForCommit === 'function';
    const selected = new Map<string, { capability: RuntimeCapabilityRef; descriptor: typeof declared[number]; readInputIn?: TaskApprovedCommitPort['readInputIn'];
      coreReceipts?: CoreOriginalCommitReceiptPort<Prisma.InputJsonValue> }>();
    for (const port of configured.ports) {
      if (!port?.capability) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      const matches = declared.filter(item => item.id === port.capability.id
        && item.version === port.capability.version);
      const descriptor = matches[0], receipts = port.coreReceipts;
      if (matches.length !== 1 || descriptor.effectLevel !== 'commit' || !descriptor.reconcileRead)
        throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      const capability = Object.freeze({ id: descriptor.id, version: descriptor.version });
      const key = JSON.stringify([descriptor.tool.code, descriptor.tool.version]);
      if (selected.has(key)) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
      // Keep an unavailable selection so this exact tool cannot fall through;
      // unrelated tools and original artifact reads remain usable.
      selected.set(key, { descriptor, capability });
      if (resolveExecutionContext && typeof port.readReferenceIn === 'function' && typeof receipts?.readOriginalReceiptIn === 'function'
        && typeof receipts.resolveReconcileRead === 'function' && typeof receipts.readOriginalReceipt === 'function'
        && typeof receipts.assertNotCommittedInTransaction === 'function') {
        const reader = receipts.resolveReconcileRead(capability);
        if (reader?.id === descriptor.reconcileRead.id && reader.version === descriptor.reconcileRead.version)
          originalCommitReads.set(capabilityKey(capability), {
            readReferenceIn: port.readReferenceIn.bind(port), resolveExecutionContext, assertPrincipalRelationship, fence, coreReceipts: {
              resolveReconcileRead: receipts.resolveReconcileRead.bind(receipts),
              readOriginalReceipt: receipts.readOriginalReceipt.bind(receipts),
              readOriginalReceiptIn: receipts.readOriginalReceiptIn.bind(receipts),
              assertNotCommittedInTransaction: receipts.assertNotCommittedInTransaction.bind(receipts) } });
      }
      const originalRead = originalCommitReads.get(capabilityKey(capability));
      if (!ready || !originalRead || typeof port.readInputIn !== 'function') continue;
      selected.set(key, { descriptor, capability, readInputIn: port.readInputIn.bind(port), coreReceipts: originalRead.coreReceipts });
    }
    commits = {
      forTool(code, version) {
        const port = selected.get(JSON.stringify([code, version]));
        if (port && (!port.readInputIn || !port.coreReceipts)) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
        return port?.capability;
      },
      async executeIn(transaction, step, guiFence, signal, execute) {
        const port = [...selected.values()].find(item => item.capability.id === step.capability.id
          && item.capability.version === step.capability.version);
        if (!port?.readInputIn || !port.coreReceipts || !resolveExecutionContext || !fenceInTransaction || signal.aborted)
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const automatic = step.delegation?.approval === 'delegated_low_risk';
        if (step.approvalRequired !== !automatic || automatic && !lowRisk.has(capabilityKey(step.capability))
          || step.delegation && (!delegation || !delegatedReceipts || !assertPrincipalRelationship))
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const source = structuredClone(await port.readInputIn(transaction, structuredClone(step)));
        if (!source || typeof source.expectedRevision !== 'string'
          || (automatic ? source.approvalProof !== undefined : !source.approvalProof))
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        const dispatcher = createApprovedCommitDispatcher({ channel, fence, fenceInTransaction,
          originalOperations: createPrismaOriginalCommitOperationSource({ db, resolveExecutionContext, assertPrincipalRelationship,
            coreReceipts: port.coreReceipts, currentRun: { lease: step.lease, plans, transactions,
              ...(collaborationActions && { collaboration: { actions: collaborationActions, descriptor: port.descriptor,
                preset: configuredChannel!.preset } }) }, clock: wall }) });
        const report = await dispatcher.dispatchSteps({ tenantId: step.tenantId, taskId: step.taskId, runId: step.runId,
          transaction, lease: step.lease, expectedFencingToken: guiFence, signal,
          steps: [{ ...source, stepId: step.stepId, actionId: step.actionId, capability: step.capability,
            stepRevision: step.stepRevision, planRevision: step.planRevision, planVersion: step.planVersion }],
          async executor(native, _step, basis) {
            if (native !== transaction) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
            const result = await execute(basis);
            if (result.kind !== 'succeeded') throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
            return result.payload;
          } });
        if (report.outcome !== 'all_committed' || report.steps.length !== 1 || report.steps[0].status !== 'committed'
          || report.committedReceipts.length !== 1) {
          if (report.unknownKeysRequiringReconcile.length) throw new AiTaskExecutionBudgetError('AI_RESULT_UNKNOWN');
          const rejected = report.steps[0];
          throw new AiTaskExecutionBudgetError(rejected?.status === 'rejected' && rejected.code === 'AI_REVISION_CONFLICT'
            ? 'AI_REVISION_CONFLICT' : 'AI_ACCESS_DENIED');
        }
        return { kind: 'succeeded', payload: report.committedReceipts[0].output };
      }
    };
  }
  if (input.nativeEffectReads && input.invocations) throw new AiTaskExecutionBudgetError('AI_RESOURCE_UNAVAILABLE');
  let originalResults: TaskOriginalResultReader | undefined;
  let readCollaborationReceiptOn: ((tx: Prisma.TransactionClient, taskId: string,
    value: Parameters<AiCollaborationActionAuthority['receiptReferenceOn']>[2], signal: AbortSignal) =>
    Promise<{ state: 'committed'; output: Prisma.InputJsonValue } | { state: 'ambiguous' }>) | undefined;
  if (configuredChannel) {
    const registeredCapabilities = structuredClone(configuredChannel.registeredCapabilities),
      preset = structuredClone(configuredChannel.preset);
    // Bind both observations in executeReconcileRead to the principal that
    // opens the Core locator or projects the draft. No new-work policy here.
    const readAuthority = (value: RuntimePrincipalSnapshot) => requestFingerprint({
      tenantId: value.tenantId, userId: value.userId, workspaceId: value.workspaceId ?? null,
      executionIdentity: value.executionIdentity ?? null, businessScope: value.businessScope ?? null,
      roleIds: [...new Set(value.roleIds)].sort(), effectivePermissions: [...new Set(value.effectivePermissions)].sort() });
    const openReader = async (native: Prisma.TransactionClient,
      binding: Pick<TaskOriginalResultBinding, 'tenantId' | 'workspaceId'>, signal: AbortSignal) => {
      const principal = structuredClone(await readers.readCurrentPrincipal(native));
      if (!principal || principal.tenantId !== binding.tenantId || (principal.workspaceId ?? null) !== binding.workspaceId || signal.aborted)
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const authority = readAuthority(principal);
      const reader = createCapabilityExecutionCoordinator({ registeredCapabilities, preset, ...readers,
        async readCurrentPrincipal() {
          const current = structuredClone(await readers.readCurrentPrincipal(native));
          if (!current || readAuthority(current) !== authority) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
          return current;
        } });
      return { principal, reader };
    };
    const receiptDispatcher = (reader: Awaited<ReturnType<typeof openReader>>['reader'],
      source: NonNullable<ReturnType<typeof originalCommitReads.get>>, member = false) =>
      createApprovedCommitDispatcher({ channel: reader, fence: source.fence,
        originalOperations: createPrismaOriginalCommitOperationSource({ db, readTransactions: transactions,
          resolveExecutionContext: source.resolveExecutionContext, assertPrincipalRelationship: source.assertPrincipalRelationship,
          delegatedReceipts: member ? delegatedReceipts : undefined, coreReceipts: source.coreReceipts, clock: wall }) });
    if (collaborationActions) readCollaborationReceiptOn = async (tx, taskId, value, signal) => {
      const locator = structuredClone(value);
      const ref = await collaborationActions.receiptReferenceOn(tx, taskId, locator);
      const source = originalCommitReads.get(capabilityKey(ref.capability));
      if (!source || signal.aborted) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      return withRequiredHeldAiTaskTransaction(transactions, tx, { kind: 'task_control', taskId: ref.taskId }, async () => {
        const { reader } = await openReader(tx, { tenantId: ref.tenantId, workspaceId: null }, signal);
        const result = await receiptDispatcher(reader, source).getKeyState(ref, signal, tx);
        const current = await collaborationActions.receiptReferenceOn(tx, taskId, locator);
        if (signal.aborted || requestFingerprint(current) !== requestFingerprint(ref))
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        if (result.status !== 'committed') return { state: 'ambiguous' };
        // 请求岗位的末次复核可能等待。交付正文前再核同一成员及原收据能力的读权。
        const { readableCapabilities } = await reader.readReconcileReadAuthority([ref.capability], signal, tx);
        if (!readableCapabilities.length) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        return { state: 'committed', output: result.output };
      });
    };
    const readCommitIn = async (native: Prisma.TransactionClient, binding: TaskOriginalResultBinding,
      signal: AbortSignal, member?: ReturnType<typeof aiTaskAccessFromContext>) => {
      const source = originalCommitReads.get(capabilityKey(binding.capability));
      if (!source) return null;
      const { principal, reader } = await openReader(native, binding, signal);
      if (member && (principal.userId !== member.actorId || principal.executionIdentity?.actor.kind !== 'user'
        || principal.executionIdentity.actor.userId !== member.actorId
        || principal.executionIdentity.audience !== member.audience.toLowerCase()))
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const reference = structuredClone(await source.readReferenceIn(native, structuredClone(binding)));
      if (!reference || reference.tenantId !== binding.tenantId || reference.taskId !== binding.taskId
        || reference.runId !== binding.runId || reference.stepId !== binding.stepId || reference.actionId !== binding.actionId
        || reference.capability?.id !== binding.capability.id || reference.capability.version !== binding.capability.version
        || typeof reference.idempotencyKey !== 'string' || !reference.idempotencyKey.trim() || reference.idempotencyKey.length > 191
        || typeof reference.payloadHash !== 'string' || !/^[a-f0-9]{64}$/u.test(reference.payloadHash))
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      // getKeyState runs executeReconcileRead. Only the independent member
      // path can look up a delegated Task after the automation identity expires.
      const dispatcher = receiptDispatcher(reader, source, !!member);
      const result = await dispatcher.getKeyState(reference, signal, native);
      return result.status === 'committed' ? { state: 'committed' as const, output: result.output }
        : { state: 'ambiguous' as const, reason: 'original_result_not_verified' };
    };
    originalResults = { async readDelegatedReceiptIn(native, ref, signal) {
      if (!delegatedReceipts || !resolveExecutionContext || !readPrincipal) return { state: 'unavailable' };
      const { taskId } = ref;
      return withRequiredHeldAiTaskTransaction(transactions, native, { kind: 'task_control', taskId }, async () => {
        const readMember = async () => aiTaskAccessFromContext(
          await resolveExecutionContext(taskId, 'read_step_terminal', native), taskId, wall());
        const member = await readMember();
        const binding = await delegatedReceiptBindingIn(native, ref, member);
        const receipt = await readCommitIn(native, binding, signal, member);
        if (signal.aborted || (await readMember()).bindingKey !== member.bindingKey)
          throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
        if (!receipt) return { state: 'unavailable' as const };
        return receipt.state === 'committed' ? receipt : { state: 'unknown' as const };
      });
    }, async readIn(native, { binding, measurement, measuredPayload }, userId, signal) {
      if (binding.effectLevel === 'commit') return readCommitIn(native, binding, signal);
      const { principal, reader } = await openReader(native, binding, signal);
      if (principal.userId !== userId) throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const readReceipt = draftReads.get(capabilityKey(binding.capability));
      // A complete public draft receipt retains its original Core key/base.
      // An incomplete marker contains neither; never call the input writer
      // to replace that missing historical fact.
      if (!readReceipt || measurement.kind !== 'succeeded' || !measuredPayload || typeof measuredPayload !== 'object'
        || Array.isArray(measuredPayload)) return null;
      const saved = measuredPayload as Partial<DraftReceipt>;
      if (typeof saved.idempotencyKey !== 'string' || !saved.idempotencyKey.trim() || saved.idempotencyKey.length > 191
        || typeof saved.payloadHash !== 'string' || !/^[a-f0-9]{64}$/u.test(saved.payloadHash)
        || !Number.isSafeInteger(saved.expectedRevision) || saved.expectedRevision! < 0
        || typeof saved.draftId !== 'string' || !saved.draftId.trim() || saved.draftId.length > 191
        || !Number.isSafeInteger(saved.revision) || saved.revision! <= saved.expectedRevision!)
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      const basis = { idempotencyKey: saved.idempotencyKey, expectedRevision: saved.expectedRevision!, payloadHash: saved.payloadHash };
      const result = await reader.executeReconcileRead({ commitCapability: binding.capability, idempotencyKey: basis.idempotencyKey, signal },
        () => readReceipt(native, { ...binding, userId }, basis, structuredClone(principal)));
      if (result.output.state !== 'committed') return result.output;
      const receipt = structuredClone(result.output.output);
      if (!receipt || receipt.draftId !== saved.draftId || receipt.revision !== saved.revision
        || receipt.idempotencyKey !== basis.idempotencyKey || receipt.expectedRevision !== basis.expectedRevision
        || receipt.payloadHash !== basis.payloadHash)
        return { state: 'ambiguous', reason: 'original_draft_receipt_mismatch' };
      // DraftReceipt declares only these five fields. Never release an
      // adapter's additional body merely because its original key matches.
      return { state: 'committed', output: { idempotencyKey: receipt.idempotencyKey,
        expectedRevision: receipt.expectedRevision, payloadHash: receipt.payloadHash,
        draftId: receipt.draftId, revision: receipt.revision } };
    } };
  }
  const nativeObservation = input.nativeEffectReads ? originalTaskMeasuredEffectObservation({
    db, tasks, evidence, transactions, actions: input.actions, execution: input.execution, ...input.nativeEffectReads }) : undefined;
  const effects = new TaskMeasuredEffects(db, tasks, evidence, input.tools, input.execution, input.inputs, wall, () => false, true,
    nativeObservation, input.effectDiagnostic, channel,
    async (taskId, tenantId, tx) => {
      // Platform-only tasks have no tenant GUI fence. Tenant writes read the
      // original store, in the same Native as their Core receipt when supplied.
      if (!tenantId) return 0;
      const fence = await createPrismaGuiFenceStore({ db: tx ?? db, clock: wall }).get(tenantId, taskId);
      if (fence && fence.controlState !== 'active')
        throw new AiTaskExecutionBudgetError('AI_ACCESS_DENIED');
      return fence?.fencingToken ?? 1;
    }, commits, originalResults);
  return Object.freeze({ plans, resources, effects, ...(readCollaborationReceiptOn && { readCollaborationReceiptOn }), tasks: {
    readMetadata: tasks.readMetadata.bind(tasks), claimRun: tasks.claimRun.bind(tasks), claimRecoveryRun: tasks.claimRecoveryRun.bind(tasks),
    assertRecoveryRun: tasks.assertRecoveryRun.bind(tasks), releaseRun: tasks.releaseRun.bind(tasks)
  } });
}
