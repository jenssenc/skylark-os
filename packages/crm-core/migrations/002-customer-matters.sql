-- CRM 经营事项有且仅有一个权限主关联。原修订和原操作收据随当前归属查询，交接不重写历史。
CREATE TABLE "crm_customer_matters" (
  "tenant_id" VARCHAR(36) NOT NULL,
  "id" VARCHAR(36) NOT NULL,
  "customer_id" VARCHAR(36),
  "lead_id" VARCHAR(36),
  "owner_id" VARCHAR(200) NOT NULL,
  "state" VARCHAR(16) NOT NULL,
  "revision" BIGINT NOT NULL,
  "next_at" TIMESTAMP(3),
  "promise_at" TIMESTAMP(3),
  "value" JSONB NOT NULL,
  CONSTRAINT "crm_customer_matters_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "crm_matter_parent" CHECK (("customer_id" IS NULL) <> ("lead_id" IS NULL)),
  CONSTRAINT "crm_matter_revision" CHECK ("revision" BETWEEN 1 AND 9007199254740991),
  CONSTRAINT "crm_matter_state" CHECK (("state" = 'open' AND "next_at" IS NOT NULL) OR ("state" = 'resolved' AND "next_at" IS NULL AND "promise_at" IS NULL))
);

CREATE INDEX "crm_matter_customer" ON "crm_customer_matters" ("tenant_id", "customer_id", "state", "next_at", "id");
CREATE INDEX "crm_matter_lead" ON "crm_customer_matters" ("tenant_id", "lead_id", "state", "next_at", "id");
CREATE INDEX "crm_matter_owner" ON "crm_customer_matters" ("tenant_id", "owner_id", "state", "next_at", "id");

CREATE TABLE "crm_customer_matter_versions" (
  "tenant_id" VARCHAR(36) NOT NULL,
  "matter_id" VARCHAR(36) NOT NULL,
  "revision" BIGINT NOT NULL,
  "value" JSONB NOT NULL,
  CONSTRAINT "crm_customer_matter_versions_pkey" PRIMARY KEY ("tenant_id", "matter_id", "revision"),
  CONSTRAINT "crm_matter_version_revision" CHECK ("revision" BETWEEN 1 AND 9007199254740991)
);

CREATE TABLE "crm_customer_matter_operations" (
  "tenant_id" VARCHAR(36) NOT NULL,
  "actor_id" VARCHAR(200) NOT NULL,
  "operation_id" VARCHAR(36) NOT NULL,
  "matter_id" VARCHAR(36) NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "result" JSONB NOT NULL,
  CONSTRAINT "crm_customer_matter_operations_pkey" PRIMARY KEY ("tenant_id", "actor_id", "operation_id")
);

CREATE INDEX "crm_matter_operation_target" ON "crm_customer_matter_operations" ("tenant_id", "matter_id");

ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "crm_customers" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_lead_fk" FOREIGN KEY ("tenant_id", "lead_id") REFERENCES "crm_leads" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_fk" FOREIGN KEY ("tenant_id", "matter_id") REFERENCES "crm_customer_matters" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "crm_customer_matter_operations" ADD CONSTRAINT "crm_matter_operation_fk" FOREIGN KEY ("tenant_id", "matter_id") REFERENCES "crm_customer_matters" ("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
