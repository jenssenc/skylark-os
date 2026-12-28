/** 从原订单主动核对来源。没有受权的关联时，保留订单原有操作。 */
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button } from "@rental-os/platform-admin/ui";
import { createRentalStaffWaitlistApi } from "../../clients/waitlist";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { RENTAL_ORDER_PAGES } from "./pages";

export function useWaitlistClient() {
  const { requestOriginal } = useRentalOrderContext();
  return createRentalStaffWaitlistApi({ request: (path, options) => requestOriginal(path, {
    method: options?.method === "POST" ? "post" : "get", data: options?.data, retryAuthentication: false,
    headers: options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined
  }) });
}
export type WaitlistClient = ReturnType<typeof useWaitlistClient>;
export const planLabels = { original: "原清单方案", reschedule: "改期方案", location: "其他履约地点", substitute: "替代型号" };

export function WaitlistOrderSource({ orderId }: { orderId: string }) {
  const { session, getSession, runtime } = useRentalOrderContext();
  const host = useCorePageHost(), { t, locale } = useLocale(), client = useWaitlistClient();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const page = RENTAL_ORDER_PAGES.waitlistDetail;
  const available = () => {
    const user = getSession();
    return user.sessionVerified && user.authenticated && scope === rentalOrderSessionIdentity(user, runtime.currentSessionEpoch())
      && host.canAccess("rental", page.permissions) && user.hasPermission("rental-os:member:view") && user.hasPermission("rental-os:order:view");
  };
  const query = useQuery({ queryKey: ["rental-core", "waitlist-source", scope, orderId], gcTime: 0, enabled: false,
    retry: false, meta: { liveRefresh: false }, queryFn: async () => {
      if (!available()) throw new Error(t("候补读取受限"));
      const value = await client.orderSource(orderId);
      if (!available() || value.orderId !== orderId || !Number.isFinite(Date.parse(value.observedAt)) || !(value.kind in planLabels)
        || !(value.source === "instant" || value.source === "intent" && /^[A-Za-z0-9_.:-]{1,191}$/u.test(value.intentId) && value.revision > 0))
        throw new Error(t("候补范围已变化"));
      return value;
    } });
  if (!available()) return null;
  const source = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  return <div>
    <ActionButton label={t("核对找货来源")} variant="secondary" pending={query.isFetching} onAction={async () => { await query.refetch(); }} />
    {query.isError && <Alert type="warning" title={t("暂未查到可核对的找货来源")} />}
    {source && <Alert type="info" title={t(source.source === "instant" ? "当次找货成交" : "候补成交")}
      description={t(planLabels[source.kind]) + " · " + new Date(source.observedAt).toLocaleString(locale)}
      action={source.source === "intent" && <Button onClick={() => {
        if (available()) host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id, params: { intentId: source.intentId } }));
      }}>{t("候补详情")} · {t("修订")} {source.revision}</Button>} />}
  </div>;
}
