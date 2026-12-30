-- 旧等待保持原值。只有当前主体按原修订核实的单项解除才保存依据，不回填旧记录。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_waiting_dispositions_shape"
  CHECK (jsonb_typeof(value->'waitingDispositions') IS NULL OR jsonb_typeof(value->'waitingDispositions') = 'array');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_waiting_dispositions_shape"
  CHECK (jsonb_typeof(value#>'{matter,waitingDispositions}') IS NULL OR jsonb_typeof(value#>'{matter,waitingDispositions}') = 'array');
ALTER TABLE "crm_customer_matter_operations" ADD CONSTRAINT "crm_matter_operation_waiting_disposition_shape"
  CHECK (jsonb_typeof(result->'waitingDisposition') IS NULL OR jsonb_typeof(result->'waitingDisposition') = 'object');
ALTER TABLE "crm_customer_matter_operations" ADD CONSTRAINT "crm_matter_operation_request_followup_shape"
  CHECK (jsonb_typeof(result->'requestFollowup') IS NULL OR jsonb_typeof(result->'requestFollowup') = 'object');
ALTER TABLE "crm_customer_matter_operations" ADD CONSTRAINT "crm_matter_operation_outstanding_shape"
  CHECK (jsonb_typeof(result->'outstanding') IS NULL OR jsonb_typeof(result->'outstanding') = 'object');
