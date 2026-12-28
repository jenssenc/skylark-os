/**
 * 预防性养护计划详情页（REX-PM-06）：展示已发布版本与草稿差异、适用标的与缺基线清单、
 * 核定基线、关联周期待办及不可变修订履历，复用公共 CorePage / RecordDetailStack / RecordFacts。
 */
import { useMemo } from "react";
import { useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CorePage, QueryState, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  ActionButton,
  Alert,
  App,
  Button,
  DataTableStatus,
  DataTableText,
  ListSection,
  RecordDetailStack,
  RecordFacts,
  Table,
  Tabs,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import type { PmPlanRecord } from "@rental-os/rental-core";
import type { RentalPreventiveMaintenancePageContext } from "./page-context";

const PLAN_STATUS_LABELS: Record<PmPlanRecord["status"], { label: string; tone: DataTableStatusTone }> = {
  draft: { label: "草稿", tone: "neutral" },
  active: { label: "生效中", tone: "success" },
  paused: { label: "已暂停", tone: "warning" },
  retired: { label: "已退役", tone: "error" },
};

function makeOperationId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function PreventiveMaintenancePlanDetailPage(context: RentalPreventiveMaintenancePageContext) {
  const { planId = "" } = useParams<{ planId: string }>();
  const { api, scopeKey, currentScopeKey, permissions } = context;
  const { t, locale } = useLocale();
  const { message } = App.useApp();
  const queryClient = useQueryClient();

  const overviewQuery = useQuery({
    queryKey: ["rental-core", "pm-overview", scopeKey],
    enabled: Boolean(scopeKey && currentScopeKey() === scopeKey && planId),
    retry: false,
    queryFn: ({ signal }) => api.overview({ signal }),
  });

  const previewQuery = useQuery({
    queryKey: ["rental-core", "pm-plan-preview", scopeKey, planId],
    enabled: Boolean(scopeKey && currentScopeKey() === scopeKey && planId),
    retry: false,
    queryFn: ({ signal }) => api.activationPreview(planId, { signal }),
  });

  const historyQuery = useQuery({
    queryKey: ["rental-core", "pm-plan-history", scopeKey, planId],
    enabled: Boolean(scopeKey && currentScopeKey() === scopeKey && planId),
    retry: false,
    queryFn: ({ signal }) => api.planHistory(planId, { signal }),
  });

  const plan = overviewQuery.data?.plans.find(p => p.id === planId);
  const timeZone = overviewQuery.data?.timeZone ?? "Asia/Shanghai";

  const formatTime = (value?: string | null) =>
    value ? new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : t("未记录");

  const refreshAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["rental-core", "pm-overview", scopeKey] }),
      queryClient.invalidateQueries({ queryKey: ["rental-core", "pm-plan-preview", scopeKey, planId] }),
      queryClient.invalidateQueries({ queryKey: ["rental-core", "pm-plan-history", scopeKey, planId] }),
    ]);
  };

  const runStateAction = async (action: "publish" | "pause" | "resume" | "retire", reason: string) => {
    if (!plan) return;
    const receipt = await api.changePlanState(plan.id, action, {
      operationId: makeOperationId(`pm_${action}`),
      expectedRevision: plan.revision,
      reason,
    });
    if (receipt.status === "rejected") {
      message.warning(receipt.message);
    } else if (receipt.status === "committed") {
      message.success(t("计划状态已更新"));
    }
    await refreshAll();
  };

  const relatedObligations = useMemo(
    () => (overviewQuery.data?.obligations ?? []).filter(o => o.planId === planId),
    [overviewQuery.data?.obligations, planId],
  );
  const relatedBaselines = useMemo(
    () => (overviewQuery.data?.baselines ?? []).filter(b => b.planId === planId),
    [overviewQuery.data?.baselines, planId],
  );

  const actions: CoreAdminPageAction<unknown>[] = [
    {
      id: "back",
      kind: "open",
      slot: "navigation",
      label: { default: t("返回养护中心") },
      permissions: [],
      open: () => context.openCenter(),
    },
    {
      id: "refresh",
      kind: "command",
      intent: "refresh",
      slot: "tools",
      label: { default: t("刷新") },
      permissions: [],
      execute: refreshAll,
      pending: overviewQuery.isFetching || previewQuery.isFetching,
    },
  ];

  const statusMeta = plan ? PLAN_STATUS_LABELS[plan.status] : undefined;
  const activeFields = plan?.published?.fields ?? plan?.draft;

  return (
    <CorePage
      title={plan ? `${activeFields?.name ?? plan.id}` : t("养护计划详情")}
      summary={plan ? `${activeFields?.code ?? ""} · v${plan.version} · ${timeZone}` : undefined}
      actions={actions}
    >
      <QueryState
        loading={overviewQuery.isLoading}
        error={overviewQuery.error}
        onRetry={refreshAll}
        transitionKey={`${scopeKey}:${planId}`}
      >
        {!plan ? (
          <Alert type="warning" showIcon title={t("未找到该养护计划或当前范围无读取权限")} />
        ) : (
          <RecordDetailStack>
            <RecordFacts
              items={[
                { key: "code", label: t("计划编码"), value: activeFields?.code },
                {
                  key: "status",
                  label: t("计划状态"),
                  value: statusMeta ? (
                    <DataTableStatus tone={statusMeta.tone}>{t(statusMeta.label)}</DataTableStatus>
                  ) : (
                    plan.status
                  ),
                },
                { key: "version", label: t("已发布版本"), value: plan.version > 0 ? `v${plan.version}` : t("未发布") },
                { key: "revision", label: t("当前修订"), value: `r${plan.revision}` },
                { key: "mandatory", label: t("强制安全/法定"), value: activeFields?.mandatory ? t("是（不可延期）") : t("否（商业养护）") },
                {
                  key: "deferral",
                  label: t("商业延期策略"),
                  value: activeFields?.deferralPolicy.allowed
                    ? t(`允许最多 ${activeFields.deferralPolicy.maxDeferCount} 次，单次上限 ${activeFields.deferralPolicy.maxDeferDays} 天`)
                    : t("不允许延期"),
                },
                {
                  key: "eligible",
                  label: t("适用标的 / 缺基线"),
                  value: previewQuery.data
                    ? `${previewQuery.data.eligibleTargetsCount} / ${previewQuery.data.missingBaselineCount}`
                    : t("读取中"),
                },
                { key: "updatedAt", label: t("最近更新"), value: formatTime(plan.updatedAt) },
              ]}
            />

            {permissions.planManage && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {plan.status !== "retired" && (
                  <ActionButton label={t("发布当前草稿")} onAction={() => runStateAction("publish", "确认发布养护计划新版本")} />
                )}
                {plan.status === "active" && (
                  <ActionButton variant="secondary" label={t("暂停计划")} onAction={() => runStateAction("pause", "暂停养护计划生成新周期")} />
                )}
                {plan.status === "paused" && (
                  <ActionButton variant="secondary" label={t("恢复计划")} onAction={() => runStateAction("resume", "恢复已暂停的养护计划")} />
                )}
                {plan.status !== "retired" && (
                  <ActionButton variant="secondary" danger label={t("退役计划")} onAction={() => runStateAction("retire", "退役养护计划并保留历史记录")} />
                )}
              </div>
            )}

            {previewQuery.data && previewQuery.data.missingBaselineCount > 0 && (
              <Alert
                type="warning"
                showIcon
                title={t(`当前有 ${previewQuery.data.missingBaselineCount} 个适用标的缺少初始基线`)}
                description={t("系统不会用计划创建日期冒充上次验收；请先核定初始基线或安排首次检查。")}
              />
            )}

            <Tabs
              className="uxd-section-tabs"
              defaultActiveKey="items"
              items={[
                {
                  key: "items",
                  label: t("养护项目与触发规则"),
                  children: (
                    <ListSection title={t("项目清单")}>
                      <Table
                        rowKey="id"
                        pagination={false}
                        dataSource={activeFields?.items ?? []}
                        columns={[
                          {
                            title: t("养护项目"),
                            render: (_v, item) => <DataTableText primary={item.name} secondary={`${item.code} · ${item.workOrderType}`} />,
                          },
                          {
                            title: t("强制要求"),
                            render: (_v, item) => (
                              <DataTableStatus tone={item.mandatory ? "error" : "neutral"}>
                                {item.mandatory ? t("强制安全") : t("普通商业")}
                              </DataTableStatus>
                            ),
                          },
                          {
                            title: t("触发条件（任一满足即到期）"),
                            render: (_v, item) =>
                              item.triggers.map(tr => `${tr.metric}: 每 ${tr.interval} ${tr.unit}（提前 ${tr.advanceLead}）`).join(" / "),
                          },
                          {
                            title: t("验收标准"),
                            render: (_v, item) => <DataTableText primary={item.acceptanceStandard} secondary={item.requiredEvidence ? t("须提供验收证据") : undefined} />,
                          },
                          {
                            title: t("预算参考"),
                            render: (_v, item) =>
                              item.budgetAmount !== undefined ? `${item.budgetAmount} ${item.currency ?? ""}（预算非实发成本）` : t("未填"),
                          },
                        ]}
                      />
                    </ListSection>
                  ),
                },
                {
                  key: "baselines",
                  label: t(`周期基线 (${relatedBaselines.length})`),
                  children: (
                    <ListSection title={t("已核定基线")}>
                      <Table
                        rowKey="id"
                        pagination={{ pageSize: 20 }}
                        dataSource={relatedBaselines}
                        columns={[
                          {
                            title: t("标的"),
                            render: (_v, b) => (
                              <DataTableText
                                primary={b.targetId}
                                secondary={`${b.targetType} · 已核数量 ${b.acceptedQuantity} ${b.targetUnit}`}
                              />
                            ),
                          },
                          { title: t("当前周期序"), dataIndex: "cycleSeq" },
                          { title: t("锚定验收时间"), render: (_v, b) => formatTime(b.anchorAt) },
                          {
                            title: t("来源与复核状态"),
                            render: (_v, b) => (
                              <DataTableStatus tone={b.pendingReview ? "warning" : "success"}>
                                {b.pendingReview ? t("待复核（读数更正影响）") : b.sourceType === "acceptance" ? t("验收推进") : t("初始核定")}
                              </DataTableStatus>
                            ),
                          },
                          {
                            title: t("操作"),
                            render: (_v, b) =>
                              b.targetType === "asset" ? (
                                <Button onClick={() => context.openAsset(b.targetId)}>{t("查看资产")}</Button>
                              ) : null,
                          },
                        ]}
                      />
                    </ListSection>
                  ),
                },
                {
                  key: "obligations",
                  label: t(`关联周期待办 (${relatedObligations.length})`),
                  children: (
                    <ListSection title={t("周期待办")}>
                      <Table
                        rowKey="id"
                        pagination={{ pageSize: 20 }}
                        dataSource={relatedObligations}
                        columns={[
                          { title: t("标的"), render: (_v, o) => <DataTableText primary={o.targetLabel} secondary={`${o.itemName} · #${o.cycleSeq}`} /> },
                          { title: t("观察状态"), dataIndex: "observationStatus" },
                          { title: t("办理状态"), dataIndex: "handlingStatus" },
                          { title: t("预计到期"), render: (_v, o) => formatTime(o.dueAt) },
                          {
                            title: t("原工单"),
                            render: (_v, o) =>
                              o.workOrderId ? (
                                <Button onClick={() => context.openWorkOrder(o.workOrderId!)}>{o.workOrderNo ?? o.workOrderId}</Button>
                              ) : (
                                t("未关联")
                              ),
                          },
                        ]}
                      />
                    </ListSection>
                  ),
                },
                {
                  key: "history",
                  label: t("版本与修订履历"),
                  children: (
                    <ListSection title={t("不可变修订历史")}>
                      <Table
                        rowKey="revision"
                        loading={historyQuery.isLoading}
                        pagination={{ pageSize: 20 }}
                        dataSource={historyQuery.data ?? []}
                        columns={[
                          { title: t("修订"), render: (_v, ev) => `r${ev.revision}` },
                          { title: t("动作"), dataIndex: "action" },
                          { title: t("原因"), dataIndex: "reason" },
                          { title: t("原操作键"), dataIndex: "operationId" },
                          { title: t("时间"), render: (_v, ev) => formatTime(ev.createdAt) },
                        ]}
                      />
                    </ListSection>
                  ),
                },
              ]}
            />
          </RecordDetailStack>
        )}
      </QueryState>
    </CorePage>
  );
}
