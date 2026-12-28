/** 索赔沿保存的引用读取历史保单。查当前保单时仍核对来源，不以当前状态改写原修订。 */
import { z } from "zod";
import { ClientError, type ClientLifetime, type ClientPageRequest, type ClientScope } from "@rental-os/platform-client-contracts";
import { claimRoutes as routes, type ClaimClientFactory } from "./claim-continuation";

const Id = z.string().uuid(), Revision = z.number().int().positive();
const source = { id: Id, revision: Revision, tenantId: z.string(), enterpriseId: Id, orderId: Id, customerUserId: z.string(), projectId: Id.optional() };
// 原客户端先完整解码；这里只取原引用及当前所属范围，不复制保单正文或索赔金额。
const Location = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("claim"), value: z.object({ ...source, direction: z.literal("customer_compensation"),
    policy: z.object({ id: Id, revision: Revision }).nullable() }) }),
  z.object({ kind: z.literal("policy"), value: z.object({ ...source, scope: z.enum(["contract", "project"]), shareCoverageWithProject: z.boolean(),
    state: z.enum(["documented", "cancelled"]), verification: z.object({ verifiedAt: z.string().datetime() }) }) })
]);

export function withCustomerClaimInsurance(factory: ClaimClientFactory): ClaimClientFactory {
  return (http, navigation) => {
    const port = factory(http, navigation);
    async function read(kind: "claim" | "policy", request: ClientPageRequest, scope: ClientScope, lifetime: ClientLifetime,
      origin?: { claimId: string; claimRevision: number }) {
      lifetime.assertCurrent();
      if (scope.principal.audience !== "client") throw new ClientError("denied");
      const id = Id.parse(request.params.id), path = `/my/transport/exceptions/${kind}/${id}`;
      const pending = new Set([path, ...(kind === "claim" ? [`/my/transport/claims/${id}/finance`] : [])]);
      let raw: unknown;
      const page = await factory({ async request(url, input, life) {
        lifetime.assertCurrent();
        if (life !== lifetime || input.method !== "get" || !pending.delete(url)) throw new ClientError("denied");
        const result = kind === "policy" && origin
          ? await http.request(`/my/transport/claims/${origin.claimId}/referenced-policy`, { ...input, query: { expectedClaimRevision: origin.claimRevision } }, life)
          : await http.request(url, input, life);
        lifetime.assertCurrent();
        if (url === path) raw = result;
        return result;
      } }, navigation).record(request, scope, lifetime);
      lifetime.assertCurrent();
      const record = Location.parse(raw);
      const back = page.items.filter(item => item.id === "back" && item.destination?.routeId === routes.workspace);
      if (pending.size || record.kind !== kind || record.value.id !== id || record.value.tenantId !== scope.principal.tenantId
        || record.value.customerUserId !== scope.principal.subjectId || back.length !== 1
        || back[0].destination?.params?.id !== record.value.orderId) throw new ClientError("unavailable");
      return { page, record };
    }
    return { ...port, async record(request, scope, lifetime) {
      const { policyClaimId, policyClaimRevision, policyView, orderId } = request.params;
      const hasOrigin = policyClaimId !== undefined || policyClaimRevision !== undefined || policyView !== undefined;
      if (hasOrigin && (request.params.kind !== "policy" || policyView !== undefined && policyView !== "current"
        || request.params.insuranceOriginOrderId !== undefined || request.params.insuranceOriginRevision !== undefined))
        throw new ClientError("denied");
      if (request.params.kind === "claim") {
        const { page, record } = await read("claim", request, scope, lifetime);
        if (record.kind !== "claim") throw new ClientError("unavailable");
        const claim = record.value, reference = claim.policy;
        return { ...page, items: [...page.items, reference
          ? { id: "claim-original-policy", title: "查看本索赔引用的保单修订", detail: `保单修订 ${reference.revision} 的原登记与核验材料。`,
              destination: { routeId: routes.record, params: { kind: "policy", id: reference.id,
                policyClaimId: claim.id, policyClaimRevision: String(claim.revision) } } }
          : { id: "claim-original-policy", title: "本次索赔未关联保单", detail: "索赔责任及实际赔付仍沿原调查、双方确认和资金结果核对。" }
        ] };
      }
      if (!hasOrigin) return port.record(request, scope, lifetime);
      const claimId = Id.parse(policyClaimId), claimRevision = Revision.parse(Number(policyClaimRevision));
      const current = policyView === "current";
      const claimRequest = { params: { id: claimId, kind: "claim" }, search: "" };
      const before = (await read("claim", claimRequest, scope, lifetime)).record;
      if (before.kind !== "claim" || !before.value.policy || before.value.policy.id !== Id.parse(request.params.id)) throw new ClientError("unavailable");
      const claim = before.value, reference = before.value.policy;
      if (claim.revision !== claimRevision) throw new ClientError("stale");
      // 从原索赔第一次进入时还不知道项目保单登记在哪份合同。切换版本后须与刚读到的登记合同一致。
      const params = { kind: "policy", id: reference.id };
      const { page, record } = await read("policy", { params, search: "" }, scope, lifetime, current ? undefined : { claimId, claimRevision });
      if (record.kind !== "policy") throw new ClientError("unavailable");
      const policy = record.value;
      if ((current ? policy.revision < reference.revision : policy.revision !== reference.revision)
        || (current || orderId !== undefined) && policy.orderId !== orderId
        || policy.tenantId !== claim.tenantId || policy.customerUserId !== claim.customerUserId)
        throw new ClientError("unavailable");
      if (policy.orderId === claim.orderId
        ? policy.enterpriseId !== claim.enterpriseId || policy.projectId !== claim.projectId
        : policy.scope !== "project" || !policy.shareCoverageWithProject || !claim.projectId || policy.projectId !== claim.projectId)
        throw new ClientError("unavailable");
      // 保单详情的读权不替代原索赔的当前读权；来源修订在异步读取期间变化时停止释放旧页面。
      const after = (await read("claim", claimRequest, scope, lifetime)).record;
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new ClientError("stale");
      lifetime.assertCurrent();
      const origin = { ...params, orderId: policy.orderId, policyClaimId: claim.id, policyClaimRevision: String(claim.revision) };
      const detail = current
        ? `此页显示当前修订 ${policy.revision}。本次索赔引用修订 ${reference.revision}，赔付结果请查原索赔。`
        : `此页只显示索赔引用修订 ${reference.revision} 的历史状态。后续撤保请查当前保单，赔付结果请查原索赔。`;
      const records = current ? page.items : page.items.map(item => item.id === "cancel" ? { ...item, title: "引用修订中的撤保记录" } : item);
      return { ...page, title: (current ? "当前保单" : "本索赔引用的保单") + " · 修订 " + policy.revision, items: [
        { id: "policy-claim-version", title: "本索赔的保单引用", detail }, ...records,
        current ? { id: "policy-claim-history", title: "返回本索赔引用的保单修订", destination: { routeId: routes.record, params: origin } }
          : { id: "policy-claim-current", title: "查看当前保单", destination: { routeId: routes.record, params: { ...origin, policyView: "current" } } },
        { id: "policy-claim-return", title: "返回本次索赔与赔付费用状态", destination: { routeId: routes.record, params: { kind: "claim", id: claim.id, orderId: claim.orderId } } }
      ] };
    } };
  };
}
