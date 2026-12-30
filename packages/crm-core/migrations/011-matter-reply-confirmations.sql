-- 历次答复与旧确认保持原样。后续确认仅追加当前事项、历史新修订和同次收据，不回填旧版。
ALTER TABLE "crm_customer_matters" ADD CONSTRAINT "crm_matter_reply_confirmations_shape"
  CHECK (jsonb_typeof(value->'replyConfirmations') IS NULL OR jsonb_typeof(value->'replyConfirmations') = 'array');
ALTER TABLE "crm_customer_matter_versions" ADD CONSTRAINT "crm_matter_version_reply_confirmations_shape"
  CHECK (jsonb_typeof(value#>'{matter,replyConfirmations}') IS NULL OR jsonb_typeof(value#>'{matter,replyConfirmations}') = 'array');
ALTER TABLE "crm_customer_matter_operations" ADD CONSTRAINT "crm_matter_operation_reply_confirmation_shape"
  CHECK (jsonb_typeof(result->'replyConfirmation') IS NULL OR jsonb_typeof(result->'replyConfirmation') = 'object');
