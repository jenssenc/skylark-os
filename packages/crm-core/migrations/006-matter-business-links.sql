-- 来源原件不放入事项列表及历史投影。读取时重核本事项与行业来源，两种权限缺一均不释放。
CREATE TABLE "crm_matter_business_links" (
  "tenant_id" VARCHAR(36) NOT NULL,
  "matter_id" VARCHAR(36) NOT NULL,
  "link_id" VARCHAR(36) NOT NULL,
  "matter_revision" BIGINT NOT NULL,
  "value" JSONB NOT NULL,
  PRIMARY KEY ("tenant_id", "matter_id", "link_id"),
  CONSTRAINT "crm_matter_business_revision" CHECK ("matter_revision" > 0),
  CONSTRAINT "crm_matter_business_value" CHECK (jsonb_typeof("value") = 'object')
);
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_business_links_shape"
  CHECK (jsonb_typeof(value->'businessLinks') IS NULL OR jsonb_typeof(value->'businessLinks') = 'array');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_business_links_shape"
  CHECK (jsonb_typeof(value#>'{matter,businessLinks}') IS NULL OR jsonb_typeof(value#>'{matter,businessLinks}') = 'array');
