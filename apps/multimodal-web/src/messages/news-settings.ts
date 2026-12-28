/** 只补充本人原订阅的范围和保存时间。分类目录不可读时沿原控制页降级，原动作、收据和版本依据不变。 */
import { z } from "zod";
import { messageTime } from "./inbox-received-range";
import { ClientError } from "@rental-os/platform-client-contracts";
import { createPublishingClientPort, type PublishingClientRequest } from "@rental-os/multimodal-core/client-publishing";

const setting = z.object({ subscription: z.object({ topic: z.literal("news"), enabled: z.boolean(),
  revision: z.number().int().positive(), updatedAt: z.string().datetime(),
  categoryIds: z.array(z.string().uuid()).min(1).max(30).nullish() }).nullable() });

export function websitePublishingPort(http: PublishingClientRequest): ReturnType<typeof createPublishingClientPort> {
  return { ...createPublishingClientPort(http), async news(request, scope, lifetime) {
    let original: unknown;
    const source = createPublishingClientPort({ async request(path, options, current) {
      lifetime.assertCurrent();
      if (current !== lifetime || options.method !== "get" || !["/my/messages/news-subscription", "/my/messages/news-subscription-control"].includes(path))
        throw new ClientError("denied");
      original = await http.request(path, options, current);
      lifetime.assertCurrent();
      return original;
    } });
    const page = await source.news(request, scope, lifetime);
    lifetime.assertCurrent();
    const basis = JSON.parse(page.actionBasis ?? "null");
    if (basis?.stopOnly) return page;
    const { subscription } = setting.parse(original);
    if ((subscription?.revision ?? 0) !== basis?.revision) throw new ClientError("unavailable");
    const description = "勾选指定分类，或选择全部分类以接收以后新增的分类。停用后保留原范围。";
    if (!subscription) return { ...page, description };
    const { categoryIds, enabled, revision, updatedAt } = subscription;
    // 只展示本次目录可读的名称，不能把当前恰好全选的有限清单误称为订阅全部。
    const selected = new Set(categoryIds);
    const retained = page.items.filter(row => selected.has(row.id));
    const missing = selected.size - retained.length;
    const range = categoryIds ? [retained.map(row => row.title).join("、"), missing > 0 && (missing + " 项已不可选")].filter(Boolean).join("，")
      : "全部分类（含新增分类）";
    return { ...page, description, items: [...page.items.map(row => {
      if (row.id === "state" && !enabled) return { ...row, title: "已停用新闻订阅" };
      if (!enabled && selected.has(row.id)) return { ...row, status: "已选择" };
      return row;
    }), { id: "scope", title: enabled ? "当前订阅范围" : "停用前的订阅范围",
      detail: range + " · 第 " + revision + " 版 · 保存于 " + messageTime(updatedAt) }] };
  } };
}
