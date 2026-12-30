/** Cross-Core two-tier candidate discovery, human confirmation promotion, and
 * active CollaborationMapping commit gate (AGW-04.3 / §12.5).
 * Never synthesizes ACL permissions, never leaks unauthorized target counts,
 * and fail-closes commit actions whenever only an unverified candidate exists. */
import { z } from 'zod';
import { CollaborationIdSchema, CollaborationReferenceSchema, SaveCollaborationMappingSchema,
  type CollaborationRegistry } from '@rental-os/core-contracts/collaboration';
import type { CollaborationObjects } from '@rental-os/platform-server/collaboration';
import {
  AI_CANDIDATE_LINK_LIMITS,
  AI_CANDIDATE_LINK_VERSION,
  isValidCrossCoreObjectRefDraft,
  validateAiCandidateLinkDraft,
  type AiCandidateLinkConfirmationResultDraft,
  type AiCandidateLinkDraft,
  type AiCandidateLinkListResultDraft,
  type AiCrossCoreCommitMappingGateDraft,
  type AiCrossCoreObjectRefDraft
} from '@rental-os/platform-contracts/ai-candidate-link';

const coreIdSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/u);
const idSchema = z.string().min(1).max(191).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const definitionIdSchema = z.string().min(1).max(128).regex(/^[a-z][a-z0-9._-]*$/u);
const positiveRevisionSchema = z.number().int().min(1).max(2_000_000_000);
const actorSchema = z.object({ tenantId: idSchema, subjectId: idSchema, audience: z.enum(['operator', 'staff']) });
const reasonSchema = z.string().trim().min(1).max(AI_CANDIDATE_LINK_LIMITS.maxReasonLength);

const objectRefSchema = z.object({
  coreId: coreIdSchema,
  tenantId: idSchema,
  container: z.object({ type: idSchema, id: idSchema }).strict().optional(),
  objectType: idSchema,
  objectId: idSchema,
  revision: idSchema.optional()
}).strict();

const objectRefWithRevisionSchema = objectRefSchema.extend({ revision: idSchema }).strict();

/** 由已登记能力声明，原动作权威从所选检查点读回。候选和模型输入均不能提供执行依据。 */
export const CROSS_CORE_MAPPING_CHECKPOINT = 'collaboration.mapping' as const;
const selectedMapping = z.object({
  definitionId: definitionIdSchema, definitionVersion: positiveRevisionSchema,
  mappingId: CollaborationIdSchema, mappingRevision: positiveRevisionSchema,
  sourceRef: CollaborationReferenceSchema, targetRef: CollaborationReferenceSchema,
}).strict();
export type CrossCoreActionEvidence<Tx> = Readonly<{
  registry: CollaborationRegistry;
  objects: Pick<CollaborationObjects<Tx>, 'withPair'>;
  evidenceRef: string;
  mapping: z.infer<typeof selectedMapping>;
}>;

/** Capture the original checkpoint before waiting on the principal or either
 * Core. This only identifies the pair; the channel still owns dispatch. */
export function selectCrossCoreMapping<Tx>(evidence: CrossCoreActionEvidence<Tx>, evidenceRef: string,
  tenantId: string, targetCoreId: string) {
  const parsed = selectedMapping.safeParse(evidence?.mapping);
  if (!parsed.success || !evidenceRef || evidence.evidenceRef !== evidenceRef
    || typeof evidence.registry?.resolve !== 'function' || typeof evidence.objects?.withPair !== 'function') return null;
  const { sourceRef, targetRef, definitionId, definitionVersion } = parsed.data;
  const definition = structuredClone(evidence.registry.resolve(definitionId, definitionVersion));
  if (!definition || definition.id !== definitionId || definition.version !== definitionVersion
    || sourceRef.coreId === targetRef.coreId || targetRef.coreId !== targetCoreId
    || sourceRef.tenantId !== tenantId || targetRef.tenantId !== tenantId
    || definition.source.coreId !== sourceRef.coreId || definition.target.coreId !== targetRef.coreId
    || definition.source.objectType !== sourceRef.objectType || definition.target.objectType !== targetRef.objectType
    || definition.source.containerType !== sourceRef.container?.type || definition.target.containerType !== targetRef.container?.type) return null;
  return { definition, selection: parsed.data, withPair: evidence.objects.withPair.bind(evidence.objects) };
}

const confirmationRequestSchema = z.object({
  contractVersion: z.literal(AI_CANDIDATE_LINK_VERSION),
  operationId: idSchema,
  expectedRevision: z.number(),
  existingMappingId: idSchema.optional(),
  candidateId: idSchema,
  definitionId: definitionIdSchema,
  definitionVersion: positiveRevisionSchema,
  sourceRef: objectRefWithRevisionSchema,
  targetRef: objectRefWithRevisionSchema,
  reason: reasonSchema
}).strict();

export interface CrossCoreLiveActor {
  tenantId: string;
  subjectId: string;
  audience: 'operator' | 'staff';
}

export interface CrossCoreObjectAccessDecision {
  allowed: boolean;
  /** Current authoritative revision returned by the owning Core, when allowed. */
  currentRevision?: string;
}

export interface CrossCoreObjectAccessPort {
  verifyObjectAccess(input: {
    actor: Readonly<CrossCoreLiveActor>;
    reference: Readonly<AiCrossCoreObjectRefDraft>;
    intent: 'read' | 'link' | 'execute';
    fields?: readonly string[];
  }): Promise<CrossCoreObjectAccessDecision>;
}

export interface CrossCoreCandidateDiscoveryPort {
  findCandidates(input: {
    actor: Readonly<CrossCoreLiveActor>;
    taskId: string;
    sourceRef: Readonly<AiCrossCoreObjectRefDraft>;
    definitionId: string;
    definitionVersion: number;
    cursor?: string;
    limit: number;
  }): Promise<{
    candidates: readonly AiCandidateLinkDraft[];
    hasMore: boolean;
    nextCursor: string | null;
  }>;
}

export interface FormalCollaborationMappingRecord {
  id: string;
  tenantId: string;
  definitionId: string;
  definitionVersion: number;
  revision: number;
  source: AiCrossCoreObjectRefDraft & { revision: string };
  target: AiCrossCoreObjectRefDraft & { revision: string };
  active: boolean;
}

export interface FormalCollaborationMappingPort {
  findMapping(input: {
    tenantId: string;
    definitionId: string;
    definitionVersion: number;
    sourceRef: Readonly<AiCrossCoreObjectRefDraft>;
    targetRef: Readonly<AiCrossCoreObjectRefDraft>;
    mappingId?: string;
  }): Promise<FormalCollaborationMappingRecord | null>;
  saveMapping(input: {
    actor: Readonly<CrossCoreLiveActor>;
    /** Recheck the evidence under the original mapping write lock. */
    candidateId: string;
    operationId: string;
    id?: string;
    expectedRevision: number;
    definitionId: string;
    definitionVersion: number;
    source: AiCrossCoreObjectRefDraft & { revision: string };
    target: AiCrossCoreObjectRefDraft & { revision: string };
    active: true;
    reason: string;
  }): Promise<
    | { status: 'saved'; mapping: FormalCollaborationMappingRecord; replayed: boolean }
    | { status: 'unknown' }
    | { status: 'conflict'; kind: 'revision_conflict' | 'idempotency_conflict' }
  >;
}

export interface CrossCoreCandidateLinkPorts {
  discovery: CrossCoreCandidateDiscoveryPort;
  accessByCore: Readonly<Record<string, CrossCoreObjectAccessPort>>;
  mappings: FormalCollaborationMappingPort;
}

function sameObjectIdentity(a: Readonly<AiCrossCoreObjectRefDraft>, b: Readonly<AiCrossCoreObjectRefDraft>): boolean {
  return a.coreId === b.coreId
    && a.tenantId === b.tenantId
    && a.objectType === b.objectType
    && a.objectId === b.objectId
    && (a.container?.type ?? null) === (b.container?.type ?? null)
    && (a.container?.id ?? null) === (b.container?.id ?? null);
}

function matchesVersion(reference: Readonly<AiCrossCoreObjectRefDraft>, current: Readonly<AiCrossCoreObjectRefDraft>) {
  return sameObjectIdentity(reference, current) && (reference.revision === undefined || reference.revision === current.revision);
}

/** The ID and both observed versions belong to the checkpoint, not to the
 * latest row returned by the store. A replacement for the same pair differs. */
export function matchesCrossCoreMapping(query: Parameters<FormalCollaborationMappingPort['findMapping']>[0]
  & { mappingRevision?: number }, row: FormalCollaborationMappingRecord) {
  return row.tenantId === query.tenantId && row.definitionId === query.definitionId
    && row.definitionVersion === query.definitionVersion
    && idSchema.safeParse(row.id).success && positiveRevisionSchema.safeParse(row.revision).success
    && (query.mappingId === undefined || query.mappingId === row.id)
    && (query.mappingRevision === undefined || query.mappingRevision === row.revision)
    && isValidCrossCoreObjectRefDraft(row.source, true) && isValidCrossCoreObjectRefDraft(row.target, true)
    && matchesVersion(query.sourceRef, row.source) && matchesVersion(query.targetRef, row.target);
}

// Keep owner callbacks separate from the selected objects and the snapshot
// checked by the other side. Only an explicit, current decision is usable.
async function checkAccess(port: CrossCoreObjectAccessPort, input: Parameters<CrossCoreObjectAccessPort['verifyObjectAccess']>[0]) {
  const result = await port.verifyObjectAccess(structuredClone(input));
  return { allowed: result?.allowed === true, currentRevision: idSchema.safeParse(result?.currentRevision).data };
}

/** Coordinates exploratory read-only CandidateLinks, human-confirmed promotion
 * to formal CollaborationMappings, and hard commit-time mapping gates. */
export function createCrossCoreCandidateLinkCoordinator(ports: CrossCoreCandidateLinkPorts) {
  if (!ports || typeof ports.discovery?.findCandidates !== 'function'
    || !ports.accessByCore || typeof ports.mappings?.findMapping !== 'function'
    || typeof ports.mappings?.saveMapping !== 'function') {
    throw new TypeError('Missing required cross-Core candidate link ports');
  }

  const resolveAccessPort = (coreId: string): CrossCoreObjectAccessPort | null => {
    if (!Object.prototype.hasOwnProperty.call(ports.accessByCore, coreId)) return null;
    const port = ports.accessByCore[coreId];
    return typeof port?.verifyObjectAccess === 'function' ? port : null;
  };

  /** Analysis-only read path. Re-checks live ACLs on both source and target Cores
   * per candidate; unauthorized items are silently dropped without leaking counts. */
  async function discoverCandidates(input: {
    actor: Readonly<CrossCoreLiveActor>;
    taskId: string;
    sourceRef: Readonly<AiCrossCoreObjectRefDraft>;
    definitionId: string;
    definitionVersion: number;
    cursor?: string;
    limit?: number;
  }): Promise<AiCandidateLinkListResultDraft> {
    const actor = actorSchema.safeParse(input.actor);
    const parsedSource = objectRefSchema.safeParse(input.sourceRef);
    const limit = Math.min(input.limit ?? 20, AI_CANDIDATE_LINK_LIMITS.maxCandidatesPerPage);
    if (!actor.success || !parsedSource.success || parsedSource.data.tenantId !== actor.data.tenantId
      || !idSchema.optional().safeParse(input.cursor).success
      || !Number.isSafeInteger(input.limit ?? 20) || limit < 1
      || !idSchema.safeParse(input.taskId).success
      || !definitionIdSchema.safeParse(input.definitionId).success
      || !positiveRevisionSchema.safeParse(input.definitionVersion).success) {
      throw new Error('AI_INVALID_CANDIDATE_DISCOVERY_REQUEST');
    }

    const sourcePort = resolveAccessPort(parsedSource.data.coreId);
    if (!sourcePort) throw new Error('AI_CROSS_CORE_AUTHORITY_UNAVAILABLE');
    const { taskId, definitionId, definitionVersion, cursor } = input;
    const sourceAccess = await checkAccess(sourcePort, {
      actor: actor.data,
      reference: parsedSource.data,
      intent: 'read'
    });
    if (!sourceAccess.allowed) throw new Error('AI_SOURCE_OBJECT_ACCESS_DENIED');
    if (!sourceAccess.currentRevision || (parsedSource.data.revision && parsedSource.data.revision !== sourceAccess.currentRevision)) {
      throw new Error('AI_SOURCE_OBJECT_REVISION_CONFLICT');
    }

    const rawPage = await ports.discovery.findCandidates(structuredClone({
      actor: actor.data, taskId, sourceRef: parsedSource.data, definitionId, definitionVersion, cursor, limit
    }));
    if (!Array.isArray(rawPage?.candidates) || typeof rawPage.hasMore !== 'boolean'
      || !idSchema.nullable().safeParse(rawPage.nextCursor).success) throw new Error('AI_CROSS_CORE_AUTHORITY_UNAVAILABLE');
    const { hasMore, nextCursor } = rawPage;
    const size = rawPage.candidates.length;
    const candidates = structuredClone(rawPage.candidates.slice(0, limit));

    const stillVisible = async (candidate: AiCandidateLinkDraft) => {
      const targetPort = resolveAccessPort(candidate.targetRef.coreId);
      if (!targetPort) return false;

      const sourceFields = candidate.evidenceFields.filter(f => f.side === 'source' || f.side === 'both').map(f => f.fieldName);
      const targetFields = candidate.evidenceFields.filter(f => f.side === 'target' || f.side === 'both').map(f => f.fieldName);
      const [recheckedSource, targetAccess] = await Promise.all([
        checkAccess(sourcePort, { actor: actor.data, reference: candidate.sourceRef, intent: 'read', fields: sourceFields }),
        checkAccess(targetPort, { actor: actor.data, reference: candidate.targetRef, intent: 'read', fields: targetFields })
      ]);
      return recheckedSource.allowed && targetAccess.allowed
        && candidate.sourceRef.revision === recheckedSource.currentRevision
        && candidate.targetRef.revision === targetAccess.currentRevision;
    };

    const selected: AiCandidateLinkDraft[] = [];
    for (const candidate of candidates) {
      // A live ACL decision cannot supply a missing historical version.
      if (!validateAiCandidateLinkDraft(candidate) || candidate.tenantId !== actor.data.tenantId || candidate.taskId !== taskId
        || candidate.definitionId !== definitionId || candidate.definitionVersion !== definitionVersion
        || !candidate.sourceRef.revision || !candidate.targetRef.revision
        || candidate.sourceRef.revision !== sourceAccess.currentRevision || !matchesVersion(parsedSource.data, candidate.sourceRef)) continue;
      if (await stillVisible(candidate)) selected.push(candidate);
    }

    // A later row may have waited on another Core while an earlier grant expired.
    const visible: AiCandidateLinkDraft[] = [];
    for (const candidate of selected) if (await stillVisible(candidate)) visible.push(candidate);
    const partial = hasMore || nextCursor !== null || size !== visible.length;
    return {
      contractVersion: AI_CANDIDATE_LINK_VERSION,
      coverage: partial ? 'partial' : 'complete',
      nextCursor,
      candidates: visible
    };
  }

  /** Promotes a candidate link into a formal CollaborationMapping ONLY on explicit
   * human confirmation with operationId + expectedRevision and live dual-Core ACL checks. */
  async function confirmCandidateToMapping(input: {
    actor: Readonly<CrossCoreLiveActor>;
    request: unknown;
  }): Promise<AiCandidateLinkConfirmationResultDraft> {
    const parsed = confirmationRequestSchema.safeParse(input.request);
    if (!parsed.success) {
      const opId = idSchema.safeParse((input.request as { operationId?: unknown })?.operationId).data ?? 'invalid';
      return { status: 'rejected', operationId: opId, reason: 'invalid_request' };
    }
    const req = parsed.data;
    const actor = actorSchema.safeParse(input.actor);
    // The formal flow permits candidates only when creating a new mapping.
    // An invalid update is a pre-write refusal, not a lost response.
    const command = { candidateId: req.candidateId, operationId: req.operationId, id: req.existingMappingId,
      expectedRevision: req.expectedRevision, definitionId: req.definitionId, definitionVersion: req.definitionVersion,
      source: req.sourceRef, target: req.targetRef, active: true as const, reason: req.reason };
    if (!actor.success || !SaveCollaborationMappingSchema.safeParse(command).success)
      return { status: 'rejected', operationId: req.operationId, reason: 'invalid_request' };
    if (req.sourceRef.tenantId !== actor.data.tenantId || req.targetRef.tenantId !== actor.data.tenantId) {
      return { status: 'rejected', operationId: req.operationId, reason: 'tenant_mismatch' };
    }
    if (req.sourceRef.coreId === req.targetRef.coreId) {
      return { status: 'rejected', operationId: req.operationId, reason: 'same_core_unsupported' };
    }

    const sourcePort = resolveAccessPort(req.sourceRef.coreId);
    const targetPort = resolveAccessPort(req.targetRef.coreId);
    if (!sourcePort || !targetPort) {
      return { status: 'rejected', operationId: req.operationId, reason: 'authority_unavailable' };
    }

    const [sourceAccess, targetAccess] = await Promise.all([
      checkAccess(sourcePort, { actor: actor.data, reference: req.sourceRef, intent: 'link' }),
      checkAccess(targetPort, { actor: actor.data, reference: req.targetRef, intent: 'link' })
    ]);
    if (!sourceAccess.allowed) return { status: 'rejected', operationId: req.operationId, reason: 'source_access_denied' };
    if (!targetAccess.allowed) return { status: 'rejected', operationId: req.operationId, reason: 'target_access_denied' };
    if (sourceAccess.currentRevision !== req.sourceRef.revision || targetAccess.currentRevision !== req.targetRef.revision) {
      return { status: 'rejected', operationId: req.operationId, reason: 'revision_conflict' };
    }

    const unknown = { status: 'unknown', operationId: req.operationId, retryable: false, nextAction: 'reconcile' } as const;
    let saved: Awaited<ReturnType<FormalCollaborationMappingPort['saveMapping']>>;
    try {
      saved = await ports.mappings.saveMapping(structuredClone({ actor: actor.data, ...command }));
    } catch {
      // A failed response cannot distinguish a lost receipt from a rejected transaction.
      return unknown;
    }
    if (saved?.status === 'conflict') {
      if (saved.kind !== 'revision_conflict' && saved.kind !== 'idempotency_conflict') return unknown;
      return { status: 'rejected', operationId: req.operationId, reason: saved.kind };
    }
    if (saved?.status !== 'saved' || typeof saved.replayed !== 'boolean') return unknown;
    const { mapping } = saved;
    if (mapping?.active !== true || !idSchema.safeParse(mapping.id).success || mapping.tenantId !== actor.data.tenantId
      || mapping.definitionId !== req.definitionId || mapping.definitionVersion !== req.definitionVersion
      || mapping.revision !== req.expectedRevision + 1 || (req.existingMappingId && req.existingMappingId !== mapping.id)
      || !isValidCrossCoreObjectRefDraft(mapping.source, true) || !isValidCrossCoreObjectRefDraft(mapping.target, true)
      || !matchesVersion(req.sourceRef, mapping.source) || !matchesVersion(req.targetRef, mapping.target)) {
      return unknown;
    }
    return {
      status: 'confirmed',
      operationId: req.operationId,
      mappingId: saved.mapping.id,
      mappingRevision: saved.mapping.revision,
      active: true,
      replayed: saved.replayed
    };
  }

  /** Hard commit-path gate: refuses any cross-Core write unless an active,
   * exact-matching formal CollaborationMapping exists and both sides pass live ACL. */
  async function assertActiveCollaborationMappingForCommit(input: {
    actor: Readonly<CrossCoreLiveActor>;
    definitionId: string;
    definitionVersion: number;
    sourceRef: Readonly<AiCrossCoreObjectRefDraft>;
    targetRef: Readonly<AiCrossCoreObjectRefDraft>;
    mappingId?: string;
    /** When the original checkpoint selected a mapping, pin its revision too. */
    mappingRevision?: number;
    /** Explicit guard against callers accidentally passing an exploratory candidate link. */
    candidateStatus?: 'unverified_candidate';
  }): Promise<AiCrossCoreCommitMappingGateDraft> {
    if (input.candidateStatus === 'unverified_candidate') {
      return { allowed: false, reason: 'unverified_candidate_only' };
    }
    const actor = actorSchema.safeParse(input.actor);
    const parsedSource = objectRefWithRevisionSchema.safeParse(input.sourceRef);
    const parsedTarget = objectRefWithRevisionSchema.safeParse(input.targetRef);
    if (!actor.success || !parsedSource.success || !parsedTarget.success
      || !idSchema.optional().safeParse(input.mappingId).success
      || !positiveRevisionSchema.optional().safeParse(input.mappingRevision).success
      || (input.mappingRevision !== undefined && !input.mappingId)
      || !definitionIdSchema.safeParse(input.definitionId).success
      || !positiveRevisionSchema.safeParse(input.definitionVersion).success) {
      return { allowed: false, reason: 'invalid_request' };
    }
    if (parsedSource.data.tenantId !== actor.data.tenantId || parsedTarget.data.tenantId !== actor.data.tenantId) {
      return { allowed: false, reason: 'tenant_mismatch' };
    }
    if (parsedSource.data.coreId === parsedTarget.data.coreId) {
      return { allowed: false, reason: 'same_core_unsupported' };
    }

    const sourcePort = resolveAccessPort(parsedSource.data.coreId);
    const targetPort = resolveAccessPort(parsedTarget.data.coreId);
    if (!sourcePort || !targetPort) {
      return { allowed: false, reason: 'authority_unavailable' };
    }

    const { definitionId, definitionVersion, mappingId, mappingRevision } = input;
    const query = { tenantId: actor.data.tenantId, definitionId, definitionVersion, mappingId,
      sourceRef: parsedSource.data, targetRef: parsedTarget.data };
    const readMapping = async () => structuredClone(await ports.mappings.findMapping(structuredClone(query)));
    const matches = (row: FormalCollaborationMappingRecord) => matchesCrossCoreMapping({ ...query, mappingRevision }, row);
    const mapping = await readMapping();
    if (!mapping) {
      return { allowed: false, reason: 'mapping_missing' };
    }
    if (!matches(mapping)) {
      return { allowed: false, reason: 'mapping_reference_mismatch' };
    }
    if (mapping.active !== true) {
      return { allowed: false, reason: 'mapping_inactive' };
    }

    const [sourceAccess, targetAccess] = await Promise.all([
      checkAccess(sourcePort, { actor: actor.data, reference: mapping.source, intent: 'execute' }),
      checkAccess(targetPort, { actor: actor.data, reference: mapping.target, intent: 'execute' })
    ]);
    if (!sourceAccess.allowed) return { allowed: false, reason: 'source_access_denied' };
    if (!targetAccess.allowed) return { allowed: false, reason: 'target_access_denied' };
    if (sourceAccess.currentRevision !== mapping.source.revision || targetAccess.currentRevision !== mapping.target.revision) {
      return { allowed: false, reason: 'mapping_reference_mismatch' };
    }

    // Resolve again under the host's original transaction after both Core
    // callbacks. Another mapping for the same pair is not this checkpoint.
    const current = await readMapping();
    if (!current) return { allowed: false, reason: 'mapping_missing' };
    if (!matches(current) || current.id !== mapping.id || current.revision !== mapping.revision)
      return { allowed: false, reason: 'mapping_reference_mismatch' };
    if (current.active !== true) return { allowed: false, reason: 'mapping_inactive' };

    return {
      allowed: true,
      mappingId: mapping.id,
      mappingRevision: mapping.revision,
      definitionId: mapping.definitionId,
      definitionVersion: mapping.definitionVersion,
      sourceRef: structuredClone(mapping.source),
      targetRef: structuredClone(mapping.target)
    };
  }

  return Object.freeze({
    discoverCandidates,
    confirmCandidateToMapping,
    assertActiveCollaborationMappingForCommit
  });
}
