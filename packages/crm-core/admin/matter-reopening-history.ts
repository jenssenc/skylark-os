/** 沿原事项历史定位查看修订所属的一次结案与复开。不读当前其他事项，不重建历史或推定交付。 */
import { CrmMatterHistorySchema, type CrmMatter, type CrmMatterVersion } from "@rental-os/crm-core/contracts";

export type MatterReopeningHistory = { closure: CrmMatterVersion; reopening?: CrmMatterVersion };
export type MatterReopenReview = { matterId: string; revision: number; closureRevision: number; reason: string };
export function matterReopenReviewed(review: MatterReopenReview | undefined, row: CrmMatter, reason: string) {
  return Boolean(row.state === "resolved" && review?.matterId === row.id && review.revision === row.revision
    && review.closureRevision <= row.revision && review.reason === reason.trim() && review.reason);
}

export async function readMatterReopeningHistory(row: CrmMatter,
  read: (query: { before?: number; limit: number }) => Promise<unknown>): Promise<MatterReopeningHistory | null> {
  let expected = row.revision, before = row.revision < Number.MAX_SAFE_INTEGER ? row.revision + 1 : undefined;
  let reopening: CrmMatterVersion | undefined, resolution = row.state === "resolved" ? row.resolution : undefined;
  if (row.state === "resolved" && !resolution) throw Error("Original closure evidence unavailable");
  for (;;) {
    const page = CrmMatterHistorySchema.parse(await read({ before, limit: 50 }));
    for (const version of page.entries) {
      const original = version.matter;
      // 连续原修订才能证明最近一次结案。不能跳过缺失页，借较早的合法结案填补本轮。
      if (original.id !== row.id || original.revision !== expected--
        || original.revision === row.revision && original.state !== row.state) throw Error("Original matter history changed or incomplete");
      if (row.state === "open" && !reopening) {
        if (version.action === "reopen") {
          if (original.state !== "open" || original.resolution || !version.reason?.trim()) throw Error("Original reopening evidence unavailable");
          reopening = version;
        } else if (original.state !== "open" || version.action === "resolve") throw Error("Original reopening revision unavailable");
        continue;
      }
      if (original.state !== "resolved" || !original.resolution) throw Error("Original closure revision unavailable");
      resolution ??= original.resolution;
      if (JSON.stringify(original.resolution) !== JSON.stringify(resolution)) throw Error("Original closure evidence changed");
      if (version.action === "resolve") return { closure: version, reopening };
    }
    const last = page.entries.at(-1)?.matter.revision;
    if (page.next === undefined) {
      if (row.state === "resolved" || reopening || expected !== 0) throw Error("Original closure history unavailable");
      return null;
    }
    if (!last || page.next !== last || expected < 1) throw Error("Original history cursor unavailable");
    before = page.next;
  }
}
