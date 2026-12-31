/** 已核 SQL 的逐表归属。以来源与迁移 ID 定位，不能按表名前缀、现有列或其他组合自动补登记。
 * 这里只说明权威和责任，不授予搬迁、销毁或业务访问权。未决、留存及删除限制仍查原账。
 * 迁移字节和顺序由 PG17 架构检查和分库安装入口提供，只解析结构，不读取文件或执行 SQL。 */
const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { rentalRelations } = require("./postgres-rental-relations.cjs");
const { postgresBtreePrefix, postgresMigrationStatements, postgresStructureFromMigrations } = require("../../packages/platform-core-host/src/postgres-structure.ts");
const platform = { authority: "platform", relocation: "platform", destruction: "platform" };
const ai = { authority: "ai-native", relocation: "platform", destruction: "ai-native" };
const mcp = { authority: "mcp", relocation: "platform", destruction: "mcp" };
const core = id => ({ authority: id, relocation: id, destruction: id });
const rental = core("rental"), crm = core("crm"), multimodal = core("multimodal");
const tickets = core("example-tickets"), records = core("example-records");
// 历史混装和 Rental 的后置扩展属于 L1 双边依赖；拆开前不得由任一侧单独搬迁或销毁。
const bridge = authority => ({ authority, relocation: "platform+rental:L1", destruction: "ai-native+rental" });

// 键名末尾 ? 表示原列允许空值，需结合非空原键判断范围，不能视为公共授权。
const group = (scope, keys, tables, parent) => ({ scope, keys, tables, parent });
const shared = (scope, keys, reason, ...tables) => ({ scope, keys, reason, tables });
const tenant = (...tables) => group("tenant", ["tenantId"], tables);
const tenantSql = (...tables) => group("tenant", ["tenant_id"], tables);
const workspace = (...tables) => group("container", ["tenantId", "workspaceId"], tables);
const aiScope = (...tables) => group("ai-scope", ["scopeId"], tables);
const inherited = (table, key, target, referenceOnly) => ({
  ...group("inherited", [key], [table], { table: target, keys: ["id"] }), referenceOnly
});

// 三个同号 AI 包共用部分逐表声明。历史公共包不含参与关系及协作表；混装另有十二张行业扩展表。
const commonAi = [
  tenant("ai_tenant_model_configurations", "ai_usage_ledger_entries", "ai_tenant_ai_allowances", "ai_tenant_ai_credit_requests"),
  workspace(
    "ai_usage_reservations", "ai_client_scene_materials", "ai_client_task_policies", "ai_client_task_inputs",
    "ai_automation_subjects", "ai_automation_policies", "ai_automation_inputs", "ai_automation_management_grants",
    "ai_automation_policy_preparations", "ai_automation_policy_management_operations",
    "ai_automation_review_grants", "ai_automation_review_operations", "ai_knowledge_action_policies",
    "ai_knowledge_policy_management_authorities", "ai_knowledge_policy_preparation_targets",
    "ai_knowledge_policy_preparations", "ai_knowledge_policy_management_operations", "ai_knowledge_documents",
    "ai_knowledge_operations", "ai_knowledge_index_generations", "ai_structured_memories", "ai_memory_operations",
    "ai_human_confirmations", "ai_data_erasures"
  ),
  aiScope(
    "ai_model_configuration_operations", "ai_provider_profiles", "ai_text_capability_receipts",
    "ai_provider_capability_evidence", "ai_gateway_invocations", "ai_gateway_tool_call_bindings",
    "ai_task_execution_budgets", "ai_task_execution_charges",
    "ai_task_run_preparations", "ai_task_run_overheads", "ai_task_run_plans", "ai_task_plan_policies",
    "ai_task_action_inputs", "ai_task_action_policies", "ai_task_result_artifacts",
    "ai_task_execution_phase_starts", "ai_task_execution_phase_receipts", "ai_task_input_requests",
    "ai_task_input_receipts", "ai_budget_policies",
    "ai_conversations", "ai_conversation_turns", "ai_conversation_operations", "ai_task_original_requests",
    "ai_tasks", "ai_runs", "ai_steps", "ai_proposals", "ai_proposal_versions", "ai_proposal_actions",
    "ai_approvals", "ai_approval_consumptions", "ai_task_events", "ai_gateway_price_records",
    "ai_gateway_input_bound_records"
  ),
  group("ai-scope", ["kind", "scopeKey", "tenantId?", "workspaceId?"], ["ai_scopes", "ai_legacy_b02_scopes"]),
  group("ai-scope", ["scopeKind", "tenantId?", "workspaceId?", "actorId", "callId"], ["ai_invocation_admissions"]),
  group("ai-scope", ["scopeId", "scopeKind", "tenantId?", "workspaceId?"], ["ai_gateway_accounting_receipts", "ai_budget_reservations"]),
  group("ai-scope", ["scopeId", "scopeKind", "tenantId?"], ["ai_budget_ledger_entries"]),
  inherited("ai_platform_model_connections", "profileId", "ai_provider_profiles"),
  // 分配沿预留归属，原计量允许同时引用平台和租户政策。
  inherited("ai_budget_allocations", "reservationId", "ai_budget_reservations",
    { columns: ["policyId"], targetTable: "ai_budget_policies", targetColumns: ["id"] }),
  inherited("ai_knowledge_versions", "documentId", "ai_knowledge_documents"),
  inherited("ai_knowledge_chunks", "versionId", "ai_knowledge_versions"),
  inherited("ai_knowledge_acl", "documentId", "ai_knowledge_documents")
];
const rentalAi = [
  workspace(
    "ai_desktop_business_policies", "ai_desktop_business_policy_operations", "ai_client_booking_drafts",
    "ai_client_booking_draft_operations", "ai_client_booking_handoffs", "ai_business_failure_outbox",
    "ai_inspection_drafts", "ai_inspection_operations", "ai_inspection_evidence_bindings"
  ),
  aiScope("ai_task_quote_selections", "ai_approved_order_snapshots", "ai_approval_reprepares")
];

const sources = {
  platform: {
    "platform.foundation": [
      // 租户的登记对象是平台根；只有租户行自身以 id 标识。会话的可切换空间不是归属依据。
      shared("platform", ["id"], "平台负责租户根登记，租户行自身由 id 定位", "Tenant"),
      shared("platform", ["id"], "跨租户使用的权限字典，授予关系在角色侧", "Permission"),
      shared("platform", ["id"], "平台制定的标准价、方案和收款配置，非租户订阅或支付事实",
        "subscription_standard_prices", "commerce_plan_versions", "commerce_operator_configs"),
      shared("platform", ["id"], "按地区发布的公共日历来源", "official_calendar_sources"),
      shared("platform", ["id"], "未开户访客在平台提交的演示申请", "platform_demo_requests"),
      shared("platform", ["code"], "平台功能目录，租户开通另有原账", "subscription_feature_catalog"),
      shared("platform", ["loginKeyHash"], "身份核定前按登录键计数", "auth_login_failures"),
      shared("platform", ["scopeKey", "bucketStart"], "平台入口按范围和时间窗计数", "platform_api_rate_buckets"),
      shared("platform", ["configId", "eventId"], "平台通道先按配置和事件去重，再查业务对象", "commerce_webhook_receipts"),
      inherited("official_calendar_source_versions", "sourceId", "official_calendar_sources"),
      inherited("user_appearance_preferences", "userId", "User"),
      inherited("auth_sessions", "userId", "User"),
      inherited("UserRole", "userId", "User"),
      // 权限字典由平台维护，租户归属沿角色。
      inherited("RolePermission", "roleId", "Role",
        { columns: ["permissionId"], targetTable: "Permission", targetColumns: ["id"] }),
      // 订阅平台事件及开户前记录允许没有租户，必须核原事件或原开户操作。
      shared("platform-or-tenant", ["id", "tenantId?"], "平台级订阅变动没有具体租户", "subscription_events"),
      shared("platform-or-tenant", ["operationKey", "tenantId?"], "开户操作先于租户创建", "commerce_onboardings"),
      tenantSql("platform_core_access_locks", "platform_tenant_core_grants", "platform_member_core_assignments",
        "platform_core_management_operations", "platform_core_binding_operations"),
      group("tenant-binding", ["tenant_id", "core_id", "scope_hash"], ["platform_core_bindings"]),
      tenant(
        "OrganizationUnit", "User", "Role", "tenant_appearance_profiles", "FileAsset", "file_upload_sessions",
        "OperationLog", "SystemParameterSet", "FilterPreset", "tenant_subscriptions",
        "tenant_subscription_segments", "tenant_feature_grants", "subscription_requests", "commerce_invoices",
        "commerce_payments", "commerce_refunds", "commerce_usage_periods", "commerce_usage_entries",
        "commerce_service_occupancies", "tenant_integration_configs", "NotificationTemplate",
        "NotificationSendLog", "ExternalAdapterLog", "AsyncJob", "automation_events",
        "automation_object_positions", "automation_receipt_cursors", "automation_rules",
        "automation_rule_versions", "automation_executions", "collaboration_mappings",
        "collaboration_mapping_versions", "collaboration_runs", "collaboration_steps", "automation_tenants",
        "tenant_operator_invitations", "tenant_support_mailboxes", "tenant_support_emails", "service_identities",
        "service_identity_credentials", "federation_providers", "federation_provider_versions",
        "federation_bindings", "federation_flows", "federation_sessions", "federation_policies",
        "federation_replay", "webhook_connections", "webhook_connection_versions", "webhook_deliveries",
        "webhook_receipts"
      )
    ],
    "platform.personal-notifications": [group("member", ["tenantId", "userId"], ["personal_notification_states", "personal_notification_operations"])]
  },
  "platform-bridge": {
    "platform-bridge.initial": [tenant("platform_execution_leases", "platform_authority_epochs"),
      shared("platform", ["nodeId", "requestId"], "桥接节点按请求去重，不依赖业务租户", "platform_bridge_nonces")]
  },
  "ai-native-public": {
    "ai-native.20261219000000-pg-initial": [...commonAi, group("ai-scope", ["scope_id"], ["ai_task_read_relations"])],
    "ai-native.20261220000000-pg-collaboration": [aiScope(
      "ai_collaborations", "ai_collaboration_plans", "ai_collaboration_plan_nodes", "ai_collaboration_grants",
      "ai_collaboration_dispatches", "ai_collaboration_policies"
    )]
  },
  "legacy-public": { "ai-native.20261219000000-pg-initial": commonAi },
  "rental-legacy-ai": { "ai-native.20261219000000-pg-initial": [...commonAi, ...rentalAi] },
  "rental-ai-ext": { "rental.20261219000000-pg-ai-extension": rentalAi },
  "rental-core": {
    "rental.20261219000000-pg-initial": [
      // 全部署品类与散列桶不按单个租户搬走。成员和明细依据所属父对象，不以关联的商品、资产反推租户。
      shared("core-shared", ["scopeKey", "bucketStart"], "全部署入口的散列限流桶不能反推单租户", "client_api_rate_buckets"),
      shared("core-shared", ["code"], "全局品类定义，开放名单不是所有者", "rental_category_definitions"),
      shared("core-shared", ["categoryCode"], "全局品类的版本和治理历史，租户采用另记",
        "rental_category_versions", "rental_category_governance_audits"),
      shared("core-shared", ["versionId"], "版本创建、升级和恢复政策按全局品类版本维护", "rental_category_version_policies"),
      inherited("rental_pricing_group_members", "pricingGroupId", "rental_pricing_groups"),
      inherited("rental_bundle_components", "bundleItemGroupId", "rental_item_groups"),
      inherited("payment_reconciliation_lines", "batchId", "payment_reconciliation_batches"),
      inherited("rental_order_lines", "orderId", "rental_orders"),
      inherited("rental_allocations", "orderId", "rental_orders"),
      tenant(
        "business_workspaces", "customer_profiles", "customer_identity_verifications", "customer_memberships",
        "customer_accounts", "client_channel_profiles", "website_channel_profiles", "website_assets",
        "mini_program_channels", "client_wechat_identities", "customer_delivery_addresses",
        "client_registration_challenges", "customer_corporate_profiles", "customer_corporate_invoice_profiles",
        "customer_corporate_contracts", "customer_corporate_credits", "customer_corporate_credit_ledger",
        "customer_contacts", "customer_authorized_agents", "customer_status_history", "customer_risk_records",
        "customer_qualification_refs", "customer_membership_registration_settings", "customer_membership_reviews",
        "customer_corporate_memberships", "enterprise_corporate_status_recipients",
        "enterprise_portal_tenant_settings", "enterprise_corporate_portals", "enterprise_portal_grants",
        "enterprise_workflow_requests", "enterprise_invite_policies", "enterprise_invites",
        "enterprise_scope_policies", "enterprise_portal_operations", "customer_membership_plans",
        "customer_membership_plan_versions", "customer_membership_plan_assignments", "customer_merge_mappings",
        "customer_sensitive_access_audits", "DocumentPrintJob", "TBoxDevice", "tenant_rental_profiles",
        "payment_webhook_events"
      ),
      workspace(
        "workspace_members", "rental_core_state_snapshots", "rental_business_state_snapshots",
        "customer_approved_profile_changes", "customer_approved_profile_operations", "client_channel_workspaces",
        "client_order_delivery_snapshots", "client_auth_sessions", "customer_qualification_revisions",
        "customer_membership_qualification_types", "enterprise_booking_approvals",
        "enterprise_extension_approvals", "enterprise_rental_handoff_requests", "rental_category_adoption_audits",
        "rental_category_adoption_preparations", "rental_category_preparation_batches",
        "workspace_capability_instances", "workspace_capability_audits", "capability_hook_audits",
        "rental_coupon_templates", "rental_fulfillment_locations", "rental_item_groups", "rental_pricing_groups",
        "rental_asset_status_history", "rental_attribute_unique_values", "rental_orders",
        "rental_order_document_snapshots", "rental_funding_events", "rental_carrier_shipment_events",
        "rental_offline_payment_registrations", "rental_payment_intents", "rental_payment_refunds",
        "payment_reconciliation_batches", "rental_order_extensions", "rental_order_changes",
        "rental_inspection_templates", "rental_inspection_records", "rental_fulfillment_operators",
        "rental_tenant_business_settings", "rental_approved_settings_changes",
        "rental_approved_settings_operations", "rental_pricing_plans", "rental_price_versions",
        "rental_price_adjustment_plans", "rental_discount_plans", "rental_service_reservations",
        "rental_value_added_services", "rental_value_added_service_versions", "rental_rule_version_audits",
        "rental_rule_versions", "rental_business_calendars", "rental_calendar_override_audits",
        "rental_notification_templates", "rental_quotes", "rental_customer_coupons",
        "rental_reward_ledger_entries", "rental_benefit_accounts", "rental_referrals", "rental_notification_logs",
        "rental_notification_rate_buckets", "rental_order_idempotency_records", "enterprise_exchange_approvals",
        "rental_exchange_inspection_preparations", "rental_exchange_inspection_media",
        "rental_exchange_inspection_media_uses", "rental_exchange_inspection_consents",
        "rental_approved_exchange_executions", "rental_marketing_plans", "rental_marketing_plan_versions",
        "rental_marketing_plan_events", "rental_marketing_pricing_policies",
        "rental_marketing_pricing_policy_events", "rental_asset_control_types", "rental_asset_controls",
        "rental_asset_control_events", "rental_asset_transfers", "rental_asset_transfer_events",
        "rental_asset_operating_profiles", "rental_asset_operating_profile_events", "rental_asset_acquisitions",
        "rental_asset_acquisition_claims", "rental_asset_acquisition_events", "rental_operating_lot_roots",
        "rental_operating_lot_portions", "rental_operating_lot_events", "rental_fixed_compositions",
        "rental_fixed_composition_events", "rental_receipt_costs", "rental_receipt_cost_events",
        "rental_work_order_costs", "rental_work_order_cost_events", "rental_work_order_cost_sources",
        "rental_confirmed_rent", "rental_rent_cash_reconciliation", "rental_exchange_rent_attributions",
        "rental_extension_rent_attributions"
      ),
      group("container", ["tenantId", "workspaceId", "locationId"], [
        "rental_assets", "rental_stock_balances", "rental_stock_ledger_entries", "rental_stock_dispositions",
        "rental_work_orders", "rental_reservations", "rental_service_capacities", "rental_asset_acquisition_lines",
        "rental_operating_lots", "rental_fixed_composition_members"
      ])
    ]
  },
  "crm-core": {
    "crm.pg17-initial": [tenantSql(
      "crm_pipeline_versions", "crm_settings", "crm_setting_operations", "crm_parties", "crm_customers",
      "crm_customer_operations", "crm_activities", "crm_followup_tasks", "crm_timeline_operations",
      "crm_contact_relations", "crm_contact_operations", "crm_contact_points", "crm_contact_preference_events",
      "crm_contact_point_operations", "crm_attachment_bindings", "crm_attachment_detach_operations",
      "crm_customer_shares", "crm_customer_share_operations", "crm_pipeline_publications", "crm_opportunities",
      "crm_opportunity_stage_events", "crm_opportunity_operations", "crm_opportunity_close_results",
      "crm_opportunity_stakeholders", "crm_opportunity_close_files", "crm_opportunity_tasks",
      "crm_opportunity_close_tasks", "crm_manual_activities", "crm_manual_activity_versions",
      "crm_manual_activity_operations", "crm_customer_tasks", "crm_customer_task_versions",
      "crm_customer_task_operations", "crm_task_reminders", "crm_opportunity_customer_access",
      "crm_customer_handoff_previews", "crm_customer_handoff_operations", "crm_leads", "crm_lead_versions",
      "crm_lead_operations", "crm_lead_contact_points", "crm_lead_contact_preference_events",
      "crm_lead_contact_point_operations", "crm_lead_conversion_previews", "crm_lead_conversions",
      "crm_lead_tasks", "crm_lead_task_versions", "crm_lead_task_operations", "crm_lead_record_handoffs",
      "crm_import_batches", "crm_import_sources", "crm_import_previews", "crm_import_rows",
      "crm_import_operations", "crm_import_executions", "crm_import_execution_rows",
      "crm_import_execution_controls", "crm_import_row_attempts", "crm_import_row_revisions", "crm_export_jobs",
      "crm_export_operations", "crm_customer_merge_previews", "crm_customer_merge_operations",
      "crm_customer_merge_results", "crm_customer_merge_point_mappings", "crm_customer_archive_events",
      "crm_first_followup_rules", "crm_automation_operations", "crm_first_followup_effects",
      "crm_automation_execution_operations", "crm_outreach_intents", "crm_outreach_versions",
      "crm_outreach_operations", "crm_outreach_controls", "crm_outreach_control_versions",
      "crm_outreach_control_operations", "crm_outreach_deliveries", "crm_outreach_delivery_operations",
      "crm_outreach_templates", "crm_outreach_template_versions", "crm_outreach_template_operations",
      "crm_outreach_template_uses", "crm_outreach_runs", "crm_outreach_run_steps", "crm_outreach_run_versions",
      "crm_outreach_run_operations", "crm_outreach_rule_requests", "crm_outreach_rule_operations",
      "crm_outreach_feedback", "crm_outreach_feedback_pending", "crm_acquisition_plans",
      "crm_acquisition_publications", "crm_acquisition_candidates", "crm_acquisition_reports",
      "crm_acquisition_versions", "crm_acquisition_operations", "crm_acquisition_admissions",
      "crm_acquisition_discoveries", "crm_acquisition_discovery_queries", "crm_customer_segments",
      "crm_customer_segment_versions", "crm_customer_segment_evaluations", "crm_customer_segment_members",
      "crm_customer_segment_operations", "crm_maintenance_recipes", "crm_maintenance_recipe_versions",
      "crm_maintenance_operations", "crm_maintenance_evaluations", "crm_maintenance_triggers",
      "crm_maintenance_due_dates", "crm_maintenance_due_date_versions", "crm_maintenance_due_date_operations",
      "crm_maintenance_effects", "crm_maintenance_takeovers", "crm_maintenance_takeover_versions",
      "crm_maintenance_resume_previews", "crm_agent_goals", "crm_agent_goal_versions", "crm_agent_goal_operations",
      "crm_agent_research_tasks"
    )]
  },
  "multimodal-core": {
    "multimodal.postgres.initial": [tenantSql(
      "multimodal_tenant_locks", "multimodal_enterprises", "multimodal_enterprise_members",
      "multimodal_operations", "multimodal_parties", "multimodal_qualifications", "multimodal_settlement_accounts",
      "multimodal_customer_members", "multimodal_transport_records", "multimodal_transport_versions",
      "multimodal_transport_references", "multimodal_charge_definitions", "multimodal_tax_profiles",
      "multimodal_pricing_rules", "multimodal_safety_records", "multimodal_safety_versions",
      "multimodal_safety_references", "multimodal_support_cases", "multimodal_support_versions",
      "multimodal_support_entries", "multimodal_message_subscriptions", "multimodal_message_recipients",
      "multimodal_benefit_rules", "multimodal_coupon_issues", "multimodal_benefit_reservations",
      "multimodal_benefit_returns", "multimodal_points_grants", "multimodal_points_ledger",
      "multimodal_suggestion_rewards", "multimodal_order_records", "multimodal_order_versions",
      "multimodal_order_references", "multimodal_plan_records", "multimodal_plan_versions",
      "multimodal_waybill_records", "multimodal_waybill_versions", "multimodal_trade_links", "multimodal_charges",
      "multimodal_charge_adjustments", "multimodal_revenue_recognitions", "multimodal_money_movements",
      "multimodal_refunds", "multimodal_settlement_allocations", "multimodal_statements",
      "multimodal_statement_items", "multimodal_cost_allocations", "multimodal_cost_items", "multimodal_closeouts",
      "multimodal_reconciliation_drafts", "multimodal_reconciliation_candidates", "multimodal_invoice_documents",
      "multimodal_invoice_document_lines", "multimodal_invoice_requests", "multimodal_invoice_request_lines",
      "multimodal_invoice_books", "multimodal_invoice_book_charges", "multimodal_invoice_matches",
      "multimodal_invoice_allocations", "multimodal_invoice_events", "multimodal_invoice_corrections",
      "multimodal_invoice_observations", "multimodal_invoice_observation_charges",
      "multimodal_invoice_transcriptions", "multimodal_period_financials", "multimodal_report_snapshots",
      "multimodal_supervision_notes", "multimodal_supervision_cases", "multimodal_supervision_case_events",
      "multimodal_performance_policies", "multimodal_performance_reviews", "multimodal_handover_records",
      "multimodal_handover_versions", "multimodal_invoice_verified_bases", "multimodal_container_records",
      "multimodal_container_versions", "multimodal_address_books", "multimodal_addresses",
      "multimodal_address_versions", "multimodal_portal_records", "multimodal_portal_versions",
      "multimodal_portal_reads", "multimodal_notification_drafts", "multimodal_notification_versions",
      "multimodal_report_subscriptions", "multimodal_report_subscription_versions", "multimodal_payment_orders",
      "multimodal_payment_items", "multimodal_payment_debts", "multimodal_payment_observations",
      "multimodal_payment_allocation_plans", "multimodal_payment_allocation_items",
      "multimodal_payment_allocation_debts", "multimodal_payment_allocation_reversals",
      "multimodal_support_reply_drafts", "multimodal_support_reply_draft_versions",
      "multimodal_operations_case_drafts", "multimodal_transport_projects",
      "multimodal_transport_project_versions", "multimodal_payment_merchant_owners",
      "multimodal_payment_merchant_bindings", "multimodal_payment_merchant_versions",
      "multimodal_payment_evidence", "multimodal_merchant_verifications",
      "multimodal_merchant_verification_versions", "multimodal_carrier_connections",
      "multimodal_carrier_connection_versions", "multimodal_carrier_mappings",
      "multimodal_carrier_mapping_versions", "multimodal_carrier_inbox", "multimodal_carrier_outbox",
      "multimodal_carrier_command_requests", "multimodal_carrier_event_requests",
      "multimodal_carrier_result_heads", "multimodal_carrier_result_versions", "multimodal_refund_applications",
      "multimodal_refund_application_receipts", "multimodal_invoice_red_tasks",
      "multimodal_invoice_red_task_events", "multimodal_prepaid_carryovers", "multimodal_prepaid_events",
      "multimodal_prepaid_receipts", "multimodal_sms_delivery_receipts", "multimodal_knowledge_bindings",
      "multimodal_knowledge_binding_versions", "multimodal_knowledge_binding_receipts",
      "multimodal_operation_index", "multimodal_statement_reviews", "multimodal_statement_review_items",
      "multimodal_statement_review_events", "multimodal_statement_review_credits",
      "multimodal_statement_review_receipts", "multimodal_exception_records", "multimodal_exception_versions",
      "multimodal_exception_receipts", "multimodal_claim_accounting_bases", "multimodal_claim_accounting_receipts",
      "multimodal_transport_event_drafts", "multimodal_transport_event_draft_versions",
      "multimodal_transport_event_draft_receipts", "multimodal_carrier_scope_versions",
      "multimodal_carrier_scope_current", "multimodal_carrier_scope_operations",
      "multimodal_invoice_split_receipts", "multimodal_invoice_split_links", "multimodal_direct_cost_bases",
      "multimodal_direct_cost_basis_receipts", "multimodal_carrier_webhook_support_materials",
      "multimodal_refund_followups", "multimodal_refund_followup_receipts",
      "multimodal_procurement_receivable_bases", "multimodal_procurement_receivable_receipts",
      "multimodal_refund_change_approvals", "multimodal_refund_change_approval_receipts",
      "multimodal_quote_negotiations", "multimodal_quote_negotiation_receipts",
      "multimodal_revenue_stage_approvals", "multimodal_revenue_stage_approval_receipts",
      "multimodal_plan_eta_observations", "multimodal_plan_eta_receipts", "multimodal_additional_charge_bases",
      "multimodal_additional_charge_receipts"
    )],
    "multimodal.postgres.v2.business": [tenantSql(
      "multimodal_portal_account_requests", "multimodal_customer_registrations",
      "multimodal_customer_link_requests", "multimodal_business_contacts", "multimodal_transfer_references",
      "multimodal_customer_verifications", "multimodal_staff_requests",
      "multimodal_enterprise_organization_records", "multimodal_container_usage",
      "multimodal_container_usage_versions", "multimodal_container_usage_receipts",
      "multimodal_delivered_unpacking", "multimodal_delivered_unpacking_receipts",
      "multimodal_charge_due_versions", "multimodal_cost_period_approvals", "multimodal_cost_period_receipts",
      "multimodal_supervision_request_terms", "multimodal_customer_evaluations",
      "multimodal_customer_evaluation_receipts", "multimodal_optimization_runs",
      "multimodal_optimization_versions", "multimodal_route_search_observations", "multimodal_route_plan_links",
      "multimodal_route_plan_versions", "multimodal_route_preferences", "multimodal_route_preference_versions",
      "multimodal_capacity_forecasts", "multimodal_capacity_forecast_versions", "multimodal_carrier_policies",
      "multimodal_carrier_policy_versions", "multimodal_carrier_policy_simulations",
      "multimodal_carrier_policy_usage", "multimodal_carrier_policy_usage_versions",
      "multimodal_carrier_policy_interventions", "multimodal_carrier_policy_intervention_versions",
      "multimodal_carrier_policy_results", "multimodal_carrier_policy_intervention_results",
      "multimodal_invoice_event_resolutions", "multimodal_optimization_receipts"
    )]
  },
  "example-records": {
    "items.initial": [tenantSql("core_example_records_locks", "core_example_records_items",
      "core_example_records_operations")],
    "items.v2-components": [tenantSql("core_example_records_bc_locks", "core_example_records_bc",
      "core_example_records_bc_history")]
  },
  "example-tickets": {
    "tickets.initial": [tenantSql("example_tickets_tenant_locks", "example_tickets", "example_ticket_operations")],
    "tickets.mcp-tenant": [
      tenantSql(
        "example_tickets_mcp_policies", "example_tickets_mcp_consents", "example_tickets_mcp_grants",
        "example_tickets_mcp_goals"
      ),
      inherited("example_tickets_mcp_read_bindings", "goal_id", "example_tickets_mcp_goals")
    ],
    "tickets.schema-003-category": [] // 只追加列，不转移原表归属
  },
  "mcp-server": {
    "mcp.0001-oauth": [
      // 令牌族、授权码和告知审查按原授权定位，不能由操作人的租户倒推目标租户。
      group("oauth-family", ["id"], ["mcp_oauth_families"]),
      group("oauth-authorization", ["authorizationId"], ["mcp_oauth_codes"]),
      inherited("mcp_oauth_access", "familyId", "mcp_oauth_families"),
      inherited("mcp_oauth_refresh", "familyId", "mcp_oauth_families"),
      inherited("mcp_oauth_grant_authorizations", "grantId", "mcp_oauth_grants"),
      shared("platform", ["clientId"], "公共客户端注册、操作和审查归平台，授权另核租户和空间",
        "mcp_oauth_public_clients", "mcp_oauth_public_client_operations", "mcp_oauth_public_client_reviews"),
      shared("platform", ["resource"], "平台级资源准入与告知规则", "mcp_oauth_platform_admissions", "mcp_oauth_consent_reviews"),
      shared("platform-or-container", ["targetKind", "resource", "tenantId?", "workspaceId?"],
        "政策操作按原目标区分平台或经营空间", "mcp_oauth_admission_operations", "mcp_oauth_consent_policy_operations"),
      group("notice", ["scopeKey"], ["mcp_oauth_notice_reviews", "mcp_oauth_notice_review_drafts"]),
      tenant("mcp_oauth_subject_bindings", "mcp_oauth_public_client_review_drafts"),
      workspace(
        "mcp_oauth_workspace_admissions", "mcp_oauth_grants", "mcp_oauth_browser_consents",
        "mcp_oauth_workspace_reviews", "mcp_oauth_subject_operations", "mcp_oauth_grant_operations",
        "mcp_oauth_grant_last_use"
      )
    ],
    "mcp.0002-read-budget": [
      group("grant-goal", ["goalId", "grantId"], ["mcp_read_goal_budgets"]),
      group("inherited", ["goalId", "grantId"], ["mcp_read_calls"], { table: "mcp_read_goal_budgets", keys: ["goalId", "grantId"] }),
      workspace("mcp_read_target_bindings")
    ],
    "mcp.0003-catalog-goal": [workspace("mcp_read_catalog_goals")],
    "mcp.0004-catalog-intent": [workspace("mcp_catalog_goal_intents")],
    "mcp.0005-catalog-adoption": [workspace("mcp_catalog_goal_adoptions"),
      inherited("mcp_catalog_goal_history", "adoptionId", "mcp_catalog_goal_adoptions")]
  }
};

// 按原拟安装的 Core 和各自的生成出口核名，不能以同一生成器在别的库通过代替。
const generated = {
  crm: {
    postgresCoreOutboxMigration: [tenant("crm_outbox")],
    postgresCoreLeaseWatermarkMigration: [tenant(
      "core_crm_9261ceef0b96_lease_auth", "core_crm_9261ceef0b96_lease_binding", "core_crm_9261ceef0b96_lease_ops"
    )],
    businessComponentsMigration: [tenantSql("core_crm_bc_locks", "core_crm_bc", "core_crm_bc_history")]
  },
  multimodal: {
    postgresCoreOutboxMigration: [tenant("multimodal_outbox")],
    postgresCoreLeaseWatermarkMigration: [tenant(
      "core_multimodal_9caff5d2d21a_lease_auth", "core_multimodal_9caff5d2d21a_lease_binding", "core_multimodal_9caff5d2d21a_lease_ops"
    )],
    businessComponentsMigration: [tenantSql("core_multimodal_bc_locks", "core_multimodal_bc", "core_multimodal_bc_history")]
  }
};
// 先固定每份材料的双向清单，再与对应组合的实际表比较。绝不以相同迁移号跨来源查找。
const responsibilities = {
  platform, "platform-bridge": platform, "ai-native-public": ai, "legacy-public": ai, "mcp-server": mcp,
  "rental-legacy-ai": bridge("ai-native"), "rental-ai-ext": bridge("rental"), "rental-core": rental,
  "crm-core": crm, "multimodal-core": multimodal, "example-tickets": tickets, "example-records": records,
  crm, multimodal
};

const tenantScopes = new Set(["tenant", "container", "tenant-binding", "member"]);
const sharedScopes = new Set(["platform", "core-shared", "platform-or-tenant", "platform-or-container"]);
const controlledScopes = new Set(["ai-scope", "oauth-family", "oauth-authorization", "grant-goal", "notice"]);
const tenantKey = name => name === "tenantId" || name === "tenant_id";
const sameKeys = (a, b) => a.length === b.length && a.every((key, i) => key === b[i]);
const tableRules = (source, migration) => (sources[source] ?? generated[source])?.[migration];

function reconcileTables(source, migration, tables) {
  const label = source + "/" + migration;
  const owner = responsibilities[source];
  const rules = tableRules(source, migration);
  if (!owner?.authority || !owner.relocation || !owner.destruction || !Array.isArray(rules))
    throw new Error("未经登记的数据来源：" + label);
  const registered = new Map();
  for (const { scope, keys, tables: names, parent, reason } of rules) {
    if (!keys.length || !names.length || (scope === "inherited") !== Boolean(parent)
      || (!parent && !tenantScopes.has(scope) && !sharedScopes.has(scope) && !controlledScopes.has(scope)))
      throw new Error("数据范围或归属依据不全：" + label);
    if (sharedScopes.has(scope) && !reason?.trim()) throw new Error("未说明共享依据：" + label + "." + names[0]);
    for (const name of names) {
      if (registered.has(name)) throw new Error("重复表归属：" + label + "." + name);
      registered.set(name, { ...owner, source, migration, scope, keys, parent, reason });
    }
  }
  const actual = new Set(tables.map(table => table.name));
  const missing = [...actual].filter(name => !registered.has(name));
  const stale = [...registered.keys()].filter(name => !actual.has(name));
  if (actual.size !== tables.length || missing.length || stale.length)
    throw new Error(label + " 表归属不符：未分类 [" + missing + "]，已移除 [" + stale + "]，重名 " + (tables.length - actual.size));
  for (const table of tables) {
    const { scope, keys, parent } = registered.get(table.name);
    for (const fk of table.foreignKeys) {
      if (!table.indexes.some(index => postgresBtreePrefix(index, fk.columns)))
        throw new Error("外键缺少同序 B-tree 前导键：" + label + "." + table.name + "." + fk.name);
    }
    const tenants = table.columns.filter(col => tenantKey(col.name));
    if (tenants.length > 1 || tenants.some(col => !keys.includes(col.name + (col.nullable ? "?" : "")))
      || (tenantScopes.has(scope) && (tenants.length !== 1 || tenants[0].nullable))
      || (parent && tenants.length)) throw new Error("租户归属缺失或冲突：" + label + "." + table.name);
    for (const key of keys) {
      const column = table.columns.find(col => col.name === key.replace(/\?$/, ""));
      if (!column || column.nullable !== key.endsWith("?"))
        throw new Error("归属键缺失或空值条件变化：" + label + "." + table.name + "." + key);
    }
    if (parent) {
      const refs = table.foreignKeys.filter(fk => sameKeys(fk.columns, keys));
      if (refs.length !== 1 || refs[0].targetTable !== parent.table || !sameKeys(refs[0].targetColumns, parent.keys))
        throw new Error("归属外键缺失、冲突或换父：" + label + "." + table.name + " → " + parent.table);
    }
  }
  // 内部引用只核本次建表来源；后置约束已在传入的最终结构内。跨来源引用沿原组合核验。
  if (source === "rental-core" && migration === "rental.20261219000000-pg-initial") {
    rentalRelations(new Map(tables.map(table => [table.name, table])), registered);
  }
  return registered;
}

// 父键的唯一性需看完整组合（含后置约束）。外键指向同名的表或列，不代表归属链一定收敛。
function checkInheritance(tables, registered) {
  const routes = new Map();
  for (const [name, rule] of registered) {
    if (!rule.parent) continue;
    const shape = tables.get(name);
    const primary = shape.indexes.find(ix => ix.primary)?.columns;
    if (!primary?.length) throw new Error("缺少核原行的主键：" + name);
    const path = new Set([name]);
    let current = rule;
    while (current.parent) {
      const { table, keys } = current.parent;
      const target = tables.get(table), next = registered.get(table);
      if (path.has(table) || !target || !next || current.authority !== next.authority)
        throw new Error("归属链循环、缺失或跨权威：" + name + " → " + table);
      if (keys.some(key => !target.columns.some(col => col.name === key && !col.nullable))
        || !target.indexes.some(ix => ix.unique && sameKeys(ix.columns, keys)))
        throw new Error("归属父键非唯一或可空：" + name + " → " + table);
      path.add(table);
      current = next;
    }
    const peers = shape.foreignKeys.filter(fk => !sameKeys(fk.columns, rule.keys));
    // 只绑定该来源、迁移和子表实际声明的那一条引用。原列改指或同列重复也不能沿用。
    const declared = tableRules(rule.source, rule.migration)?.find(entry => entry.tables.includes(name))?.referenceOnly;
    let referenceOnly;
    if (declared) {
      const target = registered.get(declared.targetTable);
      const matches = peers.filter(fk => sameKeys(fk.columns, declared.columns));
      if (!target || target.source !== rule.source || target.migration !== rule.migration
        || declared.columns.some(c => !shape.columns.some(col => col.name === c && !col.nullable))
        || matches.length !== 1 || matches[0].targetTable !== declared.targetTable
        || !sameKeys(matches[0].targetColumns, declared.targetColumns))
        throw new Error("非归属引用与原声明不符：" + rule.source + "." + name);
      referenceOnly = matches[0];
    }
    routes.set(name, { primary, peers, referenceOnly });
  }
  return inheritedRowCheck(tables, registered, routes);
}

// 供持有同一快照的核对方使用。lookup 按原表及具名键返回匹配行，不能先取第一行。
// 调用方给出权威归属投影和原快照；新行明确传 original: null。这里不读数据库，也不代替写锁或业务授权。
function inheritedRowCheck(tables, registered, routes) {
  function key(row, columns, table) {
    return columns.map(column => {
      const value = row?.[column];
      if (typeof value !== "string" || !value.trim()) throw new Error("缺少原键：" + table + "." + column);
      return value;
    });
  }
  function one(lookup, table, columns, values) {
    const rows = lookup(table, Object.fromEntries(columns.map((column, i) => [column, values[i]])));
    if (!Array.isArray(rows) || rows.length !== 1 || !sameKeys(key(rows[0], columns, table), values))
      throw new Error("父行缺失、重复或不符：" + table);
    return rows[0];
  }
  function terminal(name, row, rule) {
    const owner = { scope: rule.scope };
    for (const k of rule.keys) {
      const column = k.replace(/\?$/, "");
      owner[column] = k.endsWith("?") && row[column] === null ? null : key(row, [column], name)[0];
    }
    return owner;
  }
  function resolve(name, row, lookup, seen = new Set()) {
    if (seen.has(name)) throw new Error("关联循环：" + name);
    const rule = registered.get(name);
    if (!rule.parent) return { owner: terminal(name, row, rule), path: [] };
    if (Object.hasOwn(row, "tenantId") || Object.hasOwn(row, "tenant_id")) throw new Error("子表附带冲突租户：" + name);
    const { table, keys } = rule.parent, id = key(row, rule.keys, name);
    const next = new Set(seen).add(name);
    const result = resolve(table, one(lookup, table, keys, id), lookup, next);
    result.path.unshift(...id);
    const { peers, referenceOnly } = routes.get(name);
    for (const fk of peers) {
      if (fk.columns.every(c => row[c] === null && tables.get(name).columns.some(col => col.name === c && col.nullable))) continue;
      const ref = one(lookup, fk.targetTable, fk.targetColumns, key(row, fk.columns, name));
      if (fk === referenceOnly) continue; // 仍须查得唯一原行，不能用目标表名豁免其他关联。
      const related = resolve(fk.targetTable, ref, lookup, next);
      // 关联可比主归属更细（如资产另有门店），但必须完整包含主归属各键；不能反过来放宽主归属。
      if (!includesOwner(related.owner, result.owner)) throw new Error("关联行归属冲突：" + name + " → " + fk.targetTable);
      // 分配和明细都引用订单，即使属于同一空间，也必须指向同一笔订单。
      if (registered.get(fk.targetTable).parent?.table === table && !sameKeys(result.path, related.path))
        throw new Error("关联行指向不同父对象：" + name + " → " + fk.targetTable);
    }
    return result;
  }
  function includesOwner(actual, expected) {
    return Object.keys(expected).every(k => Object.hasOwn(actual, k) && actual[k] === expected[k]);
  }
  function sameOwner(actual, expected) {
    return Object.keys(actual).length === Object.keys(expected).length && includesOwner(actual, expected);
  }
  return function assertInheritedRow(name, { row, lookup, owner, original }) {
    const route = routes.get(name);
    if (!route || !owner || typeof lookup !== "function" || original === undefined)
      throw new Error("缺少继承核对依据：" + name);
    const identity = key(row, route.primary, name);
    const current = resolve(name, row, lookup);
    if (!sameOwner(current.owner, owner)) throw new Error("父行与原授权范围不符：" + name);
    if (original === null) return;
    if (!sameKeys(identity, key(original.row, route.primary, name)) || typeof original.lookup !== "function")
      throw new Error("原行身份不符：" + name);
    const before = resolve(name, original.row, original.lookup);
    if (!sameKeys(current.path, before.path) || !sameOwner(before.owner, owner))
      throw new Error("原行换父或归属变更：" + name);
  };
}

// 只有这些原件在同库组合中声明过跨模块关系。摘要独立于待验的发行清单；
// 同号的公共 AI、旧公共 AI 和混装迁移不能互借。域内增量不继承这些例外。
const initialAi = "ai-native.20261219000000-pg-initial";
const sharedRelations = new Map([
  ["platform", ["platform.foundation", "9fb8987c2ffaae6898b09ea70a3cb2a54b8413cfecfd781683327601e61c5c93"]],
  ["rental-core", ["rental.20261219000000-pg-initial", "ba367a7a49c15b151b0a771a06f51b88f7be0b61b6776370a207b84dee79283d"]],
  ["ai-native-public", [initialAi, "163ec517537ec038858f1d44f260380010728e097644f14fc9e0cf341572d29c"]],
  ["legacy-public", [initialAi, "8df8476420392a40743f679b1e48e6c092e8a62c2b96ab0999653d3658326322"]],
  ["rental-legacy-ai", [initialAi, "e68cd78bf7cc3e4fc7640dec1d9d0aa7f4d0ef352591ebff7bad9767eafc903f"]],
  ["rental-ai-ext", ["rental.20261219000000-pg-ai-extension", "866bf52381f386556a0c78cf097edd579b0d5212ca00721bca49b6957bb9e6ed"]]
]);

// 混装包里的公共 AI 表和 Rental 扩展共用迁移，物理归属仍是 L1 双边保留。
// 按原声明区分查回哪一侧的事实，不能按包名把原任务和行业草稿合并。
const extensionTables = new Set(rentalAi.flatMap(group => group.tables));
function referenceSide(rule, table) {
  if (rule.source === "rental-legacy-ai") {
    return extensionTables.has(table) ? "rental-ai-ext" : "ai-native";
  }
  return rule.source === "rental-ai-ext" ? rule.source : rule.authority;
}

// 外键列只能定位原对象。两侧核对还要保留原作用域、输入修订及已冻结的凭据，
// 不按列名猜新关系，也不把可空的历史摘要补成今天的值。
const eventEvidence = ["eventType", "resourceRevision", "sourceHash", "deduplicationKey", "status", "fence"];
const referenceEvidence = new Map([
  ["platform.auth_sessions", ["audience", "revokedAt", "expiresAt"]],
  ["platform.OperationLog", ["workspaceId", "rentalOrderId"]],
  ["rental.workspace_members", ["roleId", "isActive", "updatedAt"]],
  ["ai-native.ai_automation_inputs", ["inputRevision", "resourceRevision", "deduplicationKey", "inputHash", "authorityHash"]],
  ["rental-ai-ext.ai_business_failure_outbox", eventEvidence],
  ["rental-ai-ext.ai_inspection_evidence_bindings", ["ownerId", "orderId", "attachmentRevision", "bindingFingerprint",
    "uploadSessionId", "storageFingerprint", "contentHash"]],
  ["rental-ai-ext.ai_client_booking_drafts", ["revision", "inputHash", "bindingHash", "policyHash"]],
  ["rental-ai-ext.ai_task_quote_selections", ["revision", "originalInputHash", "selectionFingerprint", "inputHash"]],
  ["rental-ai-ext.ai_approved_order_snapshots", ["contentHash"]],
  ["rental-ai-ext.ai_approval_reprepares", ["operationKey", "commandHash", "originalPayloadHash", "replacementRunId",
    "replacementPayloadHash", "planHash", "proofHash"]]
]);

// 首项为查回依据，后续为父行需复核的字段；原外键、父主键和归属键按已装结构补齐。
// 更新时间仅供比对两次观察，不能代替原版本、签发授权或解除同库锁。
const referenceReads = new Map([
  ["platform.Tenant", ["platform-fact", "status", "updatedAt"]],
  ["platform.User", ["platform-fact", "isActive", "updatedAt"]],
  ["platform.Role", ["platform-fact", "isActive", "updatedAt"]],
  ["platform.OrganizationUnit", ["platform-fact", "status", "updatedAt"]],
  ["platform.FileAsset", ["file-version", "businessModule", "businessType", "businessId", "uploadedBy", "uploadScene", "status", "updatedAt"]],
  ["rental.business_workspaces", ["core-object", "status", "updatedAt"]],
  ["rental.rental_orders", ["core-object", "status", "updatedAt"]],
  ["rental.rental_fulfillment_locations", ["core-object", "status", "updatedAt"]],
  ["rental.rental_notification_logs", ["core-object", "status", "revision"]],
  ["rental.rental_payment_refunds", ["core-object", "status", "revision"]],
  ["rental.rental_inspection_records", ["core-object", "revision"]],
  ["rental.tenant_rental_profiles", ["core-object", "configurationRevision"]],
  ["rental.rental_core_state_snapshots", ["core-object", "configurationRevision"]],
  ["rental.rental_tenant_business_settings", ["core-object", "settingsRevision"]],
  ["rental-ai-ext.ai_business_failure_outbox", ["business-event", ...eventEvidence]],
  ["ai-native.ai_client_scene_materials", ["ai-original", "revision", "materialHash", "bindingHash"]],
  ["ai-native.ai_task_original_requests", ["ai-original", "revision", "contentHash", "authorizationBindingHash"]],
  ["ai-native.ai_runs", ["ai-original", "sequence", "revision", "status", "fencingToken"]],
  ["ai-native.ai_steps", ["ai-original", "runId", "revision", "status", "effect"]],
  ["ai-native.ai_proposal_actions", ["ai-original", "proposalRevision", "requestFingerprint"]],
  ["ai-native.ai_proposal_versions", ["ai-original", "revision", "payloadHash"]]
]);

function fields(shape, keys) {
  return keys.map(name => {
    const column = shape.columns.find(c => c.name === name);
    if (!column) throw new Error("双边引用缺少原核对字段：" + shape.name + "." + name);
    return { name, type: column.type, nullable: column.nullable };
  });
}

/** 盘点原关系的替代责任，不能凭此解除约束。保存原行与引用的完整条件，
 * 包括可空列；只按主键操作会覆盖已切换空间的会话或已换绑的记录。 */
function referenceObligations(tables, foreignKeys, originals) {
  const shapes = new Map(tables.map(t => [t.name, t]));
  const result = new Map();
  const projection = (shape, owner, columns, evidence, label) => {
    const primary = shape.indexes.find(i => i.primary)?.columns;
    if (!primary?.length || fields(shape, primary).some(c => c.nullable)) throw new Error("双边引用缺少原主键：" + label);
    const keys = [...new Set([...primary, ...owner.keys.map(k => k.replace(/\?$/, "")), ...columns, ...evidence])];
    return { primary, compare: fields(shape, keys) };
  };
  for (const fk of foreignKeys) {
    const { table, name, columns, targetTable, targetColumns, deleteRule, updateRule } = fk;
    const from = referenceSide(fk.child, table), to = referenceSide(fk.parent, targetTable);
    if (from === to) continue;
    const child = shapes.get(table), parent = shapes.get(targetTable);
    const label = table + "." + name;
    const evidence = referenceEvidence.get(from + "." + table) ?? [];
    const [read, ...parentEvidence] = referenceReads.get(to + "." + targetTable) ?? [];
    if (!read) throw new Error("双边引用缺少原事实来源：" + label);
    const lookup = fields(parent, targetColumns);
    if (lookup.some(c => c.nullable) || columns.length !== targetColumns.length
      || !parent.indexes.some(i => i.unique && sameKeys(i.columns, targetColumns)))
      throw new Error("无法按原键核对双边引用：" + label);
    const { primary, compare } = projection(child, fk.child, columns, evidence, label);
    const target = projection(parent, fk.parent, targetColumns, parentEvidence, label);
    const nullable = fields(child, columns).filter(c => c.nullable).map(c => c.name);
    // 限制操作须阻止新的并发引用直至核清。旧级联由两侧各守原账，禁止推导为跨库删除许可。
    if (!["RESTRICT", "CASCADE"].includes(updateRule)
      || !["RESTRICT", "CASCADE"].includes(deleteRule) && !(deleteRule === "SET NULL" && nullable.length === columns.length))
      throw new Error("缺少双边引用的原动作责任：" + label);
    result.set(label, {
      from, table, primary, columns, nullable, to, targetTable, targetColumns,
      deleteRule, updateRule, read, compare, lookup, targetPrimary: target.primary, targetCompare: target.compare
    });
  }
  checkReferenceHistory(shapes, originals, result);
  return result;
}

// 移除预检沿必填关系从历史行追到原根。双边外键仍在，不代表 Run 仍归原 Task，
// 也不能以另一条可达路径代替原关系。只追已核基线的必填边，允许后续补键。
function checkReferenceHistory(shapes, originals, references) {
  const pending = new Set();
  for (const { table, targetTable } of references.values()) {
    pending.add(table);
    pending.add(targetTable);
  }
  for (const name of pending) {
    const original = originals.get(name), current = shapes.get(name);
    if (!original) throw new Error("双边引用缺少原历史表：" + name);
    for (const key of original.foreignKeys) {
      const { columns, targetTable, targetColumns, deleteRule, updateRule } = key;
      const required = fields(original, columns);
      if (references.has(name + "." + key.name) || required.some(c => c.nullable)) continue;
      const parent = shapes.get(targetTable), before = originals.get(targetTable);
      if (!before || !parent || !current.foreignKeys.some(fk => fk.targetTable === targetTable && sameKeys(fk.columns, columns)
          && sameKeys(fk.targetColumns, targetColumns) && fk.deleteRule === deleteRule && fk.updateRule === updateRule)
        || !isDeepStrictEqual(fields(current, columns), required)
        || !isDeepStrictEqual(fields(parent, targetColumns), fields(before, targetColumns))
        || !parent.indexes.some(ix => ix.unique && sameKeys(ix.columns, targetColumns)))
        throw new Error("双边引用的原历史链缺失或变化：" + name + "." + key.name);
      pending.add(targetTable);
    }
  }
}

/** 对一个物理目标按原顺序盘点。新增外键的声明方不一定是子表的建表方；
 * 同名 AI 表只在各自组合中核对。返回原动作与两端责任，不执行 SQL。 */
function inventoryPostgresTarget(target, materials) {
  if (!materials.length) throw new Error("缺少目标迁移");
  const scripts = [], statements = [], migrations = new Map(), creators = new Map(), originals = new Map();
  let tables, relations = new Map();
  for (const { source, id, script } of materials) {
    const owner = responsibilities[source];
    const label = source + "/" + id;
    if (!owner?.authority || !Array.isArray(tableRules(source, id)) || !script?.trim() || migrations.has(label))
      throw new Error("目标迁移缺失、重复或未登记：" + label);
    if (target !== "platform" && (owner.relocation === "platform" || owner.relocation !== owner.authority || target !== "core:" + owner.authority))
      throw new Error("材料不属于该物理目标：" + target + "/" + label);
    const sha256 = createHash("sha256").update(script).digest("hex");
    const pin = sharedRelations.get(source);
    if (pin?.[0] === id && pin[1] !== sha256) throw new Error("同库关系原迁移摘要变化：" + label);
    const material = { source, id, sha256 };
    migrations.set(label, material);
    const parts = postgresMigrationStatements(script);
    statements.push(...parts);
    scripts.push(parts.filter(sql => !/^COMMENT ON COLUMN "[^"]+"\."[^"]+" IS '(?:''|[^'])*'$/u.test(sql))
      // 示例工单 003 使用 PG 小写裸标识符；仅在结构解释时补引号。
      .map(sql => sql.replace(/^ALTER TABLE (example_tickets) ADD COLUMN (category) /, 'ALTER TABLE "$1" ADD COLUMN "$2" '))
      .join(";\n") + ";");
    tables = postgresStructureFromMigrations(scripts);
    for (const table of tables) if (!creators.has(table.name)) {
      creators.set(table.name, material);
      if (pin?.[0] === id) originals.set(table.name, table);
    }
    // 同一增量内先加后删的引用不会出现在最终结构里。保留原文逐条核对；
    // 宿主解释器只接受带引号的外键目标，注释已经剥离，字符串不是关系名。
    if (pin?.[0] !== id) for (const sql of parts) {
      const ddl = sql.replace(/'(?:''|[^'])*'/g, "''");
      for (const [, name] of ddl.matchAll(/(?:^ALTER\s+TABLE|\bREFERENCES)\s+"((?:""|[^"])+)"/gi)) {
        if (creators.get(name.replaceAll('""', '"'))?.source !== source)
          throw new Error("未登记的跨模块改表或引用：" + label + "/" + name);
      }
    }
    const current = new Map();
    for (const table of tables) for (const key of table.foreignKeys) {
      const identity = JSON.stringify([table.name, key.name]);
      const old = relations.get(identity);
      if (old && isDeepStrictEqual(old.key, key)) {
        current.set(identity, old);
        continue;
      }
      const child = creators.get(table.name), parent = creators.get(key.targetTable);
      if (!parent) throw new Error("缺少同目标父表：" + label + "/" + key.targetTable);
      const shared = child.source !== source || parent.source !== source;
      if (shared && (target !== "platform" || [material, child, parent].some(m => sharedRelations.get(m.source)?.[0] !== m.id)
        || (source === "rental-ai-ext" && !migrations.has("ai-native-public/" + initialAi))))
        throw new Error("未经登记的跨模块外键：" + label + "/" + table.name + "." + key.name);
      current.set(identity, { table: table.name, key, declaredBy: material, shared });
    }
    for (const [identity, old] of relations) {
      if (old.shared && current.get(identity) !== old) throw new Error("原同库外键被移除或替换：" + label + "/" + identity);
    }
    relations = current;
  }
  // 建表材料决定主责，归属键和前导索引按后置迁移完成后的结构复验。
  const registered = new Map();
  for (const migration of migrations.values()) {
    const created = tables.filter(table => creators.get(table.name) === migration);
    for (const [name, rule] of reconcileTables(migration.source, migration.id, created)) registered.set(name, rule);
  }
  const foreignKeys = Array.from(relations.values(), ({ table, key, declaredBy, shared }) => ({
    target, declaredBy, shared, table, ...key, child: registered.get(table), parent: registered.get(key.targetTable)
  }));
  return { tables, registered, statements, foreignKeys, references: referenceObligations(tables, foreignKeys, originals) };
}

module.exports = { sources, generated, reconcileTables, checkInheritance, inventoryPostgresTarget };
