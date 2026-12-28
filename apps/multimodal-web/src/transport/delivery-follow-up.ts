/** 原签收差异、应急保全及处置方案的双向入口。只读同源关联并复权，不裁定责任或办理签收。 */
import { z } from "zod";
import { withDeliverySource, type DeliverySource } from "./delivery-source";
import { cargoUnit } from "./delivery-review";
import { incidentClaimProgress } from "./claim-history";
import { affectedLabel, affectedPositions, groupAffected } from "./claim-quantity";
import { ClientError, type ClientItem } from "@rental-os/platform-client-contracts";
import { type createExceptionsClientPort, EXCEPTIONS_CLIENT_ROUTES } from "@rental-os/multimodal-core/client-exceptions";

type ExceptionsFactory = typeof createExceptionsClientPort;
const routeId: typeof EXCEPTIONS_CLIENT_ROUTES.record = "transport-exception";
const coverageRoute: typeof EXCEPTIONS_CLIENT_ROUTES.insuranceCoverage = "transport-insurance-coverage";
const Id = z.string().uuid(), Revision = z.number().int().positive(), Kind = z.enum(["delivery", "incident", "disposition", "emergency"]);
const base = { id: Id, tenantId: z.string(), enterpriseId: Id, operatorEnterpriseId: Id, orderId: Id,
  customerUserId: z.string(), projectId: Id.optional(), revision: Revision };
const ids = (maximum: number) => z.array(Id).max(maximum).refine(values => new Set(values).size === values.length);
const insuranceProgress = z.array(z.object({ id: Id, canSupplement: z.boolean(),
  replies: z.array(z.object({ revision: Revision })) }));
const pickupSource = z.object({ orderId: Id, projectId: Id.nullable(), lines: z.array(z.object({
  positionId: Id, quantity: z.string(), unit: z.string(), deliveryId: Id.optional(), deliveryRevision: Revision.optional(), deliveryMovementId: Id.optional(),
  uncollectedOrigin: z.object({ incidentId: Id, closedDeliveryId: Id, closedDeliveryRevision: Revision, waybillId: Id }).optional()
})) });
// 完整业务对象仍由原客户端解码；这里只保留建立和复核导航所需的原引用。
const Location = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("delivery"), value: z.object({ ...base, waybillId: Id, incidentIds: ids(300), state: z.string(),
    nonCollectionIncidentId: Id.optional(), deliveredPositionIds: ids(100), movementId: Id.nullable() }) }),
  z.object({ kind: z.literal("incident"), value: z.object({ ...base, deliveryId: Id.nullable(), waybillId: Id.nullable(),
    occurredAt: z.string().datetime(), resolutionIds: ids(1000), affected: affectedPositions, insuranceProgress: insuranceProgress.optional() }) }),
  z.object({ kind: z.literal("disposition"), value: z.object({ ...base, incidentId: Id, kind: z.string(), state: z.string(),
    reversePickupDispositionId: Id.optional(), reverseArrangement: z.object({ source: pickupSource }).optional() }) }),
  z.object({ kind: z.literal("emergency"), value: z.object({ ...base, incidentId: Id, incidentRevision: Revision, waybillId: Id.nullable(),
    cargoSnapshot: z.array(z.object({ lineId: Id, quantity: z.string(), unit: z.string() })),
    confirmationDueAt: z.string().datetime(), confirmationDeadlineEvidence: z.string(),
    decision: z.object({ decision: z.enum(["confirm", "dispute"]), signedAt: z.string().datetime(),
      method: z.enum(["customer_platform", "external_customer_document"]) }).nullable(), closedAt: z.string().datetime().nullable() }) })
]);
type Location = z.infer<typeof Location>;
// 未提货是结束待签时的独立引用，不在签收后生成的差异清单里。逆向接回也可能来自多批交付。
function pickupDeliveries(value: Extract<Location, { kind: "disposition" }>["value"]) {
  const source = value.reverseArrangement?.source;
  if (!source) return [];
  if (source.orderId !== value.orderId || source.projectId !== (value.projectId ?? null)) throw new ClientError("unavailable");
  return source.lines.map(line => {
    const origin = line.uncollectedOrigin, amount = line.quantity + cargoUnit(line.unit);
    if (value.kind === "reverse_uncollected" && origin?.incidentId === value.incidentId)
      return { id: origin.closedDeliveryId, revision: origin.closedDeliveryRevision, uncollected: origin, amount };
    if (value.kind === "reverse_delivery" && !origin && line.deliveryId && line.deliveryRevision && line.deliveryMovementId)
      return { id: line.deliveryId, revision: line.deliveryRevision, position: line.positionId, movement: line.deliveryMovementId, amount };
    throw new ClientError("unavailable");
  });
}
function related(left: Location, right: Location): boolean {
  const a = left.value, b = right.value;
  if (a.tenantId !== b.tenantId || a.enterpriseId !== b.enterpriseId || a.orderId !== b.orderId
    || a.customerUserId !== b.customerUserId || a.projectId !== b.projectId) return false;
  if (left.kind === "delivery" && right.kind === "incident") return (left.value.incidentIds.includes(b.id) || left.value.nonCollectionIncidentId === b.id)
    && right.value.deliveryId === a.id && right.value.waybillId === left.value.waybillId && a.operatorEnterpriseId === b.operatorEnterpriseId;
  if (left.kind === "disposition" && right.kind === "delivery") {
    const batch = right.value, refs = pickupDeliveries(left.value).filter(row => row.id === batch.id);
    return refs.length > 0 && refs.every(row => row.revision === batch.revision && (row.uncollected
      ? batch.state === "cancelled" && batch.nonCollectionIncidentId === row.uncollected.incidentId && batch.waybillId === row.uncollected.waybillId
      : batch.state === "confirmed" && batch.movementId === row.movement && batch.deliveredPositionIds.includes(row.position)));
  }
  if (left.kind === "disposition" && right.kind === "disposition") return left.value.kind === "confirmed_return"
    && left.value.reversePickupDispositionId === b.id && left.value.incidentId === right.value.incidentId
    && ["reverse_delivery", "reverse_uncollected"].includes(right.value.kind) && right.value.state === "executed";
  if (left.kind === "incident" && right.kind === "disposition") return left.value.resolutionIds.includes(b.id) && right.value.incidentId === a.id;
  // 保全可由责任企业或实际承运企业登记。以原合同、同一运单和保全登记时的异常引用为准。
  if (left.kind === "incident" && right.kind === "emergency") return right.value.incidentId === a.id
    && right.value.incidentRevision <= a.revision && right.value.waybillId === left.value.waybillId;
  if (left.kind === "delivery" && right.kind === "disposition" || left.kind === "incident" && right.kind === "delivery"
    || (left.kind === "disposition" || left.kind === "emergency") && right.kind === "incident") return related(right, left);
  return false;
}

// 签收后的接回可另立异常，不能只看签收当时的差异清单。一个方案也可引用多批，不合计其他批次的量。
export function batchReturnAmounts(batch: DeliverySource["delivery"], raw: unknown) {
  const source = Location.parse(raw);
  if (source.kind !== "disposition") throw new ClientError("unavailable");
  const rows = pickupDeliveries(source.value).filter(row => row.id === batch.id);
  if (!rows.length) return;
  if (!related(source, { kind: "delivery", value: batch })) throw new ClientError("unavailable");
  return rows.map(row => row.amount);
}

export function withCustomerDeliveryFollowUp(factory: ExceptionsFactory): ExceptionsFactory {
  return (http, navigation) => {
    const port = factory(http, navigation);
    return { ...port, async record(request, scope, lifetime) {
      const kind = Kind.safeParse(request.params.kind);
      if (!kind.success) return port.record(request, scope, lifetime);
      lifetime.assertCurrent();
      if (scope.principal.audience !== "client") throw new ClientError("denied");
      const id = Id.parse(request.params.id), offset = z.number().int().min(0).max(1000).parse(Number(request.params.followUpOffset ?? 0));
      async function read(kind: z.infer<typeof Kind>, id: string) {
        const recordPath = `/my/transport/exceptions/${kind}/${id}`,
          preparationPath = kind === "delivery" ? `/my/transport/deliveries/${id}/preparation`
            : kind === "disposition" ? `/my/transport/dispositions/${id}/preparation` : undefined;
        let raw: unknown, preparation: unknown;
        const seen = new Set<string>();
        const page = await factory({ async request(path, input, life) {
          lifetime.assertCurrent();
          if (life !== lifetime || input.method !== "get" || path !== recordPath && path !== preparationPath || seen.has(path))
            throw new ClientError("denied");
          seen.add(path);
          const value = await http.request(path, input, life); lifetime.assertCurrent();
          if (path === recordPath) raw = value;
          else preparation = value;
          return value;
        } }, navigation).record({ params: { kind, id }, search: "" }, scope, lifetime);
        lifetime.assertCurrent();
        const source = Location.parse(raw);
        if (source.kind !== kind || source.value.id !== id || source.value.tenantId !== scope.principal.tenantId
          || source.value.customerUserId !== scope.principal.subjectId) throw new ClientError("unavailable");
        if (preparationPath) {
          const prepared = z.record(z.unknown()).parse(preparation);
          if (JSON.stringify(Location.parse({ kind, value: prepared[kind] })) !== JSON.stringify(source)) throw new ClientError("stale");
        }
        return { page: kind === "delivery" ? withDeliverySource(page, preparation, scope) : page, source };
      }
      const params = request.params, hasOrigin = [params.followUpKind, params.followUpId, params.followUpRevision].some(value => value !== undefined);
      const origin = hasOrigin ? { kind: Kind.parse(params.followUpKind), id: Id.parse(params.followUpId), revision: Revision.parse(Number(params.followUpRevision)) } : undefined;
      const before = origin ? (await read(origin.kind, origin.id)).source : undefined;
      if (before && before.value.revision !== origin!.revision) throw new ClientError("stale");
      const { page, source } = await read(kind.data, id);
      if (params.orderId !== undefined && params.orderId !== source.value.orderId)
        throw new ClientError("unavailable");
      if ((offset || params.followUpPageRevision !== undefined)
        && Revision.parse(Number(params.followUpPageRevision)) !== source.value.revision) throw new ClientError("stale");
      if (before) {
        if (!related(before, source)) throw new ClientError("unavailable");
        const after = (await read(before.kind, before.value.id)).source;
        if (JSON.stringify(before) !== JSON.stringify(after)) throw new ClientError("stale");
      }
      const entry = (kind: z.infer<typeof Kind>, targetId: string, title: string): ClientItem => ({ id: `follow-up-${kind}-${targetId}`, title,
        destination: { routeId, params: { kind, id: targetId, orderId: source.value.orderId, followUpKind: source.kind, followUpId: source.value.id, followUpRevision: String(source.value.revision) } } });
      const references = source.kind === "delivery" ? source.value.incidentIds : source.kind === "incident" ? source.value.resolutionIds : [];
      if (offset && offset >= references.length) throw new ClientError("stale");
      const items: ClientItem[] = [];
      let original = page.items;
      if (source.kind === "delivery") {
        const uncollected = source.value.nonCollectionIncidentId;
        if (uncollected || source.value.state === "confirmed" && source.value.deliveredPositionIds.length) {
          items.push({ id: "batch-returns", title: "查本批退运接回方案",
            detail: "原签收和未提货记录保留当时的数量。接回与最终退回请分别核实。",
            destination: { routeId: EXCEPTIONS_CLIENT_ROUTES.workspace, params: { id: source.value.orderId, kind: "disposition",
              returnDeliveryId: id, returnDeliveryRevision: String(source.value.revision) } } });
        }
        if (uncollected) original = page.items.map(item => item.id === "non-collection"
          ? { ...item, destination: entry("incident", uncollected, item.title).destination } : item);
        if (before?.kind === "disposition") items.push(entry("disposition", before.value.id, "重新核对本次退运处置"));
      }
      if (source.kind === "emergency") {
        const { decision, closedAt, incidentId, incidentRevision, orderId, confirmationDueAt, confirmationDeadlineEvidence, cargoSnapshot } = source.value;
        const cargo = new Map(cargoSnapshot.map(row => ["cargo-" + row.lineId, row]));
        const note = decision ? (decision.decision === "confirm" ? "确认保全事实" : "提出争议") + " · "
          + (decision.method === "customer_platform" ? "客户线上办理" : "企业登记客户原件") + " · " + decision.signedAt : undefined;
        original = page.items.map(item => {
          const row = cargo.get(item.id);
          if (row) return { ...item, detail: "本次保全范围 " + row.quantity + cargoUnit(row.unit) };
          if (item.id === "due") return { ...item, title: "后补确认期限 · " + confirmationDueAt, detail: confirmationDeadlineEvidence };
          if (item.id === "decision") return { ...item, title: note ?? "尚未后补确认" };
          if (item.id === "close") return { ...item, title: closedAt ? "企业核结 · " + closedAt : "企业尚未核结" };
          return item;
        });
        original = [{ id: "emergency-identity", title: "本次保全与原异常",
          detail: `保全号 ${id} · 合同号 ${orderId} · 异常号 ${incidentId} · 引用异常修订 ${incidentRevision}` }, ...original];
        items.push({ ...entry("incident", incidentId, "核对保全措施涉及的原异常"), detail: "保全登记时引用异常修订 " + incidentRevision + "，打开后查看当前记录。" },
          { id: "emergency-order", title: "返回本运输合同", destination: { routeId: "transport-order", params: { id: orderId } } });
      }
      if (source.kind === "incident") {
        if (before?.kind === "emergency") items.push(entry("emergency", before.value.id, "返回本次应急保全与后补决定"));
        const groups = groupAffected(source.value.affected);
        const lines: ClientItem[] = groups?.size ? Array.from(groups, ([lineId, group]) => ({ id: "affected-" + lineId,
          title: "原异常涉及 " + affectedLabel(group), detail: "原货物行 " + lineId })) : [{ id: "affected-scope", title: "异常涉及量",
          detail: groups ? "原异常未逐行登记数量，请按原合同和实际损失核对。" : "原货位或计量单位无法核对，请联系责任企业。" }];
        // 从原索赔返回时由上层按引用修订复核。其他入口先找本异常已有申请，不能从异常状态猜测索赔进度。
        const { orderId } = source.value;
        const claims = params.claimOriginId ? undefined : await incidentClaimProgress(http, factory, source.value, scope, lifetime);
        lifetime.assertCurrent();
        const progress = claims?.items ?? [];
        // 复用同次客户投影的公开回复标题。补件有独立修订，不能用最后一条材料代替保险人进度。
        const insurance = new Map<string, string>();
        const rows = new Map(page.items.map(item => [item.id, item]));
        for (const report of source.value.insuranceProgress ?? []) {
          const newest = report.replies.reduce((max, reply) => Math.max(max, reply.revision), 0);
          const status = newest ? rows.get(report.id + "-" + newest)?.title : "已登记报案";
          if (!status) continue;
          const supplement = report.canSupplement && page.items.some(({ destination }) =>
            destination?.routeId === EXCEPTIONS_CLIENT_ROUTES.insuranceSupplement
            && destination.params?.id === id && destination.params.caseId === report.id);
          insurance.set("insurance-" + report.id, supplement ? status + " · 可提交补件" : status);
        }
        original = [{ id: "incident-number", title: "原异常号", detail: id },
          { id: "incident-order", title: "核对责任合同", detail: "合同号 " + orderId,
          destination: { routeId: "transport-order", params: { id: orderId } } }, ...lines, ...progress,
          { id: "incident-coverage", title: "核对本合同逐段保险覆盖", destination: { routeId: coverageRoute, params: { id: orderId } } },
          ...page.items.flatMap(item => {
            if (item.id !== "submit-claim") {
              const status = insurance.get(item.id);
              return [status ? { ...item, status } : item];
            }
            return groups && !claims?.active
              ? [{ ...item, title: claims && claims.active === undefined ? "重新核对本异常的索赔记录" : "核对本异常的索赔记录或提出申请" }] : [];
          })];
      }
      if (source.kind === "incident" && source.value.deliveryId) items.push({ ...entry("delivery", source.value.deliveryId, "返回原交付批次与签收"),
        detail: "交付批次号 " + source.value.deliveryId });
      if (source.kind === "disposition") {
        const value = source.value;
        items.push(entry("incident", value.incidentId, "返回原异常及处理依据"));
        if (value.reversePickupDispositionId) items.push(entry("disposition", value.reversePickupDispositionId, "核对原退运接回处置"));
        const batches = new Map(pickupDeliveries(value).map(row => [row.id, row]));
        for (const batch of batches.values()) items.push({
          ...entry("delivery", batch.id, batch.uncollected ? "核对退运前的未提货批次" : "核对退运前的原签收批次"),
          detail: "批次号 " + batch.id + " · 引用修订 " + batch.revision });
        items.push({ id: "disposition-fulfillment", title: "核对本合同净交付、退回与未决事项",
          destination: { routeId: EXCEPTIONS_CLIENT_ROUTES.fulfillment, params: { id: value.orderId } } },
          { id: "disposition-order", title: "返回本运输合同", destination: { routeId: "transport-order", params: { id: value.orderId } } });
      }
      if (references.length) {
        const incident = source.kind === "delivery";
        items.push({ id: "follow-up-summary", title: incident ? "本批关联差异事项" : "本事项的原处置方案",
          detail: `共 ${references.length} 项；打开后核对当前处理状态，关联记录不代表责任已认定或处置已完成。` });
        references.slice(offset, offset + 20).forEach((targetId, index) => items.push(entry(incident ? "incident" : "disposition", targetId,
          `${incident ? "查看本批差异事项" : "核对原处置方案"} ${offset + index + 1} · ${targetId.slice(-8)}`)));
        const pager = (next: number, title: string): ClientItem => ({ id: `follow-up-page-${next}`, title,
          destination: { routeId, params: { ...params, id, kind: kind.data, followUpOffset: String(next), followUpPageRevision: String(source.value.revision) } } });
        if (offset) items.push(pager(Math.max(0, offset - 20), "上一页关联事项"));
        if (offset + 20 < references.length) items.push(pager(offset + 20, "下一页关联事项"));
      }
      lifetime.assertCurrent();
      return items.length || original !== page.items ? { ...page, items: [...original, ...items] } : page;
    } };
  };
}
