/**
 * Rental 预防性养护（REX-PM-01～PM-05）PostgreSQL 17 事务仓储。
 * 复用原资产、工单、人工管控、系统参数与 PRO 权益门禁；在统一锁序（Tenant → Workspace → PM对象）
 * 内提交计划版本、周期基线、唯一周期待办、工单/管控排程、分项验收与读数校准，不另造第二套工单或库存状态机。
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { RentalWorkOrder } from "./contracts";
import type {
  CreateRentalAssetControlRequest,
  EmergencyRentalAssetControlRequest,
  RentalAssetControl,
} from "./asset-controls";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { createRentalBootstrapSystemRules } from "./tenant-bootstrap-defaults";
import type { SystemRulesConfig } from "./tenant-bootstrap-contracts";
import { assetProfileId } from "./asset-operating-profile";
import {
  AcceptPmObligationRequestSchema,
  AdoptLegacyPmPlanRequestSchema,
  DeferPmObligationRequestSchema,
  PM_EMERGENCY_CONTROL_CODE,
  PM_METRIC_UNITS,
  PM_PLAN_MANAGE_CODE,
  PM_PLAN_READ_CODES,
  PM_WORK_MANAGE_CODE,
  PM_WORK_REVIEW_CODE,
  PmBaselineRecordSchema,
  PmContractorRecordSchema,
  PmObligationRecordSchema,
  PmPlanRecordSchema,
  PmReadingAdjustmentRecordSchema,
  RecordPmExecutionRequestSchema,
  RecordPmReadingAdjustmentRequestSchema,
  ResolvePmReadingReviewRequestSchema,
  SavePmContractorRequestSchema,
  SavePmPlanDraftRequestSchema,
  ScanPmObligationsRequestSchema,
  SchedulePmObligationRequestSchema,
  VerifyPmBaselineRequestSchema,
  type PmBaselineMetricValue,
  type PmBaselineRecord,
  type PmContractorRecord,
  type PmLegacyAdoptionPreview,
  type PmObligationEvent,
  type PmObligationRecord,
  type PmPlanAction,
  type PmPlanActivationPreview,
  type PmPlanEvent,
  type PmPlanRecord,
  type PmReadingAdjustmentRecord,
  type PmTargetType,
  type PmWorkspaceOverview,
} from "./preventive-maintenance";
import {
  assertDeferralAllowed,
  buildLegacyMaintenanceAdoptionDrafts,
  buildPreventiveCycleKey,
  evaluateMaintenanceItemDue,
  findBaselinesAffectedByReadingCorrection,
  type PmTrustedMetricObservation,
} from "./preventive-maintenance-policy";

export type PmAuthorityAction =
  | "read"
  | "plan_manage"
  | "work_manage"
  | "work_review"
  | "emergency";

export function assertPreventiveMaintenanceAuthority(
  identity: Partial<RequestIdentity> | undefined,
  tenantId: string,
  workspaceId: string,
  action: PmAuthorityAction,
): string {
  if (
    !identity?.userId
    || identity.tenantId !== tenantId
    || identity.workspaceId !== workspaceId
    || !workspaceId
    || identity.isSaasAdmin
    || identity.audience === "client"
    || !Array.isArray(identity.permissions)
  ) {
    throw new ForbiddenException("当前身份缺少本经营空间的预防性养护权限");
  }
  const perms = identity.permissions;
  if (action === "emergency") {
    // 强制安全紧急停租须显式拥有紧急停租权限，管理员通配符不能替代。
    if (!perms.includes(PM_EMERGENCY_CONTROL_CODE)) {
      throw new ForbiddenException("强制紧急停租须具备独立的紧急停租权限");
    }
    return identity.userId;
  }
  if (perms.includes("*")) return identity.userId;
  const required: readonly string[] =
    action === "read"
      ? PM_PLAN_READ_CODES
      : action === "plan_manage"
        ? [PM_PLAN_MANAGE_CODE]
        : action === "work_manage"
          ? [PM_WORK_MANAGE_CODE]
          : [PM_WORK_REVIEW_CODE];
  if (!required.some(code => perms.includes(code))) {
    throw new ForbiddenException("当前身份缺少对应的预防性养护操作权限");
  }
  return identity.userId;
}

const decodeJson = (value: unknown): unknown => {
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new ServiceUnavailableException("预防性养护原记录损坏");
    }
  }
  return value;
};

export interface PreventiveMaintenanceDependencies<Tx extends RentalCoreFactTransaction> {
  assetWhere(tx: Tx, tenantId: string, workspaceId: string, assetId?: string): Promise<Prisma.RentalAssetWhereInput>;
  workOrderWhere(): Prisma.RentalWorkOrderWhereInput;
  locationWhere(): Prisma.RentalFulfillmentLocationWhereInput;
  assignees(tenantId: string, locationId: string, tx: Tx): Promise<Array<{ id: string; displayName: string }>>;
  createWork(work: RentalWorkOrder, tx: Tx, controlId?: string): Promise<RentalWorkOrder>;
  createControl(
    tenantId: string,
    input: CreateRentalAssetControlRequest | EmergencyRentalAssetControlRequest,
    emergency: boolean,
    tx: Tx,
  ): Promise<RentalAssetControl>;
  readTimeZone(tenantId: string, workspaceId: string, tx: Tx): Promise<string>;
}

interface OperatingLotLite {
  id: string;
  itemGroupId: string;
  locationId: string;
  quantity: number;
  unit: string;
  label: string;
  active: boolean;
}

interface TargetDescriptor {
  targetType: PmTargetType;
  targetId: string;
  label: string;
  itemGroupId: string;
  locationId: string;
  quantity: number;
  unit: string;
  retired: boolean;
  attributes: Record<string, unknown>;
}

export class RentalPreventiveMaintenanceRepository<Tx extends RentalCoreFactTransaction> {
  constructor(
    private readonly store: RentalCoreFactStorage<Tx>,
    private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly deps: PreventiveMaintenanceDependencies<Tx>,
  ) {}

  private identity() {
    return this.contacts.getRequestIdentity() as Partial<RequestIdentity> | undefined;
  }

  private async scope(
    tx: Tx,
    tenantId: string,
    action: PmAuthorityAction,
    options: { write?: boolean; originalReceipt?: boolean } = {},
  ) {
    const identity = structuredClone(this.identity());
    const workspaceId = this.contacts.getRequestWorkspaceId() ?? "";
    const locations = structuredClone(this.contacts.getRequestLocationIds());
    const dataScope = this.contacts.getRequestDataScope();
    const actor = assertPreventiveMaintenanceAuthority(identity, tenantId, workspaceId, action);
    const current = async () => {
      assertPreventiveMaintenanceAuthority(this.identity(), tenantId, workspaceId, action);
      if (
        !isDeepStrictEqual(identity, this.identity())
        || !isDeepStrictEqual(locations, this.contacts.getRequestLocationIds())
        || dataScope !== this.contacts.getRequestDataScope()
        || (await this.contacts.resolveWorkspaceId(tx, tenantId)) !== workspaceId
      ) {
        throw new ForbiddenException("预防性养护操作期间当前身份或经营空间已变化");
      }
    };
    if (options.write) {
      await lockRentalBusinessTenant(tx, tenantId);
    }
    if (!options.originalReceipt) {
      await requireRentalIndustryEntitlement(
        this.contacts.industryEntitlement,
        tx,
        { tenantId, workspaceId },
        RENTAL_INDUSTRY_FEATURES.preventiveMaintenance,
      );
    }
    if (options.write) {
      const locked = await tx.$queryRaw<Array<{ id: string }>>(sql`
        SELECT id FROM business_workspaces WHERE "tenantId" = ${tenantId} AND id = ${workspaceId} FOR UPDATE
      `);
      if (locked.length !== 1) throw new ForbiddenException("经营空间不存在或已不可访问");
    }
    await current();
    return { tenantId, workspaceId, actor, dataScope, current };
  }

  private async readSystemRules(tx: Tx, tenantId: string): Promise<{ version: number | null; rules: SystemRulesConfig }> {
    const rows = await tx.$queryRaw<Array<{ versionNo: number; content: unknown }>>(sql`
      SELECT "versionNo", content FROM system_parameter_sets
      WHERE "tenantId" = ${tenantId} AND module = 'system-rules' AND status = 'EFFECTIVE'
      ORDER BY "versionNo" DESC LIMIT 1
    `);
    if (!rows.length) {
      return { version: null, rules: createRentalBootstrapSystemRules() };
    }
    return {
      version: rows[0].versionNo,
      rules: decodeJson(rows[0].content) as SystemRulesConfig,
    };
  }

  private async readOperatingLots(tx: Tx, tenantId: string, workspaceId: string): Promise<OperatingLotLite[]> {
    const rows = await tx.$queryRaw<
      Array<{ id: string; itemGroupId: string; locationId: string; quantity: number; effectiveTo: Date | null; body: unknown }>
    >(sql`
      SELECT id, "itemGroupId", "locationId", quantity, "effectiveTo", body
      FROM rental_operating_lots
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ORDER BY id LIMIT 5000
    `);
    return rows.map(row => {
      const body = decodeJson(row.body) as { lotNo?: string; unit?: string } | null;
      return {
        id: row.id,
        itemGroupId: row.itemGroupId,
        locationId: row.locationId,
        quantity: Number(row.quantity),
        unit: typeof body?.unit === "string" && body.unit.trim() ? body.unit.trim() : "件",
        label: typeof body?.lotNo === "string" && body.lotNo.trim() ? body.lotNo.trim() : row.id,
        active: row.effectiveTo === null,
      };
    });
  }

  private async readPlansRaw(tx: Tx, tenantId: string, workspaceId: string): Promise<PmPlanRecord[]> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_plans
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ORDER BY "updatedAt" DESC, id ASC LIMIT 500
    `);
    return rows.map(r => PmPlanRecordSchema.parse(decodeJson(r.body)));
  }

  private async readPlanLocked(tx: Tx, tenantId: string, workspaceId: string, planId: string, forUpdate: boolean): Promise<PmPlanRecord | null> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_plans
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId} AND id = ${planId}
      ${forUpdate ? sql`FOR UPDATE` : sql``}
    `);
    if (!rows.length) return null;
    return PmPlanRecordSchema.parse(decodeJson(rows[0].body));
  }

  private async readBaselinesRaw(tx: Tx, tenantId: string, workspaceId: string, planId?: string): Promise<PmBaselineRecord[]> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_baselines
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ${planId ? sql`AND "planId" = ${planId}` : sql``}
      ORDER BY "updatedAt" DESC, id ASC LIMIT 5000
    `);
    return rows.map(r => PmBaselineRecordSchema.parse(decodeJson(r.body)));
  }

  private async readAdjustmentsRaw(tx: Tx, tenantId: string, workspaceId: string): Promise<PmReadingAdjustmentRecord[]> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_reading_adjustments
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ORDER BY "recordedAt" DESC, id ASC LIMIT 2000
    `);
    return rows.map(r => PmReadingAdjustmentRecordSchema.parse(decodeJson(r.body)));
  }

  private async readObligationsRaw(
    tx: Tx,
    tenantId: string,
    workspaceId: string,
    filters: { planId?: string; targetId?: string; locationIds?: readonly string[] } = {},
  ): Promise<PmObligationRecord[]> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_obligations
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ${filters.planId ? sql`AND "planId" = ${filters.planId}` : sql``}
      ${filters.targetId ? sql`AND "targetId" = ${filters.targetId}` : sql``}
      ORDER BY "updatedAt" DESC, id ASC LIMIT 2000
    `);
    const parsed = rows.map(r => PmObligationRecordSchema.parse(decodeJson(r.body)));
    if (filters.locationIds) {
      const allowed = new Set(filters.locationIds);
      return parsed.filter(row => allowed.has(row.locationId));
    }
    return parsed;
  }

  private async readContractorsRaw(tx: Tx, tenantId: string, workspaceId: string): Promise<PmContractorRecord[]> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_contractors
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId}
      ORDER BY "updatedAt" DESC, id ASC LIMIT 500
    `);
    return rows.map(r => PmContractorRecordSchema.parse(decodeJson(r.body)));
  }

  private async visibleLocations(tx: Tx, tenantId: string, workspaceId: string) {
    return tx.rentalFulfillmentLocation.findMany({
      where: { tenantId, workspaceId, AND: [this.deps.locationWhere()] },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
  }

  private async visibleTargets(tx: Tx, tenantId: string, workspaceId: string): Promise<TargetDescriptor[]> {
    const [assets, itemGroups, locations, lots] = await Promise.all([
      tx.rentalAsset.findMany({
        where: { tenantId, workspaceId, AND: [await this.deps.assetWhere(tx, tenantId, workspaceId)] },
        select: { id: true, assetNo: true, itemGroupId: true, locationId: true, status: true, attributes: true },
        take: 5000,
      }),
      tx.rentalItemGroup.findMany({
        where: { tenantId, workspaceId },
        select: { id: true, unit: true, name: true },
      }),
      this.visibleLocations(tx, tenantId, workspaceId),
      this.readOperatingLots(tx, tenantId, workspaceId),
    ]);

    const groupById = new Map(itemGroups.map(g => [g.id, g]));
    const allowedLocations = new Set(locations.map(l => l.id));

    const result: TargetDescriptor[] = assets
      .filter(a => allowedLocations.has(a.locationId))
      .map(a => {
        const group = groupById.get(a.itemGroupId);
        return {
          targetType: "asset" as const,
          targetId: a.id,
          label: `${a.assetNo}${group ? ` · ${group.name}` : ""}`,
          itemGroupId: a.itemGroupId,
          locationId: a.locationId,
          quantity: 1,
          unit: group?.unit || "件",
          retired: a.status === "DISABLED",
          attributes: (a.attributes && typeof a.attributes === "object" ? a.attributes : {}) as Record<string, unknown>,
        };
      });

    for (const lot of lots) {
      if (!allowedLocations.has(lot.locationId)) continue;
      result.push({
        targetType: "operating_lot",
        targetId: lot.id,
        label: `批次 ${lot.label}`,
        itemGroupId: lot.itemGroupId,
        locationId: lot.locationId,
        quantity: lot.quantity,
        unit: lot.unit,
        retired: !lot.active,
        attributes: {},
      });
    }
    return result;
  }

  private filterTargetsForPlan(plan: PmPlanRecord, targets: readonly TargetDescriptor[]): TargetDescriptor[] {
    const fields = plan.published?.fields ?? plan.draft;
    const scope = fields.scope;
    const locationFilter = scope.locationIds.length ? new Set(scope.locationIds) : null;
    const targetSet = new Set(scope.targetIds);

    return targets.filter(target => {
      if (target.retired) return false;
      if (locationFilter && !locationFilter.has(target.locationId)) return false;
      if (scope.scopeType === "category") return true;
      if (scope.scopeType === "item_group") return targetSet.has(target.itemGroupId);
      if (scope.scopeType === "asset") return target.targetType === "asset" && targetSet.has(target.targetId);
      if (scope.scopeType === "operating_lot") return target.targetType === "operating_lot" && targetSet.has(target.targetId);
      return false;
    });
  }

  private async collectTrustedObservations(
    tx: Tx,
    tenantId: string,
    workspaceId: string,
    targets: readonly TargetDescriptor[],
    nowIso: string,
  ): Promise<Map<string, PmTrustedMetricObservation[]>> {
    const map = new Map<string, PmTrustedMetricObservation[]>();
    const assetIds = targets.filter(t => t.targetType === "asset").map(t => t.targetId);

    // 1. 完成履约次数：按原已归还/已完成分配项精确去重，草稿、询价、取消和重发均不计数。
    const rentalCountByAsset = new Map<string, number>();
    if (assetIds.length) {
      const allocs = await tx.rentalAllocation.findMany({
        where: {
          assetId: { in: assetIds },
          status: "returned",
          order: { tenantId, workspaceId, status: { in: ["COMPLETED", "SETTLING", "RETURN_INSPECTION"] } },
        },
        select: { id: true, assetId: true },
      });
      for (const row of allocs) {
        if (!row.assetId) continue;
        rentalCountByAsset.set(row.assetId, (rentalCountByAsset.get(row.assetId) ?? 0) + 1);
      }
    }

    // 2. 资产档案既有读数属性（仅接收有效非负有限数，缺失保持未知不猜 0）
    const attrKeys: Array<{ key: string; metric: "mileage" | "operating_hours" | "shutter_count" }> = [
      { key: "mileage", metric: "mileage" },
      { key: "currentMileage", metric: "mileage" },
      { key: "operatingHours", metric: "operating_hours" },
      { key: "engineHours", metric: "operating_hours" },
      { key: "shutterCount", metric: "shutter_count" },
    ];

    for (const target of targets) {
      const obs: PmTrustedMetricObservation[] = [];
      if (target.targetType === "asset") {
        obs.push({
          metric: "rental_count",
          unit: PM_METRIC_UNITS.rental_count,
          value: rentalCountByAsset.get(target.targetId) ?? 0,
          capturedAt: nowIso,
          sourceRef: "rental_allocations:returned",
        });
        const seenMetrics = new Set<string>();
        for (const mapping of attrKeys) {
          if (seenMetrics.has(mapping.metric)) continue;
          const raw = target.attributes[mapping.key];
          if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
            seenMetrics.add(mapping.metric);
            obs.push({
              metric: mapping.metric,
              unit: PM_METRIC_UNITS[mapping.metric],
              value: raw,
              capturedAt: nowIso,
              sourceRef: `rental_asset.attributes.${mapping.key}`,
            });
          }
        }
      }
      map.set(`${target.targetType}:${target.targetId}`, obs);
    }
    return map;
  }

  /** 读取当前空间预防性养护完整经营视图。 */
  async overview(tenantId: string): Promise<PmWorkspaceOverview> {
    return this.store.$transaction(
      async tx => {
        const ctx = await this.scope(tx, tenantId, "read");
        const [workspace, timeZone, locations, itemGroups, assets, plans, baselines, adjustments, contractors, sysRules] =
          await Promise.all([
            tx.businessWorkspace.findFirst({ where: { tenantId, id: ctx.workspaceId }, select: { categoryCode: true } }),
            this.deps.readTimeZone(tenantId, ctx.workspaceId, tx),
            this.visibleLocations(tx, tenantId, ctx.workspaceId),
            tx.rentalItemGroup.findMany({
              where: { tenantId, workspaceId: ctx.workspaceId },
              select: { id: true, code: true, name: true, inventoryMode: true, unit: true },
              orderBy: { name: "asc" },
            }),
            tx.rentalAsset.findMany({
              where: { tenantId, workspaceId: ctx.workspaceId, AND: [await this.deps.assetWhere(tx, tenantId, ctx.workspaceId)] },
              select: { id: true, assetNo: true, itemGroupId: true, locationId: true, status: true },
              orderBy: { assetNo: "asc" },
              take: 5000,
            }),
            this.readPlansRaw(tx, tenantId, ctx.workspaceId),
            this.readBaselinesRaw(tx, tenantId, ctx.workspaceId),
            this.readAdjustmentsRaw(tx, tenantId, ctx.workspaceId),
            this.readContractorsRaw(tx, tenantId, ctx.workspaceId),
            this.readSystemRules(tx, tenantId),
          ]);

        const allowedLocationIds = locations.map(l => l.id);
        const obligations = await this.readObligationsRaw(tx, tenantId, ctx.workspaceId, { locationIds: allowedLocationIds });
        const groupNameById = new Map(itemGroups.map(g => [g.id, g.name]));
        const legacyPreviews: PmLegacyAdoptionPreview[] = buildLegacyMaintenanceAdoptionDrafts(sysRules.rules, {
          systemRulesVersion: sysRules.version,
          alreadyAdoptedMaintenancePlanId: plans.find(p => p.legacySource === "fleetMaintenance")?.id ?? null,
          alreadyAdoptedCleaningPlanId: plans.find(p => p.legacySource === "fleetCleaning")?.id ?? null,
        });

        await ctx.current();
        return {
          timeZone,
          categoryCode: workspace?.categoryCode ?? "camera",
          plans,
          obligations,
          baselines,
          readingAdjustments: adjustments,
          contractors,
          legacyPreviews,
          locations,
          assets: assets
            .filter(a => allowedLocationIds.includes(a.locationId))
            .map(a => ({
              id: a.id,
              assetNo: a.assetNo,
              itemGroupId: a.itemGroupId,
              itemGroupName: groupNameById.get(a.itemGroupId) ?? a.itemGroupId,
              locationId: a.locationId,
              status: String(a.status),
            })),
          itemGroups: itemGroups.map(g => ({
            id: g.id,
            code: g.code,
            name: g.name,
            inventoryMode: String(g.inventoryMode),
            unit: g.unit || "件",
          })),
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  /** 计划启用前预览适用资产数及缺基线数量（需求 §4.6）。 */
  async previewActivation(tenantId: string, planId: string): Promise<PmPlanActivationPreview> {
    if (!assetProfileId.safeParse(planId).success) throw new BadRequestException("养护计划标识无效");
    return this.store.$transaction(
      async tx => {
        const ctx = await this.scope(tx, tenantId, "read");
        const plan = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, planId, false);
        if (!plan) throw new NotFoundException("养护计划不存在或不在当前经营空间");
        const [targets, baselines] = await Promise.all([
          this.visibleTargets(tx, tenantId, ctx.workspaceId),
          this.readBaselinesRaw(tx, tenantId, ctx.workspaceId, planId),
        ]);
        const eligible = this.filterTargetsForPlan(plan, targets);
        const baselineKeySet = new Set(baselines.map(b => `${b.itemId}:${b.targetType}:${b.targetId}`));
        const items = plan.draft.items;
        const missingBaselineTargets: PmPlanActivationPreview["missingBaselineTargets"] = [];
        for (const target of eligible) {
          const missingItemIds = items
            .filter(item => !baselineKeySet.has(`${item.id}:${target.targetType}:${target.targetId}`))
            .map(item => item.id);
          if (missingItemIds.length) {
            missingBaselineTargets.push({
              targetType: target.targetType,
              targetId: target.targetId,
              label: target.label,
              itemIds: missingItemIds,
            });
          }
        }
        await ctx.current();
        return {
          planId,
          eligibleTargetsCount: eligible.length,
          missingBaselineCount: missingBaselineTargets.length,
          missingBaselineTargets,
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  async planHistory(tenantId: string, planId: string): Promise<PmPlanEvent[]> {
    if (!assetProfileId.safeParse(planId).success) throw new BadRequestException("养护计划标识无效");
    return this.store.$transaction(
      async tx => {
        const ctx = await this.scope(tx, tenantId, "read");
        const plan = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, planId, false);
        if (!plan) throw new NotFoundException("养护计划不存在");
        const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
          SELECT body FROM rental_pm_plan_events
          WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId} AND "planId" = ${planId}
          ORDER BY revision DESC LIMIT 100
        `);
        await ctx.current();
        return rows.map(r => decodeJson(r.body) as PmPlanEvent);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  async obligationHistory(tenantId: string, obligationId: string): Promise<PmObligationEvent[]> {
    if (!assetProfileId.safeParse(obligationId).success) throw new BadRequestException("周期待办标识无效");
    return this.store.$transaction(
      async tx => {
        const ctx = await this.scope(tx, tenantId, "read");
        const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
          SELECT body FROM rental_pm_obligation_events
          WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId} AND "obligationId" = ${obligationId}
          ORDER BY revision DESC LIMIT 100
        `);
        await ctx.current();
        return rows.map(r => decodeJson(r.body) as PmObligationEvent);
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  /** 原操作收据回读校验：PRO 关闭后仍可在原对象与本人读权下核对历史收据，不开放新写。 */
  async verifyReceiptScope(tenantId: string) {
    return this.store.$transaction(
      async tx => {
        const ctx = await this.scope(tx, tenantId, "read", { originalReceipt: true });
        await ctx.current();
        return { workspaceId: ctx.workspaceId, actor: ctx.actor };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  /** 保存养护计划草稿（新建或更新草稿；编辑草稿不改变已发布的当前生效正文）。 */
  async savePlanDraft(tenantId: string, planId: string | undefined, value: unknown, tx: Tx): Promise<PmPlanRecord> {
    const parsed = SavePmPlanDraftRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "养护计划字段无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });
    if (ctx.dataScope === "own") throw new ForbiddenException("本人数据范围不能维护空间级养护计划");

    const id = planId ?? `pm_plan_${randomUUID()}`;
    if (!assetProfileId.safeParse(id).success) throw new BadRequestException("计划标识无效");
    const before = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, id, true);
    if ((before?.revision ?? 0) !== input.expectedRevision) {
      throw new ConflictException("养护计划修订已变化，请刷新后重试");
    }
    if (before?.status === "retired") {
      throw new ConflictException("已退役的养护计划不能继续编辑");
    }
    const now = new Date();
    const nowIso = now.toISOString();
    const after: PmPlanRecord = PmPlanRecordSchema.parse({
      id,
      tenantId,
      workspaceId: ctx.workspaceId,
      status: before?.status ?? "draft",
      version: before?.version ?? 0,
      revision: (before?.revision ?? 0) + 1,
      legacySource: before?.legacySource ?? null,
      legacyAdoptedFromVersion: before?.legacyAdoptedFromVersion ?? null,
      draft: input.fields,
      published: before?.published ?? null,
      createdBy: before?.createdBy ?? ctx.actor,
      createdAt: before?.createdAt ?? nowIso,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });
    await this.persistPlan(tx, before, after, "save_draft", input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return after;
  }

  /** 显式采用租户旧参数（fleetMaintenance / fleetCleaning）为空间草稿计划（PM-01）。 */
  async adoptLegacyPlan(tenantId: string, value: unknown, tx: Tx): Promise<PmPlanRecord> {
    const parsed = AdoptLegacyPmPlanRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "旧参数采用字段无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });
    if (ctx.dataScope === "own") throw new ForbiddenException("本人数据范围不能采用空间级养护计划");

    const existingPlans = await this.readPlansRaw(tx, tenantId, ctx.workspaceId);
    if (existingPlans.some(p => p.legacySource === input.legacySource && p.status !== "retired")) {
      throw new ConflictException(`当前经营空间已采用 ${input.legacySource}，请直接修订既有计划`);
    }
    const sysRules = await this.readSystemRules(tx, tenantId);
    const previews = buildLegacyMaintenanceAdoptionDrafts(sysRules.rules, {
      systemRulesVersion: sysRules.version,
      alreadyAdoptedMaintenancePlanId: null,
      alreadyAdoptedCleaningPlanId: null,
    });
    const matched = previews.find(p => p.legacySource === input.legacySource);
    if (!matched?.available || !matched.draftFields) {
      throw new ConflictException(`当前租户未配置可采用的 ${input.legacySource} 参数`);
    }
    const fields = {
      ...matched.draftFields,
      code: input.code,
      name: input.name,
      scope: { ...matched.draftFields.scope, locationIds: input.locationIds },
    };
    const now = new Date();
    const nowIso = now.toISOString();
    const after: PmPlanRecord = PmPlanRecordSchema.parse({
      id: `pm_plan_${randomUUID()}`,
      tenantId,
      workspaceId: ctx.workspaceId,
      status: "draft",
      version: 0,
      revision: 1,
      legacySource: input.legacySource,
      legacyAdoptedFromVersion: sysRules.version,
      draft: fields,
      published: null,
      createdBy: ctx.actor,
      createdAt: nowIso,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });
    await this.persistPlan(tx, null, after, "adopt_legacy", input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return after;
  }

  /** 发布、暂停、恢复或退役养护计划（冻结发布版本；计划停用不删除历史或自动取消未完工单）。 */
  async changePlanState(
    tenantId: string,
    planId: string,
    action: "publish" | "pause" | "resume" | "retire",
    value: unknown,
    tx: Tx,
  ): Promise<PmPlanRecord> {
    if (!assetProfileId.safeParse(planId).success) throw new BadRequestException("计划标识无效");
    const parsed = SavePmPlanDraftRequestSchema.pick({ operationId: true, expectedRevision: true, reason: true }).safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "计划状态命令无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });
    if (ctx.dataScope === "own") throw new ForbiddenException("本人数据范围不能变更养护计划状态");

    const before = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, planId, true);
    if (!before) throw new NotFoundException("养护计划不存在");
    if (before.revision !== input.expectedRevision) throw new ConflictException("养护计划修订已变化");

    const now = new Date();
    const nowIso = now.toISOString();
    let nextStatus = before.status;
    let nextVersion = before.version;
    let nextPublished = before.published;

    if (action === "publish") {
      if (before.status === "retired") throw new ConflictException("已退役计划不能发布");
      nextVersion = before.version + 1;
      nextStatus = "active";
      nextPublished = {
        version: nextVersion,
        publishedAt: nowIso,
        publishedBy: ctx.actor,
        fields: structuredClone(before.draft),
      };
    } else if (action === "pause") {
      if (before.status !== "active") throw new ConflictException("只有生效中的计划可以暂停");
      nextStatus = "paused";
    } else if (action === "resume") {
      if (before.status !== "paused" || !before.published) throw new ConflictException("只有已暂停且具备已发布版本的计划可以恢复");
      nextStatus = "active";
    } else if (action === "retire") {
      if (before.status === "retired") throw new ConflictException("计划已处于退役态");
      nextStatus = "retired";
    }

    const after: PmPlanRecord = PmPlanRecordSchema.parse({
      ...before,
      status: nextStatus,
      version: nextVersion,
      revision: before.revision + 1,
      published: nextPublished,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });
    await this.persistPlan(tx, before, after, action, input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return after;
  }

  private async persistPlan(
    tx: Tx,
    before: PmPlanRecord | null,
    after: PmPlanRecord,
    action: PmPlanAction,
    operationId: string,
    reason: string,
    actor: string,
    now: Date,
  ) {
    const code = after.published?.fields.code ?? after.draft.code;
    const mandatory = after.published?.fields.mandatory ?? after.draft.mandatory;
    if (before) {
      const updated = await tx.$executeRaw(sql`
        UPDATE rental_pm_plans
        SET code = ${code}, status = ${after.status}, version = ${after.version}, revision = ${after.revision},
            mandatory = ${mandatory}, body = CAST(${JSON.stringify(after)} AS JSONB), "updatedAt" = ${now}
        WHERE "tenantId" = ${after.tenantId} AND "workspaceId" = ${after.workspaceId}
          AND id = ${after.id} AND revision = ${before.revision}
      `);
      if (updated !== 1) throw new ConflictException("养护计划并发冲突，请刷新后重试");
    } else {
      await tx.$executeRaw(sql`
        INSERT INTO rental_pm_plans
          ("tenantId","workspaceId",id,code,status,version,revision,mandatory,"legacySource",body,"createdAt","updatedAt")
        VALUES
          (${after.tenantId},${after.workspaceId},${after.id},${code},${after.status},${after.version},
           ${after.revision},${mandatory},${after.legacySource},CAST(${JSON.stringify(after)} AS JSONB),${now},${now})
      `);
    }
    const event: PmPlanEvent = {
      planId: after.id,
      revision: after.revision,
      action,
      operationId,
      reason,
      actorUserId: actor,
      createdAt: now.toISOString(),
      before,
      after,
    };
    await tx.$executeRaw(sql`
      INSERT INTO rental_pm_plan_events ("tenantId","workspaceId","planId",revision,body,"createdAt")
      VALUES (${after.tenantId},${after.workspaceId},${after.id},${after.revision},CAST(${JSON.stringify(event)} AS JSONB),${now})
    `);
  }

  /** 核定标的初始基线（PM-02：无历史验收基线时必须显式核定，绝不用计划创建日冒充上次验收）。 */
  async verifyBaseline(tenantId: string, value: unknown, tx: Tx): Promise<PmBaselineRecord> {
    const parsed = VerifyPmBaselineRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "基线核定字段无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });

    const plan = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, input.planId, false);
    if (!plan) throw new NotFoundException("养护计划不存在");
    const fields = plan.published?.fields ?? plan.draft;
    const item = fields.items.find(i => i.id === input.itemId);
    if (!item) throw new NotFoundException("计划中不存在该养护项目");

    const targets = await this.visibleTargets(tx, tenantId, ctx.workspaceId);
    const target = targets.find(t => t.targetType === input.targetType && t.targetId === input.targetId);
    if (!target) throw new NotFoundException("标的资产或批次不存在或不在当前受权地点范围");
    if (input.targetType === "asset" && input.acceptedQuantity !== 1) {
      throw new BadRequestException("单件序列化资产基线数量必须为 1");
    }
    if (input.targetType === "operating_lot" && input.acceptedQuantity > target.quantity) {
      throw new BadRequestException("批次基线核定数量不能超过当前经营批次总量");
    }

    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_baselines
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId}
        AND "planId" = ${input.planId} AND "itemId" = ${input.itemId}
        AND "targetType" = ${input.targetType} AND "targetId" = ${input.targetId}
      FOR UPDATE
    `);
    const before = rows.length ? PmBaselineRecordSchema.parse(decodeJson(rows[0].body)) : null;
    if ((before?.revision ?? 0) !== input.expectedRevision) {
      throw new ConflictException("基线修订已变化");
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const metrics: PmBaselineMetricValue[] = input.metrics.map(m => ({
      metric: m.metric,
      unit: m.unit,
      value: m.value,
      source: "verified_initial",
      sourceRef: `op:${input.operationId}`,
      capturedAt: input.anchorAt,
    }));

    const after: PmBaselineRecord = PmBaselineRecordSchema.parse({
      id: before?.id ?? `pm_base_${randomUUID()}`,
      tenantId,
      workspaceId: ctx.workspaceId,
      planId: input.planId,
      itemId: input.itemId,
      targetType: input.targetType,
      targetId: input.targetId,
      targetUnit: target.unit,
      acceptedQuantity: input.acceptedQuantity,
      cycleSeq: before?.cycleSeq ?? 0,
      anchorAt: input.anchorAt,
      metrics,
      sourceType: "initial_verification",
      sourceId: input.operationId,
      pendingReview: false,
      revision: (before?.revision ?? 0) + 1,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });

    await this.persistBaseline(tx, before, after, now);
    await ctx.current();
    return after;
  }

  private async persistBaseline(tx: Tx, before: PmBaselineRecord | null, after: PmBaselineRecord, now: Date) {
    if (before) {
      const updated = await tx.$executeRaw(sql`
        UPDATE rental_pm_baselines
        SET "cycleSeq" = ${after.cycleSeq}, "pendingReview" = ${after.pendingReview},
            revision = ${after.revision}, body = CAST(${JSON.stringify(after)} AS JSONB), "updatedAt" = ${now}
        WHERE "tenantId" = ${after.tenantId} AND "workspaceId" = ${after.workspaceId}
          AND id = ${after.id} AND revision = ${before.revision}
      `);
      if (updated !== 1) throw new ConflictException("周期基线并发冲突");
    } else {
      await tx.$executeRaw(sql`
        INSERT INTO rental_pm_baselines
          ("tenantId","workspaceId",id,"planId","itemId","targetType","targetId","cycleSeq","pendingReview",revision,body,"updatedAt")
        VALUES
          (${after.tenantId},${after.workspaceId},${after.id},${after.planId},${after.itemId},
           ${after.targetType},${after.targetId},${after.cycleSeq},${after.pendingReview},${after.revision},
           CAST(${JSON.stringify(after)} AS JSONB),${now})
      `);
    }
  }

  /**
   * 周期扫描并生成唯一周期待办（PM-02 & PM-03 受控自动建单）。
   * 同一 (planId, itemId, targetType, targetId, cycleSeq) 只生成唯一一条有效待办，重扫只更新观察结果绝不重复开单。
   */
  async scanAndGenerateObligations(tenantId: string, value: unknown, tx: Tx): Promise<{
    scannedPlans: number;
    createdCount: number;
    updatedCount: number;
    autoScheduledCount: number;
    obligations: PmObligationRecord[];
  }> {
    const parsed = ScanPmObligationsRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "周期扫描参数无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });

    const [timeZone, allPlans, targets, baselines, adjustments] = await Promise.all([
      this.deps.readTimeZone(tenantId, ctx.workspaceId, tx),
      this.readPlansRaw(tx, tenantId, ctx.workspaceId),
      this.visibleTargets(tx, tenantId, ctx.workspaceId),
      this.readBaselinesRaw(tx, tenantId, ctx.workspaceId, input.planId),
      this.readAdjustmentsRaw(tx, tenantId, ctx.workspaceId),
    ]);

    const activePlans = allPlans.filter(
      p => p.status === "active" && p.published && (!input.planId || p.id === input.planId),
    );
    const now = new Date();
    const nowIso = now.toISOString();
    const observationsByTarget = await this.collectTrustedObservations(tx, tenantId, ctx.workspaceId, targets, nowIso);

    const baselineByKey = new Map(baselines.map(b => [`${b.planId}:${b.itemId}:${b.targetType}:${b.targetId}`, b]));
    let createdCount = 0;
    let updatedCount = 0;
    let autoScheduledCount = 0;
    const touched: PmObligationRecord[] = [];

    for (const plan of activePlans) {
      const published = plan.published!;
      const eligible = this.filterTargetsForPlan(plan, targets);
      for (const target of eligible) {
        const obs = observationsByTarget.get(`${target.targetType}:${target.targetId}`) ?? [];
        const targetAdjustments = adjustments.filter(
          a => a.targetType === target.targetType && a.targetId === target.targetId,
        );
        for (const item of published.fields.items) {
          const baseline = baselineByKey.get(`${plan.id}:${item.id}:${target.targetType}:${target.targetId}`) ?? null;
          const due = evaluateMaintenanceItemDue({
            item,
            baseline,
            now,
            timeZone,
            observations: obs,
            adjustments: targetAdjustments,
          });
          if (due.observationStatus === "normal") continue;

          const cycleSeq = (baseline?.cycleSeq ?? 0) + 1;
          const cycleKey = buildPreventiveCycleKey({
            planId: plan.id,
            itemId: item.id,
            targetType: target.targetType,
            targetId: target.targetId,
            cycleSeq,
          });

          const existingRows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
            SELECT body FROM rental_pm_obligations
            WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId} AND "cycleKey" = ${cycleKey}
            FOR UPDATE
          `);

          if (existingRows.length) {
            const before = PmObligationRecordSchema.parse(decodeJson(existingRows[0].body));
            // 已进入后续办理态或已终态的周期只刷新最新观察指标，绝不重复建单或覆盖办理状态。
            const after: PmObligationRecord = PmObligationRecordSchema.parse({
              ...before,
              observationStatus: due.observationStatus,
              dueAt: due.dueAt,
              evaluations: due.evaluations,
              missingEvidenceReasons: due.missingEvidenceReasons,
              revision: before.revision + 1,
              updatedBy: ctx.actor,
              updatedAt: nowIso,
            });
            await this.persistObligation(tx, before, after, "scan_refresh", input.operationId, input.reason, ctx.actor, now);
            updatedCount++;
            touched.push(after);
            continue;
          }

          let obligation: PmObligationRecord = PmObligationRecordSchema.parse({
            id: `pm_obl_${randomUUID()}`,
            tenantId,
            workspaceId: ctx.workspaceId,
            cycleKey,
            planId: plan.id,
            planCode: published.fields.code,
            planName: published.fields.name,
            planVersion: published.version,
            itemId: item.id,
            itemCode: item.code,
            itemName: item.name,
            workOrderType: item.workOrderType,
            targetType: target.targetType,
            targetId: target.targetId,
            targetLabel: target.label,
            itemGroupId: target.itemGroupId,
            locationId: target.locationId,
            targetQuantity: target.quantity,
            targetUnit: target.unit,
            cycleSeq,
            mandatory: published.fields.mandatory || item.mandatory,
            observationStatus: due.observationStatus,
            handlingStatus: "pending_schedule",
            dueAt: due.dueAt,
            plannedStartAt: null,
            plannedEndAt: null,
            evaluations: due.evaluations,
            missingEvidenceReasons: due.missingEvidenceReasons,
            workOrderId: null,
            workOrderNo: null,
            assetControlId: null,
            emergencyStop: false,
            conflictsPending: false,
            conflictOrderIds: [],
            deferCount: 0,
            deferredUntil: null,
            execution: null,
            acceptance: null,
            revision: 1,
            createdBy: ctx.actor,
            createdAt: nowIso,
            updatedBy: ctx.actor,
            updatedAt: nowIso,
          });

          await this.persistObligation(tx, null, obligation, "scan_create", input.operationId, input.reason, ctx.actor, now);
          createdCount++;

          // 受控自动建单：仅在计划显式开启 autoSchedulePolicy 且本次已到期/逾期且非缺基线时触发，且遇到普通订单冲突自动退回待办不强占订单。
          if (
            input.autoSchedule
            && published.fields.autoSchedulePolicy.enabled
            && (due.observationStatus === "due" || due.observationStatus === "overdue")
            && !due.missingBaseline
          ) {
            try {
              obligation = await this.linkWorkOrderAndControl(
                tx,
                ctx.tenantId,
                ctx.workspaceId,
                ctx.actor,
                obligation,
                {
                  operationId: `${input.operationId}_${obligation.cycleKey.slice(-8)}`,
                  expectedRevision: obligation.revision,
                  reason: `计划 ${published.fields.code} 受控自动建单：${input.reason}`,
                  plannedStartAt: nowIso,
                  assigneeId:
                    published.fields.autoSchedulePolicy.assigneeStrategy === "fixed"
                      ? published.fields.autoSchedulePolicy.fixedAssigneeId
                      : undefined,
                  createAssetControl: published.fields.autoSchedulePolicy.createControl && target.targetType === "asset",
                  controlTypeCode: published.fields.autoSchedulePolicy.controlTypeCode,
                  emergencyStop: false,
                },
                now,
              );
              autoScheduledCount++;
            } catch {
              // 冲突或受限时不破坏已生成的唯一周期待办，留给人工安排处理。
            }
          }
          touched.push(obligation);
        }
      }
    }

    await ctx.current();
    return {
      scannedPlans: activePlans.length,
      createdCount,
      updatedCount,
      autoScheduledCount,
      obligations: touched,
    };
  }

  /** 将到期待办安排到原养护工单与可选未来/紧急管控（PM-03）。支持将同标的多周期项合并到同一执行工单。 */
  async scheduleObligation(tenantId: string, obligationId: string, value: unknown, tx: Tx): Promise<PmObligationRecord> {
    if (!assetProfileId.safeParse(obligationId).success) throw new BadRequestException("周期待办标识无效");
    const parsed = SchedulePmObligationRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "养护排程参数无效", issues: parsed.error.issues });
    const input = parsed.data;

    const ctx = await this.scope(tx, tenantId, input.emergencyStop ? "emergency" : "plan_manage", { write: true });
    const before = await this.readObligationLocked(tx, tenantId, ctx.workspaceId, obligationId);
    if (!before) throw new NotFoundException("周期待办不存在或不在当前范围");
    if (before.revision !== input.expectedRevision) throw new ConflictException("周期待办修订已变化");
    if (!["pending_schedule", "deferred"].includes(before.handlingStatus)) {
      throw new ConflictException(`当前办理状态（${before.handlingStatus}）不支持重新安排工单`);
    }

    const now = new Date();
    const after = await this.linkWorkOrderAndControl(
      tx,
      tenantId,
      ctx.workspaceId,
      ctx.actor,
      before,
      input,
      now,
    );
    await ctx.current();
    return after;
  }

  private async linkWorkOrderAndControl(
    tx: Tx,
    tenantId: string,
    workspaceId: string,
    actor: string,
    before: PmObligationRecord,
    input: {
      operationId: string;
      expectedRevision: number;
      reason: string;
      mergeIntoWorkOrderId?: string;
      plannedStartAt: string;
      plannedEndAt?: string;
      assigneeId?: string;
      contractorId?: string;
      createAssetControl: boolean;
      controlTypeCode?: string;
      emergencyStop: boolean;
      confirmedEmergency?: boolean;
    },
    now: Date,
  ): Promise<PmObligationRecord> {
    const nowIso = now.toISOString();
    let assigneeName: string | undefined;
    if (input.assigneeId) {
      const candidates = await this.deps.assignees(tenantId, before.locationId, tx);
      const matched = candidates.find(c => c.id === input.assigneeId);
      if (!matched) throw new ConflictException("指定的处理人不在当前受权地点范围");
      assigneeName = matched.displayName;
    }

    let contractorName: string | undefined;
    if (input.contractorId) {
      const contractors = await this.readContractorsRaw(tx, tenantId, workspaceId);
      const contractor = contractors.find(c => c.id === input.contractorId && c.status === "active");
      if (!contractor) throw new ConflictException("指定的外协服务商不存在或已停用");
      contractorName = contractor.name;
    }

    let workOrderId: string;
    let workOrderNo: string;
    let assetControlId: string | null = before.assetControlId;
    let conflictsPending = false;
    const conflictOrderIds: string[] = [];

    if (input.mergeIntoWorkOrderId) {
      // 多计划合并同一执行工单：核同标的、同地点、未终态，保留各自周期身份与验收基线。
      const existingWo = await tx.rentalWorkOrder.findFirst({
        where: {
          tenantId,
          workspaceId,
          id: input.mergeIntoWorkOrderId,
          AND: [this.deps.workOrderWhere()],
        },
        select: { id: true, workNo: true, status: true, assetId: true, itemGroupId: true, locationId: true },
      });
      if (!existingWo || !["pending", "in_progress"].includes(existingWo.status)) {
        throw new ConflictException("目标合并工单不存在或已不可合并");
      }
      if (existingWo.locationId !== before.locationId || existingWo.itemGroupId !== before.itemGroupId) {
        throw new ConflictException("合并工单的地点或商品型号与当前周期项不匹配");
      }
      if (before.targetType === "asset" && existingWo.assetId !== before.targetId) {
        throw new ConflictException("合并工单的资产与当前周期项不匹配");
      }
      workOrderId = existingWo.id;
      workOrderNo = existingWo.workNo;
    } else if (input.createAssetControl && before.targetType === "asset") {
      // 复用原人工管控创建：普通冲突自动拒绝，紧急停租走独立权限并留存冲突待处理清单。
      const controlReq = input.emergencyStop
        ? ({
            operationId: input.operationId,
            expectedRevision: 0,
            reason: `[预防性养护 ${before.planCode}/${before.itemCode}] ${input.reason}`,
            assetId: before.targetId,
            typeCode: input.controlTypeCode!,
            plannedEndAt: input.plannedEndAt,
            assigneeId: input.assigneeId,
            confirmed: true as const,
          } satisfies EmergencyRentalAssetControlRequest)
        : ({
            operationId: input.operationId,
            expectedRevision: 0,
            reason: `[预防性养护 ${before.planCode}/${before.itemCode}] ${input.reason}`,
            assetId: before.targetId,
            typeCode: input.controlTypeCode!,
            startAt: input.plannedStartAt,
            plannedEndAt: input.plannedEndAt,
            assigneeId: input.assigneeId,
          } satisfies CreateRentalAssetControlRequest);
      const control = await this.deps.createControl(tenantId, controlReq, input.emergencyStop, tx);
      assetControlId = control.id;
      conflictsPending = control.conflictsPending;

      if (control.workOrderId) {
        const linked = await tx.rentalWorkOrder.findFirst({
          where: { tenantId, workspaceId, id: control.workOrderId },
          select: { id: true, workNo: true },
        });
        workOrderId = control.workOrderId;
        workOrderNo = linked?.workNo ?? control.workOrderId;
      } else {
        workOrderId = `work_${randomUUID()}`;
        workOrderNo = `PM${nowIso.replace(/\D/g, "").slice(0, 14)}${randomUUID().slice(0, 4).toUpperCase()}`;
        await this.deps.createWork(
          {
            id: workOrderId,
            tenantId,
            workspaceId,
            workNo: workOrderNo,
            type: before.workOrderType,
            status: "pending",
            assetId: before.targetId,
            itemGroupId: before.itemGroupId,
            locationId: before.locationId,
            quantity: 1,
            assigneeId: input.assigneeId,
            assigneeName,
            reason: `[预防性养护 ${before.planCode}/${before.itemCode} · 周期#${before.cycleSeq}] ${input.reason}`,
            attachments: [],
            createdBy: actor,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          tx,
        );
      }
    } else {
      // 普通计划工单安排：对单件资产核在租/预分配冲突（不挤占原客户订单）。
      if (before.targetType === "asset" && !input.emergencyStop) {
        const activeAllocations = await tx.rentalAllocation.findMany({
          where: {
            assetId: before.targetId,
            status: { in: ["pre_assigned", "locked", "allocated", "picked_up"] },
            order: { tenantId, workspaceId, status: { notIn: ["CANCELLED", "COMPLETED", "NO_SHOW"] } },
          },
          select: { orderId: true },
        });
        if (activeAllocations.length > 0) {
          throw new ConflictException(
            `标的资产存在 ${activeAllocations.length} 笔未完订单占用，普通养护不可挤占订单；请改期安排或经授权发起紧急停租`,
          );
        }
      }
      workOrderId = `work_${randomUUID()}`;
      workOrderNo = `PM${nowIso.replace(/\D/g, "").slice(0, 14)}${randomUUID().slice(0, 4).toUpperCase()}`;
      await this.deps.createWork(
        {
          id: workOrderId,
          tenantId,
          workspaceId,
          workNo: workOrderNo,
          type: before.workOrderType,
          status: "pending",
          assetId: before.targetType === "asset" ? before.targetId : undefined,
          itemGroupId: before.itemGroupId,
          locationId: before.locationId,
          quantity: Math.max(1, Math.round(before.targetQuantity)),
          assigneeId: input.assigneeId,
          assigneeName,
          reason: `[预防性养护 ${before.planCode}/${before.itemCode} · 周期#${before.cycleSeq}] ${input.reason}`,
          attachments: [],
          createdBy: actor,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        tx,
      );
    }

    const after: PmObligationRecord = PmObligationRecordSchema.parse({
      ...before,
      handlingStatus: "work_order_linked",
      plannedStartAt: input.plannedStartAt,
      plannedEndAt: input.plannedEndAt ?? null,
      workOrderId,
      workOrderNo,
      assetControlId,
      emergencyStop: input.emergencyStop,
      conflictsPending,
      conflictOrderIds,
      execution: input.contractorId
        ? {
            contractorId: input.contractorId,
            contractorName,
            parts: before.execution?.parts ?? [],
            evidenceFileIds: before.execution?.evidenceFileIds ?? [],
            workOrderCostLinked: before.execution?.workOrderCostLinked ?? false,
            workNotes: before.execution?.workNotes,
            updatedBy: actor,
            updatedAt: nowIso,
          }
        : before.execution,
      revision: before.revision + 1,
      updatedBy: actor,
      updatedAt: nowIso,
    });

    await this.persistObligation(
      tx,
      before,
      after,
      input.emergencyStop ? "schedule_emergency" : "schedule",
      input.operationId,
      input.reason,
      actor,
      now,
    );
    return after;
  }

  /** 商业养护延期（强制安全/法定检验项目严格拒绝绕过）。 */
  async deferObligation(tenantId: string, obligationId: string, value: unknown, tx: Tx): Promise<PmObligationRecord> {
    if (!assetProfileId.safeParse(obligationId).success) throw new BadRequestException("周期待办标识无效");
    const parsed = DeferPmObligationRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "延期参数无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });

    const before = await this.readObligationLocked(tx, tenantId, ctx.workspaceId, obligationId);
    if (!before) throw new NotFoundException("周期待办不存在");
    if (before.revision !== input.expectedRevision) throw new ConflictException("周期待办修订已变化");
    if (!["pending_schedule", "deferred"].includes(before.handlingStatus)) {
      throw new ConflictException("仅待安排或已延期状态的待办可办理商业延期");
    }

    const plan = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, before.planId, false);
    if (!plan) throw new NotFoundException("关联养护计划不存在");
    const now = new Date();
    try {
      assertDeferralAllowed({ obligation: before, plan, deferredUntil: input.deferredUntil, now });
    } catch (err) {
      throw new ConflictException(err instanceof Error ? err.message : "不允许延期");
    }

    const nowIso = now.toISOString();
    const after: PmObligationRecord = PmObligationRecordSchema.parse({
      ...before,
      handlingStatus: "deferred",
      deferCount: before.deferCount + 1,
      deferredUntil: input.deferredUntil,
      deferredReason: input.reason,
      revision: before.revision + 1,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });
    await this.persistObligation(tx, before, after, "defer", input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return after;
  }

  /** 记录养护执行详情、配件领用/采购引用、外协及证据文件（PM-05）。 */
  async recordExecution(tenantId: string, obligationId: string, value: unknown, tx: Tx): Promise<PmObligationRecord> {
    if (!assetProfileId.safeParse(obligationId).success) throw new BadRequestException("周期待办标识无效");
    const parsed = RecordPmExecutionRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "执行记录字段无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "work_manage", { write: true });

    const before = await this.readObligationLocked(tx, tenantId, ctx.workspaceId, obligationId);
    if (!before) throw new NotFoundException("周期待办不存在");
    if (before.revision !== input.expectedRevision) throw new ConflictException("周期待办修订已变化");
    if (!["work_order_linked", "in_progress", "pending_acceptance"].includes(before.handlingStatus)) {
      throw new ConflictException("请先安排关联养护工单后再记录执行与配件信息");
    }

    let contractorName: string | undefined;
    if (input.contractorId) {
      const contractors = await this.readContractorsRaw(tx, tenantId, ctx.workspaceId);
      const contractor = contractors.find(c => c.id === input.contractorId && c.status === "active");
      if (!contractor) throw new ConflictException("指定的外协服务商不存在或已停用");
      contractorName = contractor.name;
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const after: PmObligationRecord = PmObligationRecordSchema.parse({
      ...before,
      handlingStatus: "pending_acceptance",
      execution: {
        contractorId: input.contractorId,
        contractorName,
        workNotes: input.workNotes,
        parts: input.parts,
        evidenceFileIds: input.evidenceFileIds,
        workOrderCostLinked: input.workOrderCostLinked,
        updatedBy: ctx.actor,
        updatedAt: nowIso,
      },
      revision: before.revision + 1,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });
    await this.persistObligation(tx, before, after, "record_execution", input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return after;
  }

  /**
   * 验收养护项目并仅推进通过项目的周期基线（PM-04）。
   * - 不合格或未执行绝不推进基线；
   * - 数量批次只推进本次通过数量，不整批恢复；
   * - 验收通过不自动解除其他工单、独立管控、归还隔离或在用占用。
   */
  async acceptObligation(tenantId: string, obligationId: string, value: unknown, tx: Tx): Promise<{
    obligation: PmObligationRecord;
    baseline: PmBaselineRecord | null;
  }> {
    if (!assetProfileId.safeParse(obligationId).success) throw new BadRequestException("周期待办标识无效");
    const parsed = AcceptPmObligationRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "验收参数无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "work_review", { write: true });

    const before = await this.readObligationLocked(tx, tenantId, ctx.workspaceId, obligationId);
    if (!before) throw new NotFoundException("周期待办不存在");
    if (before.revision !== input.expectedRevision) throw new ConflictException("周期待办修订已变化");
    if (!["work_order_linked", "in_progress", "pending_acceptance"].includes(before.handlingStatus)) {
      throw new ConflictException("当前周期待办不在可验收状态");
    }

    const plan = await this.readPlanLocked(tx, tenantId, ctx.workspaceId, before.planId, false);
    const planItem = (plan?.published?.fields ?? plan?.draft)?.items.find(i => i.id === before.itemId);
    if (input.result === "passed" && planItem?.requiredEvidence && input.evidenceFileIds.length === 0 && (before.execution?.evidenceFileIds.length ?? 0) === 0) {
      throw new BadRequestException("该养护项目要求提供验收证据文件后方可通过");
    }
    if (before.targetType === "asset" && input.acceptedQuantity !== 1) {
      throw new BadRequestException("单件资产验收数量必须为 1");
    }
    if (input.acceptedQuantity > before.targetQuantity) {
      throw new BadRequestException("本次验收数量不能超过该周期标的应检数量");
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const acceptedAt = input.acceptedAt ?? nowIso;

    let updatedBaseline: PmBaselineRecord | null = null;
    let baselineAdvanced = false;
    let nextHandlingStatus: PmObligationRecord["handlingStatus"] = "pending_acceptance";
    let followUpAction: "none" | "repair_required" | "reinspection_required" = "none";

    if (input.result === "passed") {
      // 仅对通过项推进对应周期基线；数量批次若部分通过则保留未通过余量待继续验收。
      const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
        SELECT body FROM rental_pm_baselines
        WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId}
          AND "planId" = ${before.planId} AND "itemId" = ${before.itemId}
          AND "targetType" = ${before.targetType} AND "targetId" = ${before.targetId}
        FOR UPDATE
      `);
      const prevBaseline = rows.length ? PmBaselineRecordSchema.parse(decodeJson(rows[0].body)) : null;

      // 合并本次验收读数 + 当前可信出租次数作为新周期基线
      const nextMetrics: PmBaselineMetricValue[] = input.verifiedReadings.map(r => ({
        metric: r.metric,
        unit: r.unit,
        value: r.value,
        source: "work_order_acceptance",
        sourceRef: before.workOrderId ?? before.id,
        capturedAt: acceptedAt,
      }));
      const rentalCountEval = before.evaluations.find(e => e.metric === "rental_count");
      if (rentalCountEval && rentalCountEval.currentValue !== null) {
        nextMetrics.push({
          metric: "rental_count",
          unit: PM_METRIC_UNITS.rental_count,
          value: rentalCountEval.currentValue,
          source: "work_order_acceptance",
          sourceRef: before.workOrderId ?? before.id,
          capturedAt: acceptedAt,
        });
      }

      const fullTargetAccepted = input.acceptedQuantity >= before.targetQuantity;
      const nextSeq = fullTargetAccepted ? before.cycleSeq : prevBaseline?.cycleSeq ?? 0;

      updatedBaseline = PmBaselineRecordSchema.parse({
        id: prevBaseline?.id ?? `pm_base_${randomUUID()}`,
        tenantId,
        workspaceId: ctx.workspaceId,
        planId: before.planId,
        itemId: before.itemId,
        targetType: before.targetType,
        targetId: before.targetId,
        targetUnit: before.targetUnit,
        acceptedQuantity: input.acceptedQuantity,
        cycleSeq: nextSeq,
        anchorAt: acceptedAt,
        metrics: nextMetrics,
        sourceType: "acceptance",
        sourceId: before.workOrderId ?? before.id,
        pendingReview: false,
        revision: (prevBaseline?.revision ?? 0) + 1,
        updatedBy: ctx.actor,
        updatedAt: nowIso,
      });
      await this.persistBaseline(tx, prevBaseline, updatedBaseline, now);
      baselineAdvanced = true;
      nextHandlingStatus = fullTargetAccepted ? "completed" : "pending_acceptance";
    } else if (input.result === "failed") {
      followUpAction = "repair_required";
      nextHandlingStatus = "pending_acceptance";
    } else {
      followUpAction = "reinspection_required";
      nextHandlingStatus = "pending_acceptance";
    }

    const after: PmObligationRecord = PmObligationRecordSchema.parse({
      ...before,
      handlingStatus: nextHandlingStatus,
      acceptance: {
        result: input.result,
        acceptedAt,
        acceptedBy: ctx.actor,
        acceptedQuantity: input.acceptedQuantity,
        verifiedReadings: input.verifiedReadings,
        notes: input.notes,
        evidenceFileIds: input.evidenceFileIds,
        baselineAdvanced,
        followUpAction,
      },
      revision: before.revision + 1,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });
    await this.persistObligation(tx, before, after, `accept_${input.result}`, input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return { obligation: after, baseline: updatedBaseline };
  }

  /** 取消周期待办：绝不重置周期基线，也绝不恢复可租状态（需求 §4.5）。 */
  async cancelObligation(tenantId: string, obligationId: string, value: unknown, tx: Tx): Promise<PmObligationRecord> {
    if (!assetProfileId.safeParse(obligationId).success) throw new BadRequestException("周期待办标识无效");
    const parsed = SavePmPlanDraftRequestSchema.pick({ operationId: true, expectedRevision: true, reason: true }).safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "取消参数无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });

    const before = await this.readObligationLocked(tx, tenantId, ctx.workspaceId, obligationId);
    if (!before) throw new NotFoundException("周期待办不存在");
    if (before.revision !== input.expectedRevision) throw new ConflictException("周期待办修订已变化");
    if (before.mandatory) {
      throw new ConflictException("强制安全或法定检验周期待办不能直接取消");
    }
    if (["completed", "cancelled"].includes(before.handlingStatus)) {
      throw new ConflictException("已完结或已取消的周期待办不可重复取消");
    }

    const now = new Date();
    const after: PmObligationRecord = PmObligationRecordSchema.parse({
      ...before,
      handlingStatus: "cancelled",
      revision: before.revision + 1,
      updatedBy: ctx.actor,
      updatedAt: now.toISOString(),
    });
    await this.persistObligation(tx, before, after, "cancel", input.operationId, input.reason, ctx.actor, now);
    await ctx.current();
    return after;
  }

  /** 登记换表、读数归零或修正证据；若回溯影响已验收基线，自动生成待复核标记而不静默回退（PM-04）。 */
  async recordReadingAdjustment(tenantId: string, value: unknown, tx: Tx): Promise<PmReadingAdjustmentRecord> {
    const parsed = RecordPmReadingAdjustmentRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "读数校准参数无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "work_manage", { write: true });

    const targets = await this.visibleTargets(tx, tenantId, ctx.workspaceId);
    const target = targets.find(t => t.targetType === input.targetType && t.targetId === input.targetId);
    if (!target) throw new NotFoundException("标的资产或批次不存在或不在当前范围");

    const baselines = await this.readBaselinesRaw(tx, tenantId, ctx.workspaceId);
    const affected = findBaselinesAffectedByReadingCorrection(baselines, {
      targetType: input.targetType,
      targetId: input.targetId,
      metric: input.metric,
      effectiveAt: input.effectiveAt,
    });

    const now = new Date();
    const nowIso = now.toISOString();
    const record: PmReadingAdjustmentRecord = PmReadingAdjustmentRecordSchema.parse({
      id: `pm_adj_${randomUUID()}`,
      tenantId,
      workspaceId: ctx.workspaceId,
      targetType: input.targetType,
      targetId: input.targetId,
      metric: input.metric,
      unit: input.unit,
      adjustmentType: input.adjustmentType,
      effectiveAt: input.effectiveAt,
      oldMeterFinalValue: input.oldMeterFinalValue,
      newMeterStartValue: input.newMeterStartValue,
      reason: input.reason,
      evidenceFileIds: input.evidenceFileIds,
      status: affected.length > 0 ? "pending_review" : "active",
      affectedBaselineIds: affected.map(b => b.id),
      revision: 1,
      createdBy: ctx.actor,
      createdAt: nowIso,
    });

    await tx.$executeRaw(sql`
      INSERT INTO rental_pm_reading_adjustments
        ("tenantId","workspaceId",id,"targetType","targetId",metric,unit,"recordedAt",status,revision,body,"createdAt")
      VALUES
        (${tenantId},${ctx.workspaceId},${record.id},${record.targetType},${record.targetId},
         ${record.metric},${record.unit},${new Date(record.effectiveAt)},${record.status},1,
         CAST(${JSON.stringify(record)} AS JSONB),${now})
    `);

    for (const prevBaseline of affected) {
      const flagged: PmBaselineRecord = PmBaselineRecordSchema.parse({
        ...prevBaseline,
        pendingReview: true,
        pendingReviewReason: `读数修正 ${record.id}（${record.adjustmentType}）影响已验收基线，待人工复核`,
        revision: prevBaseline.revision + 1,
        updatedBy: ctx.actor,
        updatedAt: nowIso,
      });
      await this.persistBaseline(tx, prevBaseline, flagged, now);
    }

    await ctx.current();
    return record;
  }

  /** 复核关闭读数修正待复核记录（需验收权限）。 */
  async resolveReadingReview(tenantId: string, adjustmentId: string, value: unknown, tx: Tx): Promise<PmReadingAdjustmentRecord> {
    if (!assetProfileId.safeParse(adjustmentId).success) throw new BadRequestException("读数记录标识无效");
    const parsed = ResolvePmReadingReviewRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "复核参数无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "work_review", { write: true });

    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_reading_adjustments
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId} AND id = ${adjustmentId}
      FOR UPDATE
    `);
    if (!rows.length) throw new NotFoundException("读数调整记录不存在");
    const before = PmReadingAdjustmentRecordSchema.parse(decodeJson(rows[0].body));
    if (before.revision !== input.expectedRevision) throw new ConflictException("读数记录修订已变化");
    if (before.status !== "pending_review") throw new ConflictException("该读数记录当前不在待复核状态");

    const now = new Date();
    const nowIso = now.toISOString();
    const after: PmReadingAdjustmentRecord = PmReadingAdjustmentRecordSchema.parse({
      ...before,
      status: "resolved",
      resolutionNote: input.resolutionNote,
      resolvedBy: ctx.actor,
      resolvedAt: nowIso,
      revision: before.revision + 1,
    });

    await tx.$executeRaw(sql`
      UPDATE rental_pm_reading_adjustments
      SET status = 'resolved', revision = ${after.revision}, body = CAST(${JSON.stringify(after)} AS JSONB)
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId}
        AND id = ${adjustmentId} AND revision = ${before.revision}
    `);

    for (const baselineId of before.affectedBaselineIds) {
      const bRows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
        SELECT body FROM rental_pm_baselines
        WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId} AND id = ${baselineId}
        FOR UPDATE
      `);
      if (!bRows.length) continue;
      const bPrev = PmBaselineRecordSchema.parse(decodeJson(bRows[0].body));
      const bAfter: PmBaselineRecord = PmBaselineRecordSchema.parse({
        ...bPrev,
        pendingReview: false,
        pendingReviewReason: undefined,
        revision: bPrev.revision + 1,
        updatedBy: ctx.actor,
        updatedAt: nowIso,
      });
      await this.persistBaseline(tx, bPrev, bAfter, now);
    }

    await ctx.current();
    return after;
  }

  /** 维护养护外协服务商档案（普通人工资料，不授予外协全站登录权限，PM-05）。 */
  async saveContractor(tenantId: string, contractorId: string | undefined, value: unknown, tx: Tx): Promise<PmContractorRecord> {
    const parsed = SavePmContractorRequestSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException({ message: "外协服务商字段无效", issues: parsed.error.issues });
    const input = parsed.data;
    const ctx = await this.scope(tx, tenantId, "plan_manage", { write: true });
    if (ctx.dataScope === "own") throw new ForbiddenException("本人数据范围不能维护空间级外协档案");

    const id = contractorId ?? `pm_vendor_${randomUUID()}`;
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_contractors
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId} AND id = ${id}
      FOR UPDATE
    `);
    const before = rows.length ? PmContractorRecordSchema.parse(decodeJson(rows[0].body)) : null;
    if ((before?.revision ?? 0) !== input.expectedRevision) throw new ConflictException("外协档案修订已变化");

    const now = new Date();
    const nowIso = now.toISOString();
    const after: PmContractorRecord = PmContractorRecordSchema.parse({
      id,
      tenantId,
      workspaceId: ctx.workspaceId,
      code: input.code,
      name: input.name,
      contactName: input.contactName,
      contactPhone: input.contactPhone,
      serviceScope: input.serviceScope,
      qualifications: input.qualifications,
      status: input.status,
      revision: (before?.revision ?? 0) + 1,
      createdBy: before?.createdBy ?? ctx.actor,
      createdAt: before?.createdAt ?? nowIso,
      updatedBy: ctx.actor,
      updatedAt: nowIso,
    });

    if (before) {
      const updated = await tx.$executeRaw(sql`
        UPDATE rental_pm_contractors
        SET code = ${after.code}, status = ${after.status}, revision = ${after.revision},
            body = CAST(${JSON.stringify(after)} AS JSONB), "updatedAt" = ${now}
        WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${ctx.workspaceId}
          AND id = ${id} AND revision = ${before.revision}
      `);
      if (updated !== 1) throw new ConflictException("外协档案并发冲突");
    } else {
      await tx.$executeRaw(sql`
        INSERT INTO rental_pm_contractors
          ("tenantId","workspaceId",id,code,status,revision,body,"createdAt","updatedAt")
        VALUES
          (${tenantId},${ctx.workspaceId},${id},${after.code},${after.status},1,
           CAST(${JSON.stringify(after)} AS JSONB),${now},${now})
      `);
    }

    await ctx.current();
    return after;
  }

  private async readObligationLocked(tx: Tx, tenantId: string, workspaceId: string, id: string): Promise<PmObligationRecord | null> {
    const rows = await tx.$queryRaw<Array<{ body: unknown }>>(sql`
      SELECT body FROM rental_pm_obligations
      WHERE "tenantId" = ${tenantId} AND "workspaceId" = ${workspaceId} AND id = ${id}
      FOR UPDATE
    `);
    if (!rows.length) return null;
    const record = PmObligationRecordSchema.parse(decodeJson(rows[0].body));
    const locations = await this.visibleLocations(tx, tenantId, workspaceId);
    if (!locations.some(l => l.id === record.locationId)) {
      throw new ForbiddenException("周期待办关联地点不在当前受权范围");
    }
    return record;
  }

  private async persistObligation(
    tx: Tx,
    before: PmObligationRecord | null,
    after: PmObligationRecord,
    action: string,
    operationId: string,
    reason: string,
    actor: string,
    now: Date,
  ) {
    const dueAtDate = after.dueAt ? new Date(after.dueAt) : null;
    if (before) {
      const updated = await tx.$executeRaw(sql`
        UPDATE rental_pm_obligations
        SET "observationStatus" = ${after.observationStatus},
            "handlingStatus" = ${after.handlingStatus},
            "dueAt" = ${dueAtDate},
            "workOrderId" = ${after.workOrderId},
            "assetControlId" = ${after.assetControlId},
            revision = ${after.revision},
            body = CAST(${JSON.stringify(after)} AS JSONB),
            "updatedAt" = ${now}
        WHERE "tenantId" = ${after.tenantId} AND "workspaceId" = ${after.workspaceId}
          AND id = ${after.id} AND revision = ${before.revision}
      `);
      if (updated !== 1) throw new ConflictException("周期待办并发冲突，请刷新后重试");
    } else {
      await tx.$executeRaw(sql`
        INSERT INTO rental_pm_obligations
          ("tenantId","workspaceId",id,"cycleKey","planId","planVersion","itemId","targetType","targetId",
           "locationId","cycleSeq",mandatory,"observationStatus","handlingStatus","dueAt",
           "workOrderId","assetControlId",revision,body,"createdAt","updatedAt")
        VALUES
          (${after.tenantId},${after.workspaceId},${after.id},${after.cycleKey},${after.planId},${after.planVersion},
           ${after.itemId},${after.targetType},${after.targetId},${after.locationId},${after.cycleSeq},
           ${after.mandatory},${after.observationStatus},${after.handlingStatus},${dueAtDate},
           ${after.workOrderId},${after.assetControlId},${after.revision},
           CAST(${JSON.stringify(after)} AS JSONB),${now},${now})
      `);
    }
    const event: PmObligationEvent = {
      obligationId: after.id,
      revision: after.revision,
      action,
      operationId,
      reason,
      actorUserId: actor,
      createdAt: now.toISOString(),
      before,
      after,
    };
    await tx.$executeRaw(sql`
      INSERT INTO rental_pm_obligation_events ("tenantId","workspaceId","obligationId",revision,body,"createdAt")
      VALUES (${after.tenantId},${after.workspaceId},${after.id},${after.revision},CAST(${JSON.stringify(event)} AS JSONB),${now})
    `);
  }
}
