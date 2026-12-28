-- Rental Core REX-PM 预防性养护（PM-01～PM-06）PostgreSQL 17 前向增量迁移。
-- 全表归 Rental 域所有，外键仅指向 Rental 既有表并具备 100% 前导覆盖索引；零跨平台外键，标识符均不超过 63 字节。

CREATE TABLE "rental_pm_plans" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "id" VARCHAR(191) NOT NULL,
  "code" VARCHAR(128) NOT NULL,
  "status" VARCHAR(16) NOT NULL,
  "version" INTEGER NOT NULL,
  "revision" INTEGER NOT NULL,
  "mandatory" BOOLEAN NOT NULL,
  "legacySource" VARCHAR(32) NULL,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_plans_pkey" PRIMARY KEY ("tenantId", "workspaceId", "id"),
  CONSTRAINT "pm_plans_workspace_fk" FOREIGN KEY ("tenantId", "workspaceId")
    REFERENCES "business_workspaces" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_plans_status_ck" CHECK ("status" IN ('draft', 'active', 'paused', 'retired')),
  CONSTRAINT "pm_plans_version_ck" CHECK ("version" >= 0),
  CONSTRAINT "pm_plans_revision_ck" CHECK ("revision" >= 1)
);

CREATE UNIQUE INDEX "pm_plans_scope_code_key" ON "rental_pm_plans"("tenantId", "workspaceId", "code");
CREATE INDEX "pm_plans_scope_status_idx" ON "rental_pm_plans"("tenantId", "workspaceId", "status", "updatedAt");

CREATE TABLE "rental_pm_plan_events" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "planId" VARCHAR(191) NOT NULL,
  "revision" INTEGER NOT NULL,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_plan_events_pkey" PRIMARY KEY ("tenantId", "workspaceId", "planId", "revision"),
  CONSTRAINT "pm_plan_events_plan_fk" FOREIGN KEY ("tenantId", "workspaceId", "planId")
    REFERENCES "rental_pm_plans" ("tenantId", "workspaceId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_plan_events_rev_ck" CHECK ("revision" >= 1)
);

CREATE TABLE "rental_pm_baselines" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "id" VARCHAR(191) NOT NULL,
  "planId" VARCHAR(191) NOT NULL,
  "itemId" VARCHAR(191) NOT NULL,
  "targetType" VARCHAR(32) NOT NULL,
  "targetId" VARCHAR(191) NOT NULL,
  "cycleSeq" INTEGER NOT NULL,
  "pendingReview" BOOLEAN NOT NULL DEFAULT false,
  "revision" INTEGER NOT NULL,
  "body" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_baselines_pkey" PRIMARY KEY ("tenantId", "workspaceId", "id"),
  CONSTRAINT "pm_baselines_plan_fk" FOREIGN KEY ("tenantId", "workspaceId", "planId")
    REFERENCES "rental_pm_plans" ("tenantId", "workspaceId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_baselines_target_ck" CHECK ("targetType" IN ('asset', 'operating_lot')),
  CONSTRAINT "pm_baselines_seq_ck" CHECK ("cycleSeq" >= 0),
  CONSTRAINT "pm_baselines_rev_ck" CHECK ("revision" >= 1)
);

CREATE UNIQUE INDEX "pm_baselines_cycle_key" ON "rental_pm_baselines"("tenantId", "workspaceId", "planId", "itemId", "targetType", "targetId");
CREATE INDEX "pm_baselines_target_idx" ON "rental_pm_baselines"("tenantId", "workspaceId", "targetType", "targetId");

CREATE TABLE "rental_pm_reading_adjustments" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "id" VARCHAR(191) NOT NULL,
  "targetType" VARCHAR(32) NOT NULL,
  "targetId" VARCHAR(191) NOT NULL,
  "metric" VARCHAR(32) NOT NULL,
  "unit" VARCHAR(32) NOT NULL,
  "recordedAt" TIMESTAMP(3) NOT NULL,
  "status" VARCHAR(24) NOT NULL,
  "revision" INTEGER NOT NULL,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_reading_adjustments_pkey" PRIMARY KEY ("tenantId", "workspaceId", "id"),
  CONSTRAINT "pm_read_adj_workspace_fk" FOREIGN KEY ("tenantId", "workspaceId")
    REFERENCES "business_workspaces" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_read_adj_target_ck" CHECK ("targetType" IN ('asset', 'operating_lot')),
  CONSTRAINT "pm_read_adj_status_ck" CHECK ("status" IN ('active', 'pending_review', 'resolved')),
  CONSTRAINT "pm_read_adj_rev_ck" CHECK ("revision" >= 1)
);

CREATE INDEX "pm_read_adj_target_idx" ON "rental_pm_reading_adjustments"("tenantId", "workspaceId", "targetType", "targetId", "metric", "recordedAt");

CREATE TABLE "rental_pm_obligations" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "id" VARCHAR(191) NOT NULL,
  "cycleKey" VARCHAR(191) NOT NULL,
  "planId" VARCHAR(191) NOT NULL,
  "planVersion" INTEGER NOT NULL,
  "itemId" VARCHAR(191) NOT NULL,
  "targetType" VARCHAR(32) NOT NULL,
  "targetId" VARCHAR(191) NOT NULL,
  "locationId" VARCHAR(191) NOT NULL,
  "cycleSeq" INTEGER NOT NULL,
  "mandatory" BOOLEAN NOT NULL,
  "observationStatus" VARCHAR(32) NOT NULL,
  "handlingStatus" VARCHAR(32) NOT NULL,
  "dueAt" TIMESTAMP(3) NULL,
  "workOrderId" VARCHAR(191) NULL,
  "assetControlId" VARCHAR(191) NULL,
  "revision" INTEGER NOT NULL,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_obligations_pkey" PRIMARY KEY ("tenantId", "workspaceId", "id"),
  CONSTRAINT "pm_obligations_plan_fk" FOREIGN KEY ("tenantId", "workspaceId", "planId")
    REFERENCES "rental_pm_plans" ("tenantId", "workspaceId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_obl_target_ck" CHECK ("targetType" IN ('asset', 'operating_lot')),
  CONSTRAINT "pm_obl_obs_ck" CHECK ("observationStatus" IN ('normal', 'upcoming', 'due', 'overdue', 'insufficient_evidence')),
  CONSTRAINT "pm_obl_hand_ck" CHECK ("handlingStatus" IN ('pending_schedule', 'work_order_linked', 'in_progress', 'pending_acceptance', 'completed', 'deferred', 'cancelled')),
  CONSTRAINT "pm_obl_seq_ck" CHECK ("cycleSeq" >= 1),
  CONSTRAINT "pm_obl_rev_ck" CHECK ("revision" >= 1)
);

CREATE UNIQUE INDEX "pm_obligations_cycle_key" ON "rental_pm_obligations"("tenantId", "workspaceId", "cycleKey");
CREATE INDEX "pm_obligations_plan_idx" ON "rental_pm_obligations"("tenantId", "workspaceId", "planId", "cycleSeq");
CREATE INDEX "pm_obligations_target_idx" ON "rental_pm_obligations"("tenantId", "workspaceId", "targetType", "targetId", "handlingStatus");
CREATE INDEX "pm_obligations_wo_idx" ON "rental_pm_obligations"("tenantId", "workspaceId", "workOrderId");
CREATE INDEX "pm_obligations_due_idx" ON "rental_pm_obligations"("tenantId", "workspaceId", "handlingStatus", "dueAt");

CREATE TABLE "rental_pm_obligation_events" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "obligationId" VARCHAR(191) NOT NULL,
  "revision" INTEGER NOT NULL,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_obligation_events_pkey" PRIMARY KEY ("tenantId", "workspaceId", "obligationId", "revision"),
  CONSTRAINT "pm_obl_events_obl_fk" FOREIGN KEY ("tenantId", "workspaceId", "obligationId")
    REFERENCES "rental_pm_obligations" ("tenantId", "workspaceId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_obl_events_rev_ck" CHECK ("revision" >= 1)
);

CREATE TABLE "rental_pm_contractors" (
  "tenantId" VARCHAR(191) NOT NULL,
  "workspaceId" VARCHAR(191) NOT NULL,
  "id" VARCHAR(191) NOT NULL,
  "code" VARCHAR(64) NOT NULL,
  "status" VARCHAR(16) NOT NULL,
  "revision" INTEGER NOT NULL,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "rental_pm_contractors_pkey" PRIMARY KEY ("tenantId", "workspaceId", "id"),
  CONSTRAINT "pm_contractors_workspace_fk" FOREIGN KEY ("tenantId", "workspaceId")
    REFERENCES "business_workspaces" ("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "pm_contractors_status_ck" CHECK ("status" IN ('active', 'disabled')),
  CONSTRAINT "pm_contractors_rev_ck" CHECK ("revision" >= 1)
);

CREATE UNIQUE INDEX "pm_contractors_scope_code_key" ON "rental_pm_contractors"("tenantId", "workspaceId", "code");
