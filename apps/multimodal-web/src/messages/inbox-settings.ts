/** 原客户读口负责解码和授权。列表开关只保存同次读取的主题与版本，不能用准备时的新版本替换所见依据。 */
import { z } from "zod";
import { messageTime } from "./inbox-received-range";
import { ClientError, type ClientRoute } from "@rental-os/platform-client-contracts";
import { createCustomerCommunicationClientRoutes, CUSTOMER_COMMUNICATION_ROUTES as routes,
  type CustomerCommunicationClientRequest, type CustomerSupportNavigation } from "@rental-os/multimodal-core/client-communications";

const topic = z.string().min(1).max(64);
const setting = z.object({ topic, revision: z.number().int().nonnegative(), enabled: z.boolean() });
const settings = z.array(setting);
const message = z.object({ id: z.string().uuid(), revision: z.number().int().positive(), eventId: z.string().min(1).max(128),
  receivedAt: z.string().datetime(),
  readAt: z.string().datetime().nullable(), archivedAt: z.string().datetime().nullable(),
  state: z.enum(["available", "withdrawn", "expired"]).optional(), importance: z.enum(["normal", "important"]).optional(),
  source: z.object({ id: z.string().uuid(), revision: z.number().int().positive() }), enterpriseId: z.string().uuid().nullable(),
  text: z.string().nullish() });
function messageContext(row: z.infer<typeof message>) {
  if (row.state === "withdrawn" || row.state === "expired") return;
  return [row.enterpriseId && "关联企业 " + row.enterpriseId, "原业务编号 " + row.source.id + " · 第 " + row.source.revision + " 版"].filter(Boolean).join(" · ");
}

export function websiteCommunicationRoutes(http: CustomerCommunicationClientRequest, navigation: CustomerSupportNavigation) {
  return createCustomerCommunicationClientRoutes(http, navigation).map((route): ClientRoute => {
    if (route.id !== routes.subscriptions && route.id !== routes.message && route.id !== routes.inbox) return route;
    return { ...route, async load(request, scope, life) {
      let raw: unknown, reads = 0;
      const path = route.id === routes.subscriptions ? "/my/messages/subscriptions"
        : route.id === routes.inbox ? "/my/messages/inbox" : "/my/messages/inbox/" + request.params.id;
      const source = createCustomerCommunicationClientRoutes({ async request(url, options, current) {
        life.assertCurrent();
        if (current !== life || url !== path || options.method !== "get" || ++reads !== 1) throw new ClientError("denied");
        raw = await http.request(url, options, current);
        life.assertCurrent(); return raw;
      } }, navigation).find(row => row.id === route.id);
      if (!source) throw new ClientError("unavailable");
      const page = await source.load(request, scope, life);
      life.assertCurrent();
      if (reads !== 1) throw new ClientError("unavailable");
      if (route.id === routes.inbox) {
        const { rows } = z.object({ rows: z.array(message) }).parse(raw);
        const messages = new Map(rows.map(row => [row.id, row]));
        if (messages.size !== rows.length) throw new ClientError("unavailable");
        return { ...page, items: page.items.map(item => {
          if (item.destination?.routeId !== routes.message) return item;
          const row = messages.get(item.id);
          if (!row || item.destination.params?.id !== row.id) throw new ClientError("unavailable");
          const context = messageContext(row);
          const received = item.detail?.replace(row.receivedAt, messageTime(row.receivedAt));
          if (!context) return { ...item, title: row.state === "withdrawn" ? "通知已撤回" : "通知已失效", detail: received };
          const text = Array.from(row.text?.trim().replace(/\s+/gu, " ") ?? "");
          const summary = text.slice(0, 90).join("") + (text.length > 90 ? "…" : "");
          const importance = row.importance === "important" ? "重要" : row.importance === "normal" ? "普通" : undefined;
          return { ...item, status: [importance, item.status].filter(Boolean).join(" · "),
            detail: [summary, received, context].filter(Boolean).join("\n") };
        }) };
      }
      if (route.id === routes.message) {
        const value = message.parse(raw), basis = JSON.parse(page.actionBasis ?? "null");
        if (value.id !== request.params.id || basis?.id !== value.id || basis.revision !== value.revision) throw new ClientError("unavailable");
        const context = messageContext(value);
        const items = page.items.map(item => (item.id === "received" || item.id === "occurred") && item.detail
          ? { ...item, detail: messageTime(item.detail) } : item);
        // 个人收件号、源事件号和业务版本各自独立。撤回或失效后不沿旧通知暴露业务定位。
        if (context) {
          items.push({ id: "source-reference", title: "消息来源", detail: context });
          items.push({ id: "message-reference", title: "收件记录号", detail: value.id });
          if (/^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/u.test(value.eventId))
            items.push({ id: "event-reference", title: "源事件号", detail: value.eventId });
        }
        return { ...page, items,
          availableActionIds: [value.readAt ? "unread" : "read", value.archivedAt ? "restore" : "archive", "clear"]
          .filter(id => page.availableActionIds?.includes(id) !== false) };
      }
      const { rows } = z.object({ rows: z.array(setting.extend({ updatedAt: z.string().datetime().nullable() })) }).parse(raw);
      if (new Set(rows.map(row => row.topic)).size !== rows.length || rows.some(row => !page.items.some(item =>
        item.id === row.topic && item.destination?.routeId === routes.subscription && item.destination.params?.topic === row.topic)))
        throw new ClientError("unavailable");
      return { ...page, actionBasis: JSON.stringify(settings.parse(rows)), items: page.items.map(item => {
        const row = rows.find(value => value.topic === item.id);
        return row ? { ...item, detail: row.updatedAt ? "保存于 " + messageTime(row.updatedAt) : "尚无个人覆盖设置" } : item;
      }) };
    } };
  });
}

export function selectedSubscription(basis: string | undefined, values: Readonly<Record<string, string>>) {
  const rows = settings.parse(JSON.parse(basis ?? "null")), id = topic.parse(values.topic);
  const selected = rows.filter(row => row.topic === id);
  const enabled = ["1", "true"].includes(z.enum(["1", "0", "true", "false"]).parse(values.enabled));
  if (selected.length !== 1 || selected[0].enabled === enabled) throw new ClientError("unavailable");
  return { request: { params: { topic: id }, search: "", actionBasis: JSON.stringify(selected[0]) }, enabled };
}

export function subscriptionDetail(route: ClientRoute): ClientRoute {
  return { ...route, async load(request, scope, life) {
    const page = await route.load(request, scope, life); life.assertCurrent();
    const row = setting.parse(JSON.parse(page.actionBasis ?? "null"));
    if (row.topic !== request.params.topic) throw new ClientError("unavailable");
    const next = row.enabled ? "disable" : "enable";
    return { ...page, availableActionIds: page.availableActionIds?.includes(next) === false ? [] : [next],
      items: [...page.items, { id: "all-topics", title: "返回业务通知设置", destination: { routeId: routes.subscriptions } }] };
  } };
}
