/**
 * Rental 预防性养护（REX-PM-01～PM-06）独立 HTTP 控制器。
 * 复用原 Auth/Guard、当前经营空间与 PRO 权益门禁；所有写入通过 RentalPreventiveMaintenanceApplication
 * 在原幂等事务内提交并保留原操作收据，提供 unknown 失应答只读回查入口。
 */
import { Body, Controller, Get, Inject, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import { RENTAL_HTTP_CORE, RENTAL_HTTP_IDEMPOTENT, type RentalHttpApplications } from "./http-applications";
import { RentalPreventiveMaintenanceApplication } from "./preventive-maintenance-application";
import type {
  AcceptPmObligationRequest,
  AdoptLegacyPmPlanRequest,
  DeferPmObligationRequest,
  PmPlanStateCommand,
  RecordPmExecutionRequest,
  RecordPmReadingAdjustmentRequest,
  ResolvePmReadingReviewRequest,
  SavePmContractorRequest,
  SavePmPlanDraftRequest,
  ScanPmObligationsRequest,
  SchedulePmObligationRequest,
  VerifyPmBaselineRequest,
} from "./preventive-maintenance";

interface AuthenticatedRequest {
  user: SystemUserRow;
}

@Controller("rental/v1/preventive-maintenance")
export class PreventiveMaintenanceController {
  constructor(
    @Inject(RENTAL_HTTP_CORE) private readonly core: RentalHttpApplications["core"],
    @Inject(RENTAL_HTTP_IDEMPOTENT) private readonly idempotent: RentalHttpApplications["idempotent"],
  ) {}

  private app() {
    return new RentalPreventiveMaintenanceApplication(this.core, this.idempotent);
  }

  @Get("overview")
  overview(@Req() req: AuthenticatedRequest) {
    return this.core.preventiveMaintenanceOverview(req.user.tenantId);
  }

  @Get("plans/:planId/activation-preview")
  activationPreview(@Req() req: AuthenticatedRequest, @Param("planId") planId: string) {
    return this.core.previewPreventiveMaintenanceActivation(req.user.tenantId, planId);
  }

  @Get("plans/:planId/history")
  planHistory(@Req() req: AuthenticatedRequest, @Param("planId") planId: string) {
    return this.core.preventiveMaintenancePlanHistory(req.user.tenantId, planId);
  }

  @Get("obligations/:obligationId/history")
  obligationHistory(@Req() req: AuthenticatedRequest, @Param("obligationId") obligationId: string) {
    return this.core.preventiveMaintenanceObligationHistory(req.user.tenantId, obligationId);
  }

  @Get("operations/:operationId")
  readReceipt(
    @Req() req: AuthenticatedRequest,
    @Param("operationId") operationId: string,
    @Query("action") action: string,
    @Query("targetId") targetId: string,
  ) {
    return this.app().readReceipt(req.user.tenantId, req.user.id, action, targetId, operationId);
  }

  @Post("plans")
  createPlanDraft(@Req() req: AuthenticatedRequest, @Body() body: SavePmPlanDraftRequest) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "save_draft",
      body.fields?.code ?? "new_plan",
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.savePreventiveMaintenancePlanDraft(req.user.tenantId, undefined, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Put("plans/:planId/draft")
  updatePlanDraft(
    @Req() req: AuthenticatedRequest,
    @Param("planId") planId: string,
    @Body() body: SavePmPlanDraftRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "save_draft",
      planId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.savePreventiveMaintenancePlanDraft(req.user.tenantId, planId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("plans/adopt-legacy")
  adoptLegacyPlan(@Req() req: AuthenticatedRequest, @Body() body: AdoptLegacyPmPlanRequest) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "adopt_legacy",
      body.legacySource ?? "legacy",
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.adoptLegacyPreventiveMaintenancePlan(req.user.tenantId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("plans/:planId/publish")
  publishPlan(@Req() req: AuthenticatedRequest, @Param("planId") planId: string, @Body() body: PmPlanStateCommand) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "publish",
      planId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.changePreventiveMaintenancePlanState(req.user.tenantId, planId, "publish", body, tx);
        return { objectId: saved.id, revision: saved.revision, summary: { version: saved.version } };
      },
    );
  }

  @Post("plans/:planId/pause")
  pausePlan(@Req() req: AuthenticatedRequest, @Param("planId") planId: string, @Body() body: PmPlanStateCommand) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "pause",
      planId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.changePreventiveMaintenancePlanState(req.user.tenantId, planId, "pause", body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("plans/:planId/resume")
  resumePlan(@Req() req: AuthenticatedRequest, @Param("planId") planId: string, @Body() body: PmPlanStateCommand) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "resume",
      planId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.changePreventiveMaintenancePlanState(req.user.tenantId, planId, "resume", body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("plans/:planId/retire")
  retirePlan(@Req() req: AuthenticatedRequest, @Param("planId") planId: string, @Body() body: PmPlanStateCommand) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "retire",
      planId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.changePreventiveMaintenancePlanState(req.user.tenantId, planId, "retire", body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("baselines/verify")
  verifyBaseline(@Req() req: AuthenticatedRequest, @Body() body: VerifyPmBaselineRequest) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "verify_baseline",
      `${body.planId}:${body.itemId}:${body.targetId}`,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.verifyPreventiveMaintenanceBaseline(req.user.tenantId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("obligations/scan")
  scanObligations(@Req() req: AuthenticatedRequest, @Body() body: ScanPmObligationsRequest) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      body.autoSchedule ? "auto_schedule" : "scan",
      body.planId ?? "workspace_all",
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const result = await this.core.scanPreventiveMaintenanceObligations(req.user.tenantId, body, tx);
        return {
          objectId: body.planId ?? "workspace_all",
          revision: 1,
          summary: {
            scannedPlans: result.scannedPlans,
            createdCount: result.createdCount,
            updatedCount: result.updatedCount,
            autoScheduledCount: result.autoScheduledCount,
          },
        };
      },
    );
  }

  @Post("obligations/:obligationId/schedule")
  scheduleObligation(
    @Req() req: AuthenticatedRequest,
    @Param("obligationId") obligationId: string,
    @Body() body: SchedulePmObligationRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "schedule",
      obligationId,
      body.emergencyStop ? "emergency" : "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.schedulePreventiveMaintenanceObligation(req.user.tenantId, obligationId, body, tx);
        return {
          objectId: saved.id,
          revision: saved.revision,
          workOrderId: saved.workOrderId,
          assetControlId: saved.assetControlId,
        };
      },
    );
  }

  @Post("obligations/:obligationId/defer")
  deferObligation(
    @Req() req: AuthenticatedRequest,
    @Param("obligationId") obligationId: string,
    @Body() body: DeferPmObligationRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "defer",
      obligationId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.deferPreventiveMaintenanceObligation(req.user.tenantId, obligationId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("obligations/:obligationId/execution")
  recordExecution(
    @Req() req: AuthenticatedRequest,
    @Param("obligationId") obligationId: string,
    @Body() body: RecordPmExecutionRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "record_execution",
      obligationId,
      "work_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.recordPreventiveMaintenanceExecution(req.user.tenantId, obligationId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("obligations/:obligationId/accept")
  acceptObligation(
    @Req() req: AuthenticatedRequest,
    @Param("obligationId") obligationId: string,
    @Body() body: AcceptPmObligationRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "accept",
      obligationId,
      "work_review",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const result = await this.core.acceptPreventiveMaintenanceObligation(req.user.tenantId, obligationId, body, tx);
        return {
          objectId: result.obligation.id,
          revision: result.obligation.revision,
          summary: {
            result: result.obligation.acceptance?.result,
            baselineAdvanced: result.obligation.acceptance?.baselineAdvanced ?? false,
          },
        };
      },
    );
  }

  @Post("obligations/:obligationId/cancel")
  cancelObligation(
    @Req() req: AuthenticatedRequest,
    @Param("obligationId") obligationId: string,
    @Body() body: PmPlanStateCommand,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "cancel",
      obligationId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.cancelPreventiveMaintenanceObligation(req.user.tenantId, obligationId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("reading-adjustments")
  recordReadingAdjustment(@Req() req: AuthenticatedRequest, @Body() body: RecordPmReadingAdjustmentRequest) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "adjust_reading",
      `${body.targetType}:${body.targetId}:${body.metric}`,
      "work_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.recordPreventiveMaintenanceReadingAdjustment(req.user.tenantId, body, tx);
        return {
          objectId: saved.id,
          revision: saved.revision,
          summary: { status: saved.status, affectedBaselines: saved.affectedBaselineIds.length },
        };
      },
    );
  }

  @Post("reading-adjustments/:adjustmentId/resolve")
  resolveReadingReview(
    @Req() req: AuthenticatedRequest,
    @Param("adjustmentId") adjustmentId: string,
    @Body() body: ResolvePmReadingReviewRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "resolve_review",
      adjustmentId,
      "work_review",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.resolvePreventiveMaintenanceReadingReview(req.user.tenantId, adjustmentId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Post("contractors")
  createContractor(@Req() req: AuthenticatedRequest, @Body() body: SavePmContractorRequest) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "save_contractor",
      body.code ?? "new_contractor",
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.savePreventiveMaintenanceContractor(req.user.tenantId, undefined, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }

  @Put("contractors/:contractorId")
  updateContractor(
    @Req() req: AuthenticatedRequest,
    @Param("contractorId") contractorId: string,
    @Body() body: SavePmContractorRequest,
  ) {
    return this.app().execute(
      req.user.tenantId,
      req.user.id,
      "save_contractor",
      contractorId,
      "plan_manage",
      body as unknown as { operationId: string; expectedRevision?: number; [key: string]: unknown },
      async tx => {
        const saved = await this.core.savePreventiveMaintenanceContractor(req.user.tenantId, contractorId, body, tx);
        return { objectId: saved.id, revision: saved.revision };
      },
    );
  }
}
