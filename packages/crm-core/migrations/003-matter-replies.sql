-- 实际答复沿原事项与修订保存。旧包拒绝新数据版本，既有事项无需伪造答复或渠道回执。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_reply_shape"
  CHECK (jsonb_typeof(value->'lastReply') IS NULL OR jsonb_typeof(value->'lastReply') = 'object');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_reply_shape"
  CHECK (jsonb_typeof(value#>'{matter,lastReply}') IS NULL OR jsonb_typeof(value#>'{matter,lastReply}') = 'object');
