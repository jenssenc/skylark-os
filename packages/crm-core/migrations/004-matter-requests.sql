-- 岗位请求引用和本方追办独立留版，原岗位受理及结果仍从其获权读口核定。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_requests_shape"
  CHECK (jsonb_typeof(value->'requests') IS NULL OR jsonb_typeof(value->'requests') = 'array');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_requests_shape"
  CHECK (jsonb_typeof(value#>'{matter,requests}') IS NULL OR jsonb_typeof(value#>'{matter,requests}') = 'array');
