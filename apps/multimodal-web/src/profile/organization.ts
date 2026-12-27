/** 只消费 client-profile 已核对的本人申请和组织预览。成员变更后原预览可能立即失效，不能据此判断执行结果。 */
import { z } from "zod";
import { ClientError, type ClientAction, type ClientItem, type ClientOperationResult, type ClientPageData, type ClientPageRequest,
  type ClientRoute, type ClientSessionPort } from "@rental-os/platform-client-contracts";
import { createProfileClientPort, type ProfileClientRequest } from "@rental-os/multimodal-core/client-profile";

const relationships = "profile-customer-relationships", links = "profile-customer-links";
export const roster = "profile-customer-roster", organizations = "profile-customer-organizations";
const withdraw = "profile-customer-withdraw";
const memberKey = /^[a-f0-9]{64}$/u, number = /^KH[A-F0-9]{16}$/u;
const organization = z.object({ enterpriseId: z.string().uuid(), partyId: z.string().uuid() });
const back = { id: "applications", title: "本人关联申请与办理进度", destination: { routeId: links } };
const members = { id: "organizations", title: "管理我负责的单位成员", destination: { routeId: organizations } };
export const membershipAction = (id: string) => ["join", "remove", "withdraw-link", "request-link"].includes(id);

const recorded = Symbol("organization-result");
const result = organization.extend({ revision: z.number().int().positive(), basis: z.string().regex(memberKey),
  operationId: z.string().uuid(), action: z.enum(["join", "remove"]), updatedAt: z.string().datetime() });
type MemberResult = z.infer<typeof result>;
export function organizationResult(value: ClientOperationResult) {
  return value.status === "recorded" ? (value as ClientOperationResult & { [recorded]?: MemberResult })[recorded] : undefined;
}

// 只取原端口同次核过用户、租户和操作号的结果。回查不能用当前正在浏览的单位替代收据里的单位。
function receiptAction(route: ClientRoute, action: ClientAction, http: ProfileClientRequest, session: ClientSessionPort): ClientAction {
  function observe() {
    let raw: unknown;
    const original = createProfileClientPort({ async request(path, options, life) {
      const output = await http.request(path, options, life); life.assertCurrent();
      raw = options.method === "post" ? output : (output as { receipt?: unknown } | null)?.receipt;
      return output;
    } }, session).links.find(row => row.id === route.id)?.actions?.find(item => item.id === action.id);
    if (!original) throw new ClientError("unavailable");
    function checked(value: ClientOperationResult, params?: ClientPageRequest["params"]) {
      if (value.status !== "recorded") return value;
      const row = result.parse(raw), ref = value.reference;
      if (row.action !== action.id || ref.actionId !== row.action || ref.routeId !== route.id || ref.coreId !== "multimodal"
        || row.basis !== ref.targetId || row.operationId !== ref.operationKey
        || params && (row.enterpriseId !== params.enterpriseId || row.partyId !== params.partyId)) throw new ClientError("unavailable");
      return { ...value, [recorded]: row };
    }
    return { original, checked };
  }
  return { ...action, async prepare(request, values, scope, life) {
    const { original, checked } = observe();
    const prepared = await original.prepare(request, values, scope, life); life.assertCurrent();
    return { reference: prepared.reference, async execute(active) {
      const value = await prepared.execute(active); active.assertCurrent(); return checked(value, request.params);
    } };
  }, async readReceipt(ref, scope, life) {
    const { original, checked } = observe();
    const value = await original.readReceipt(ref, scope, life); life.assertCurrent(); return checked(value);
  } };
}

function matches(item: ClientItem, query: string) {
  return [item.title, item.detail, item.status].some(value => value?.toLocaleLowerCase().includes(query));
}
function previewUnavailable(error: unknown) {
  const response = (error as { response?: { status?: number; data?: { code?: string } } } | null)?.response;
  return response?.status === 403 && response.data?.code === "denied"
    || response?.status === 409 && ["state_conflict", "revision_conflict"].includes(response.data?.code ?? "")
    || response?.status === 404 && response.data?.code === "not_found";
}

export function organizationRoutes(routes: readonly ClientRoute[], http: ProfileClientRequest, session: ClientSessionPort): ClientRoute[] {
  const load = (id: string) => {
    const source = routes.find(row => row.id === id);
    if (!source) throw new ClientError("unavailable");
    return source.load;
  };
  return routes.map((route): ClientRoute => {
    if (route.id === relationships || route.id === organizations) return { ...route, searchable: true, async load(req, scope, life) {
      const page = await route.load(req, scope, life); life.assertCurrent();
      const query = req.search.trim().toLocaleLowerCase();
      const rows = page.items.filter(item => !["first", "next", "organizations"].includes(item.id));
      const navigation = page.items.filter(item => !rows.includes(item));
      // 合同、账票和身份一起过滤，不能把一条记录显示在另一家单位下方。
      const group = (id: string) => id.replace(/^(records|billing|benefits)-/u, "");
      const visible = new Set(rows.filter(item => !query || matches(item, query)).map(item => group(item.id)));
      const items = rows.filter(item => visible.has(group(item.id)));
      if (!items.length) items.push({ id: "empty", title: query ? "本页没有匹配的单位或岗位" : page.emptyText });
      return { ...page, items: [...items, ...navigation, ...(route.id === relationships ? [members] : []), back] };
    } };
    if (route.id === roster) return { ...route, async load(req, scope, life) {
      const query = req.search.trim().toLocaleLowerCase(), lookup = query.startsWith("kh");
      const page = await route.load(lookup ? req : { ...req, search: "" }, scope, life); life.assertCurrent();
      const items = page.items.filter(item => !query || lookup || !memberKey.test(item.id) || matches(item, query));
      if (query && !lookup && !items.some(item => memberKey.test(item.id))) items.unshift({ id: "empty", title: "没有匹配的成员" });
      return { ...page, items, description: "输入姓名、手机尾号或岗位筛选当前名单。核对加入申请时，请输入申请人提供的完整 KH 申请号。" +
        "当前入口可核对加入和移除。主动邀请、改岗和业务移交暂未接通。" };
    } };
    if (route.id === links) return { ...route, async load(req, scope, life) {
      const page = await route.load(req, scope, life); life.assertCurrent();
      const after = req.params.after;
      if (!after) return page;
      return { ...page, items: page.items.map(item => item.destination?.routeId === withdraw
        ? { ...item, destination: { routeId: withdraw, params: { ...item.destination.params, after } } } : item) };
    } };
    if (route.id === withdraw) return { ...route, async load(req, scope, life) {
      const page = await route.load(req, scope, life); life.assertCurrent();
      const { after, number: target } = req.params;
      const source = await load(links)({ params: after ? { after } : {}, search: "" }, scope, life); life.assertCurrent();
      const found = source.items.filter(item => item.id === target);
      const item = found.length === 1 ? found[0] : undefined;
      const current = item?.destination?.routeId === withdraw && item.destination.params?.number === target;
      const items: ClientItem[] = item ? [{ ...item, destination: undefined }] : [];
      if (after) items.push({ id: "original-list", title: "返回原申请所在页", destination: { routeId: links, params: { after } } });
      return { ...page, items: [...items, ...page.items], actionBasis: current ? target : undefined,
        ...(!current && { availableActionIds: [], title: "核对本人关联申请", description: item ? "当前申请已不能撤回，请核对最新状态。"
          : "当前页找不到原申请，请返回本人申请列表核对。" }) };
    } };
    if (route.id !== "profile-customer-join" && route.id !== "profile-customer-remove") return route;
    return { ...route, actions: route.actions?.map(action => receiptAction(route, action, http, session)), async load(req, scope, life) {
      try { return await route.load(req, scope, life); }
      catch (error) {
        life.assertCurrent();
        if (!previewUnavailable(error)) throw error;
        // 只有仍能读取这家单位名单的管理员可见返回入口。此处绝不沿旧预览恢复人员或办理权。
        const params = organization.parse(req.params);
        await load(roster)({ params, search: "" }, scope, life); life.assertCurrent();
        return { title: "当前成员操作已不可用", description: "请返回名单核对当前关系。已提交的操作请按原操作号查询。",
          items: [{ id: "members", title: "返回本组织名单", destination: { routeId: roster, params } }],
          emptyText: "请重新核对成员权限。", availableActionIds: [] };
      }
    } };
  });
}

export function membershipReview(action: string, page: ClientPageData, { params }: ClientPageRequest,
  values: Readonly<Record<string, string>>): { confirm: string; lines?: string[]; problem?: string } {
  const confirm = action === "join" ? "已核对组织、申请人和授权范围，确认加入。" : action === "remove" ? "已核对成员、移除影响和交接依据，确认移除。"
    : action === "withdraw-link" ? "已核对本人申请，确认撤回。" : "已核对服务企业、申请人和岗位，确认提交本人申请。";
  const problem = "请返回原列表重新核对申请和办理范围。";
  if (action === "request-link") {
    const code = /^[0-9A-HJ-NPQRTUWXY]{18}$/u;
    const carrier = values.carrierCode?.trim().toUpperCase(), unit = values.registrationCode?.trim().toUpperCase(), name = values.customer?.trim();
    if (!carrier || !code.test(carrier) || unit && !code.test(unit)) return { confirm, problem: "请核对 18 位统一社会信用代码。个人申请的单位代码留空。" };
    if (!name || name.length < 2 || name.length > 160) return { confirm, problem: "请输入客户单位全称或个人姓名。" };
    return { confirm, lines: [page.title, "服务企业代码 " + carrier, name + (unit ? " · 单位代码 " + unit : " · 个人"), "提交申请后仍需核实关联，申请号不授予业务权限。"] };
  }
  if (action === "withdraw-link") {
    const item = page.items.find(row => row.id === params.number && !row.destination);
    if (!item?.detail || !number.test(item.id) || page.actionBasis !== item.id) return { confirm, problem };
    return { confirm, lines: [item.title, item.detail, item.status ?? "请核对当前申请状态"] };
  }
  const person = page.items.find(row => row.id === "person"), original = page.items.find(row => row.id === "scope");
  const home = page.items.find(row => row.id === "members")?.destination;
  if (!page.actionBasis || !memberKey.test(page.actionBasis) || !person?.detail || !original?.detail || !page.description
    || !organization.safeParse(params).success || home?.params?.enterpriseId !== params.enterpriseId || home?.params?.partyId !== params.partyId
    || (action === "join" ? !number.test(params.number ?? "") : !memberKey.test(params.key ?? ""))) return { confirm, problem };
  return { confirm, lines: [page.description, person.title + " · " + person.detail, original.title, original.detail],
    ...(!values.evidence?.trim() && { problem: "请填写本次办理依据。" }) };
}
