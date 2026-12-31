/** 原C06只读核验；缺正式范围/导入证据即不可用，不建索引或替换C06权限适配。 */
import { AI_EXECUTION_CONTEXT_SCHEMAS, validateAiLeafSchemaValue } from "@rental-os/platform-contracts/ai-gateway";
import { BindingEvidence, type KnowledgeBinding } from "./contracts";
import type { BindingContext } from "./ports";
import { publishedSourceIn, same } from "./source";

export async function bindingEvidenceIn(context: BindingContext, binding: KnowledgeBinding, clock: () => Date) {
  const k = context.knowledge;
  if (!k || k.context.scope.kind !== "tenant") return { status: "not_connected", reason: "knowledge_scope_not_connected", evidence: null } as const;
  if (!k.provenance) return { status: "not_connected", reason: "source_evidence_not_connected", evidence: null } as const;
  const missing = { status: "unavailable", reason: "current_source_unavailable", evidence: null } as const;
  if (!validateAiLeafSchemaValue(AI_EXECUTION_CONTEXT_SCHEMAS.AiExecutionContext, k.context, AI_EXECUTION_CONTEXT_SCHEMAS)
    || k.context.scope.tenantId !== context.access.tenantId || k.context.actor.kind !== "user"
    || k.context.actor.userId !== context.principal.subjectId || k.context.audience !== context.principal.audience) return missing;
  // 固定普通宿主会核对所有模块引用，动态导入也会把选装 SDK 带入普通包。
  const { persistence, ports, provenance } = k;
  if (!ports || !persistence || persistence.ports !== ports || typeof persistence.documents?.read !== "function"
    || typeof persistence.authorization?.authorize !== "function" || typeof persistence.isKnowledgeError !== "function")
    return { status: "not_connected", reason: "knowledge_scope_not_connected", evidence: null } as const;
  try {
    const before = structuredClone(k.context);
    const current = () => context.knowledge === k && k.ports === ports && k.persistence === persistence
      && persistence.ports === ports && k.provenance === provenance && same(before, k.context);
    const { source, content } = await publishedSourceIn(context, binding.source.contentId, clock);
    if (!current() || !same(source, binding.source)) return missing;
    const { document } = await persistence.documents.read(k.context, binding.document.documentId);
    const ref = { documentId: document.documentId, documentVersion: document.documentVersion, aclRevision: document.aclRevision };
    const now = clock().getTime();
    if (!same(document.scope, k.context.scope) || !same(ref, binding.document) || document.publication !== "published"
      || document.parsing !== "parsed" || document.indexing !== "indexed" || !Number.isFinite(Date.parse(document.validFrom))
      || Date.parse(document.validFrom) > now || document.validUntil && (!Number.isFinite(Date.parse(document.validUntil)) || Date.parse(document.validUntil) <= now)) return missing;
    const grant = await persistence.authorization.authorize(k.context, { action: "search", scope: k.context.scope, document, aclRevision: document.aclRevision });
    if (!grant || !same(grant.scope, k.context.scope) || grant.actor.actorKind !== "user" || grant.actor.actorId !== context.principal.subjectId
      || grant.audience !== context.principal.audience || !grant.accessKey) return missing;
    if (!current()) return missing;
    const proof = await provenance.readIn(context, source, ref);
    if (!proof?.revision || !current()) return missing;
    const after = await persistence.documents.read(k.context, document.documentId);
    const latestGrant = await persistence.authorization.authorize(k.context, { action: "search", scope: k.context.scope, document: after.document, aclRevision: document.aclRevision });
    if (!current() || !same(document, after.document) || !same(grant, latestGrant)) return missing;
    const latestProof = await provenance.readIn(context, source, ref);
    if (!current() || !same(proof, latestProof)) return missing;
    const validFrom = new Date(Math.max(Date.parse(content.publishAt), Date.parse(document.validFrom))).toISOString();
    const ends = [content.expiresAt, document.validUntil].filter((v): v is string => Boolean(v));
    const validUntil = ends.length ? new Date(Math.min(...ends.map(Date.parse))).toISOString() : null;
    return { status: "ready", reason: "ready", evidence: BindingEvidence.parse({ source, document: ref, sourceEvidenceRevision: proof.revision, validFrom, validUntil }) } as const;
  } catch (error) {
    if (persistence.isKnowledgeError(error) || error instanceof Error && "code" in error && ["denied", "not_found"].includes(String(error.code))) return missing;
    throw error;
  }
}
