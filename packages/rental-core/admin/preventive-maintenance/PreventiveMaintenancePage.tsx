/**
 * Rental 预防性养护（REX-PM-01～PM-06）工作区页面：
 * 覆盖周期待办与观察、营业日日程分组、养护计划版本与旧参数显式采用、读数校准复核与外协档案。
 * 复用公共 CorePage / UIArc 控件与宿主唯一认证会话；不引入第三方日历或自定义偏色。
 */
import { InputNumber } from "antd";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CorePage, QueryState, type CoreAdminPageAction } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import {
  ActionButton,
  Alert,
  App,
  Button,
  Checkbox,
  DataTableStatus,
  DataTableText,
  Drawer,
  Form,
  Input,
  ListFilterBar,
  ListSection,
  RecordFacts,
  SaveButton,
  Select,
  Table,
  Tabs,
  type DataTableStatusTone,
} from "@rental-os/platform-admin/ui";
import {
  PM_METRIC_UNITS,
  type PmContractorRecord,
  type PmHandlingStatus,
  type PmObligationRecord,
  type PmObservationStatus,
  type PmOperationReceipt,
  type PmPlanRecord,
  type PmReadingAdjustmentRecord,
  type PmTriggerMetric,
  type RentalWorkOrderType,
} from "@rental-os/rental-core";
import type { RentalPreventiveMaintenancePageContext } from "./page-context";

const OBSERVATION_META: Record<PmObservationStatus, { label: string; tone: DataTableStatusTone }> = {
  normal: { label: "正常未到期", tone: "neutral" },
  upcoming: { label: "临期提醒", tone: "info" },
  due: { label: "已到期", tone: "warning" },
  overdue: { label: "已逾期", tone: "error" },
  insufficient_evidence: { label: "证据不足", tone: "warning" },
};

const HANDLING_META: Record<PmHandlingStatus, { label: string; tone: DataTableStatusTone }> = {
  pending_schedule: { label: "待排程", tone: "neutral" },
  work_order_linked: { label: "已关联工单", tone: "active" },
  in_progress: { label: "养护执行中", tone: "active" },
  pending_acceptance: { label: "待验收", tone: "warning" },
  completed: { label: "已验收完成", tone: "success" },
  deferred: { label: "已商业延期", tone: "info" },
  cancelled: { label: "已取消", tone: "neutral" },
};

const PLAN_STATUS_META: Record<PmPlanRecord["status"], { label: string; tone: DataTableStatusTone }> = {
  draft: { label: "草稿", tone: "neutral" },
  active: { label: "生效中", tone: "success" },
  paused: { label: "已暂停", tone: "warning" },
  retired: { label: "已退役", tone: "error" },
};

const METRIC_LABELS: Record<PmTriggerMetric, string> = {
  calendar_months: "自然月（月）",
  calendar_days: "自然日（天）",
  mileage: "行驶里程（km）",
  operating_hours: "运行时长（hour）",
  rental_count: "累计出租次数（次）",
  shutter_count: "快门次数（次）",
};

const WORK_ORDER_TYPE_OPTIONS: Array<{ value: RentalWorkOrderType; label: string }> = [
  { value: "repair", label: "检修/保养工单" },
  { value: "cleaning", label: "清洁/整备工单" },
  { value: "calibration", label: "校准/标定工单" },
  { value: "restock", label: "补料/耗材整备工单" },
];

type PendingReceiptCheck = {
  operationId: string;
  action: string;
  targetId: string;
  label: string;
};

type ActiveDrawer =
  | { kind: "schedule"; obligation: PmObligationRecord }
  | { kind: "defer"; obligation: PmObligationRecord }
  | { kind: "execution"; obligation: PmObligationRecord }
  | { kind: "accept"; obligation: PmObligationRecord }
  | { kind: "cancel"; obligation: PmObligationRecord }
  | { kind: "history"; obligation: PmObligationRecord }
  | { kind: "plan"; plan?: PmPlanRecord }
  | { kind: "baseline"; plan?: PmPlanRecord }
  | { kind: "reading" }
  | { kind: "resolve_reading"; adjustment: PmReadingAdjustmentRecord }
  | { kind: "contractor"; contractor?: PmContractorRecord };

function makeOperationId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function toIsoInstant(raw: string | undefined, fallbackNow = false): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallbackNow ? new Date().toISOString() : "";
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("请输入合法的 ISO 8601 时间（如 2026-12-30T09:00:00+08:00）");
  }
  return parsed.toISOString();
}

function splitIds(raw?: string): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[\s,，]+/u)
    .map(v => v.trim())
    .filter(Boolean);
}

function businessDayOf(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return "待排期";
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

export function PreventiveMaintenancePage(context: RentalPreventiveMaintenancePageContext) {
  const { api, scopeKey, currentScopeKey, permissions } = context;
  const { t, locale } = useLocale();
  const { message } = App.useApp();
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState("obligations");
  const [locationFilter, setLocationFilter] = useState<string>("all");
  const [observationFilter, setObservationFilter] = useState<string>("all");
  const [handlingFilter, setHandlingFilter] = useState<string>("all");
  const [mandatoryOnly, setMandatoryOnly] = useState<boolean>(false);
  const [drawer, setDrawer] = useState<ActiveDrawer>();
  const [pendingCheck, setPendingCheck] = useState<PendingReceiptCheck>();

  const [scheduleForm] = Form.useForm();
  const [deferForm] = Form.useForm();
  const [executionForm] = Form.useForm();
  const [acceptForm] = Form.useForm();
  const [cancelForm] = Form.useForm();
  const [planForm] = Form.useForm();
  const [baselineForm] = Form.useForm();
  const [readingForm] = Form.useForm();
  const [resolveReadingForm] = Form.useForm();
  const [contractorForm] = Form.useForm();

  const canRead = Boolean(scopeKey && currentScopeKey() === scopeKey);

  const overviewQuery = useQuery({
    queryKey: ["rental-core", "pm-overview", scopeKey],
    enabled: canRead,
    retry: false,
    queryFn: ({ signal }) => api.overview({ signal }),
  });

  const historyObligationId = drawer?.kind === "history" ? drawer.obligation.id : undefined;
  const historyQuery = useQuery({
    queryKey: ["rental-core", "pm-obligation-history", scopeKey, historyObligationId],
    enabled: Boolean(canRead && historyObligationId),
    retry: false,
    queryFn: ({ signal }) => api.obligationHistory(historyObligationId!, { signal }),
  });

  const overview = overviewQuery.data;
  const timeZone = overview?.timeZone ?? "Asia/Shanghai";

  const formatTime = (value?: string | null) =>
    value ? new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : t("未排定");

  const refreshOverview = async () => {
    await queryClient.invalidateQueries({ queryKey: ["rental-core", "pm-overview", scopeKey] });
    if (historyObligationId) {
      await queryClient.invalidateQueries({ queryKey: ["rental-core", "pm-obligation-history", scopeKey, historyObligationId] });
    }
  };

  /** 统一执行写命令：失应答不重发，登记原操作键供只读核对。 */
  const executeCommand = async (
    meta: PendingReceiptCheck,
    run: () => Promise<PmOperationReceipt>,
    successMsg: string,
  ) => {
    try {
      const receipt = await run();
      setPendingCheck(undefined);
      if (receipt.status === "rejected") {
        message.warning(receipt.message);
        await refreshOverview();
        return false;
      }
      if (receipt.status === "unknown") {
        setPendingCheck(meta);
        message.warning(t("原操作结果暂未知，请通过原操作键核对，切勿重复提交"));
        return false;
      }
      message.success(t(successMsg));
      await refreshOverview();
      return true;
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (!status || status >= 500 || status === 408) {
        setPendingCheck(meta);
        message.warning(t("请求失应答或超时，已登记原操作键，请先只读核对结果"));
      } else {
        const msg = (error as { response?: { data?: { message?: string } } })?.response?.data?.message
          ?? (error instanceof Error ? error.message : t("操作失败"));
        message.error(msg);
      }
      throw error;
    }
  };

  const checkPendingReceipt = async () => {
    if (!pendingCheck) return;
    const receipt = await api.readReceipt(pendingCheck.operationId, pendingCheck.action, pendingCheck.targetId);
    if (receipt.status === "committed") {
      setPendingCheck(undefined);
      message.success(t(`原操作（${pendingCheck.label}）已确认提交`));
      await refreshOverview();
    } else if (receipt.status === "rejected") {
      setPendingCheck(undefined);
      message.warning(t(`原操作（${pendingCheck.label}）已被服务端拒绝：${receipt.message}`));
      await refreshOverview();
    } else {
      message.info(t("原操作尚无提交或拒绝回执，请稍后再次核对或确认后重新发起"));
    }
  };

  const filteredObligations = useMemo(() => {
    const rows = overview?.obligations ?? [];
    return rows.filter(o => {
      if (locationFilter !== "all" && o.locationId !== locationFilter) return false;
      if (observationFilter !== "all" && o.observationStatus !== observationFilter) return false;
      if (handlingFilter !== "all" && o.handlingStatus !== handlingFilter) return false;
      if (mandatoryOnly && !o.mandatory) return false;
      return true;
    });
  }, [overview?.obligations, locationFilter, observationFilter, handlingFilter, mandatoryOnly]);

  const scheduleGroups = useMemo(() => {
    const activeRows = filteredObligations.filter(o => o.handlingStatus !== "completed" && o.handlingStatus !== "cancelled");
    const map = new Map<string, PmObligationRecord[]>();
    for (const row of activeRows) {
      const day = businessDayOf(row.plannedStartAt ?? row.dueAt, timeZone);
      const list = map.get(day) ?? [];
      list.push(row);
      map.set(day, list);
    }
    return [...map.entries()].sort(([a], [b]) => (a === "待排期" ? 1 : b === "待排期" ? -1 : a.localeCompare(b)));
  }, [filteredObligations, timeZone]);

  const stats = useMemo(() => {
    const obs = overview?.obligations ?? [];
    const active = obs.filter(o => o.handlingStatus !== "completed" && o.handlingStatus !== "cancelled");
    return {
      overdue: active.filter(o => o.observationStatus === "overdue").length,
      due: active.filter(o => o.observationStatus === "due").length,
      upcoming: active.filter(o => o.observationStatus === "upcoming").length,
      insufficient: active.filter(o => o.observationStatus === "insufficient_evidence").length,
      pendingReview: (overview?.baselines ?? []).filter(b => b.pendingReview).length
        + (overview?.readingAdjustments ?? []).filter(a => a.status === "pending_review").length,
    };
  }, [overview]);

  const locationMap = useMemo(
    () => new Map((overview?.locations ?? []).map(l => [l.id, l.name])),
    [overview?.locations],
  );

  const openScheduleDrawer = (obligation: PmObligationRecord) => {
    scheduleForm.resetFields();
    scheduleForm.setFieldsValue({
      plannedStartAt: obligation.plannedStartAt ?? obligation.dueAt ?? new Date().toISOString(),
      plannedEndAt: obligation.plannedEndAt ?? "",
      mergeIntoWorkOrderId: "",
      contractorId: obligation.execution?.contractorId ?? undefined,
      createAssetControl: false,
      controlTypeCode: "",
      emergencyStop: false,
      confirmedEmergency: false,
      reason: `安排 ${obligation.targetLabel} · ${obligation.itemName} 养护工单`,
    });
    setDrawer({ kind: "schedule", obligation });
  };

  const openDeferDrawer = (obligation: PmObligationRecord) => {
    deferForm.resetFields();
    const defaultUntil = new Date(Date.now() + 7 * 86_400_000).toISOString();
    deferForm.setFieldsValue({
      deferredUntil: defaultUntil,
      reason: "",
    });
    setDrawer({ kind: "defer", obligation });
  };

  const openExecutionDrawer = (obligation: PmObligationRecord) => {
    executionForm.resetFields();
    const firstPart = obligation.execution?.parts[0];
    executionForm.setFieldsValue({
      contractorId: obligation.execution?.contractorId ?? undefined,
      workNotes: obligation.execution?.workNotes ?? "",
      partCode: firstPart?.partCode ?? "",
      partName: firstPart?.partName ?? "",
      partUnit: firstPart?.unit ?? "件",
      partQuantity: firstPart?.quantity ?? 1,
      partSourceType: firstPart?.sourceType ?? "inventory_issue",
      partSourceRef: firstPart?.sourceRef ?? "",
      partUnitCost: firstPart?.unitCost ?? undefined,
      partCurrency: firstPart?.currency ?? "CNY",
      evidenceFileIds: (obligation.execution?.evidenceFileIds ?? []).join(", "),
      workOrderCostLinked: obligation.execution?.workOrderCostLinked ?? false,
      reason: "登记预防性养护执行记录与配件/外协信息",
    });
    setDrawer({ kind: "execution", obligation });
  };

  const openAcceptDrawer = (obligation: PmObligationRecord) => {
    acceptForm.resetFields();
    acceptForm.setFieldsValue({
      result: "passed",
      acceptedQuantity: obligation.targetQuantity,
      mileageValue: undefined,
      hoursValue: undefined,
      shutterValue: undefined,
      notes: "",
      evidenceFileIds: "",
      reason: "完成周期养护分项验收",
    });
    setDrawer({ kind: "accept", obligation });
  };

  const openPlanDrawer = (plan?: PmPlanRecord) => {
    planForm.resetFields();
    const fields = plan?.draft;
    const item = fields?.items[0];
    const primaryTrigger = item?.triggers[0];
    const secondaryTrigger = item?.triggers[1];
    planForm.setFieldsValue({
      code: fields?.code ?? "",
      name: fields?.name ?? "",
      description: fields?.description ?? "",
      scopeType: fields?.scope.scopeType ?? "category",
      targetIds: (fields?.scope.targetIds ?? []).join(", "),
      locationIds: fields?.scope.locationIds ?? [],
      mandatory: fields?.mandatory ?? false,
      deferAllowed: fields?.deferralPolicy.allowed ?? true,
      maxDeferDays: fields?.deferralPolicy.maxDeferDays ?? 15,
      maxDeferCount: fields?.deferralPolicy.maxDeferCount ?? 1,
      autoScheduleEnabled: fields?.autoSchedulePolicy.enabled ?? false,
      autoCreateControl: fields?.autoSchedulePolicy.createControl ?? false,
      autoControlTypeCode: fields?.autoSchedulePolicy.controlTypeCode ?? "",
      itemId: item?.id ?? `pm_item_${Date.now().toString(36)}`,
      itemCode: item?.code ?? "PM-CHECK",
      itemName: item?.name ?? "",
      workOrderType: item?.workOrderType ?? "repair",
      itemMandatory: item?.mandatory ?? false,
      primaryMetric: primaryTrigger?.metric ?? "calendar_months",
      primaryInterval: primaryTrigger?.interval ?? 6,
      primaryAdvance: primaryTrigger?.advanceLead ?? 1,
      secondaryMetric: secondaryTrigger?.metric ?? "none",
      secondaryInterval: secondaryTrigger?.interval ?? 5000,
      secondaryAdvance: secondaryTrigger?.advanceLead ?? 500,
      acceptanceStandard: item?.acceptanceStandard ?? "",
      requiredEvidence: item?.requiredEvidence ?? false,
      budgetAmount: item?.budgetAmount ?? undefined,
      currency: item?.currency ?? "CNY",
      reason: plan ? "更新养护计划草稿" : "创建预防性养护计划草稿",
    });
    setDrawer({ kind: "plan", plan });
  };

  const openBaselineDrawer = (plan?: PmPlanRecord) => {
    baselineForm.resetFields();
    const chosenPlan = plan ?? overview?.plans[0];
    const firstItem = (chosenPlan?.published?.fields ?? chosenPlan?.draft)?.items[0];
    baselineForm.setFieldsValue({
      planId: chosenPlan?.id ?? "",
      itemId: firstItem?.id ?? "",
      targetType: "asset",
      targetId: overview?.assets[0]?.id ?? "",
      anchorAt: new Date().toISOString(),
      acceptedQuantity: 1,
      metric: "none",
      metricValue: 0,
      reason: "首次核定周期养护初始基线",
    });
    setDrawer({ kind: "baseline", plan: chosenPlan });
  };

  const openReadingDrawer = () => {
    readingForm.resetFields();
    readingForm.setFieldsValue({
      targetType: "asset",
      targetId: overview?.assets[0]?.id ?? "",
      metric: "mileage",
      adjustmentType: "meter_replacement",
      effectiveAt: new Date().toISOString(),
      oldMeterFinalValue: 0,
      newMeterStartValue: 0,
      evidenceFileIds: "",
      reason: "",
    });
    setDrawer({ kind: "reading" });
  };

  const openContractorDrawer = (contractor?: PmContractorRecord) => {
    contractorForm.resetFields();
    contractorForm.setFieldsValue({
      code: contractor?.code ?? "",
      name: contractor?.name ?? "",
      contactName: contractor?.contactName ?? "",
      contactPhone: contractor?.contactPhone ?? "",
      serviceScope: contractor?.serviceScope ?? "",
      qualifications: contractor?.qualifications ?? "",
      status: contractor?.status ?? "active",
      reason: contractor ? "更新外协服务商档案" : "新建外协服务商档案",
    });
    setDrawer({ kind: "contractor", contractor });
  };

  const runScan = async (autoSchedule: boolean) => {
    const operationId = makeOperationId("pm_scan");
    await executeCommand(
      { operationId, action: autoSchedule ? "auto_schedule" : "scan", targetId: "workspace", label: autoSchedule ? "受控扫描并建单" : "周期待办扫描" },
      () =>
        api.scanObligations({
          operationId,
          autoSchedule,
          reason: autoSchedule ? "扫描已发布计划并按计划策略受控建单" : "刷新全部已发布计划的周期待办与观察状态",
        }),
      autoSchedule ? "周期扫描与受控建单已完成" : "周期待办扫描已完成",
    );
  };

  const pageActions: CoreAdminPageAction<unknown>[] = [
    ...(permissions.planManage
      ? [
          {
            id: "create-plan",
            kind: "open" as const,
            emphasis: "primary" as const,
            label: { default: t("新建养护计划") },
            permissions: [],
            open: () => openPlanDrawer(),
          },
          {
            id: "scan-obligations",
            kind: "command" as const,
            label: { default: t("扫描到期项") },
            permissions: [],
            execute: () => runScan(false),
          },
          {
            id: "scan-auto-schedule",
            kind: "command" as const,
            label: { default: t("受控自动建单") },
            permissions: [],
            confirmation: { default: t("仅对已开启自动建单策略且无冲突的到期项创建养护工单，不会自动取消订单或执行紧急停租。继续？") },
            execute: () => runScan(true),
          },
        ]
      : []),
    {
      id: "refresh",
      kind: "command",
      intent: "refresh",
      slot: "tools",
      label: { default: t("刷新") },
      permissions: [],
      execute: refreshOverview,
      pending: overviewQuery.isFetching,
    },
  ];

  const scheduleCreateControl = Form.useWatch("createAssetControl", scheduleForm);
  const scheduleEmergencyStop = Form.useWatch("emergencyStop", scheduleForm);
  const planDeferAllowed = Form.useWatch("deferAllowed", planForm);
  const planAutoEnabled = Form.useWatch("autoScheduleEnabled", planForm);
  const planAutoControl = Form.useWatch("autoCreateControl", planForm);
  const planSecondaryMetric = Form.useWatch("secondaryMetric", planForm);
  const baselinePlanId = Form.useWatch("planId", baselineForm);
  const baselineMetric = Form.useWatch("metric", baselineForm);

  const selectedBaselinePlan = (overview?.plans ?? []).find(p => p.id === baselinePlanId);
  const baselineItems = (selectedBaselinePlan?.published?.fields ?? selectedBaselinePlan?.draft)?.items ?? [];

  return (
    <CorePage
      title={t("预防性养护")}
      summary={overview ? `${overview.categoryCode} · ${timeZone}` : undefined}
      actions={pageActions}
    >
      <QueryState
        loading={overviewQuery.isLoading}
        error={overviewQuery.error}
        onRetry={refreshOverview}
        transitionKey={scopeKey}
      >
        {pendingCheck && (
          <Alert
            type="warning"
            showIcon
            title={t(`存在待核对的原操作：${pendingCheck.label}（${pendingCheck.operationId}）`)}
            description={t("系统不会替您盲目重发写操作。请点击“核对原操作”只读确认服务端是否已提交或拒绝。")}
            action={<ActionButton label={t("核对原操作")} onAction={checkPendingReceipt} />}
          />
        )}

        <RecordFacts
          items={[
            { key: "overdue", label: t("已逾期"), value: stats.overdue },
            { key: "due", label: t("已到期"), value: stats.due },
            { key: "upcoming", label: t("临期提醒"), value: stats.upcoming },
            { key: "insufficient", label: t("证据不足"), value: stats.insufficient },
            { key: "pendingReview", label: t("待复核基线/读数"), value: stats.pendingReview },
            { key: "plans", label: t("生效计划数"), value: (overview?.plans ?? []).filter(p => p.status === "active").length },
          ]}
        />

        <Tabs
          className="uxd-section-tabs"
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: "obligations",
              label: t(`到期待办与观察 (${filteredObligations.length})`),
              children: (
                <ListSection
                  title={t("周期待办列表")}
                  controls={
                    <ListFilterBar>
                      <Select
                        aria-label={t("地点")}
                        value={locationFilter}
                        onChange={setLocationFilter}
                        options={[
                          { value: "all", label: t("全部地点") },
                          ...(overview?.locations ?? []).map(l => ({ value: l.id, label: l.name })),
                        ]}
                      />
                      <Select
                        aria-label={t("观察状态")}
                        value={observationFilter}
                        onChange={setObservationFilter}
                        options={[
                          { value: "all", label: t("全部观察状态") },
                          ...Object.entries(OBSERVATION_META).map(([k, v]) => ({ value: k, label: t(v.label) })),
                        ]}
                      />
                      <Select
                        aria-label={t("办理状态")}
                        value={handlingFilter}
                        onChange={setHandlingFilter}
                        options={[
                          { value: "all", label: t("全部办理状态") },
                          ...Object.entries(HANDLING_META).map(([k, v]) => ({ value: k, label: t(v.label) })),
                        ]}
                      />
                      <Checkbox checked={mandatoryOnly} onChange={e => setMandatoryOnly(e.target.checked)}>
                        {t("仅看强制安全/法定")}
                      </Checkbox>
                    </ListFilterBar>
                  }
                >
                  <Table<PmObligationRecord>
                    rowKey="id"
                    dataSource={filteredObligations}
                    pagination={{ pageSize: 20 }}
                    scroll={{ x: 1100 }}
                    columns={[
                      {
                        title: t("标的与养护项"),
                        render: (_v, row) => (
                          <DataTableText
                            primary={`${row.targetLabel} · ${row.itemName}`}
                            secondary={`${row.planCode} v${row.planVersion} · 周期 #${row.cycleSeq} · ${locationMap.get(row.locationId) ?? row.locationId}`}
                          />
                        ),
                      },
                      {
                        title: t("性质"),
                        render: (_v, row) => (
                          <DataTableStatus tone={row.mandatory ? "error" : "neutral"}>
                            {row.mandatory ? t("强制安全") : t("商业养护")}
                          </DataTableStatus>
                        ),
                      },
                      {
                        title: t("观察状态"),
                        render: (_v, row) => {
                          const meta = OBSERVATION_META[row.observationStatus];
                          return (
                            <div>
                              <DataTableStatus tone={meta.tone}>{t(meta.label)}</DataTableStatus>
                              {row.missingEvidenceReasons.length > 0 && (
                                <DataTableText primary="" secondary={row.missingEvidenceReasons[0]} />
                              )}
                            </div>
                          );
                        },
                      },
                      {
                        title: t("办理状态"),
                        render: (_v, row) => {
                          const meta = HANDLING_META[row.handlingStatus];
                          return (
                            <div>
                              <DataTableStatus tone={meta.tone}>{t(meta.label)}</DataTableStatus>
                              {row.deferredUntil && (
                                <DataTableText primary="" secondary={`延至 ${formatTime(row.deferredUntil)}`} />
                              )}
                            </div>
                          );
                        },
                      },
                      {
                        title: t("到期 / 排期"),
                        render: (_v, row) => (
                          <DataTableText
                            primary={formatTime(row.dueAt)}
                            secondary={row.plannedStartAt ? `排期 ${formatTime(row.plannedStartAt)}` : undefined}
                          />
                        ),
                      },
                      {
                        title: t("关联工单与管控"),
                        render: (_v, row) => (
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                            {row.workOrderId && (
                              <Button size="small" onClick={() => context.openWorkOrder(row.workOrderId!)}>
                                {row.workOrderNo ?? t("工单")}
                              </Button>
                            )}
                            {row.assetControlId && (
                              <Button size="small" onClick={() => context.openControls(row.targetType === "asset" ? row.targetId : undefined)}>
                                {row.emergencyStop ? t("紧急停租管控") : t("人工管控")}
                              </Button>
                            )}
                            {row.targetType === "asset" && (
                              <Button size="small" onClick={() => context.openAsset(row.targetId)}>
                                {t("资产")}
                              </Button>
                            )}
                          </div>
                        ),
                      },
                      {
                        title: t("操作"),
                        render: (_v, row) => {
                          const closed = row.handlingStatus === "completed" || row.handlingStatus === "cancelled";
                          return (
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                              {!closed && (permissions.planManage || permissions.workManage) && (
                                <Button size="small" onClick={() => openScheduleDrawer(row)}>
                                  {row.workOrderId ? t("改期/补充管控") : t("安排工单")}
                                </Button>
                              )}
                              {!closed && permissions.planManage && !row.mandatory && (
                                <Button size="small" onClick={() => openDeferDrawer(row)}>
                                  {t("商业延期")}
                                </Button>
                              )}
                              {!closed && permissions.workManage && (
                                <Button size="small" onClick={() => openExecutionDrawer(row)}>
                                  {t("执行与配件")}
                                </Button>
                              )}
                              {!closed && permissions.workReview && (
                                <Button size="small" onClick={() => openAcceptDrawer(row)}>
                                  {t("分项验收")}
                                </Button>
                              )}
                              {!closed && permissions.planManage && !row.mandatory && (
                                <Button
                                  size="small"
                                  onClick={() => {
                                    cancelForm.resetFields();
                                    cancelForm.setFieldsValue({ reason: "" });
                                    setDrawer({ kind: "cancel", obligation: row });
                                  }}
                                >
                                  {t("取消")}
                                </Button>
                              )}
                              <Button size="small" onClick={() => setDrawer({ kind: "history", obligation: row })}>
                                {t("履历")}
                              </Button>
                            </div>
                          );
                        },
                      },
                    ]}
                  />
                </ListSection>
              ),
            },
            {
              key: "schedule",
              label: t("养护日程分组"),
              children: (
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  {scheduleGroups.length === 0 ? (
                    <Alert type="info" showIcon title={t("当前筛选条件下暂无待执行养护日程")} />
                  ) : (
                    scheduleGroups.map(([day, rows]) => (
                      <ListSection key={day} title={`${day}（${rows.length} 项）`}>
                        <Table<PmObligationRecord>
                          rowKey="id"
                          pagination={false}
                          dataSource={rows}
                          columns={[
                            {
                              title: t("标的与项目"),
                              render: (_v, r) => <DataTableText primary={`${r.targetLabel} · ${r.itemName}`} secondary={`${r.planCode} #${r.cycleSeq}`} />,
                            },
                            {
                              title: t("状态"),
                              render: (_v, r) => (
                                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                  <DataTableStatus tone={OBSERVATION_META[r.observationStatus].tone}>
                                    {t(OBSERVATION_META[r.observationStatus].label)}
                                  </DataTableStatus>
                                  <DataTableStatus tone={HANDLING_META[r.handlingStatus].tone}>
                                    {t(HANDLING_META[r.handlingStatus].label)}
                                  </DataTableStatus>
                                </div>
                              ),
                            },
                            { title: t("计划开始 / 结束"), render: (_v, r) => `${formatTime(r.plannedStartAt ?? r.dueAt)} → ${formatTime(r.plannedEndAt)}` },
                            {
                              title: t("快捷排程"),
                              render: (_v, r) => (
                                <div style={{ display: "flex", gap: 6 }}>
                                  {(permissions.planManage || permissions.workManage) && (
                                    <Button size="small" onClick={() => openScheduleDrawer(r)}>
                                      {t("排程/改期")}
                                    </Button>
                                  )}
                                  {r.workOrderId && (
                                    <Button size="small" onClick={() => context.openWorkOrder(r.workOrderId!)}>
                                      {r.workOrderNo ?? t("查看工单")}
                                    </Button>
                                  )}
                                </div>
                              ),
                            },
                          ]}
                        />
                      </ListSection>
                    ))
                  )}
                </div>
              ),
            },
            {
              key: "plans",
              label: t(`养护计划与版本 (${overview?.plans.length ?? 0})`),
              children: (
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  {(overview?.legacyPreviews ?? []).some(p => p.available) && (
                    <ListSection title={t("旧系统参数显式采用（预览）")}>
                      <Alert
                        type="info"
                        showIcon
                        title={t("旧车辆保养/清洁参数不会自动在本空间生效")}
                        description={t("须确认适用范围与初始基线后，显式采用为空间草稿并手动发布。")}
                      />
                      <Table
                        rowKey="legacySource"
                        pagination={false}
                        dataSource={(overview?.legacyPreviews ?? []).filter(p => p.available)}
                        columns={[
                          {
                            title: t("原参数来源"),
                            render: (_v, p) => (p.legacySource === "fleetMaintenance" ? t("车辆周期保养（fleetMaintenance）") : t("周期深度清洁（fleetCleaning）")),
                          },
                          { title: t("规则摘要"), dataIndex: "summary" },
                          {
                            title: t("采用状态"),
                            render: (_v, p) =>
                              p.alreadyAdoptedPlanId ? (
                                <DataTableStatus tone="success">{t("已采用为空间计划")}</DataTableStatus>
                              ) : (
                                <DataTableStatus tone="neutral">{t("未采用")}</DataTableStatus>
                              ),
                          },
                          {
                            title: t("操作"),
                            render: (_v, p) =>
                              p.alreadyAdoptedPlanId ? (
                                <Button size="small" onClick={() => context.openPlan(p.alreadyAdoptedPlanId!)}>
                                  {t("查看已采用计划")}
                                </Button>
                              ) : permissions.planManage ? (
                                <ActionButton
                                  label={t("采用为空间草稿")}
                                  onAction={async () => {
                                    const operationId = makeOperationId("pm_adopt");
                                    await executeCommand(
                                      { operationId, action: "adopt_legacy", targetId: p.legacySource, label: "采用旧参数为养护草稿" },
                                      () =>
                                        api.adoptLegacyPlan({
                                          operationId,
                                          expectedRevision: 0,
                                          legacySource: p.legacySource,
                                          code: p.draftFields?.code ?? `LEGACY-${p.legacySource.toUpperCase()}`,
                                          name: p.draftFields?.name ?? "旧参数迁移养护计划",
                                          locationIds: [],
                                          reason: `显式从租户旧参数 ${p.legacySource} 采用为当前空间养护草稿`,
                                        }),
                                      "已生成空间养护计划草稿，请核定基线后发布",
                                    );
                                  }}
                                />
                              ) : null,
                          },
                        ]}
                      />
                    </ListSection>
                  )}

                  <ListSection
                    title={t("空间养护计划")}
                    extra={
                      permissions.planManage ? (
                        <div style={{ display: "flex", gap: 8 }}>
                          <Button onClick={() => openBaselineDrawer()}>{t("核定初始基线")}</Button>
                          <Button onClick={() => openPlanDrawer()}>{t("新建计划草稿")}</Button>
                        </div>
                      ) : undefined
                    }
                  >
                    <Table<PmPlanRecord>
                      rowKey="id"
                      dataSource={overview?.plans ?? []}
                      pagination={{ pageSize: 20 }}
                      columns={[
                        {
                          title: t("计划名称"),
                          render: (_v, plan) => {
                            const f = plan.published?.fields ?? plan.draft;
                            return <DataTableText primary={f.name} secondary={`${f.code} · ${f.scope.scopeType} · ${f.items.length} 项`} />;
                          },
                        },
                        {
                          title: t("状态与版本"),
                          render: (_v, plan) => (
                            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                              <DataTableStatus tone={PLAN_STATUS_META[plan.status].tone}>
                                {t(PLAN_STATUS_META[plan.status].label)}
                              </DataTableStatus>
                              <span>{plan.version > 0 ? `v${plan.version}` : t("未发布")}</span>
                            </div>
                          ),
                        },
                        {
                          title: t("策略摘要"),
                          render: (_v, plan) => {
                            const f = plan.published?.fields ?? plan.draft;
                            return (
                              <DataTableText
                                primary={f.mandatory ? t("强制安全（不可延期）") : f.deferralPolicy.allowed ? t(`可延期 ${f.deferralPolicy.maxDeferCount} 次`) : t("禁止延期")}
                                secondary={f.autoSchedulePolicy.enabled ? t("已开启受控自动建单") : t("人工排程")}
                              />
                            );
                          },
                        },
                        { title: t("最近更新"), render: (_v, plan) => formatTime(plan.updatedAt) },
                        {
                          title: t("操作"),
                          render: (_v, plan) => (
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                              <Button size="small" onClick={() => context.openPlan(plan.id)}>
                                {t("详情与履历")}
                              </Button>
                              {permissions.planManage && plan.status !== "retired" && (
                                <Button size="small" onClick={() => openPlanDrawer(plan)}>
                                  {t("编辑草稿")}
                                </Button>
                              )}
                              {permissions.planManage && (
                                <Button size="small" onClick={() => openBaselineDrawer(plan)}>
                                  {t("核定基线")}
                                </Button>
                              )}
                            </div>
                          ),
                        },
                      ]}
                    />
                  </ListSection>
                </div>
              ),
            },
            {
              key: "readings_contractors",
              label: t("读数校准与外协档案"),
              children: (
                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  <ListSection
                    title={t("表计换表 / 归零 / 读数更正记录")}
                    extra={
                      permissions.planManage || permissions.workManage ? (
                        <Button onClick={openReadingDrawer}>{t("登记读数校准")}</Button>
                      ) : undefined
                    }
                  >
                    <Table<PmReadingAdjustmentRecord>
                      rowKey="id"
                      dataSource={overview?.readingAdjustments ?? []}
                      pagination={{ pageSize: 15 }}
                      columns={[
                        { title: t("标的与指标"), render: (_v, a) => <DataTableText primary={a.targetId} secondary={`${a.targetType} · ${a.metric} (${a.unit})`} /> },
                        { title: t("调整类型"), dataIndex: "adjustmentType" },
                        { title: t("读数衔接"), render: (_v, a) => `${a.oldMeterFinalValue} → ${a.newMeterStartValue} ${a.unit}` },
                        { title: t("生效时间"), render: (_v, a) => formatTime(a.effectiveAt) },
                        {
                          title: t("状态"),
                          render: (_v, a) => (
                            <DataTableStatus tone={a.status === "pending_review" ? "warning" : "success"}>
                              {a.status === "pending_review" ? t(`待复核 (${a.affectedBaselineIds.length} 条基线)`) : a.status === "resolved" ? t("已复核") : t("已生效")}
                            </DataTableStatus>
                          ),
                        },
                        {
                          title: t("操作"),
                          render: (_v, a) =>
                            a.status === "pending_review" && permissions.workReview ? (
                              <Button
                                size="small"
                                onClick={() => {
                                  resolveReadingForm.resetFields();
                                  resolveReadingForm.setFieldsValue({ resolutionNote: "", reason: "复核读数更正对历史基线的影响" });
                                  setDrawer({ kind: "resolve_reading", adjustment: a });
                                }}
                              >
                                {t("完成复核")}
                              </Button>
                            ) : null,
                        },
                      ]}
                    />
                  </ListSection>

                  <ListSection
                    title={t("外协养护服务商档案")}
                    extra={
                      permissions.planManage ? (
                        <Button onClick={() => openContractorDrawer()}>{t("新建外协档案")}</Button>
                      ) : undefined
                    }
                  >
                    <Table<PmContractorRecord>
                      rowKey="id"
                      dataSource={overview?.contractors ?? []}
                      pagination={{ pageSize: 15 }}
                      columns={[
                        { title: t("外协服务商"), render: (_v, c) => <DataTableText primary={c.name} secondary={c.code} /> },
                        { title: t("联系人"), render: (_v, c) => <DataTableText primary={c.contactName} secondary={c.contactPhone} /> },
                        { title: t("服务范围与资质"), render: (_v, c) => <DataTableText primary={c.serviceScope} secondary={c.qualifications} /> },
                        {
                          title: t("状态"),
                          render: (_v, c) => (
                            <DataTableStatus tone={c.status === "active" ? "success" : "neutral"}>
                              {c.status === "active" ? t("启用") : t("停用")}
                            </DataTableStatus>
                          ),
                        },
                        {
                          title: t("操作"),
                          render: (_v, c) =>
                            permissions.planManage ? (
                              <Button size="small" onClick={() => openContractorDrawer(c)}>
                                {t("编辑")}
                              </Button>
                            ) : null,
                        },
                      ]}
                    />
                  </ListSection>
                </div>
              ),
            },
          ]}
        />

        {/* Drawer: 安排工单 / 联动管控 */}
        <Drawer
          open={drawer?.kind === "schedule"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "schedule" ? t(`安排养护工单 · ${drawer.obligation.targetLabel}`) : ""}
          width={520}
          footer={
            drawer?.kind === "schedule" && (
              <SaveButton
                form={scheduleForm}
                label={t("确认安排")}
                onSave={async values => {
                  const ob = drawer.obligation;
                  const operationId = makeOperationId("pm_schedule");
                  const ok = await executeCommand(
                    { operationId, action: "schedule", targetId: ob.id, label: `安排 ${ob.targetLabel} 养护工单` },
                    () =>
                      api.scheduleObligation(ob.id, {
                        operationId,
                        expectedRevision: ob.revision,
                        plannedStartAt: toIsoInstant(values.plannedStartAt, true),
                        ...(values.plannedEndAt?.trim() ? { plannedEndAt: toIsoInstant(values.plannedEndAt) } : {}),
                        ...(values.mergeIntoWorkOrderId?.trim() ? { mergeIntoWorkOrderId: values.mergeIntoWorkOrderId.trim() } : {}),
                        ...(values.contractorId ? { contractorId: values.contractorId } : {}),
                        createAssetControl: Boolean(values.createAssetControl),
                        ...(values.createAssetControl && values.controlTypeCode?.trim() ? { controlTypeCode: values.controlTypeCode.trim() } : {}),
                        emergencyStop: Boolean(values.emergencyStop),
                        ...(values.emergencyStop ? { confirmedEmergency: Boolean(values.confirmedEmergency) } : {}),
                        reason: values.reason,
                      }),
                    "已安排养护工单并更新周期待办",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={scheduleForm} layout="vertical">
            <Form.Item name="plannedStartAt" label={t("计划开始时间（ISO 8601）")} rules={[{ required: true, message: t("请填写计划开始时间") }]}>
              <Input placeholder="2026-12-30T09:00:00+08:00" />
            </Form.Item>
            <Form.Item name="plannedEndAt" label={t("计划结束时间（可选）")}>
              <Input placeholder="2026-12-30T18:00:00+08:00" />
            </Form.Item>
            <Form.Item name="mergeIntoWorkOrderId" label={t("合并到已有养护工单 ID（可选，同标的合并执行）")}>
              <Input placeholder={t("留空则新建原养护工单")} />
            </Form.Item>
            <Form.Item name="contractorId" label={t("委派外协服务商（可选）")}>
              <Select
                allowClear
                options={(overview?.contractors ?? []).filter(c => c.status === "active").map(c => ({ value: c.id, label: `${c.name} (${c.code})` }))}
              />
            </Form.Item>
            <Form.Item name="createAssetControl" valuePropName="checked">
              <Checkbox>{t("同时创建人工管控限制出租（存在冲突订单时服务端将拒绝）")}</Checkbox>
            </Form.Item>
            {scheduleCreateControl && (
              <Form.Item name="controlTypeCode" label={t("人工管控类型编码")} rules={[{ required: true, message: t("请输入管控类型编码") }]}>
                <Input placeholder="MAINTENANCE_BLOCK" />
              </Form.Item>
            )}
            {permissions.emergency && (
              <>
                <Form.Item name="emergencyStop" valuePropName="checked">
                  <Checkbox>{t("紧急安全停租（须单独确认，记录订单冲突不自动取消订单）")}</Checkbox>
                </Form.Item>
                {scheduleEmergencyStop && (
                  <Form.Item name="confirmedEmergency" valuePropName="checked">
                    <Checkbox>{t("我已确认启用紧急停租并承担冲突订单人工处置责任")}</Checkbox>
                  </Form.Item>
                )}
              </>
            )}
            <Form.Item name="reason" label={t("排程原因")} rules={[{ required: true, message: t("请填写原因") }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 商业延期 */}
        <Drawer
          open={drawer?.kind === "defer"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "defer" ? t(`申请商业延期 · ${drawer.obligation.targetLabel}`) : ""}
          width={460}
          footer={
            drawer?.kind === "defer" && (
              <SaveButton
                form={deferForm}
                label={t("提交商业延期")}
                onSave={async values => {
                  const ob = drawer.obligation;
                  const operationId = makeOperationId("pm_defer");
                  const ok = await executeCommand(
                    { operationId, action: "defer", targetId: ob.id, label: `商业延期 ${ob.targetLabel}` },
                    () =>
                      api.deferObligation(ob.id, {
                        operationId,
                        expectedRevision: ob.revision,
                        deferredUntil: toIsoInstant(values.deferredUntil),
                        reason: values.reason,
                      }),
                    "已记录商业延期，计划到期红线保持原记录",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={deferForm} layout="vertical">
            <Alert type="info" showIcon title={t("强制安全/法定项不可商业延期，延期上限由已发布计划策略约束。")} />
            <Form.Item name="deferredUntil" label={t("延期目标时间（ISO 8601）")} rules={[{ required: true, message: t("请填写延期时间") }]}>
              <Input />
            </Form.Item>
            <Form.Item name="reason" label={t("延期理由")} rules={[{ required: true, message: t("请填写延期理由") }]}>
              <Input.TextArea rows={3} />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 记录执行与配件/外协 */}
        <Drawer
          open={drawer?.kind === "execution"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "execution" ? t(`记录执行与配件 · ${drawer.obligation.targetLabel}`) : ""}
          width={520}
          footer={
            drawer?.kind === "execution" && (
              <SaveButton
                form={executionForm}
                label={t("保存执行记录")}
                onSave={async values => {
                  const ob = drawer.obligation;
                  const operationId = makeOperationId("pm_exec");
                  const parts = values.partCode?.trim()
                    ? [
                        {
                          partCode: values.partCode.trim(),
                          partName: values.partName?.trim() || values.partCode.trim(),
                          unit: values.partUnit?.trim() || "件",
                          quantity: Number(values.partQuantity || 1),
                          sourceType: values.partSourceType || "inventory_issue",
                          sourceRef: values.partSourceRef?.trim() || "MANUAL-REF",
                          ...(values.partUnitCost !== undefined && values.partUnitCost !== null ? { unitCost: Number(values.partUnitCost), currency: values.partCurrency || "CNY" } : {}),
                        },
                      ]
                    : [];
                  const ok = await executeCommand(
                    { operationId, action: "record_execution", targetId: ob.id, label: `记录 ${ob.targetLabel} 执行与配件` },
                    () =>
                      api.recordExecution(ob.id, {
                        operationId,
                        expectedRevision: ob.revision,
                        ...(values.contractorId ? { contractorId: values.contractorId } : {}),
                        ...(values.workNotes?.trim() ? { workNotes: values.workNotes.trim() } : {}),
                        parts,
                        evidenceFileIds: splitIds(values.evidenceFileIds),
                        workOrderCostLinked: Boolean(values.workOrderCostLinked),
                        reason: values.reason,
                      }),
                    "养护执行与配件/外协记录已保存",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={executionForm} layout="vertical">
            <Form.Item name="contractorId" label={t("外协服务商")}>
              <Select
                allowClear
                options={(overview?.contractors ?? []).map(c => ({ value: c.id, label: `${c.name} (${c.code})` }))}
              />
            </Form.Item>
            <Form.Item name="workNotes" label={t("施工与检测摘要")}>
              <Input.TextArea rows={2} />
            </Form.Item>
            <Form.Item name="partCode" label={t("领用配件编码（可选）")}>
              <Input placeholder="OIL-FILTER-01" />
            </Form.Item>
            <Form.Item name="partName" label={t("配件名称")}>
              <Input placeholder={t("机油滤清器")} />
            </Form.Item>
            <Form.Item name="partUnit" label={t("计量单位")}>
              <Input />
            </Form.Item>
            <Form.Item name="partQuantity" label={t("配件数量")}>
              <InputNumber min={0.01} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="partSourceType" label={t("配件来源")}>
              <Select
                options={[
                  { value: "inventory_issue", label: t("备件库领料") },
                  { value: "purchase_receipt", label: t("采购单据直采") },
                  { value: "contractor_supplied", label: t("外协自带耗材") },
                ]}
              />
            </Form.Item>
            <Form.Item name="partSourceRef" label={t("来源单据号")}>
              <Input placeholder="PO-2026-001" />
            </Form.Item>
            <Form.Item name="partUnitCost" label={t("参考单价（仅来源引用，不重复记入资产成本）")}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="evidenceFileIds" label={t("附件证据 ID（逗号分隔）")}>
              <Input />
            </Form.Item>
            <Form.Item name="workOrderCostLinked" valuePropName="checked">
              <Checkbox>{t("已挂接原工单费用（WorkOrderCost）来源引用")}</Checkbox>
            </Form.Item>
            <Form.Item name="reason" label={t("记录说明")} rules={[{ required: true, message: t("请填写说明") }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 分项验收 */}
        <Drawer
          open={drawer?.kind === "accept"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "accept" ? t(`分项验收 · ${drawer.obligation.targetLabel}`) : ""}
          width={520}
          footer={
            drawer?.kind === "accept" && (
              <SaveButton
                form={acceptForm}
                label={t("提交验收结论")}
                onSave={async values => {
                  const ob = drawer.obligation;
                  const operationId = makeOperationId("pm_accept");
                  const verifiedReadings: Array<{ metric: "mileage" | "operating_hours" | "shutter_count"; unit: string; value: number }> = [];
                  if (values.mileageValue !== undefined && values.mileageValue !== null) {
                    verifiedReadings.push({ metric: "mileage", unit: "km", value: Number(values.mileageValue) });
                  }
                  if (values.hoursValue !== undefined && values.hoursValue !== null) {
                    verifiedReadings.push({ metric: "operating_hours", unit: "hour", value: Number(values.hoursValue) });
                  }
                  if (values.shutterValue !== undefined && values.shutterValue !== null) {
                    verifiedReadings.push({ metric: "shutter_count", unit: "count", value: Number(values.shutterValue) });
                  }
                  const ok = await executeCommand(
                    { operationId, action: "accept", targetId: ob.id, label: `分项验收 ${ob.targetLabel}` },
                    () =>
                      api.acceptObligation(ob.id, {
                        operationId,
                        expectedRevision: ob.revision,
                        result: values.result,
                        acceptedQuantity: Number(values.acceptedQuantity ?? ob.targetQuantity),
                        verifiedReadings,
                        notes: values.notes,
                        evidenceFileIds: splitIds(values.evidenceFileIds),
                        reason: values.reason,
                      }),
                    "分项验收结果已提交",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={acceptForm} layout="vertical">
            <Alert
              type="info"
              showIcon
              title={t("只有验收合格且满足所需证据，才会推进下一周期基线；不合格或未执行保持原周期并保留限制。")}
            />
            <Form.Item name="result" label={t("验收结论")} rules={[{ required: true }]}>
              <Select
                options={[
                  { value: "passed", label: t("验收合格（推进下一周期基线）") },
                  { value: "failed", label: t("验收不合格（不推进周期，需继续修复）") },
                  { value: "not_executed", label: t("未实际执行（不推进周期）") },
                ]}
              />
            </Form.Item>
            <Form.Item name="acceptedQuantity" label={t("本次验收数量（批次支持部分验收，单件恒为 1）")} rules={[{ required: true }]}>
              <InputNumber min={1} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="mileageValue" label={t("核定里程读数 km（可选）")}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="hoursValue" label={t("核定运行时长 hour（可选）")}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="shutterValue" label={t("核定快门数 count（可选）")}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="evidenceFileIds" label={t("验收证据文件 ID（逗号分隔）")}>
              <Input />
            </Form.Item>
            <Form.Item name="notes" label={t("验收记录与结果说明")} rules={[{ required: true, message: t("请填写验收说明") }]}>
              <Input.TextArea rows={3} />
            </Form.Item>
            <Form.Item name="reason" label={t("审批/复核原因")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 取消非强制待办 */}
        <Drawer
          open={drawer?.kind === "cancel"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "cancel" ? t(`取消待办 · ${drawer.obligation.targetLabel}`) : ""}
          width={440}
          footer={
            drawer?.kind === "cancel" && (
              <SaveButton
                form={cancelForm}
                danger
                label={t("确认取消")}
                onSave={async values => {
                  const ob = drawer.obligation;
                  const operationId = makeOperationId("pm_cancel");
                  const ok = await executeCommand(
                    { operationId, action: "cancel", targetId: ob.id, label: `取消待办 ${ob.targetLabel}` },
                    () =>
                      api.cancelObligation(ob.id, {
                        operationId,
                        expectedRevision: ob.revision,
                        reason: values.reason,
                      }),
                    "已取消本条非强制待办，原周期基线未重置",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={cancelForm} layout="vertical">
            <Alert type="warning" showIcon title={t("取消待办不会推进或重置周期基线；强制安全/法定项禁止取消。")} />
            <Form.Item name="reason" label={t("取消原因")} rules={[{ required: true, message: t("请填写原因") }]}>
              <Input.TextArea rows={3} />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 待办履历 */}
        <Drawer
          open={drawer?.kind === "history"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "history" ? t(`周期履历 · ${drawer.obligation.targetLabel}`) : ""}
          width={640}
        >
          <Table
            rowKey="revision"
            loading={historyQuery.isLoading}
            pagination={false}
            dataSource={historyQuery.data ?? []}
            columns={[
              { title: t("修订"), render: (_v, ev) => `r${ev.revision}` },
              { title: t("动作"), dataIndex: "action" },
              { title: t("原因"), dataIndex: "reason" },
              { title: t("操作键"), dataIndex: "operationId" },
              { title: t("时间"), render: (_v, ev) => formatTime(ev.createdAt) },
            ]}
          />
        </Drawer>

        {/* Drawer: 新建 / 编辑计划草稿 */}
        <Drawer
          open={drawer?.kind === "plan"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "plan" && drawer.plan ? t("编辑养护计划草稿") : t("新建养护计划草稿")}
          width={580}
          footer={
            drawer?.kind === "plan" && (
              <SaveButton
                form={planForm}
                label={t("保存计划草稿")}
                onSave={async values => {
                  const existing = drawer.plan;
                  const primaryMetric = values.primaryMetric as PmTriggerMetric;
                  const triggers = [
                    {
                      metric: primaryMetric,
                      unit: PM_METRIC_UNITS[primaryMetric],
                      precision: 0 as const,
                      interval: Number(values.primaryInterval),
                      advanceLead: Number(values.primaryAdvance ?? 0),
                    },
                  ];
                  if (values.secondaryMetric && values.secondaryMetric !== "none") {
                    const sec = values.secondaryMetric as PmTriggerMetric;
                    triggers.push({
                      metric: sec,
                      unit: PM_METRIC_UNITS[sec],
                      precision: 0 as const,
                      interval: Number(values.secondaryInterval),
                      advanceLead: Number(values.secondaryAdvance ?? 0),
                    });
                  }
                  const operationId = makeOperationId("pm_plan_draft");
                  const payload = {
                    operationId,
                    expectedRevision: existing?.revision ?? 0,
                    reason: values.reason,
                    fields: {
                      code: values.code.trim(),
                      name: values.name.trim(),
                      ...(values.description?.trim() ? { description: values.description.trim() } : {}),
                      scope: {
                        scopeType: values.scopeType,
                        targetIds: splitIds(values.targetIds),
                        locationIds: values.locationIds ?? [],
                      },
                      mandatory: Boolean(values.mandatory),
                      deferralPolicy: values.mandatory
                        ? { allowed: false, maxDeferDays: 0, maxDeferCount: 0 }
                        : {
                            allowed: Boolean(values.deferAllowed),
                            maxDeferDays: values.deferAllowed ? Number(values.maxDeferDays || 1) : 0,
                            maxDeferCount: values.deferAllowed ? Number(values.maxDeferCount || 1) : 0,
                          },
                      autoSchedulePolicy: {
                        enabled: Boolean(values.autoScheduleEnabled),
                        createControl: Boolean(values.autoScheduleEnabled && values.autoCreateControl),
                        ...(values.autoScheduleEnabled && values.autoCreateControl && values.autoControlTypeCode?.trim()
                          ? { controlTypeCode: values.autoControlTypeCode.trim() }
                          : {}),
                        assigneeStrategy: "unassigned" as const,
                      },
                      items: [
                        {
                          id: values.itemId || `pm_item_${Date.now().toString(36)}`,
                          code: values.itemCode.trim(),
                          name: values.itemName.trim(),
                          workOrderType: values.workOrderType,
                          mandatory: Boolean(values.mandatory || values.itemMandatory),
                          triggers,
                          acceptanceStandard: values.acceptanceStandard.trim(),
                          requiredEvidence: Boolean(values.requiredEvidence),
                          ...(values.budgetAmount !== undefined && values.budgetAmount !== null
                            ? { budgetAmount: Number(values.budgetAmount), currency: values.currency || "CNY" }
                            : {}),
                          expectedParts: [],
                        },
                      ],
                    },
                  };
                  const ok = await executeCommand(
                    { operationId, action: "save_draft", targetId: existing?.id ?? payload.fields.code, label: "保存养护计划草稿" },
                    () => (existing ? api.updatePlanDraft(existing.id, payload) : api.createPlanDraft(payload)),
                    "养护计划草稿已保存",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={planForm} layout="vertical">
            <Form.Item name="code" label={t("计划编码")} rules={[{ required: true }]}>
              <Input placeholder="PM-VEHICLE-5000KM" />
            </Form.Item>
            <Form.Item name="name" label={t("计划名称")} rules={[{ required: true }]}>
              <Input placeholder={t("车辆 5000 公里 / 6 个月例行保养")} />
            </Form.Item>
            <Form.Item name="description" label={t("说明")}>
              <Input.TextArea rows={2} />
            </Form.Item>
            <Form.Item name="scopeType" label={t("适用范围维度")} rules={[{ required: true }]}>
              <Select
                options={[
                  { value: "category", label: t("当前品类全部适用资产") },
                  { value: "item_group", label: t("指定商品型号") },
                  { value: "asset", label: t("指定单件资产") },
                  { value: "operating_lot", label: t("指定经营批次") },
                ]}
              />
            </Form.Item>
            <Form.Item name="targetIds" label={t("适用标的 ID（非全品类时必填，逗号分隔）")}>
              <Input />
            </Form.Item>
            <Form.Item name="locationIds" label={t("限定门店/地点（留空为当前授权全部地点）")}>
              <Select mode="multiple" allowClear options={(overview?.locations ?? []).map(l => ({ value: l.id, label: l.name }))} />
            </Form.Item>
            <Form.Item name="mandatory" valuePropName="checked">
              <Checkbox>{t("强制安全/法定检验计划（禁止商业延期与随意取消）")}</Checkbox>
            </Form.Item>
            <Form.Item name="deferAllowed" valuePropName="checked">
              <Checkbox>{t("允许商业延期（仅非强制计划生效）")}</Checkbox>
            </Form.Item>
            {planDeferAllowed && (
              <>
                <Form.Item name="maxDeferDays" label={t("单次最大延期天数")}>
                  <InputNumber min={1} max={365} style={{ width: "100%" }} />
                </Form.Item>
                <Form.Item name="maxDeferCount" label={t("同周期最多延期次数")}>
                  <InputNumber min={1} max={12} style={{ width: "100%" }} />
                </Form.Item>
              </>
            )}
            <Form.Item name="autoScheduleEnabled" valuePropName="checked">
              <Checkbox>{t("允许扫描时按策略受控自动建单")}</Checkbox>
            </Form.Item>
            {planAutoEnabled && (
              <>
                <Form.Item name="autoCreateControl" valuePropName="checked">
                  <Checkbox>{t("自动建单时同步创建人工管控")}</Checkbox>
                </Form.Item>
                {planAutoControl && (
                  <Form.Item name="autoControlTypeCode" label={t("自动联动管控类型编码")} rules={[{ required: true }]}>
                    <Input placeholder="MAINTENANCE_BLOCK" />
                  </Form.Item>
                )}
              </>
            )}
            <Form.Item name="itemId" hidden>
              <Input />
            </Form.Item>
            <Form.Item name="itemCode" label={t("养护项目编码")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="itemName" label={t("养护项目名称")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="workOrderType" label={t("关联原工单类型")} rules={[{ required: true }]}>
              <Select options={WORK_ORDER_TYPE_OPTIONS} />
            </Form.Item>
            <Form.Item name="primaryMetric" label={t("主触发指标")} rules={[{ required: true }]}>
              <Select options={Object.entries(METRIC_LABELS).map(([k, v]) => ({ value: k, label: t(v) }))} />
            </Form.Item>
            <Form.Item name="primaryInterval" label={t("主触发周期值")} rules={[{ required: true }]}>
              <InputNumber min={1} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="primaryAdvance" label={t("主触发提前提醒量（须小于周期值）")}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="secondaryMetric" label={t("第二触发指标（可选，任一满足即到期）")}>
              <Select
                options={[
                  { value: "none", label: t("无第二指标") },
                  ...Object.entries(METRIC_LABELS).map(([k, v]) => ({ value: k, label: t(v) })),
                ]}
              />
            </Form.Item>
            {planSecondaryMetric && planSecondaryMetric !== "none" && (
              <>
                <Form.Item name="secondaryInterval" label={t("第二触发周期值")} rules={[{ required: true }]}>
                  <InputNumber min={1} style={{ width: "100%" }} />
                </Form.Item>
                <Form.Item name="secondaryAdvance" label={t("第二触发提前提醒量")}>
                  <InputNumber min={0} style={{ width: "100%" }} />
                </Form.Item>
              </>
            )}
            <Form.Item name="acceptanceStandard" label={t("验收标准")} rules={[{ required: true }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
            <Form.Item name="requiredEvidence" valuePropName="checked">
              <Checkbox>{t("验收时强制要求上传证据文件")}</Checkbox>
            </Form.Item>
            <Form.Item name="budgetAmount" label={t("预算参考金额（可选，不计入实发成本）")}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="currency" label={t("预算币种")}>
              <Select options={[{ value: "CNY", label: "CNY" }, { value: "USD", label: "USD" }]} />
            </Form.Item>
            <Form.Item name="reason" label={t("修订原因")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 核定初始基线 */}
        <Drawer
          open={drawer?.kind === "baseline"}
          onClose={() => setDrawer(undefined)}
          title={t("核定初始养护基线")}
          width={500}
          footer={
            drawer?.kind === "baseline" && (
              <SaveButton
                form={baselineForm}
                label={t("保存核定基线")}
                onSave={async values => {
                  const operationId = makeOperationId("pm_baseline");
                  const metrics =
                    values.metric && values.metric !== "none"
                      ? [
                          {
                            metric: values.metric as "mileage" | "operating_hours" | "rental_count" | "shutter_count",
                            unit: PM_METRIC_UNITS[values.metric as PmTriggerMetric],
                            value: Number(values.metricValue ?? 0),
                          },
                        ]
                      : [];
                  const ok = await executeCommand(
                    { operationId, action: "verify_baseline", targetId: values.targetId, label: "核定初始周期基线" },
                    () =>
                      api.verifyBaseline({
                        operationId,
                        expectedRevision: 0,
                        planId: values.planId,
                        itemId: values.itemId,
                        targetType: values.targetType,
                        targetId: values.targetId,
                        anchorAt: toIsoInstant(values.anchorAt, true),
                        acceptedQuantity: Number(values.acceptedQuantity ?? 1),
                        metrics,
                        reason: values.reason,
                      }),
                    "初始基线已核定并生效",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={baselineForm} layout="vertical">
            <Form.Item name="planId" label={t("所属养护计划")} rules={[{ required: true }]}>
              <Select options={(overview?.plans ?? []).map(p => ({ value: p.id, label: `${(p.published?.fields ?? p.draft).name}` }))} />
            </Form.Item>
            <Form.Item name="itemId" label={t("养护项目")} rules={[{ required: true }]}>
              <Select options={baselineItems.map(i => ({ value: i.id, label: `${i.name} (${i.code})` }))} />
            </Form.Item>
            <Form.Item name="targetType" label={t("标的类型")} rules={[{ required: true }]}>
              <Select options={[{ value: "asset", label: t("单件资产") }, { value: "operating_lot", label: t("经营批次") }]} />
            </Form.Item>
            <Form.Item name="targetId" label={t("标的 ID")} rules={[{ required: true }]}>
              <Select
                showSearch
                options={(overview?.assets ?? []).map(a => ({ value: a.id, label: `${a.assetNo} · ${a.itemGroupName}` }))}
              />
            </Form.Item>
            <Form.Item name="anchorAt" label={t("上次已核定完成时间（ISO 8601）")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="acceptedQuantity" label={t("基线覆盖数量（单件为 1）")} rules={[{ required: true }]}>
              <InputNumber min={1} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="metric" label={t("初始锚定读数指标（可选）")}>
              <Select
                options={[
                  { value: "none", label: t("仅按日历锚定") },
                  { value: "mileage", label: t("里程 km") },
                  { value: "operating_hours", label: t("运行时长 hour") },
                  { value: "rental_count", label: t("出租次数 count") },
                  { value: "shutter_count", label: t("快门次数 count") },
                ]}
              />
            </Form.Item>
            {baselineMetric && baselineMetric !== "none" && (
              <Form.Item name="metricValue" label={t("上次验收时核定读数值")} rules={[{ required: true }]}>
                <InputNumber min={0} style={{ width: "100%" }} />
              </Form.Item>
            )}
            <Form.Item name="reason" label={t("核定依据")} rules={[{ required: true }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 登记表计换表 / 归零 / 读数更正 */}
        <Drawer
          open={drawer?.kind === "reading"}
          onClose={() => setDrawer(undefined)}
          title={t("登记读数校准（换表 / 归零 / 更正）")}
          width={500}
          footer={
            drawer?.kind === "reading" && (
              <SaveButton
                form={readingForm}
                label={t("提交校准记录")}
                onSave={async values => {
                  const operationId = makeOperationId("pm_reading");
                  const metric = values.metric as "mileage" | "operating_hours" | "shutter_count";
                  const ok = await executeCommand(
                    { operationId, action: "adjust_reading", targetId: values.targetId, label: "登记读数校准" },
                    () =>
                      api.recordReadingAdjustment({
                        operationId,
                        expectedRevision: 0,
                        targetType: values.targetType,
                        targetId: values.targetId,
                        metric,
                        unit: PM_METRIC_UNITS[metric],
                        adjustmentType: values.adjustmentType,
                        effectiveAt: toIsoInstant(values.effectiveAt, true),
                        oldMeterFinalValue: Number(values.oldMeterFinalValue),
                        newMeterStartValue: Number(values.newMeterStartValue),
                        evidenceFileIds: splitIds(values.evidenceFileIds),
                        reason: values.reason,
                      }),
                    "读数校准记录已登记",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={readingForm} layout="vertical">
            <Alert type="info" showIcon title={t("更正影响已验收历史基线时，系统自动标记待复核，不会静默覆写原验收基线。")} />
            <Form.Item name="targetType" label={t("标的类型")} rules={[{ required: true }]}>
              <Select options={[{ value: "asset", label: t("单件资产") }, { value: "operating_lot", label: t("经营批次") }]} />
            </Form.Item>
            <Form.Item name="targetId" label={t("标的 ID")} rules={[{ required: true }]}>
              <Select showSearch options={(overview?.assets ?? []).map(a => ({ value: a.id, label: `${a.assetNo} · ${a.itemGroupName}` }))} />
            </Form.Item>
            <Form.Item name="metric" label={t("读数指标")} rules={[{ required: true }]}>
              <Select
                options={[
                  { value: "mileage", label: t("里程 km") },
                  { value: "operating_hours", label: t("运行时长 hour") },
                  { value: "shutter_count", label: t("快门次数 count") },
                ]}
              />
            </Form.Item>
            <Form.Item name="adjustmentType" label={t("调整原因类型")} rules={[{ required: true }]}>
              <Select
                options={[
                  { value: "meter_replacement", label: t("更换仪表/里程表") },
                  { value: "meter_reset", label: t("表计归零") },
                  { value: "correction", label: t("历史读数更正") },
                ]}
              />
            </Form.Item>
            <Form.Item name="effectiveAt" label={t("生效时间（ISO 8601）")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="oldMeterFinalValue" label={t("旧表终值")} rules={[{ required: true }]}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="newMeterStartValue" label={t("新表初值 / 更正值")} rules={[{ required: true }]}>
              <InputNumber min={0} style={{ width: "100%" }} />
            </Form.Item>
            <Form.Item name="evidenceFileIds" label={t("佐证附件 ID（逗号分隔）")}>
              <Input />
            </Form.Item>
            <Form.Item name="reason" label={t("说明")} rules={[{ required: true }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 复核受影响基线 */}
        <Drawer
          open={drawer?.kind === "resolve_reading"}
          onClose={() => setDrawer(undefined)}
          title={t("复核读数更正影响")}
          width={460}
          footer={
            drawer?.kind === "resolve_reading" && (
              <SaveButton
                form={resolveReadingForm}
                label={t("确认复核完成")}
                onSave={async values => {
                  const adj = drawer.adjustment;
                  const operationId = makeOperationId("pm_resolve_reading");
                  const ok = await executeCommand(
                    { operationId, action: "resolve_review", targetId: adj.id, label: "复核读数更正影响" },
                    () =>
                      api.resolveReadingReview(adj.id, {
                        operationId,
                        expectedRevision: adj.revision,
                        resolutionNote: values.resolutionNote,
                        reason: values.reason,
                      }),
                    "已解除受影响基线的待复核标记",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={resolveReadingForm} layout="vertical">
            <Form.Item name="resolutionNote" label={t("复核结论说明")} rules={[{ required: true }]}>
              <Input.TextArea rows={3} />
            </Form.Item>
            <Form.Item name="reason" label={t("复核原因")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
          </Form>
        </Drawer>

        {/* Drawer: 外协服务商档案 */}
        <Drawer
          open={drawer?.kind === "contractor"}
          onClose={() => setDrawer(undefined)}
          title={drawer?.kind === "contractor" && drawer.contractor ? t("编辑外协服务商") : t("新建外协服务商")}
          width={480}
          footer={
            drawer?.kind === "contractor" && (
              <SaveButton
                form={contractorForm}
                label={t("保存外协档案")}
                onSave={async values => {
                  const existing = drawer.contractor;
                  const operationId = makeOperationId("pm_contractor");
                  const payload = {
                    operationId,
                    expectedRevision: existing?.revision ?? 0,
                    code: values.code.trim(),
                    name: values.name.trim(),
                    contactName: values.contactName.trim(),
                    contactPhone: values.contactPhone.trim(),
                    serviceScope: values.serviceScope.trim(),
                    ...(values.qualifications?.trim() ? { qualifications: values.qualifications.trim() } : {}),
                    status: values.status,
                    reason: values.reason,
                  };
                  const ok = await executeCommand(
                    { operationId, action: "save_contractor", targetId: existing?.id ?? payload.code, label: "保存外协服务商档案" },
                    () => (existing ? api.updateContractor(existing.id, payload) : api.createContractor(payload)),
                    "外协服务商档案已保存",
                  );
                  if (ok) setDrawer(undefined);
                }}
              />
            )
          }
        >
          <Form form={contractorForm} layout="vertical">
            <Form.Item name="code" label={t("服务商编码")} rules={[{ required: true }]}>
              <Input placeholder="VENDOR-4S-01" />
            </Form.Item>
            <Form.Item name="name" label={t("服务商名称")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="contactName" label={t("联系人")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="contactPhone" label={t("联系电话")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="serviceScope" label={t("承接养护范围")} rules={[{ required: true }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
            <Form.Item name="qualifications" label={t("法定/安全检测资质（可选）")}>
              <Input />
            </Form.Item>
            <Form.Item name="status" label={t("状态")} rules={[{ required: true }]}>
              <Select options={[{ value: "active", label: t("启用") }, { value: "disabled", label: t("停用") }]} />
            </Form.Item>
            <Form.Item name="reason" label={t("变更原因")} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
          </Form>
        </Drawer>
      </QueryState>
    </CorePage>
  );
}
