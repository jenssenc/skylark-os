/** 只读原合同内的客户赔付。已拒绝或撤回的旧申请不能说明同一异常现在仍可再申请。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientLifetime, type ClientScope } from "@rental-os/platform-client-contracts";
import { EXCEPTIONS_CLIENT_ROUTES as routes, type createExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";

const Id = z.string().uuid(), Revision = z.number().int().positive();
export const ClaimLocation = z.object({ kind: z.literal("claim"), value: z.object({ id: Id, tenantId: z.string(), enterpriseId: Id,
  operatorEnterpriseId: Id, orderId: Id, customerUserId: z.string(), createdBy: z.string(), requesterEnterpriseId: z.null(),
  revision: Revision, state: z.enum(["submitted", "offered", "confirmed", "rejected", "withdrawn"]), direction: z.literal("customer_compensation"), incidentId: Id }) });
const claimRow = ClaimLocation.extend({ value: ClaimLocation.shape.value.extend({ requesterEnterpriseId: Id.nullable(), requestedAmount: z.string(), currency: z.literal("CNY"),
  incidentRevision: Revision, incidentOccurredAt: z.string().datetime(), projectId: Id.optional() }) });
const claimList = z.object({ rows: z.array(claimRow), total: z.number().int().nonnegative() });
const states = { submitted: "待企业核定", offered: "赔付方案待确认", confirmed: "方案已确认", rejected: "已拒绝", withdrawn: "已撤回" };

// 本人准备口不含企业申请页的 existing。按原合同的客户索赔分页核对，不能把首页无匹配当成可以重提。
export async function incidentClaims(http: OrdersClientRequest, factory: typeof createExceptionsClientPort, incident: {
  id: string; orderId: string; enterpriseId: string; projectId?: string; revision: number; occurredAt: string;
}, scope: ClientScope, life: ClientLifetime) {
  life.assertCurrent();
  if (scope.principal.audience !== "client") throw new ClientError("denied");
  const { orderId } = incident, seen = new Set<string>(), pending: ClientItem[] = [], history: ClientItem[] = [];
  let total: number | undefined;
  do {
    let raw: unknown;
    const offset = seen.size;
    const page = await factory({ async request(path, input, live) {
      life.assertCurrent();
      if (live !== life || input.method !== "get" || path !== "/my/transport/exceptions" || input.query?.orderId !== orderId
        || input.query.kind !== "claim" || input.query.offset !== offset) throw new ClientError("denied");
      raw = await http.request(path, input, live);
      life.assertCurrent();
      return raw;
    } }).workspace({ params: { id: orderId, kind: "claim", offset: String(offset) }, search: "" }, scope, life);
    life.assertCurrent();
    const data = claimList.parse(raw);
    total ??= data.total;
    if (data.total !== total || offset + data.rows.length > total || !data.rows.length && offset < total) throw new ClientError("unavailable");
    for (const { value } of data.rows) {
      if (seen.has(value.id) || value.orderId !== orderId || value.enterpriseId !== incident.enterpriseId || value.projectId !== incident.projectId
        || value.operatorEnterpriseId !== incident.enterpriseId || value.customerUserId !== scope.principal.subjectId
        || value.tenantId !== scope.principal.tenantId) throw new ClientError("unavailable");
      seen.add(value.id);
      if (value.incidentId !== incident.id) continue;
      const item = page.items.find(row => row.id === value.id);
      if (value.incidentRevision > incident.revision || value.incidentOccurredAt !== incident.occurredAt
        || item?.destination?.routeId !== routes.record || item.destination.params?.kind !== "claim" || item.destination.params.id !== value.id)
        throw new ClientError("unavailable");
      const closed = value.state === "withdrawn" || value.state === "rejected";
      const entry = { ...item, title: (closed ? "查看已结束的索赔" : "查看原索赔与赔付费用") + " · " + value.id.slice(-8),
        status: states[value.state], detail: "原申请 " + value.requestedAmount + " 元 · 索赔号 " + value.id + " · 修订 " + value.revision,
        destination: { ...item.destination, params: { ...item.destination.params, orderId } } };
      (closed ? history : pending).push(entry);
    }
    if (seen.size < total && page.items.find(row => row.id === "next")?.destination?.params?.offset !== String(seen.size))
      throw new ClientError("unavailable");
    // 找到未终止申请时保留本页旧记录，其他历史可从合同列表翻页。放开申请前必须核完所有页。
  } while (!pending.length && seen.size < total);
  return { active: pending.length > 0, items: [...pending, ...history] };
}

// 异常页保留独立的补件与重查入口。申请页仍直接调用 incidentClaims，读取不完整时不开放提交。
export async function incidentClaimProgress(http: OrdersClientRequest, factory: typeof createExceptionsClientPort,
  incident: Parameters<typeof incidentClaims>[2], scope: ClientScope, life: ClientLifetime) {
  try { return await incidentClaims(http, factory, incident, scope, life); }
  catch (error) {
    life.assertCurrent();
    if (error instanceof ClientError && ["denied", "anonymous", "stale"].includes(error.code)
      || error instanceof Error && error.name === "AbortError") throw error;
    return { active: undefined, items: [{ id: "claim-progress-unavailable", title: "本次未能核对索赔进度",
      detail: "请重查原申请。提交后结果不明时只查原操作号。" }] };
  }
}
