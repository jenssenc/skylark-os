/** 本人目录只读发现准确模板；选用后交原Core组件，工作台不创建另一任务或调度器。 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { corePageKey, corePageText } from "@rental-os/core-contracts";
import { CORE_AI_MEMBER_COLLABORATIONS_HTTP as route } from "@rental-os/core-contracts/ai/http";
import { coreAiCollaborationConfigurationKey, type CoreAiMemberCollaboration } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { useAdminRuntime, useAdminSession, isTransientRefreshError } from "../../runtime";
import { usePlatformApplication } from "../../application-context";
import { useCoreSession } from "../../core/useCoreSession";
import { useLocale } from "../../app/locale";
import { ActionButton, Alert, Button, ListSection } from "../../components/ui";
import { agentTaskContainerKeyForCore } from "./agent-task-sources";
import type { AgentCollaborationContribution } from "./agent-collaboration-types";
import { useAgentTaskReadExpiry } from "./useAgentTaskReadExpiry";

type Selection = { key: string; basis: string; source: Readonly<AgentCollaborationContribution>; retired: boolean };
export function AgentCollaborationChoices() {
  const options = usePlatformApplication(), runtime = useAdminRuntime(), session = useAdminSession(), cores = useCoreSession();
  const client = useQueryClient();
  const { locale } = useLocale(), text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const epoch = runtime.currentSessionEpoch(), tenantId = session.tenant?.tenantId, subjectId = session.user?.id;
  const [selected, setSelected] = useState<Selection>();
  const alive = useRef(true);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => {
    const now = runtime.getSession();
    return alive.current && Boolean(tenantId && subjectId) && now.sessionVerified && !now.user?.isSaasAdmin
      && runtime.currentSessionEpoch() === epoch && now.tenant?.tenantId === tenantId && now.user?.id === subjectId;
  };
  const scopeOf = (entry: Readonly<AgentCollaborationContribution>) => {
    const page = options.pages?.get(corePageKey(entry.reference.coreId, entry.pageId));
    if (!current() || !page || !cores.isCurrent(entry.reference.coreId) || !cores.canAccess(entry.reference.coreId, page.definition.permissions)) return null;
    try { return agentTaskContainerKeyForCore(cores.data?.cores.find(item => item.core.id === entry.reference.coreId)?.core.scope,
      options.getCoreContainer?.(entry.reference.coreId, entry.pageId)); }
    catch { return null; }
  };
  const entries = options.collaborationEntries ?? [], byCore = new Map<string, Readonly<AgentCollaborationContribution>[]>();
  for (const entry of entries) if (scopeOf(entry) !== null) byCore.set(entry.reference.coreId, [...byCore.get(entry.reference.coreId) ?? [], entry]);
  const materialOf = (coreId: string, items: readonly Readonly<AgentCollaborationContribution>[]) =>
    JSON.stringify([cores.data?.cores.find(item => item.core.id === coreId), items.map(item => [item.reference, item.pageId, scopeOf(item)])]);
  const descriptors = [...byCore].map(([coreId, items]) => {
    const material = materialOf(coreId, items);
    return { coreId, items, material, key: ["agent-member-collaborations", epoch, tenantId, subjectId, coreId, material] };
  });
  const queries = useQueries({ queries: descriptors.map(descriptor => ({
    queryKey: descriptor.key,
    retry: false, gcTime: 0, refetchOnWindowFocus: "always" as const,
    refetchIntervalInBackground: false,
    refetchInterval: (query: { state: { error: unknown } }) => query.state.error && !isTransientRefreshError(query.state.error) ? false : 30_000,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const active = AbortSignal.any([signal, runtime.currentSessionSignal()]);
      const assertCurrent = () => {
        if (active.aborted || !current() || descriptor.items.some(item => scopeOf(item) === null)
          || materialOf(descriptor.coreId, descriptor.items) !== descriptor.material)
          throw new DOMException("原协作目录范围已变化", "AbortError");
      };
      assertCurrent();
      const observed = route.response.parse(await runtime.request("/" + route.path, {
        method: "post", data: route.request.parse({ coreId: descriptor.coreId }), signal: active }));
      assertCurrent();
      const keys = observed.collaborations.map(item => coreAiCollaborationConfigurationKey(item.reference));
      if (observed.tenantId !== tenantId || observed.subjectId !== subjectId || observed.coreId !== descriptor.coreId
        || !observed.supported && keys.length || new Set(keys).size !== keys.length
        || observed.collaborations.some(item => item.reference.coreId !== descriptor.coreId)) throw Error("协作目录与本人来源不一致");
      return observed;
    },
  })) });
  type Binding = { entry: Readonly<AgentCollaborationContribution>; member: CoreAiMemberCollaboration; basis: string;
    scope: string; queryKey: readonly unknown[]; observation: NonNullable<(typeof queries)[number]["data"]> };
  const bindings = new Map<string, Binding>();
  descriptors.forEach((descriptor, index) => {
    const query = queries[index];
    if (query.isFetching || query.error || !query.data?.supported) return;
    for (const member of query.data.collaborations) {
      const key = coreAiCollaborationConfigurationKey(member.reference), entry = descriptor.items.find(item => coreAiCollaborationConfigurationKey(item.reference) === key);
      const scope = entry && scopeOf(entry);
      if (entry && scope != null && new Date(member.expiresAt).getTime() > Date.now())
        bindings.set(key, { entry, member, scope, queryKey: descriptor.key, observation: query.data,
          basis: JSON.stringify([epoch, tenantId, subjectId, descriptor.material, member]) });
    }
  });
  const active = useRef(bindings); active.current = bindings;
  if (selected && (active.current.get(selected.key)?.basis !== selected.basis || active.current.get(selected.key)?.entry !== selected.source)) selected.retired = true;
  const nextExpiry = Math.min(...[...bindings.values()].map(value => new Date(value.member.expiresAt).getTime()));
  const deadline = useMemo(() => performance.now() + Math.max(0, nextExpiry - Date.now()), [nextExpiry]);
  useAgentTaskReadExpiry(deadline, () => undefined);
  const isCurrent = (choice: Selection) => {
    const binding = active.current.get(choice.key);
    const query = binding && client.getQueryState(binding.queryKey);
    if (choice.retired || !binding || binding.entry !== choice.source || !current() || scopeOf(binding.entry) !== binding.scope || binding.basis !== choice.basis
      || !query || query.error || query.isInvalidated || query.fetchStatus !== "idle" || query.data !== binding.observation
      || new Date(binding.member.expiresAt).getTime() <= Date.now()) { choice.retired = true; return false; }
    return true;
  };
  if (!entries.length || !current()) return null;
  const binding = selected && isCurrent(selected) ? bindings.get(selected.key) : undefined, Panel = binding?.entry.Panel;
  const quantity = (value: CoreAiMemberCollaboration["limits"]["model"]["total"]) => value.unit === "money" ? value.amount + " " + value.currency : value.value + " " + value.unit;
  return <ListSection title={text("获准协作", "Available collaborations")}>
    <p>{text("单助手入口保持不变。只有明确获分配且当前可用的模板可在原办理组件中选用；查看不会启动分析或写入。", "Single-assistant entries remain available. Select a currently assigned template in its original workflow. Viewing does not start analysis or write business data.")}</p>
    {descriptors.map((descriptor, index) => {
      const query = queries[index];
      return query.error ? <Alert key={descriptor.coreId} type="warning" title={text("此业务的协作目录暂不可核实", "This application's collaboration directory cannot be verified")}
        action={<ActionButton variant="secondary" label={text("重新核对", "Retry")} onAction={() => query.refetch()} />} />
        : query.isPending || query.isFetching ? <p key={descriptor.coreId} role="status">{text("正在核对协作范围…", "Checking collaboration access…")}</p>
          : query.data?.supported === false ? <p key={descriptor.coreId}>{text("此宿主未连接原协作配置，单助手与原结果读取保留。", "Original collaboration settings are not connected. Single-assistant and original-result reads remain available.")}</p> : null;
    })}
    {queries.length > 0 && <ActionButton variant="secondary" label={text("重新读取协作目录", "Reload collaboration directory")}
      onAction={() => Promise.all(queries.map(query => query.refetch()))} />}
    {[...bindings].map(([key, value]) => <div key={key}>
      <strong>{corePageText(value.member.title, locale)} · v{value.member.reference.version}</strong>
      <p>{value.member.reference.coreId} · {value.member.reference.id}</p>
      <p>{text("配置修订 ", "Configuration revision ")}{value.member.configurationRevision} · {text("模型总预算 ", "Total model budget ")}{quantity(value.member.limits.model.total)}</p>
      <p>{text("任务总上限：", "Task limits: ")}{value.member.limits.resources.total.steps}{text(" 步骤 · ", " steps · ")}
        {value.member.limits.resources.total.calls}{text(" 工具调用 · ", " tool calls · ")}
        {value.member.limits.resources.total.active_ms} ms · {value.member.limits.resources.total.output_bytes}{text(" 字节", " bytes")}</p>
      <p>{value.member.nodes.map(node => corePageText(node.title, locale) + " · " + node.role.id + "@" + node.role.version).join("；")}</p>
      <Button onClick={() => {
        const choice = { key, basis: value.basis, source: value.entry, retired: false };
        if (isCurrent(choice)) setSelected(choice);
      }}>{text("选用此协作", "Use this collaboration")}</Button>
    </div>)}
    {!bindings.size && !queries.some(query => query.isPending || query.isFetching || query.error) && <p>{text("当前没有可选的获权协作，请核对模板分配、技能、版本及业务范围。", "No authorized collaborations are available. Check template assignments, skills, versions and business access.")}</p>}
    {Panel && selected && binding && <Panel key={binding.basis} collaboration={binding.member} isCurrent={() => isCurrent(selected)} />}
  </ListSection>;
}
