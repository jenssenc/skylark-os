/** 成员分配页只核首笔办理状态；业务正文与原操作仍由成员在原业务页读取。 */
import { useLayoutEffect, useRef, useState } from "react";
import type { CoreMemberFirstResult } from "@rental-os/core-contracts";
import { useAdminRuntime, useAdminSession } from "../runtime";
import { useLocale } from "../app/locale";
import { ActionButton, Alert } from "../components/ui";
import { useCoreManagementApi } from "./management-client";

export function CoreMemberFirstResultPanel({ memberId, core, revision, onObserved }: { memberId: string;
  core: { id: string; version?: string }; revision: number; onObserved?(status: CoreMemberFirstResult | undefined): void }) {
  const { currentSessionEpoch } = useAdminRuntime(), { tenant } = useAdminSession();
  const api = useCoreManagementApi(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => { const boundary = new AbortController(); lifetime.current = boundary; return () => boundary.abort(); }, []);
  const [result, setResult] = useState<{ status: CoreMemberFirstResult; checkedAt: string }>();
  const [busy, setBusy] = useState(false);
  const read = async () => {
    const boundary = lifetime.current, epoch = currentSessionEpoch();
    if (!boundary || boundary.signal.aborted || !core.version || busy) throw new Error("member_first_result_unavailable");
    setBusy(true); setResult(undefined); onObserved?.(undefined);
    try {
      const observed = await api.memberAssignment({ userId: memberId, coreId: core.id, firstResult: { version: core.version, revision } }, boundary.signal);
      if (boundary.signal.aborted || currentSessionEpoch() !== epoch) return;
      if (observed.status !== "recorded" || observed.assignment.tenantId !== tenant?.tenantId
        || observed.assignment.userId !== memberId || observed.assignment.coreId !== core.id
        || observed.assignment.state !== "assigned" || observed.assignment.revision !== revision)
        throw new Error("member_first_result_mismatch");
      const status = observed.firstResult ?? "unavailable";
      setResult({ status, checkedAt: new Date().toISOString() }); onObserved?.(status);
    } catch (error) {
      if (!boundary.signal.aborted && currentSessionEpoch() === epoch) {
        setResult({ status: "unavailable", checkedAt: new Date().toISOString() });
        onObserved?.("unavailable");
      }
      throw error;
    } finally { if (!boundary.signal.aborted && currentSessionEpoch() === epoch) setBusy(false); }
  };
  const labels = {
    verified: [text("已核回首笔办理", "First business result verified"), text("已核对该成员的原业务结果。此处只显示核对状态。", "The member’s original business result was verified. Only its status is shown here.")],
    pending: [text("尚未核到正式办理", "No completed business result verified"), text("登录或编辑草稿不计完成。结果未明时，请由成员在原业务页核对，勿重复提交。", "Signing in or editing a draft does not count. If an outcome is uncertain, the member must check the original business page before submitting again.")],
    not_ready: [text("业务尚未就绪", "Business setup is incomplete"), text("请在企业启用清单核对业务配置与绑定。", "Check business configuration and bindings in the tenant setup checklist.")],
    restricted: [text("成员当前无权核对", "The member does not currently have access"), text("请核对账号状态、业务分配和当前读取权限。", "Check the account, business assignment and current read access.")],
    unavailable: [text("暂时无法核实首次办理", "The first business result cannot be verified"), text("该版本未提供核对依据或原结果暂不可查。成员可在获权的原业务页核对。", "This version has no verification source or the original result is unavailable. The member can check the original business page with current access.")]
  };
  return <Alert type={result?.status === "verified" ? "success" : result ? "warning" : "info"}
    title={result ? labels[result.status][0] : text("核对首次办理", "Verify the first business result")}
    description={<>{!core.version ? text("业务版本尚未核定，请刷新当前目录。", "The business version is unconfirmed. Refresh the current catalogue.")
      : result ? labels[result.status][1] : text("由成员本人登录并办一笔获准业务，再核对原结果。未启用模型时可使用原业务页面。", "The member signs in, completes authorized business and reads the original result. The original business page is available without a model.")}
      {result && <div>{text("核对时间", "Checked at")}：{new Date(result.checkedAt).toLocaleString(locale, { hour12: false })}</div>}</>}
    action={core.version && <ActionButton label={text("核对首次办理", "Verify first result")} intent="review" pending={busy} onAction={read} />} />;
}
