/** 运输巡检使用原持续委托面板与原操作收据。合同定位仅供签收与异常页面重新核权。 */
import { useMemo } from "react";
import type { AgentPreparationProps } from "@rental-os/platform-admin/application";
import { AgentContinuousMandatesPanel, useCoreSession, useOriginalTaskReadLifetime,
  type AgentContinuousMandatesSource } from "@rental-os/platform-admin/core";
import { useAdminRuntime, useAdminSession, type AdminRuntime } from "@rental-os/platform-admin/runtime";
import { freightWatchHttp as routes, parseFreightTarget, watchPreset, watchPurpose, watchTrigger } from "../src/ai/transport/watch-contracts";

export function createFreightMandates(runtime: AdminRuntime): AgentContinuousMandatesSource {
  async function send<T>(route: { path: string; body: { parse(raw: unknown): unknown }; response: { parse(raw: unknown): T } },
    input: unknown, request: AbortSignal) {
    const session = runtime.getSession();
    const signal = AbortSignal.any([request, runtime.currentSessionSignal()]);
    if (signal.aborted || !session.sessionVerified || !session.tenant || !session.user) throw Error("AI_SCOPE_CHANGED");
    const data = route.body.parse(input);
    const write = route.path === routes.watchCreate.path || route.path === routes.watchTransition.path;
    const response = await runtime.request("/cores/multimodal/" + route.path, { method: "post", data, signal,
      ...(write && { retryAuthentication: false }) });
    if (signal.aborted || runtime.getSession() !== session) throw Error("AI_SCOPE_CHANGED");
    return route.response.parse(response);
  }
  const query = async (input: ReturnType<typeof routes.watchQuery.body.parse>, signal: AbortSignal) => {
    const { periodCalls, ...page } = await send(routes.watchQuery, input, signal);
    if (page.watchEnabled && !periodCalls) throw Error("AI_RESOURCE_UNAVAILABLE");
    return { ...page, watchLimits: periodCalls && { triggerKinds: ["schedule"] as const, periodCalls } };
  };
  return {
    receiptPermission: { resource: "enterprise", action: "read" },
    readWatch: {
      preset: watchPreset,
      targetPage: { pageId: "exceptions-order", objectType: "transport-contract",
        parameters: objectId => ({ ...parseFreightTarget(objectId), side: "owner" }) },
      title: ["运输异常巡检", "Transport exception watch"],
      purpose: watchPurpose,
      targetLabel: ["已确认的运输合同编号", "Confirmed transport contract number"],
      triggers: [{ value: watchTrigger, label: ["每天 09:00（北京时间）", "Daily at 09:00 (China time)"] }],
      targets: ({ signal, ...input }) => send(routes.watchTargets, input, signal),
    },
    list: ({ signal, ...filter }) => query(filter, signal),
    readMandate: ({ mandateId, signal }) => query({ statusFilter: "all", mandateId }, signal),
    async create({ signal, ...input }) {
      const command = routes.watchCreate.body.safeParse(input);
      if (!command.success) return { status: "rejected", reason: "invalid_command" };
      return send(routes.watchCreate, command.data, signal);
    },
    reconcileCreation: ({ signal, ...input }) => send(routes.watchCreation, input, signal),
    transition: ({ signal, ...input }) => send(routes.watchTransition, input, signal),
    reconcileOperation: ({ signal, ...input }) => send(routes.watchOperation, input, signal),
    listWakeups: ({ signal, ...input }) => send(routes.watchHistory, input, signal),
    readWakeup: ({ signal, ...input }) => send(routes.watchReceipt, input, signal),
  };
}

export function FreightWatchPreparation({ configuration, isCurrent }: AgentPreparationProps) {
  const runtime = useAdminRuntime(), session = useAdminSession(), cores = useCoreSession();
  const lifetime = useOriginalTaskReadLifetime(runtime);
  const source = useMemo(() => createFreightMandates(runtime), [runtime]);
  const { coreId } = watchPreset;
  const grant = cores.data?.cores.find(item => item.core.id === coreId);
  const current = () => lifetime.current() && isCurrent() && cores.isCurrent(coreId);
  if (!grant || !session.sessionVerified || !session.tenant || !session.user || !lifetime.visible || !current()) return null;
  return <AgentContinuousMandatesPanel source={source} coreId={coreId} current={current}
    identityKey={JSON.stringify([runtime.currentSessionEpoch(), grant, configuration, lifetime.revision])}
    tenantId={session.tenant.tenantId} subjectId={session.user.id} sessionSignal={runtime.currentSessionSignal()} />;
}
