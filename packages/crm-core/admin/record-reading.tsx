/** 本人工作与客户详情共用的短期观察。各来源独立核对，不保留过期或失败前的数据。 */
import { useLayoutEffect, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, useCorePageHost, useCoreRequest, useLocale, useOriginalTaskReadExpiry } from "@rental-os/platform-admin/core";
import { Button, QueryState } from "@rental-os/platform-admin/ui";

export const visible = () => !document.hidden && navigator.onLine;
export function subscribe(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("online", refresh);
  window.addEventListener("offline", refresh);
  return () => {
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("online", refresh);
    window.removeEventListener("offline", refresh);
  };
}
export function useLabels() {
  const { locale } = useLocale();
  return { text: (zh: string, en: string) => locale === "en-US" ? en : zh,
    time: (iso: string, timeZone?: string) => new Date(iso).toLocaleString(locale, { dateStyle: "medium",
      timeStyle: timeZone ? "long" : "short", ...(timeZone ? { timeZone } : {}) }) };
}

export function Reading<T>({ title, path, body, method = "post", schema, children, filters, scope, matches, unavailable, onUnavailable, validUntil }: {
  scope?: string; matches?(data: T): boolean; unavailable?: ReactNode; onUnavailable?(): void;
  /** 原来源可见期只收窄公共窗口。以请求开始的单调时钟计算，不受本机时钟偏差或传输耗时放宽。 */
  validUntil?(data: T, startedAt: number): number;
  title: string; path: string; body?: object; method?: "post" | "get";
  schema: z.ZodType<T>; children(data: T): ReactNode; filters?: ReactNode;
}) {
  const host = useCorePageHost(), { request, queryKey } = useCoreRequest(), { text } = useLabels();
  const query = useQuery({ queryKey: [...queryKey, "briefing", host.lifetimeKey, scope, method, path, body], retry: false, gcTime: 0,
    refetchOnMount: "always", refetchOnWindowFocus: "always", meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const startedAt = performance.now();
      const data = schema.parse(await request(path, { method, ...(method === "post" ? { data: body } : {}), signal, retryAuthentication: false }));
      const deadline = Math.min(startedAt + ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, validUntil?.(data, startedAt) ?? Infinity);
      if ((matches && !matches(data)) || signal.aborted || !visible() || !(performance.now() < deadline)) throw new Error("CRM observation expired");
      return { data, deadline };
    } });
  const deadline = query.data?.deadline ?? Infinity;
  const reload = () => query.refetch();
  useOriginalTaskReadExpiry(deadline, () => { if (visible() && query.isSuccess && !query.isFetching) void reload(); });
  // 依赖本次选择的页面可先撤下旧观察，再由独立来源重读。失败仍沿原错误分支展示。
  useLayoutEffect(() => { if (query.error) onUnavailable?.(); }, [query.error, onUnavailable]);
  return <section className="crm-uxd-card" aria-label={title}>
    <div className="crm-followup-head"><h2 className="crm-uxd-card-title">{title}</h2>
      <Button onClick={reload} disabled={query.isFetching}>{text("重新核对", "Recheck")}</Button></div>
    {filters}
    {query.error && unavailable ? unavailable : <QueryState loading={query.isFetching} error={query.error} onRetry={reload}>
      {query.isSuccess && !query.isFetching && performance.now() < deadline && children(query.data.data)}
    </QueryState>}
  </section>;
}
