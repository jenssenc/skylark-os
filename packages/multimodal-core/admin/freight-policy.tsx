/** 沿承运任务原发布版本切换线路工具，混合发布保留其他工具和预算。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { canManagePublicResource } from "@rental-os/platform-admin/access/permissions";
import { useAdminRuntime, useAdminSession } from "@rental-os/platform-admin/runtime";
import { ListSection, QueryState, useCorePageHost, useCoreRequest, useOriginalTaskReadLifetime } from "@rental-os/platform-admin/core";
import { ActionButton, Alert, ConfirmAction, RecordFacts, Select } from "@rental-os/platform-admin/ui";
import { freightHttp, freightTool, type FreightPolicyOutcome } from "../src/ai/transport/workbench-contracts";
import { useFreightOperation } from "./freight-journal";
import { at } from "./transport-resources/shared";

export function FreightPolicySettings() {
  const session = useAdminSession(), host = useCorePageHost();
  const lifetime = useOriginalTaskReadLifetime(useAdminRuntime());
  if (!session.user || !lifetime.visible || !canManagePublicResource(session.user, "tenant", "system:params:manage")
    || !host.canAccess("multimodal", [{ resource: "enterprise", action: "read" }])) return null;
  return <Publication key={host.lifetimeKey + lifetime.revision} current={lifetime.current} />;
}
function Publication({ current }: { current(): boolean }) {
  const { request, queryKey } = useCoreRequest();
  const operation = useFreightOperation<FreightPolicyOutcome>("policy", current);
  const [days, setDays] = useState(7);
  const query = useQuery({ queryKey: [...queryKey, "freight-policy"], meta: { liveRefresh: false }, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => freightHttp.freightPolicy.response.parse(await request("/" + freightHttp.freightPolicy.path,
      { method: "post", data: {}, signal })) });
  const policy = query.isFetching || query.error ? undefined : query.data;
  const mixed = policy?.tools.some(tool => tool !== freightTool.code);
  const locked = operation.busy || !!operation.pending || operation.blocked || !policy;
  const change = async (enabled: boolean) => {
    if (locked || !policy || !current()) throw Error("AI_SCOPE_CHANGED");
    const expiresAt = !enabled || mixed ? policy.expiresAt : new Date(Date.now() + days * 86400000).toISOString();
    if (!expiresAt) throw Error("AI_REVISION_CONFLICT");
    await operation.run("submit", async (operationId, signal) => {
      const route = freightHttp.freightPolicyChange;
      const result = route.response.parse(await request("/" + route.path, { method: "post", signal, retryAuthentication: false,
        data: { operationId, expectedRevision: policy.revision, expiresAt, enabled } }));
      if (result.policy.revision !== (policy.revision ?? 0) + 1 || result.policy.enabled !== enabled) throw Error("AI_RESULT_UNKNOWN");
      return { ...result, state: "published" };
    });
    await query.refetch({ throwOnError: true });
  };
  const reconcile = async (close: boolean) => {
    await operation.run(close ? "continue" : "check", async (operationId, signal) => {
      const route = close ? freightHttp.freightPolicyClose : freightHttp.freightPolicyReceipt;
      return route.response.parse(await request("/" + route.path, { method: "post", signal, retryAuthentication: false, data: { operationId } }));
    });
    await query.refetch({ throwOnError: true });
  };
  return <ListSection title="运输助手 · 线路比较">
    <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {policy && <><RecordFacts items={[
        { key: "version", label: "承运工具发布版本", value: policy.revision ?? "未发布" },
        { key: "enabled", label: "线路比较", value: !policy.enabled ? "已关闭" : policy.active ? "已启用" : "已过期" },
        { key: "until", label: "原发布截止", value: at(policy.expiresAt) },
        { key: "steps", label: "任务步骤上限", value: policy.maxSteps ?? 1 },
        { key: "volume", label: "成果上限（字节）", value: policy.maxOutputBytes ?? 524288 },
      ]} />
      {mixed ? <Alert type="info" title="与其他承运工具共用原发布期限和额度" description="其他工具已停用或过期时，请先核对承运工具发布。" />
        : <Select aria-label="线路比较有效期" disabled={locked} value={days} onChange={setDays}
          options={[1, 7, 14, 28].map(value => ({ value, label: value + " 天" }))} />}
      {(!mixed || !policy.enabled) && <ConfirmAction label={policy.enabled ? "更新有效期" : "启用线路比较"}
        prompt="按当前版本发布线路比较？成员还需获配相应技能和合同权限。" disabled={locked || !!mixed && !policy.active} onConfirm={() => change(true)} />}
      {policy.enabled && <ConfirmAction label="停用线路比较" prompt="停止新线路任务和后续调度？" disabled={locked} onConfirm={() => change(false)} />}
      </>}
    </QueryState>
    {operation.blocked && <Alert type="error" title="承运发布原号存储不可用" />}
    {operation.failed && <Alert type="warning" title="请核对承运权限、期限和原发布版本" />}
    {operation.record && operation.record.state !== "not_observed" ? <Alert type="success" title={operation.record.state === "closed"
      ? "原发布号已关闭" : "已核对原发布版本 " + operation.record.policy.revision}
      action={<ActionButton label="确认已核对" onAction={async () => operation.acknowledge()} />} />
      : operation.pending && <><ActionButton label="核对原发布结果" disabled={operation.busy} onAction={() => reconcile(false)} />
        {operation.record?.state === "not_observed" && <ConfirmAction label="关闭未查到收据的发布号" disabled={operation.busy}
          prompt="关闭后将拒绝这个发布号的迟到请求。如果已经发布，将显示原版本。" onConfirm={() => reconcile(true)} />}</>}
  </ListSection>;
}
