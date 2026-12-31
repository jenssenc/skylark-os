/** 将蓝图动作接到原事件、自动化和对象授权协议。没有第二个队列、授权源或业务账。 */
import { CoreDomainBlueprintSchema, type CoreDomainBlueprint } from "./blueprint";
import { canonical } from "./blueprint-business";
import { CoreManifestSchema, matchesCoreScope, type CoreManifest } from "./manifest";
import { CORE_EVENT_FORMAT, CoreEventValueSchema, parseRegisteredCoreEvent, registerCoreEvents,
  type CoreEventEnvelope } from "./events";
import type { CoreActionContext } from "./server-sdk";
import { CollaborationDefinitionSchema, CollaborationReferenceSchema, type CollaborationDefinition,
  type CollaborationObjectParticipant, type CollaborationObjectRequest } from "./collaboration";
import { coreObjectKey } from "./reference";

function sameSource(manifest: CoreManifest, value: CoreDomainBlueprint) {
  const core = CoreManifestSchema.parse(manifest), blueprint = CoreDomainBlueprintSchema.parse(value);
  if (core.id !== blueprint.coreId || core.version !== blueprint.version || canonical(core.scope) !== canonical(blueprint.scope))
    throw new Error("清单与领域蓝图的来源、版本或范围不一致");
  return { core, blueprint };
}

type Fact = Pick<CoreEventEnvelope, "id" | "occurredAt" | "rootEventId" | "causeEventId" | "depth" | "payload">
  & Pick<CoreEventEnvelope["object"], "objectId" | "revision" | "sequence">;

/** 只接受动作已经声明的事件。原宿主的 handoff 同事务确认事实与去重；失败必须向外传播。 */
export function defineCoreEvent(manifest: CoreManifest, value: CoreDomainBlueprint,
  ref: { actionId: string; type: string; version: number }) {
  const { core, blueprint } = sameSource(manifest, value);
  const action = blueprint.actions.find(a => a.actionId === ref.actionId);
  if (!core.entries.events || !action?.events.some(e => e.type === ref.type && e.version === ref.version))
    throw new Error("未登记本动作的事件入口或准确版本");
  const coreId = core.id, implementationVersion = core.version;
  const registry = registerCoreEvents([{ manifest: core, contribution: { coreId, implementationVersion, events: blueprint.events } }]);
  const event = registry.resolve(coreId, ref.type, ref.version)!;
  const { type, version, objectType } = event;
  return Object.freeze({
    definition: structuredClone(blueprint.events.find(e => e.type === type && e.version === version)!),
    append<Tx, Result>(ctx: CoreActionContext<Tx>, handoff: {
      append(tx: Tx, event: CoreEventEnvelope, receipt: string | null): Promise<Result>;
    }, fact: Fact, receipt: string | null = null) {
      const { transaction, tenantId, container } = ctx;
      if (!transaction || ctx.coreId !== coreId || !ctx.actorId || !action.audiences.includes(ctx.audience)
        || !matchesCoreScope(core.scope, container)
        || !action.scopeKinds.includes(container ? "container" : "tenant")) throw new Error("原事件事务或范围不符");
      const { id, occurredAt, rootEventId, causeEventId, depth, objectId, revision, sequence } = fact;
      return handoff.append(transaction, parseRegisteredCoreEvent(registry, {
        format: CORE_EVENT_FORMAT, id, coreId, coreVersion: implementationVersion, tenantId, type, version,
        occurredAt, rootEventId, causeEventId, depth, payload: fact.payload,
        object: { coreId, tenantId, ...(container && { container }), objectType, objectId, revision, sequence },
      }), receipt);
    }
  });
}

/** 摘要只读明确请求的有限字段。来源须在 withObject 内复核本人和对象、字段的当前权限。 */
export function defineCoreObjectSummaryReader<Tx>(declaration: CollaborationDefinition["source"],
  participant: CollaborationObjectParticipant<Tx>) {
  const source = CollaborationDefinitionSchema.shape.source.parse(declaration);
  if (source.coreId !== participant.coreId || source.objectType !== participant.objectType
    || source.implementationVersion !== participant.implementationVersion || new Set(source.fields).size !== source.fields.length)
    throw new Error("对象摘要的来源或版本不符");
  const withObject = participant.withObject.bind(participant);
  return (tx: Tx, request: Omit<CollaborationObjectRequest, "intent">) => {
    const { actor, purpose, fields } = structuredClone(request);
    const ref = CollaborationReferenceSchema.parse(request.reference);
    if (!tx || actor.audience !== "operator" || !actor.userId || actor.tenantId !== ref.tenantId
      || !["business", "original_receipt"].includes(purpose) || ref.coreId !== source.coreId || ref.objectType !== source.objectType
      || ref.container?.type !== source.containerType || !Array.isArray(fields) || new Set(fields).size !== fields.length
      || fields.some(field => !source.fields.includes(field))) throw new Error("对象摘要范围或字段不符");
    return withObject(tx, { actor, purpose, fields: [...fields], reference: structuredClone(ref), intent: "read" }, async observation => {
      const current = CollaborationReferenceSchema.parse(observation.reference);
      if (coreObjectKey(current) !== coreObjectKey(ref) || current.revision !== ref.revision
        || Object.keys(observation.fields).length !== fields.length || fields.some(key => !Object.hasOwn(observation.fields, key)))
        throw new Error("原对象版本或摘要投影已变更");
      const authorizedFacts = Object.fromEntries(fields.map(key => [key, CoreEventValueSchema.parse(observation.fields[key])]));
      return { ref: current, authorizedFacts };
    });
  };
}
