/** 仅在同次 client-profile 解码成功后取回编辑原值和地区要求。敏感原值不写入路由、操作依据或本地存储。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientPageRequest, type ClientRoute, type ClientSessionPort } from "@rental-os/platform-client-contracts";
import { createProfileClientPort, PROFILE_ROUTES as routes, type ProfileClientRequest } from "@rental-os/multimodal-core/client-profile";

export const contactRoute = "profile-customer-contact";
const contactEdit = contactRoute + "-edit";
const editing = Symbol("profile-editor");
export type EditorSource = {
  original: Readonly<Record<string, string>>;
  required: readonly string[];
  clearable: readonly string[];
  postalCodeRule?: string;
  editable?: readonly string[];
};
export function profileSource(page: ClientPageData) {
  return (page as ClientPageData & { [editing]?: EditorSource })[editing];
}
const countries = z.array(z.object({ countryCode: z.string(), required: z.array(z.string()), postalCodeRule: z.string() }));
const nullableText = z.string().nullable();
const contact = z.object({ nickname: nullableText, businessPhone: nullableText, businessEmail: nullableText, mailingAddress: nullableText });
const identity = z.object({ availability: z.string(), editable: z.array(z.string()), revision: nullableText,
  fields: z.object({ phone: z.object({ value: nullableText, verification: z.string() }), email: z.object({ verification: z.string() }) }).nullable() });
const verification = (state?: string) => state === "verified" ? "已验证" : state === "pending" ? "待验证" : state === "unverified" ? "未验证" : "验证状态未提供";
function maskPhone(phone: string) {
  const digits = phone.replace(/\D/gu, "");
  return digits.length < 7 ? "••••" : digits.slice(0, 3) + " •••• " + digits.slice(-4);
}
export function bookParams(request: ClientPageRequest): Record<string, string> {
  const { kind, enterpriseId, customerId } = request.params;
  if (kind === "personal" && !enterpriseId && !customerId) return { kind };
  if (kind === "customer" && enterpriseId && customerId) return { kind, enterpriseId, customerId };
  throw new ClientError("denied");
}
const back = (routeId: string, title: string, params?: Record<string, string>): ClientItem =>
  ({ id: "profile-back", title, destination: { routeId, params } });

// 单次加载独占观察器。编辑端口会二次复权，两次之间记录变化时不能拼接新旧资料。
function observe(http: ProfileClientRequest, session: ClientSessionPort, expected: string, purpose?: string) {
  let data: unknown;
  const port = createProfileClientPort({ async request(path, options, life) {
    if (options.method !== "get" || path !== expected) throw new ClientError("denied");
    const next = await http.request(path, purpose ? { ...options, query: { ...options.query, purpose } } : options, life);
    life.assertCurrent();
    if (data !== undefined && JSON.stringify(next) !== JSON.stringify(data)) throw new ClientError("unavailable");
    data = next;
    return next;
  } }, session);
  return { port, value: () => data };
}
function accountLoad(id: string, http: ProfileClientRequest, session: ClientSessionPort, allowIdentity: boolean): ClientRoute["load"] {
  return async (request, scope, life) => {
    const reading = observe(http, session, "/my/profile/account");
    if (id === contactRoute || id === contactEdit) {
      const page = await reading.port.contact(request, scope, life, id === contactEdit);
      if (id === contactRoute) return { ...page, items: [...page.items, back(routes.account, "返回本人账户")] };
      const values = z.object({ businessContact: contact }).parse(reading.value()).businessContact;
      const original = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value ?? ""]));
      return { ...page, items: [back(contactRoute, "返回本人业务联系资料")], description: "业务联系资料仅供本人办理业务使用，不改变登录、密码找回或历史单据。",
        [editing]: { original, required: [], clearable: Object.keys(original) } satisfies EditorSource };
    }
    const page = await (id === routes.account ? reading.port.account : reading.port.editAccount)(request, scope, life);
    const { fields, editable, availability, revision } = identity.parse(reading.value());
    const canEdit = allowIdentity && availability === "connected" && fields && revision && editable.length > 0;
    const items = page.items.map(item => {
      if (item.id === "phone") return { ...item, detail: fields?.phone.value ? maskPhone(fields.phone.value) : "原接口未提供", status: verification(fields?.phone.verification) };
      if (item.id === "email") return { ...item, status: verification(fields?.email.verification) };
      if (item.id === "account" && item.detail && /^\+?[\d ()-]{7,}$/u.test(item.detail)) return { ...item, detail: maskPhone(item.detail) };
      if (item.id === "profile" && !canEdit && availability === "connected") return { ...item, status: "只读" };
      return item;
    });
    if (id === routes.editAccount) {
      if (!canEdit) throw new ClientError("denied");
      return { ...page, items: [...items.filter(item => !item.destination), back(routes.account, "返回本人账户")],
        [editing]: { original: {}, required: [], clearable: [], editable } satisfies EditorSource };
    }
    if (canEdit) items.push({ id: "edit", title: "修改本人账户资料", destination: { routeId: routes.editAccount } });
    return { ...page, items };
  };
}
function addressLoad(id: string, http: ProfileClientRequest, session: ClientSessionPort): ClientRoute["load"] {
  return async (request, scope, life) => {
    const book = bookParams(request);
    const personal = book.kind === "personal";
    const group = personal ? "本人地址簿" : "组织地址簿";
    const parent = back(routes.addresses, "返回所属地址簿", book);
    if (id === routes.addresses) {
      const purpose = z.enum(["sender", "recipient"]).optional().parse(request.params.purpose);
      const reading = observe(http, session, "/my/profile/addresses", purpose);
      const page = await reading.port.addresses(request, scope, life);
      const { canManage, rows } = z.object({ canManage: z.boolean(), rows: z.array(z.object({ purpose: z.string() })) }).parse(reading.value());
      if (purpose && rows.some(row => row.purpose !== purpose)) throw new ClientError("unavailable");
      return { ...page, description: (canManage ? "可维护" : "当前只读") + " · " + page.description,
        items: page.items.map(item => item.destination?.routeId === routes.addresses && purpose
          ? { ...item, destination: { ...item.destination, params: { ...item.destination.params, purpose } } } : item) };
    }
    if (id === routes.choose || id === routes.create) {
      if (id === routes.create && (!request.params.purpose || !request.params.countryCode)) throw new ClientError("unavailable");
      if (id === routes.choose && request.params.countryCode) throw new ClientError("unavailable");
      const reading = observe(http, session, "/my/profile/addresses");
      const page = await reading.port.create(request, scope, life);
      if (id === routes.choose) return { ...page, description: group + " · " + (request.params.purpose ? "选择国家或地区" : "选择收发用途") };
      const rules = z.object({ countries }).parse(reading.value()).countries;
      return addressEditor(page, {}, rules, request.params.countryCode, group, parent);
    }
    const reading = observe(http, session, "/my/profile/addresses/" + request.params.id);
    const page = await (id === routes.edit ? reading.port.edit : reading.port.address)(request, scope, life);
    const { canManage, value, countries: rules } = z.object({ canManage: z.boolean(), countries,
      value: z.object({ state: z.literal("active"), fields: z.record(z.string(), z.string()) }) }).parse(reading.value());
    if (id === routes.edit) return addressEditor(page, value.fields, rules, value.fields.countryCode, group,
      back(routes.address, "返回原地址", { ...book, id: request.params.id }));
    return { ...page, title: group + " · " + page.title, items: [...page.items, parent],
      description: canManage ? "同一地址簿的发货和收货用途分别设置默认地址。停用或修改不影响历史单据。" : "当前地址簿只读。",
      availableActionIds: canManage ? ["default-address", "delete-address"] : [] };
  };
}
function addressEditor(page: ClientPageData, original: Record<string, string>, rules: z.infer<typeof countries>, countryCode: string, group: string, parent: ClientItem) {
  const policy = rules.filter(value => value.countryCode === countryCode);
  if (policy.length !== 1 || !page.actionBasis) throw new ClientError("unavailable");
  const { required, postalCodeRule } = policy[0];
  return { ...page, title: group + " · " + page.title, items: [...page.items.filter(row => ["scope", "purpose", "countryCode"].includes(row.id)), parent],
    description: "保存后可在地址详情设置默认地址。用途和国家或地区不可改写，历史单据保持原快照。",
    [editing]: { original, required: ["contactName", "contactPhone", "street", ...required], postalCodeRule,
      clearable: ["label", "postalCode", "notes"].filter(key => !required.includes(key)) } satisfies EditorSource };
}
const accounts = new Set<string>([routes.account, routes.editAccount, contactRoute, contactEdit]);
const addresses = new Set<string>([routes.addresses, routes.address, routes.choose, routes.create, routes.edit]);
// 名称只从本次本人目录取。目录页码只作定位，翻页、撤权或顺序变化时不能套用其它组织名称。
export function withBookName(route: ClientRoute, books: ClientRoute["load"]): ClientRoute {
  if (route.id !== routes.books && !addresses.has(route.id)) return route;
  return { ...route, async load(request, scope, life) {
    const page = await route.load(request, scope, life);
    const directory = route.id === routes.books;
    if (!directory && request.params.kind !== "customer") return page;
    const offset = directory ? request.params.offset : request.params.directoryOffset;
    const items = page.items.map(item => {
      const target = item.destination;
      if (!offset || !target || target.params?.kind !== "customer" || !addresses.has(target.routeId)) return item;
      return { ...item, destination: { ...target, params: { ...target.params, directoryOffset: offset } } };
    });
    if (directory) return { ...page, items };
    const { customerId, enterpriseId } = request.params;
    const names = await books({ params: offset ? { offset } : {}, search: "" }, scope, life);
    const row = names.items.find(item => item.destination?.params?.customerId === customerId
      && item.destination.params.enterpriseId === enterpriseId && item.destination.params.kind === "customer");
    const label = row ? row.title + " · " + row.detail : "单位编号 " + customerId + " · 服务企业编号 " + enterpriseId;
    return { ...page, items, description: label + "。" + (page.description ?? "") };
  } };
}
export function websiteProfileRoute(route: ClientRoute, http: ProfileClientRequest, session: ClientSessionPort, allowIdentity: boolean): ClientRoute {
  if (accounts.has(route.id)) return { ...route, load: accountLoad(route.id, http, session, allowIdentity) };
  if (!addresses.has(route.id)) return route;
  return { ...route, load: addressLoad(route.id, http, session),
    actions: route.id === routes.address ? route.actions?.map(action => ({ ...action, pendingScope: "route-target" as const,
      label: { ...action.label, "zh-CN": action.id === "delete-address" ? "停用地址" : "调整默认地址" } })) : route.actions };
}
