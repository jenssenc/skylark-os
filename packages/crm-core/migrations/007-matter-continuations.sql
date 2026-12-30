-- 同次另案接收随来源和目标事项各自留版，仍使用原操作收据，不建立派工或执行账。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_continuations_shape"
  CHECK (jsonb_typeof(value->'continuations') IS NULL OR jsonb_typeof(value->'continuations') = 'array');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_continuations_shape"
  CHECK (jsonb_typeof(value#>'{matter,continuations}') IS NULL OR jsonb_typeof(value#>'{matter,continuations}') = 'array');
