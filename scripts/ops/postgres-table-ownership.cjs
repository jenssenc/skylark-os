/** 已核 SQL 的逐表归属。以来源与迁移 ID 定位，不能按表名前缀、现有列或其他组合自动补登记。
 * 这里只说明权威和责任，不授予搬迁、销毁或业务访问权。未决、留存及删除限制仍查原账。
 * 迁移字节、顺序与实际表结构由 PG17 架构检查和分库安装入口提供，本模块不读取或执行 SQL。 */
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
const tenant = (...tables) => group("tenant", ["tenantId"], tables);
const tenantSql = (...tables) => group("tenant", ["tenant_id"], tables);
const workspace = (...tables) => group("container", ["tenantId", "workspaceId"], tables);
const aiScope = (...tables) => group("ai-scope", ["scopeId"], tables);
const inherited = (table, key, target, column = "id") =>
  group("inherited", [key], [table], { table: target, keys: [column] });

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
    "ai_gateway_accounting_receipts", "ai_task_execution_budgets", "ai_task_execution_charges",
    "ai_task_run_preparations", "ai_task_run_overheads", "ai_task_run_plans", "ai_task_plan_policies",
    "ai_task_action_inputs", "ai_task_action_policies", "ai_task_result_artifacts",
    "ai_task_execution_phase_starts", "ai_task_execution_phase_receipts", "ai_task_input_requests",
    "ai_task_input_receipts", "ai_budget_policies", "ai_budget_reservations", "ai_budget_ledger_entries",
    "ai_conversations", "ai_conversation_turns", "ai_conversation_operations", "ai_task_original_requests",
    "ai_tasks", "ai_runs", "ai_steps", "ai_proposals", "ai_proposal_versions", "ai_proposal_actions",
    "ai_approvals", "ai_approval_consumptions", "ai_task_events", "ai_gateway_price_records",
    "ai_gateway_input_bound_records"
  ),
  group("ai-scope", ["kind", "scopeKey", "tenantId?", "workspaceId?"], ["ai_scopes", "ai_legacy_b02_scopes"]),
  group("ai-scope", ["scopeKind", "tenantId?", "workspaceId?", "actorId", "callId"], ["ai_invocation_admissions"]),
  inherited("ai_platform_model_connections", "profileId", "ai_provider_profiles"),
  inherited("ai_budget_allocations", "reservationId", "ai_budget_reservations"),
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
      group("platform", ["id"], ["Tenant", "subscription_standard_prices", "commerce_plan_versions", "commerce_operator_configs",
        "official_calendar_sources", "platform_demo_requests", "Permission"]),
      group("platform", ["code"], ["subscription_feature_catalog"]),
      group("platform", ["loginKeyHash"], ["auth_login_failures"]),
      group("platform", ["scopeKey", "bucketStart"], ["platform_api_rate_buckets"]),
      group("platform", ["configId", "eventId"], ["commerce_webhook_receipts"]),
      inherited("official_calendar_source_versions", "sourceId", "official_calendar_sources"),
      inherited("user_appearance_preferences", "userId", "User"),
      inherited("auth_sessions", "userId", "User"),
      inherited("UserRole", "userId", "User"),
      inherited("RolePermission", "roleId", "Role"),
      // 订阅平台事件及开户前记录允许没有租户，必须核原事件或原开户操作。
      group("platform-or-tenant", ["id", "tenantId?"], ["subscription_events"]),
      group("platform-or-tenant", ["operationKey", "tenantId?"], ["commerce_onboardings"]),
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
      group("platform", ["nodeId", "requestId"], ["platform_bridge_nonces"])]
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
      group("core-shared", ["scopeKey", "bucketStart"], ["client_api_rate_buckets"]),
      group("core-shared", ["code"], ["rental_category_definitions"]),
      group("core-shared", ["categoryCode"], ["rental_category_versions", "rental_category_governance_audits"]),
      group("core-shared", ["versionId"], ["rental_category_version_policies"]),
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
      group("platform", ["clientId"], ["mcp_oauth_public_clients", "mcp_oauth_public_client_operations", "mcp_oauth_public_client_reviews"]),
      group("platform", ["resource"], ["mcp_oauth_platform_admissions", "mcp_oauth_consent_reviews"]),
      group("platform-or-container", ["targetKind", "resource", "tenantId?", "workspaceId?"],
        ["mcp_oauth_admission_operations", "mcp_oauth_consent_policy_operations"]),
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

function reconcileTables(source, migration, tables) {
  const label = source + "/" + migration;
  const owner = responsibilities[source];
  const rules = (sources[source] ?? generated[source])?.[migration];
  if (!owner?.authority || !owner.relocation || !owner.destruction || !Array.isArray(rules))
    throw new Error("未经登记的数据来源：" + label);
  const registered = new Map();
  for (const { scope, keys, tables: names, parent } of rules) {
    if (!scope || !keys.length || !names.length || (scope === "inherited") !== Boolean(parent))
      throw new Error("数据范围或归属依据不全：" + label);
    for (const name of names) {
      if (registered.has(name)) throw new Error("重复表归属：" + label + "." + name);
      registered.set(name, { ...owner, scope, keys, parent });
    }
  }
  const actual = new Set(tables.map(table => table.name));
  const missing = [...actual].filter(name => !registered.has(name));
  const stale = [...registered.keys()].filter(name => !actual.has(name));
  if (actual.size !== tables.length || missing.length || stale.length)
    throw new Error(label + " 表归属不符：未分类 [" + missing + "]，已移除 [" + stale + "]，重名 " + (tables.length - actual.size));
  for (const table of tables) {
    const { keys, parent } = registered.get(table.name);
    for (const key of keys) {
      const column = table.columns.find(col => col.name === key.replace(/\?$/, ""));
      if (!column || column.nullable !== key.endsWith("?"))
        throw new Error("归属键缺失或空值条件变化：" + label + "." + table.name + "." + key);
    }
    if (parent && !table.foreignKeys.some(fk => fk.targetTable === parent.table && fk.columns.length === keys.length
      && keys.every((key, i) => fk.columns[i] === key && fk.targetColumns[i] === parent.keys[i])))
      throw new Error("归属外键不符：" + label + "." + table.name + " → " + parent.table);
  }
  return registered;
}

module.exports = { sources, generated, reconcileTables };
