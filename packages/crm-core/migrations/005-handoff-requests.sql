-- 定向交接提议不改变客户归属。当前候选成员正式接手后，在原交接事务更新全部责任。
CREATE TABLE "crm_customer_handoff_requests" (
  "tenant_id" VARCHAR(36) NOT NULL,
  "id" VARCHAR(36) NOT NULL,
  "customer_id" VARCHAR(36) NOT NULL,
  "pending_customer_id" VARCHAR(36),
  "initiator_id" VARCHAR(191) NOT NULL,
  "recipient_id" VARCHAR(191) NOT NULL,
  "revision" BIGINT NOT NULL,
  "state" VARCHAR(24) NOT NULL,
  "value" JSONB NOT NULL,
  CONSTRAINT "crm_handoff_requests_pkey" PRIMARY KEY ("tenant_id", "id"),
  CONSTRAINT "crm_handoff_request_revision" CHECK ("revision" BETWEEN 1 AND 9007199254740991),
  CONSTRAINT "crm_handoff_request_state" CHECK ("state" IN ('pending', 'accepted', 'declined', 'superseded')),
  CONSTRAINT "crm_handoff_pending_key" CHECK (("state" = 'pending' AND "pending_customer_id" IS NOT NULL AND "pending_customer_id" = "customer_id") OR ("state" <> 'pending' AND "pending_customer_id" IS NULL))
);
CREATE UNIQUE INDEX "crm_handoff_pending_customer" ON "crm_customer_handoff_requests" ("tenant_id", "pending_customer_id");
CREATE INDEX "crm_handoff_recipient_queue" ON "crm_customer_handoff_requests" ("tenant_id", "recipient_id", "state", "customer_id");
CREATE INDEX "crm_handoff_initiator_queue" ON "crm_customer_handoff_requests" ("tenant_id", "initiator_id", "state", "customer_id");
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_handoff_shape"
  CHECK (jsonb_typeof(value->'handoff') IS NULL OR jsonb_typeof(value->'handoff') = 'object');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_handoff_shape"
  CHECK (jsonb_typeof(value#>'{matter,handoff}') IS NULL OR jsonb_typeof(value#>'{matter,handoff}') = 'object');
