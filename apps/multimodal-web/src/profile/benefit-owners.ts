/** 权益按原本人的服务企业和货主定位。无需先有订单或账单，身份列表不提供领取、兑换或查询授权。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientRoute, type ClientSessionPort } from "@rental-os/platform-client-contracts";
import { createProfileClientPort, type ProfileClientRequest } from "@rental-os/multimodal-core/client-profile";
import { BENEFITS_CLIENT_ROUTE } from "@rental-os/multimodal-core/client-benefits";

export const benefitOwners = "finance-benefit-customers";
const identities = "profile-customer-relationships";
const owner = z.object({ enterpriseId: z.string().uuid(), partyId: z.string().uuid(), enterpriseName: z.string(), customer: z.string() });
const pageOwners = z.object({ rows: z.array(owner) });

// 只有本人身份端口完成解码、租户和用户核对后，才用同一次响应中的结构化定位。不能从名称或岗位推断发券方。
export function withBenefitOwners(http: ProfileClientRequest, session: ClientSessionPort, routes: readonly ClientRoute[]): ClientRoute[] {
  const read: ClientRoute["load"] = async (request, scope, life) => {
    let raw: unknown;
    const source = createProfileClientPort({ async request(path, options, current) {
      life.assertCurrent();
      if (life !== current || path !== "/my/profile/customer-relationships" || options.method !== "get" || raw !== undefined)
        throw new ClientError("denied");
      raw = await http.request(path, options, current);
      life.assertCurrent(); return raw;
    } }, session).links.find(row => row.id === identities);
    if (!source) throw new ClientError("unavailable");
    const page = await source.load(request, scope, life); life.assertCurrent();
    const { rows } = pageOwners.parse(raw);
    const byId = new Map(rows.map(row => [row.enterpriseId + "-" + row.partyId, row]));
    if (byId.size !== rows.length) throw new ClientError("unavailable");
    const items: ClientItem[] = [];
    for (const item of page.items) {
      items.push(item);
      const row = byId.get(item.id);
      if (!row) continue;
      const params = { enterpriseId: row.enterpriseId, customerId: row.partyId };
      items.push({ id: "benefits-" + item.id, title: "查看本身份的优惠与积分", detail: row.customer + " · " + row.enterpriseName,
        status: item.status, destination: { routeId: BENEFITS_CLIENT_ROUTE, params } });
      byId.delete(item.id);
    }
    if (byId.size) throw new ClientError("unavailable");
    return { ...page, items };
  };
  return [...routes.map(route => route.id === identities ? { ...route, load: read } : route), {
    id: benefitOwners, searchable: true, label: { "zh-CN": "优惠与积分", "en-US": "Coupons and points" },
    async load(request, scope, life) {
      const page = await read(request, scope, life); life.assertCurrent();
      const query = request.search.trim().toLowerCase();
      const items: ClientItem[] = [];
      for (const row of page.items) {
        const target = row.destination;
        if (target?.routeId !== BENEFITS_CLIENT_ROUTE || !row.detail || !row.detail.toLowerCase().includes(query)) continue;
        items.push({ ...row, title: row.detail, detail: "查看优惠券、领取条件和积分兑换" },
          { id: "ledger-" + row.id, title: "本人积分流水", detail: row.detail, destination: { ...target, routeId: "finance-points-ledger" } });
      }
      const emptyText = query ? "本页没有匹配的货主或服务企业。" : page.emptyText;
      if (!items.length) items.push({ id: "empty", title: emptyText });
      for (const row of page.items) if (row.destination?.routeId === identities && ["first", "next"].includes(row.id))
        items.push({ ...row, destination: { ...row.destination, routeId: benefitOwners } });
      items.push({ id: "identities", title: "核对本人货主身份", destination: { routeId: identities } });
      return { title: "优惠与积分", description: "先选择货主和服务企业。不同企业的券与积分分开核对，能否办理以当前权益和权限为准。", items, emptyText };
    }
  }];
}
