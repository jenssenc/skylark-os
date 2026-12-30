-- 逐条核实仅写入新结案和原收据，不回填旧总说明，不改原待办或行业结果。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_task_reviews_shape"
  CHECK (jsonb_typeof(value#>'{resolution,taskReviews}') IS NULL OR jsonb_typeof(value#>'{resolution,taskReviews}') = 'array');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_task_reviews_shape"
  CHECK (jsonb_typeof(value#>'{matter,resolution,taskReviews}') IS NULL OR jsonb_typeof(value#>'{matter,resolution,taskReviews}') = 'array');
ALTER TABLE "crm_customer_matter_operations" ADD CONSTRAINT "crm_matter_operation_closure_shape"
  CHECK (jsonb_typeof(result->'closure') IS NULL OR jsonb_typeof(result->'closure') = 'object');
