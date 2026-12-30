/** 只在本次获权会话内保留答复清单定位，不保存正文或执行结果，不授予读取与写入权。 */
import { useLayoutEffect, useState } from "react";
import { useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { useAdminRuntime, useAdminSession, type AdminRuntime } from "@rental-os/platform-admin/runtime";
import { CRM_CORE_ID, CrmIdSchema, CrmPromiseInboxQuerySchema, type CrmMatterScope, type CrmPromiseInboxQuery } from "@rental-os/crm-core/contracts";

type Kind = CrmMatterScope["objectType"];
export type PromiseListReturn = { filter: CrmPromiseInboxQuery["filter"];
  pages: NonNullable<CrmPromiseInboxQuery["after"]>[]; focusId: string };
type Stored = { signal: AbortSignal; scope: string; lists: Partial<Record<Kind, PromiseListReturn>> };
const browsing = new WeakMap<AdminRuntime, Stored>();

export function usePromiseListReturn(objectType: Kind, enabled: boolean) {
  const runtime = useAdminRuntime(), host = useCorePageHost(), session = useCoreSession(), { tenant, user } = useAdminSession();
  const signal = runtime.currentSessionSignal(), entry = session.data?.cores.find(row => row.core.id === CRM_CORE_ID);
  const scope = entry && host.binding && tenant?.tenantId && user?.id ? JSON.stringify([runtime.currentSessionEpoch(), tenant.tenantId, user.id,
    entry.grant, entry.assignment, entry.admission, entry.permissions, host.binding]) : undefined;
  const current = () => enabled && scope && !signal.aborted && runtime.currentSessionSignal() === signal
    && runtime.getSession().tenant?.tenantId === tenant?.tenantId && runtime.getSession().user?.id === user?.id
    && session.isCurrent(CRM_CORE_ID) && host.canAccess(CRM_CORE_ID, [{ resource: objectType, action: "read" }]);
  const [initial] = useState(() => {
    const saved = browsing.get(runtime);
    return current() && saved?.signal === signal && saved.scope === scope ? saved.lists[objectType] : undefined;
  });
  // 只消费本次打开前保存的定位。StrictMode 重入不能移除另一次导航保存的新定位。
  useLayoutEffect(() => {
    const saved = browsing.get(runtime);
    if (initial && saved?.signal === signal && saved.scope === scope && saved.lists[objectType] === initial)
      delete saved.lists[objectType];
  }, [initial, runtime, signal, scope, objectType]);
  return { initial, remember(value: PromiseListReturn) {
    if (!current() || !scope) return;
    const query = CrmPromiseInboxQuerySchema.parse({ filter: value.filter, limit: 5 });
    const focusId = CrmIdSchema.parse(value.focusId);
    const pages = value.pages.map(after => CrmPromiseInboxQuerySchema.shape.after.unwrap().parse(after));
    let saved = browsing.get(runtime);
    if (!saved || saved.signal !== signal) {
      saved = { signal, scope, lists: {} };
      browsing.set(runtime, saved);
      signal.addEventListener("abort", () => { if (browsing.get(runtime)?.signal === signal) browsing.delete(runtime); }, { once: true });
    } else if (saved.scope !== scope) {
      saved.scope = scope;
      saved.lists = {};
    }
    saved.lists[objectType] = { filter: query.filter, pages, focusId };
  } };
}
