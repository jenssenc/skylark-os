-- 旧承诺和旧结果保持原件；缺类别或核实依据的记录不能推断为实际交付。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_commitment_kind_shape"
  CHECK (value#>>'{commitment,kind}' IS NULL OR value#>>'{commitment,kind}' IN ('progress','delivery'));
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_commitment_kind_shape"
  CHECK (value#>>'{matter,commitment,kind}' IS NULL OR value#>>'{matter,commitment,kind}' IN ('progress','delivery'));
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_fulfillment_shape"
  CHECK (jsonb_typeof(value#>'{commitment,settlement,fulfillment}') IS NULL OR jsonb_typeof(value#>'{commitment,settlement,fulfillment}') = 'object');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_fulfillment_shape"
  CHECK (jsonb_typeof(value#>'{matter,commitment,settlement,fulfillment}') IS NULL OR jsonb_typeof(value#>'{matter,commitment,settlement,fulfillment}') = 'object');
