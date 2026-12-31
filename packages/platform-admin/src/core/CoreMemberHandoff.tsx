/** 原成员页读取 Core 提供的遗留责任。只定位获权原页面，不办理改派、复制批准或判断结果未提交。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { coreObjectKey, corePageKey, resolveCorePageLocation,
  type CoreMemberHandoffItem, type CoreMemberHandoffObservation } from "@rental-os/core-contracts";
import { usePlatformApplication } from "../application-context";
import { canReadTenantSetup } from "../application-access";
import { useAdminRuntime, useAdminSession } from "../runtime";
import { useLocale } from "../app/locale";
import { ActionButton, Alert, Button, ListSection, Table } from "../components/ui";
import { useCoreManagementApi } from "./management-client";
import { useCoreSession } from "./useCoreSession";

type Props = { memberId: string; memberState?: string; core: { id: string; version?: string }; revision: number };
export function CoreMemberHandoffPanel(props: Props) {
  const runtime = useAdminRuntime(), session = useAdminSession();
  if (!session.sessionVerified || !canReadTenantSetup(session.user)) return null;
  return <MemberHandoff key={JSON.stringify([runtime.currentSessionEpoch(), session.tenant?.tenantId, session.user?.id,
    session.user?.tenantMembership, session.user?.permissions, session.user?.dataScope, session.user?.organizationId, props.memberId, props.memberState,
    props.core.id, props.core.version, props.revision])} {...props} />;
}

function MemberHandoff({ memberId, core }: Props) {
  const runtime = useAdminRuntime(), session = useAdminSession(), api = useCoreManagementApi(), cores = useCoreSession();
  const { pages = new Map() } = usePlatformApplication(), navigate = useNavigate(), { locale } = useLocale();
  const text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const lifetime = useRef<AbortController | null>(null), inFlight = useRef(false);
  useLayoutEffect(() => { const boundary = new AbortController(); lifetime.current = boundary; return () => boundary.abort(); }, []);
  const [observation, setObservation] = useState<CoreMemberHandoffObservation>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const directoryKey = JSON.stringify([cores.data?.tenantId, cores.data?.subjectId, cores.data?.canManageMembers,
    cores.data?.cores.find(entry => entry.core.id === core.id)]);
  const current = useRef({ session, cores, pages, directoryKey }); current.current = { session, cores, pages, directoryKey };
  const directoryCurrent = cores.isCurrent(core.id)
    && cores.data?.cores.find(entry => entry.core.id === core.id)?.core.version === core.version;
  useLayoutEffect(() => { setObservation(undefined); }, [directoryKey, directoryCurrent]);
  const epoch = runtime.currentSessionEpoch();
  const live = () => !lifetime.current?.signal.aborted && runtime.currentSessionEpoch() === epoch
    && runtime.getSession() === current.current.session && current.current.session.sessionVerified
    && canReadTenantSetup(current.current.session.user);
  const read = async () => {
    const boundary = lifetime.current;
    if (!boundary || !live() || !core.version || inFlight.current) throw new Error("member_handoff_unavailable");
    inFlight.current = true; setBusy(true); setObservation(undefined); setFailed(false);
    try {
      const response = await api.memberAssignment({ userId: memberId, coreId: core.id, handoff: { version: core.version } }, boundary.signal);
      if (!live()) return;
      const value = response.handoff;
      if (!value || value.tenantId !== session.tenant?.tenantId || value.userId !== memberId
        || value.coreId !== core.id || value.version !== core.version || value.scope.container
        || value.scope.coreId !== core.id || value.scope.tenantId !== session.tenant?.tenantId)
        throw new Error("member_handoff_mismatch");
      if (value.result.status === "available" && (current.current.directoryKey !== directoryKey || !current.current.cores.isCurrent(core.id)
        || current.current.cores.data?.cores.find(entry => entry.core.id === core.id)?.core.version !== core.version))
        throw new Error("member_handoff_directory_changed");
      setObservation(value);
    } catch (error) {
      if (live()) { setObservation(undefined); setFailed(true); }
      throw error;
    } finally { inFlight.current = false; if (live()) setBusy(false); }
  };
  const path = (item: CoreMemberHandoffItem) => {
    const latest = current.current.cores;
    if (!item.target || !live() || !latest.isCurrent(core.id)
      || latest.data?.cores.find(entry => entry.core.id === core.id)?.core.version !== core.version) return undefined;
    const registry = current.current.pages, page = registry.get(corePageKey(core.id, item.target.pageId));
    if (!page || !latest.canReadPage(page)) return undefined;
    try { return resolveCorePageLocation(registry, { coreId: core.id, ...item.target }); } catch { return undefined; }
  };
  const kind = { pending_work: text("未办事项", "Pending work"), approval: text("审批资格", "Approval responsibility"),
    delegation: text("持续委托", "Delegation"), schedule: text("定时任务", "Scheduled work"),
    service_dependency: text("服务依赖", "Service dependency"), unknown_operation: text("结果待核", "Uncertain operation") };
  const handling = { reassignable: text("可经原流程改派", "Reassign through the original workflow"),
    reapproval_required: text("须重新审批", "New approval required"), reconcile_only: text("仅核原操作", "Reconcile the original operation"),
    nontransferable: text("不可转移", "Not transferable"), manual_review: text("待人工核实", "Manual review required") };
  const result = observation?.result.status === "available" && !directoryCurrent ? undefined : observation?.result;
  const reason = result?.status === "unavailable" ? { unsupported: text("该业务版本尚未提供人员交接来源", "This business version has no member handoff source"),
    scope_required: text("须在获权的原业务范围核对", "Check within the authorized business scope"),
    not_ready: text("原业务绑定或数据版本尚未就绪", "The original business binding or data version is not ready"),
    source_unavailable: text("原责任依据暂时无法核实", "Original responsibility evidence is unavailable"),
    revision_changed: text("成员、业务版本或绑定已变化，请重新核对", "The member, business version or binding changed. Check again") }[result.reason] : undefined;
  return <ListSection title={text("撤权与责任交接", "Access revocation and handoff")}
    extra={core.version && <ActionButton label={text("核对遗留事项", "Check outstanding responsibilities")} intent="review" pending={busy} onAction={read} />}>
    <Alert type="info" title={text("紧急撤权无需等待交接", "Emergency revocation does not wait for handoff")}
      description={text("此处仅读取当前管理人获权的原事项。接收人须另获对象权；原批准、令牌、个人草稿与私聊不转移。结果未明只核原号，不能换人重做。",
        "Only original work readable by the current manager is shown. Recipients need their own object access. Approvals, tokens, private drafts and chats do not transfer. Reconcile uncertain outcomes with the original key.")} />
    {(failed || reason || result?.status === "restricted" || !core.version) && <Alert type="warning"
      title={result?.status === "restricted" ? text("当前管理人无权读取该范围", "The current manager cannot read this scope")
        : reason ?? text("交接事项尚未核实", "Handoff responsibilities are unverified")}
      description={text("未核实不代表没有遗留事项。请由获权负责人在原业务入口追办；账号停用与交接分别处理。",
        "Unverified does not mean no outstanding work. An authorized owner must follow up in the original business workflow. Account deactivation and handoff are separate.")} />}
    {observation && <div>{text("核对时间", "Checked at")}：{new Date(observation.checkedAt).toLocaleString(locale, { hour12: false })}</div>}
    {result?.status === "available" && <>
      <Alert type={result.coverage === "partial" ? "warning" : "info"} title={result.coverage === "partial"
        ? text("仅核到部分责任项", "Only part of the responsibilities was verified")
        : text("已读取当前范围的责任项", "Responsibilities in the current scope were read")}
        description={text("读取清单不代表交接完成。改派、重审、核原结果和未接项追办均继续由原业务流程确认并记录。",
          "Reading the list does not complete a handoff. Reassignment, approval, reconciliation and follow-up remain in the original business workflows.")} />
      <Table<CoreMemberHandoffItem> rowKey={item => JSON.stringify([coreObjectKey(item.reference), item.kind])}
        dataSource={result.items} pagination={false} columns={[
          { title: text("原事项", "Original work"), key: "summary", render: (_, item) => item.summary },
          { title: text("类别", "Category"), key: "kind", render: (_, item) => kind[item.kind] },
          { title: text("处理依据", "Handling"), key: "handling", render: (_, item) => handling[item.handling] },
          { title: text("原责任人", "Original owner"), dataIndex: "ownerId", key: "ownerId" },
          { title: text("原版本", "Original revision"), key: "revision", render: (_, item) => item.reference.revision },
          { title: text("操作", "Actions"), key: "actions", render: (_, item) => path(item) && <Button onClick={() => {
            const target = path(item); if (target) navigate(target);
          }}>{text("在原业务查看", "View original work")}</Button> }
        ]} />
    </>}
  </ListSection>;
}
