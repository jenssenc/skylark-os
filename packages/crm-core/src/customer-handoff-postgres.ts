import { crmPlatformData } from "./platform-data-port";
/** 原身份及交接对象同事务锁定。提议不改归属，接手重核双方资格与原版本后原子转交，不移交行业经办或外发批准。 */
import { empty, join, sqltag as sql } from "@prisma/client/runtime/library";
import type { CoreHostSqlClient } from "@rental-os/core-host/postgres";
import type { PlatformCoreBusinessAudit, PlatformCoreTransaction, PlatformCoreUsers, PlatformCoreAccess } from "@rental-os/platform-core-host";
import type { AutomationIdentityReader } from "@rental-os/platform-server/automation";
import { hasEffectivePermission } from "@rental-os/platform-server/permission-match";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CRM_CORE_ID, CrmError, CrmRevisionSchema } from "./contracts";
import type { CrmMatter } from "./customer-matter-contracts";
import { crmMatterResponsibility, lockCrmMatterResponsibilities, matterNextAt, matterPromiseAt, moveCrmMatters, writeCrmMatterVersion } from "./customer-matter-records";
import { CrmCustomerSchema } from "./customer-contracts";
import { CrmOpportunityRecordSchema, CrmOpportunityStakeholderSchema } from "./opportunity-contracts";
import { CrmContactSchema } from "./contact-contracts";
import { CrmContactPointSchema } from "./contact-point-contracts";
import { CrmCustomerTaskSchema, CrmCustomerTaskVersionSchema } from "./customer-task-contracts";
import { CrmOpportunityTaskSchema } from "./opportunity-task-contracts";
import { CrmCustomerAccessCandidateQuerySchema, CrmCustomerAccessCandidatesSchema } from "./customer-access-contracts";
import { lockCrmServiceMember } from "./collaboration-services";
import type { CrmCustomerAccess } from "./customer-ports";
import {
  CRM_HANDOFF_MAX_OPPORTUNITIES, CRM_HANDOFF_MAX_TASKS, CrmCustomerHandoffReceiptSchema, CrmCustomerHandoffScopeSchema,
  CrmHandoffRequestSchema, type CrmHandoffRequest, CrmHandoffOutreachSchema
} from "./customer-handoff-contracts";
import type { CrmCustomerHandoffExecution, CrmCustomerHandoffUnit, CrmHandoffState, CrmHandoffMember } from "./customer-handoff-service";

const json = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;
type ValueRow = { id: string; revision: bigint | number; value: unknown };
const increment = (revision: number) => {
  if (revision >= Number.MAX_SAFE_INTEGER) throw new CrmError("revision_conflict", "交接对象修订不能继续递增");
  return revision + 1;
};
export function createPostgresCrmCustomerHandoffExecution<Tx extends PlatformCoreTransaction>(input: {
  database: CoreHostSqlClient<Tx>; users: PlatformCoreUsers<Tx> & AutomationIdentityReader<Tx>;
  access: PlatformCoreAccess<Tx>; audit: PlatformCoreBusinessAudit<Tx>;
  authorize(tx: Tx, request: { principal: Parameters<CrmCustomerHandoffExecution["run"]>[0]; purpose: "business" | "original_receipt"; inventory?: "own" | "team"; receiving?: boolean }):
    Promise<CrmCustomerAccess & { revalidate(): Promise<void> }>;
}): CrmCustomerHandoffExecution {
  return { inventory: (principal, query, asOf) => input.database.$transaction(async tx => {
    const own = query.memberId === principal.subjectId;
    const lease = await input.authorize(tx, { principal, purpose: "business", inventory: own ? "own" : "team" });
    if (lease.tenantId !== principal.tenantId || lease.userId !== principal.subjectId || !own && !lease.handoffTenant)
      throw new CrmError("denied", "当前成员不能盘点该成员的客户交接");
    const member = await input.users.findUserById(query.memberId, tx);
    const accountState = member?.tenantId === lease.tenantId ? member.isActive ? "active" : "inactive" : "unavailable";
    if (query.filter === "pending" && own && (!member || accountState !== "active"
      || !["crm:customer:read", "crm:customer:update"].every(code => hasEffectivePermission(member.permissions, code))))
      throw new CrmError("denied", "当前成员不能接手客户责任");
    if (!lease.handoffRequestsAvailable) { await lease.revalidate(); return { asOf, accountState, available: false, rows: [] }; }
    const rows = await tx.$queryRaw<Array<{ id: string; revision: number | bigint; value: unknown; ownerId: string; handoffRequestId: string | null; handoffState: string | null;
      openCount: number; awaitingCount: number; attentionCount: number; nextAt: Date | null; promiseAt: Date | null }>>(sql`SELECT c.id,c.revision,c.value,c."owner_id" AS "ownerId",m.*,h.id AS "handoffRequestId",h.state AS "handoffState" FROM "crm_customers" c
      LEFT JOIN LATERAL (SELECT id,state,"recipient_id" FROM "crm_customer_handoff_requests"
        WHERE "tenant_id"=c."tenant_id" AND "customer_id"=c.id AND state IN ('pending','declined')
        ORDER BY value->>'at' DESC,id DESC LIMIT 1) h ON TRUE
      CROSS JOIN LATERAL (SELECT (COUNT(*) FILTER (WHERE state='open'))::int AS "openCount",
        (COUNT(*) FILTER (WHERE value#>>'{handoff,state}'='awaiting'))::int AS "awaitingCount",
        (COUNT(*) FILTER (WHERE value#>>'{handoff,state}'='needs_attention'))::int AS "attentionCount",
        MIN(${matterNextAt()}) AS "nextAt", MIN(${matterPromiseAt()}) AS "promiseAt"
        FROM "crm_customer_matters" WHERE "tenant_id"=c."tenant_id" AND "customer_id"=c.id AND "owner_id"=c."owner_id"
          AND (state='open' OR "promise_at" IS NOT NULL OR value#>'{marketingPause,released}' IS NULL AND value->'marketingPause' IS NOT NULL)) m
      WHERE c."tenant_id"=${lease.tenantId} AND c.archived=FALSE
        ${query.filter === "pending" ? sql`AND h.state='pending' AND h."recipient_id"=${query.memberId}` : sql`AND c."owner_id"=${query.memberId}`}
        ${query.after ? sql`AND c.id>${query.after}` : empty}
        ${query.filter === "attention" ? sql`AND (m."attentionCount">0 OR h.state='declined')` : empty}
      ORDER BY c.id LIMIT ${query.limit + 1}`);
    const selected = rows.slice(0, query.limit).map(row => {
      const customer = CrmCustomerSchema.parse(json(row.value));
      if (customer.id !== row.id || customer.tenantId !== lease.tenantId || customer.ownerId !== row.ownerId || query.filter !== "pending" && customer.ownerId !== query.memberId
        || customer.revision !== Number(row.revision) || customer.archived || customer.mergedIntoId)
        throw new CrmError("state_conflict", "客户盘点归属或修订有变化");
      return { customerId: row.id, name: customer.name, ownerId: customer.ownerId, revision: customer.revision, handoffRequestId: row.handoffRequestId ?? undefined,
        openCount: row.openCount, awaitingCount: row.awaitingCount + (row.handoffState === "pending" ? 1 : 0), attentionCount: row.attentionCount + (row.handoffState === "declined" ? 1 : 0),
        nextAt: row.nextAt?.toISOString() ?? null, promiseAt: row.promiseAt?.toISOString() ?? null };
    });
    await lease.revalidate();
    return { asOf, accountState, available: true, rows: selected, next: rows.length > query.limit ? selected.at(-1)?.customerId : undefined };
  }, { isolationLevel: "ReadCommitted" }), run: (principal, customerId, purpose, work, requestId) => input.database.$transaction(async tx => {
    let lease = await input.authorize(tx, { principal, purpose, receiving: Boolean(requestId) });
    if (lease.tenantId !== principal.tenantId || lease.userId !== principal.subjectId) throw new CrmError("denied", "交接主体不一致");
    const tenantId = lease.tenantId, actorId = lease.userId;
    let nominated: CrmHandoffRequest | undefined;
    if (purpose === "business" && !lease.handoffRequestsAvailable) throw new CrmError("state_conflict", "当前数据版本尚未准备客户责任接手");
    if (requestId) {
      const [allowed] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "crm_customer_handoff_requests"
        WHERE "tenant_id"=${tenantId} AND id=${requestId} AND "customer_id"=${customerId}
          AND ("recipient_id"=${actorId} OR "initiator_id"=${actorId})`;
      if (!allowed) throw new CrmError("not_found", "原接手记录不在当前本人范围");
      await tx.$queryRaw`SELECT id FROM "crm_customers" WHERE "tenant_id"=${tenantId} AND id=${customerId} FOR UPDATE`;
      const [row] = await tx.$queryRaw<Array<{ value: unknown; revision: number | bigint; state: string; recipientId: string; initiatorId: string }>>
        `SELECT value,revision,state,"recipient_id" AS "recipientId","initiator_id" AS "initiatorId" FROM "crm_customer_handoff_requests"
        WHERE "tenant_id"=${tenantId} AND id=${requestId} AND "customer_id"=${customerId}
          AND ("recipient_id"=${actorId} OR "initiator_id"=${actorId}) FOR UPDATE`;
      if (!row) throw new CrmError("not_found", "未核到本人的候选接手记录");
      nominated = CrmHandoffRequestSchema.parse(json(row.value));
      if (nominated.id !== requestId || nominated.customerId !== customerId || nominated.recipientId !== row.recipientId
        || nominated.initiatorId !== row.initiatorId || nominated.revision !== Number(row.revision) || nominated.state !== row.state)
        throw new CrmError("state_conflict", "接手记录索引与原版本不一致");
      if (nominated.initiatorId === actorId && nominated.recipientId !== actorId)
        lease = await input.authorize(tx, { principal, purpose });
    }
    let state: CrmHandoffState | undefined;
    let matters: CrmMatter[] = [];
    const members = new Map<string, { permissions: Set<string>; member: CrmHandoffMember }>();
    const member = async (id: string, permissions: readonly string[]) => {
      const user = await lockCrmServiceMember(tx, input.users, { tenantId, userId: id });
      if (!["own", "all"].includes(user.dataScope) || permissions.some(code => !hasEffectivePermission(user.permissions, code)))
        throw new CrmError("denied", "接收人缺少所接对象的当前读取或处理权限");
      await input.access.requireMember(tx, user, CRM_CORE_ID);
      const [assignment] = await crmPlatformData(tx).readCrmMemberAssignment3<Array<{ revision: bigint | number }>>([tenantId, CRM_CORE_ID, id]);
      if (!assignment) throw new CrmError("denied", "接收人已失去 CRM 分配");
      return { id, displayName: user.displayName, assignmentRevision: CrmRevisionSchema.parse(Number(assignment.revision)),
        fingerprint: requestFingerprint([user.id, user.isActive, user.mustChangePassword, user.dataScope, [...user.permissions].sort(), user.displayName]) };
    };
    const currentState = async (): Promise<CrmHandoffState> => {
      if (state) return state;
      const [row] = await tx.$queryRaw<Array<ValueRow & { ownerId: string }>>`
        SELECT id,revision,"owner_id" AS "ownerId",value FROM "crm_customers" WHERE "tenant_id"=${tenantId} AND id=${customerId} FOR UPDATE`;
      const receiving = nominated?.state === "pending" && nominated.recipientId === actorId && nominated.scope.customer.ownerId === row?.ownerId;
      if (!row || row.ownerId !== actorId && !lease.handoffTenant && !receiving) throw new CrmError("not_found", "客户不在当前可交接范围");
      const customer = CrmCustomerSchema.parse(json(row.value));
      if (customer.id !== customerId || customer.tenantId !== tenantId || customer.ownerId !== row.ownerId || customer.revision !== Number(row.revision))
        throw new CrmError("state_conflict", "客户交接观察不一致");
      if (customer.archived || customer.mergedIntoId) throw new CrmError("state_conflict", "归档或已并入客户不能交接");
      const rows = await tx.$queryRaw<Array<ValueRow & { ownerId: string; pipelineVersion: bigint | number }>>`
        SELECT id,revision,"owner_id" AS "ownerId","pipeline_version" AS "pipelineVersion",value FROM "crm_opportunities"
        WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} ORDER BY id LIMIT ${CRM_HANDOFF_MAX_OPPORTUNITIES + 1} FOR UPDATE`;
      if (rows.length > CRM_HANDOFF_MAX_OPPORTUNITIES) throw new CrmError("state_conflict", "当前客户商机超过单次交接范围，请由数据管理员处理");
      const opportunities = rows.map(row => {
        if (row.ownerId !== actorId && !lease.handoffTenant && !receiving) throw new CrmError("denied", "交接方案包含当前无管理权限的商机");
        const value = CrmOpportunityRecordSchema.parse(json(row.value));
        if (value.id !== row.id || value.customerId !== customerId || value.ownerId !== row.ownerId
          || value.revision !== Number(row.revision) || value.pipelineVersion !== Number(row.pipelineVersion))
          throw new CrmError("state_conflict", "商机交接观察不一致");
        return value;
      });
      const customerRows = await tx.$queryRaw<Array<ValueRow & { assigneeId: string; dueAt: Date }>>`
        SELECT id,revision,"assignee_id" AS "assigneeId","due_at" AS "dueAt",value FROM "crm_customer_tasks"
        WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND state='pending' ORDER BY id LIMIT ${CRM_HANDOFF_MAX_TASKS + 1} FOR UPDATE`;
      const customerTasks = customerRows.map(row => {
        const value = CrmCustomerTaskSchema.parse(json(row.value));
        if (value.id !== row.id || value.customerId !== customerId || value.revision !== Number(row.revision) || value.assigneeId !== row.assigneeId
          || value.dueAt !== row.dueAt.toISOString() || value.state !== "pending" || value.resolution)
          throw new CrmError("state_conflict", "客户待办交接观察不一致");
        return value;
      });
      const opportunityRows = await tx.$queryRaw<Array<ValueRow & { opportunityId: string }>>`
        SELECT t.id,t.revision,t."opportunity_id" AS "opportunityId",t.value FROM "crm_opportunity_tasks" t
        JOIN "crm_opportunities" o ON o."tenant_id"=t."tenant_id" AND o.id=t."opportunity_id"
        WHERE t."tenant_id"=${tenantId} AND o."customer_id"=${customerId} AND t.state='pending'
        ORDER BY t."opportunity_id",t.id LIMIT ${CRM_HANDOFF_MAX_TASKS + 1} FOR UPDATE`;
      const opportunityTasks = opportunityRows.map(row => {
        const value = CrmOpportunityTaskSchema.parse(json(row.value));
        if (value.id !== row.id || value.customerId !== customerId || value.opportunityId !== row.opportunityId
          || value.revision !== Number(row.revision) || value.state !== "pending" || value.resolution)
          throw new CrmError("state_conflict", "商机待办交接观察不一致");
        return value;
      });
      if (customerTasks.length + opportunityTasks.length > CRM_HANDOFF_MAX_TASKS)
        throw new CrmError("state_conflict", "未完待办超过单次交接范围，请先处理后重试");
      if (!lease.handoffTenant && !receiving && [...customerTasks, ...opportunityTasks].some(task => task.assigneeId !== actorId))
        throw new CrmError("denied", "交接方案包含当前无处理权限的待办");
      const scopeOpportunities = [];
      for (const opportunity of opportunities) {
        const entries = await tx.$queryRaw<Array<{ value: unknown }>>`SELECT value FROM "crm_opportunity_stakeholders"
          WHERE "tenant_id"=${tenantId} AND "opportunity_id"=${opportunity.id} ORDER BY "relation_key" LIMIT 51`;
        if (entries.length > 50) throw new CrmError("state_conflict", "商机参与人超出可交接范围");
        const stakeholders = entries.map(row => CrmOpportunityStakeholderSchema.parse(json(row.value)));
        const contactIds = [...new Set(stakeholders.flatMap(entry => entry.contactId ? [entry.contactId] : []))];
        const pointIds = [...new Set(stakeholders.flatMap(entry => entry.pointIds))];
        const contacts = contactIds.length ? await tx.$queryRaw<ValueRow[]>(sql`SELECT id,revision,value FROM "crm_contact_relations"
          WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND id IN (${join(contactIds)}) ORDER BY id FOR UPDATE`) : [];
        const points = pointIds.length ? await tx.$queryRaw<ValueRow[]>(sql`SELECT id,revision,value FROM "crm_contact_points"
          WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND id IN (${join(pointIds)}) ORDER BY id FOR UPDATE`) : [];
        const activeContacts = contacts.flatMap(row => {
          const value = CrmContactSchema.parse(json(row.value));
          if (value.id !== row.id || value.customerId !== customerId || value.revision !== Number(row.revision))
            throw new CrmError("state_conflict", "商机联系人交接观察不一致");
          return value.endedAt ? [] : [{ id: value.id, displayName: value.displayName, revision: value.revision }];
        });
        const activePoints = points.flatMap(row => {
          const value = CrmContactPointSchema.parse(json(row.value)), contactId = value.contactId ?? null;
          if (value.id !== row.id || value.customerId !== customerId || value.revision !== Number(row.revision))
            throw new CrmError("state_conflict", "商机联系点交接观察不一致");
          const selected = stakeholders.some(entry => entry.contactId === contactId && entry.pointIds.includes(value.id));
          const active = contactId === null ? customer.kind === "person" : activeContacts.some(contact => contact.id === contactId);
          return value.retiredAt || !active || !selected ? []
            : [{ id: value.id, contactId, kind: value.kind, value: value.value, revision: value.revision }];
        });
        scopeOpportunities.push({ id: opportunity.id, title: opportunity.title, ownerId: opportunity.ownerId,
          revision: opportunity.revision, status: opportunity.status, contacts: activeContacts, points: activePoints });
      }
      const [counts] = await tx.$queryRaw<Array<{ contacts: bigint | number; points: bigint | number; serviceTasks: bigint | number }>>`
        SELECT (SELECT COUNT(*)::int FROM "crm_contact_relations" WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId}) AS contacts,
          (SELECT COUNT(*)::int FROM "crm_contact_points" WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId}) AS points,
          (SELECT COUNT(*)::int FROM "crm_followup_tasks" WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND state='pending') AS "serviceTasks"`;
      if (!counts) throw new CrmError("state_conflict", "客户关联交接观察不完整");
      if (lease.mattersAvailable) matters = await lockCrmMatterResponsibilities(tx, tenantId,
        { objectType: "customer", objectId: customerId }, customer.ownerId);
      let outreach = CrmHandoffOutreachSchema.parse({ coverage: "unavailable", reviewCount: 0, sending: [], more: false });
      if (lease.outreachDeliveryAvailable && lease.outreachIntentsAvailable) {
        let allowed = false;
        try { await unit.member(actorId, ["crm:outreach:read"]); allowed = true; }
        catch (error) { if (!(error instanceof CrmError) || !["denied", "not_found"].includes(error.code)) throw error; }
        if (allowed) {
          const sending = await tx.$queryRaw<Array<{ intentId: string; operationId: string; state: string; at: Date }>> `SELECT "intent_id" AS "intentId","operation_id" AS "operationId",state,"fenced_at" AS at
            FROM "crm_outreach_deliveries" WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} ORDER BY "fenced_at","intent_id" LIMIT 51`;
          const [counts] = await tx.$queryRaw<Array<{ reviewCount: number }>> `SELECT COUNT(*)::int AS "reviewCount" FROM "crm_outreach_intents" i
            WHERE i."tenant_id"=${tenantId} AND i."customer_id"=${customerId} AND i.state IN ('pending_approval','approved')
              AND NOT EXISTS (SELECT 1 FROM "crm_outreach_deliveries" d WHERE d."tenant_id"=i."tenant_id" AND d."intent_id"=i.id)`;
          outreach = CrmHandoffOutreachSchema.parse({ coverage: "available", reviewCount: counts?.reviewCount ?? 0,
            sending: sending.slice(0, 50).map(row => ({ ...row, at: row.at.toISOString() })), more: sending.length > 50 });
        }
      }
      const [pendingRequest] = await tx.$queryRaw<Array<{ id: string; revision: number | bigint; recipientId: string }>>`SELECT id,revision,"recipient_id" AS "recipientId"
        FROM "crm_customer_handoff_requests" WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND state='pending' FOR UPDATE`;
      const scope = CrmCustomerHandoffScopeSchema.parse({ pendingRequest: pendingRequest && { ...pendingRequest, revision: Number(pendingRequest.revision) },
        customer: { id: customer.id, name: customer.name, ownerId: customer.ownerId, revision: customer.revision }, outreach,
        ...(matters.length ? { matters: matters.map(crmMatterResponsibility) } : {}),
        opportunities: scopeOpportunities,
        tasks: [...customerTasks.map(task => ({ kind: "customer", id: task.id, title: task.title, assigneeId: task.assigneeId, revision: task.revision, dueAt: task.dueAt })),
          ...opportunityTasks.map(task => ({ kind: "opportunity", id: task.id, opportunityId: task.opportunityId,
            title: task.title, assigneeId: task.assigneeId, revision: task.revision, dueAt: task.dueAt }))], serviceHandoffRequired: Number(counts.serviceTasks) > 0 });
      state = { customer, opportunities, customerTasks, opportunityTasks, scope, relationshipCount: Number(counts.contacts), pointCount: Number(counts.points) };
      return state;
    };
    const unit: CrmCustomerHandoffUnit = {
      async request() {
        if (!nominated) throw new CrmError("not_found", "原接手记录不可用");
        await member(actorId, ["crm:customer:read", nominated.recipientId === actorId ? "crm:customer:update" : "crm:customer:transfer"]);
        return nominated;
      },
      async sourceEligible(request) {
        try {
          const identity = await lockCrmServiceMember(tx, input.users, { tenantId, userId: request.initiatorId });
          await unit.member(request.initiatorId, ["crm:customer:read", "crm:customer:transfer", "crm:opportunity:read", "crm:opportunity:transfer",
            "crm:contact:read", "crm:contact-point:read", "crm:task:read", "crm:task:process"]);
          if (!["crm:customer:transfer", "crm:opportunity:transfer"].every(code => identity.permissions.includes(code))) return false;
          const tenantScope = request.scope.customer.ownerId !== identity.id || request.scope.opportunities.some(row => row.ownerId !== identity.id)
            || request.scope.tasks.some(row => row.assigneeId !== identity.id);
          return !tenantScope || identity.dataScope === "all" && identity.permissions.includes("crm:customer:read-tenant")
            && hasEffectivePermission(identity.permissions, "crm:opportunity:transfer-tenant");
        } catch (error) {
          if (error instanceof CrmError && ["denied", "not_found"].includes(error.code)) return false;
          throw error;
        }
      },
      async offer(request, receipt, fingerprint) {
        const previous = await tx.$queryRaw<Array<{ id: string; value: unknown }>> `SELECT id,value FROM "crm_customer_handoff_requests" WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND state='pending' ORDER BY id FOR UPDATE`;
        for (const row of previous) {
          const old = CrmHandoffRequestSchema.parse(json(row.value));
          if (old.id !== row.id || old.customerId !== customerId || request.scope.pendingRequest?.id !== old.id || request.scope.pendingRequest.revision !== old.revision)
            throw new CrmError("revision_conflict", "原待接手提议已变化，请重新预览后明确替换");
          if (old.revision >= Number.MAX_SAFE_INTEGER) throw new CrmError("revision_conflict", "原候选接手修订无法递增");
          const next = { ...old, state: "superseded", revision: old.revision + 1 };
          if (await tx.$executeRaw `UPDATE "crm_customer_handoff_requests" SET state='superseded',"pending_customer_id"=NULL,revision=${next.revision},value=CAST(${JSON.stringify(next)} AS JSONB)
            WHERE "tenant_id"=${tenantId} AND id=${old.id} AND revision=${old.revision} AND state='pending'` !== 1) throw new CrmError("revision_conflict", "原候选接手已变化");
        }
        if (await tx.$executeRaw `INSERT INTO "crm_customer_handoff_requests" ("tenant_id",id,"customer_id","pending_customer_id","initiator_id","recipient_id",revision,state,value)
          VALUES (${tenantId},${request.id},${customerId},${customerId},${actorId},${request.recipientId},1,'pending',CAST(${JSON.stringify(request)} AS JSONB))` !== 1) throw new CrmError("state_conflict", "候选接手未保存");
        if (await tx.$executeRaw `INSERT INTO "crm_customer_handoff_operations" ("tenant_id","operation_id","customer_id","actor_id",fingerprint,result,changes)
          VALUES (${tenantId},${receipt.operationId},${customerId},${actorId},${fingerprint},CAST(${JSON.stringify(receipt)} AS JSONB),'[]'::jsonb)` !== 1) throw new CrmError("state_conflict", "交接提议原收据未保存");
        await input.audit.recordCoreBusinessReceipt(tx, { tenantId, userId: actorId, coreId: CRM_CORE_ID, targetType: "crm-customer-handoff",
          targetId: customerId, operationId: receipt.operationId, revision: receipt.revision, fingerprint, state: receipt.action });
      },
      async finishRequest(request, command, receipt, fingerprint) {
        const next = CrmHandoffRequestSchema.parse({ ...request, revision: request.revision + 1,
          state: command.decision === "accept" ? "accepted" : "declined", decision: { by: actorId, at: receipt.at, reason: command.reason, nextAt: command.checkAt } });
        if (await tx.$executeRaw `UPDATE "crm_customer_handoff_requests" SET revision=${next.revision},state=${next.state},"pending_customer_id"=NULL,value=CAST(${JSON.stringify(next)} AS JSONB)
          WHERE "tenant_id"=${tenantId} AND id=${request.id} AND revision=${request.revision} AND state='pending'` !== 1) throw new CrmError("revision_conflict", "原候选接手已变化");
        if (command.decision === "decline") {
          if (await tx.$executeRaw `INSERT INTO "crm_customer_handoff_operations" ("tenant_id","operation_id","customer_id","actor_id",fingerprint,result,changes)
          VALUES (${tenantId},${receipt.operationId},${customerId},${actorId},${fingerprint},CAST(${JSON.stringify(receipt)} AS JSONB),'[]'::jsonb)` !== 1) throw new CrmError("state_conflict", "拒接原收据未保存");
          await input.audit.recordCoreBusinessReceipt(tx, { tenantId, userId: actorId, coreId: CRM_CORE_ID, targetType: "crm-customer-handoff",
            targetId: customerId, operationId: receipt.operationId, revision: receipt.revision, fingerprint, state: receipt.action });
        }
      },
      state: currentState,
      async member(id, permissions) {
        const previous = members.get(id), required = new Set([...(previous?.permissions ?? []), ...permissions]);
        const current = await member(id, [...required]);
        members.set(id, { permissions: required, member: current });
        return current;
      },
      async candidates(value) {
        await currentState();
        const query = CrmCustomerAccessCandidateQuerySchema.parse(value);
        const rows = await crmPlatformData(tx).readAvailableCrmMembers2<Array<{ id: string }>>([CRM_CORE_ID, tenantId, query.after ?? "", query.search ?? "", query.limit + 1]);
        const eligible = [];
        for (const row of rows.slice(0, query.limit)) {
          const user = await input.users.findUserById(row.id, tx);
          if (user?.id === row.id && user.tenantId === tenantId && user.isActive && !user.mustChangePassword && !user.isSaasAdmin
            && ["own", "all"].includes(user.dataScope) && ["crm:customer:read", "crm:customer:update"].every(code => hasEffectivePermission(user.permissions, code)))
            eligible.push({ memberId: user.id, displayName: user.displayName });
        }
        return CrmCustomerAccessCandidatesSchema.parse({ rows: eligible, next: rows.length > query.limit ? rows[query.limit - 1].id : undefined });
      },
      async preview(fingerprint) {
        await tx.$executeRaw`INSERT INTO "crm_customer_handoff_previews" ("tenant_id","customer_id","actor_id",fingerprint)
          VALUES (${tenantId},${customerId},${actorId},${fingerprint}) ON CONFLICT ("tenant_id", "customer_id", "actor_id") DO UPDATE SET fingerprint=${fingerprint}`;
      },
      async attention(state, command, receipt, fingerprint) {
        for (const previous of matters) {
          if (previous.revision >= Number.MAX_SAFE_INTEGER) throw new CrmError("revision_conflict", "原事项修订无法继续递增");
          await writeCrmMatterVersion(tx, tenantId, { actorId, action: "handoff_attention", at: receipt.at, reason: command.reason,
            matter: { ...previous, checkAt: command.checkAt, revision: previous.revision + 1, updatedAt: receipt.at,
              handoff: { state: "needs_attention", fromId: previous.ownerId, by: actorId, at: receipt.at,
                operationId: receipt.operationId, reason: command.reason, followupOwnerId: actorId } } }, previous);
        }
        const inserted = await tx.$executeRaw
          `INSERT INTO "crm_customer_handoff_operations" ("tenant_id","operation_id","customer_id","actor_id",fingerprint,result,changes)
          VALUES (${tenantId},${receipt.operationId},${customerId},${actorId},${fingerprint},CAST(${JSON.stringify(receipt)} AS JSONB),CAST(${JSON.stringify(command.matters)} AS JSONB))`;
        if (inserted !== 1) throw new CrmError("state_conflict", "交接追办原收据未保存");
        await input.audit.recordCoreBusinessReceipt(tx, { tenantId, userId: actorId, coreId: CRM_CORE_ID, targetType: "crm-customer-handoff",
          targetId: state.customer.id, operationId: receipt.operationId, revision: receipt.revision, fingerprint, state: receipt.action });
      },
      async consumePreview(fingerprint) {
        return await tx.$executeRaw`DELETE FROM "crm_customer_handoff_previews"
          WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND "actor_id"=${actorId} AND fingerprint=${fingerprint}` === 1;
      },
      async original(operationId) {
        const [row] = await tx.$queryRaw<Array<{ actorId: string; fingerprint: string; customerId: string; result: unknown }>>`
          SELECT "actor_id" AS "actorId",fingerprint,"customer_id" AS "customerId",result FROM "crm_customer_handoff_operations"
          WHERE "tenant_id"=${tenantId} AND "operation_id"=${operationId}`;
        if (!row) return;
        const receipt = CrmCustomerHandoffReceiptSchema.parse(json(row.result));
        if (receipt.operationId !== operationId || receipt.customerId !== row.customerId) throw new CrmError("state_conflict", "客户交接原收据不一致");
        return { actorId: row.actorId, fingerprint: row.fingerprint, receipt };
      },
      async commit(state, plan, acceptedMembers, receipt, fingerprint, nextCheckAt) {
        const changes: Array<{ kind: "customer" | "matter" | "opportunity" | "customer-task" | "opportunity-task"; id: string; revision: number;
          decision: string; previousOwnerId: string; ownerId: string; reason: string }> = [];
        const customer = CrmCustomerSchema.parse({ ...state.customer, ownerId: plan.customerOwnerId, revision: receipt.revision,
          updatedBy: actorId, updatedAt: receipt.at });
        const changed = await tx.$executeRaw`UPDATE "crm_customers" SET "owner_id"=${customer.ownerId},revision=${customer.revision},value=CAST(${JSON.stringify(customer)} AS JSONB)
          WHERE "tenant_id"=${tenantId} AND id=${customerId} AND "owner_id"=${state.customer.ownerId} AND revision=${state.customer.revision} AND archived=FALSE`;
        if (changed !== 1) throw new CrmError("revision_conflict", "客户在交接提交前已变化");
        changes.push({ kind: "customer", id: customerId, revision: customer.revision, decision: "transferred",
          previousOwnerId: state.customer.ownerId, ownerId: customer.ownerId, reason: plan.reason });
        if (customer.ownerId !== state.customer.ownerId && matters.length) {
          await moveCrmMatters(tx, tenantId, matters, { scope: { objectType: "customer", objectId: customerId },
            actorId, ownerId: customer.ownerId, at: receipt.at, action: "transferred", reason: plan.reason,
            handoffOperationId: receipt.handoffRequestId, nextCheckAt });
          for (const matter of matters) changes.push({ kind: "matter", id: matter.id, revision: matter.revision + 1, decision: "transferred",
            previousOwnerId: matter.ownerId, ownerId: customer.ownerId, reason: plan.reason });
        }
        for (const opportunity of state.opportunities) {
          const choice = plan.opportunities.find(row => row.opportunityId === opportunity.id)!;
          if (opportunity.ownerId !== choice.ownerId) {
            const next = CrmOpportunityRecordSchema.parse({ ...opportunity, ownerId: choice.ownerId, revision: increment(opportunity.revision), updatedAt: receipt.at });
            const changed = await tx.$executeRaw`UPDATE "crm_opportunities" SET "owner_id"=${next.ownerId},revision=${next.revision},value=CAST(${JSON.stringify(next)} AS JSONB),"migration_preview_fingerprint"=NULL
              WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND id=${opportunity.id} AND "owner_id"=${opportunity.ownerId} AND revision=${opportunity.revision}`;
            if (changed !== 1) throw new CrmError("revision_conflict", "商机在交接提交前已变化");
            changes.push({ kind: "opportunity", id: opportunity.id, revision: next.revision, decision: "transferred",
              previousOwnerId: opportunity.ownerId, ownerId: next.ownerId, reason: plan.reason });
          }
          if (choice.ownerId === customer.ownerId) {
            await tx.$executeRaw`DELETE FROM "crm_opportunity_customer_access" WHERE "tenant_id"=${tenantId} AND "opportunity_id"=${opportunity.id}`;
          } else {
            const projection = state.scope.opportunities.find(row => row.id === opportunity.id)!;
            const recipient = acceptedMembers.find(row => row.id === choice.ownerId)!;
            const value = JSON.stringify({ contacts: projection.contacts.map(({ id, revision }) => ({ id, revision })),
              points: projection.points.map(({ id, contactId, revision }) => ({ id, contactId, revision })), personal: customer.kind === "person" });
            await tx.$executeRaw`INSERT INTO "crm_opportunity_customer_access"
              ("tenant_id","opportunity_id","customer_id","customer_owner_id","opportunity_owner_id","assignment_revision","operation_id","granted_at",value)
              VALUES (${tenantId},${opportunity.id},${customerId},${customer.ownerId},${choice.ownerId},${recipient.assignmentRevision},${receipt.operationId},(CAST(${new Date(receipt.at)} AS TIMESTAMPTZ) AT TIME ZONE 'UTC'),CAST(${value} AS JSONB))
              ON CONFLICT ("tenant_id", "opportunity_id") DO UPDATE SET "customer_id"=${customerId},"customer_owner_id"=${customer.ownerId},"opportunity_owner_id"=${choice.ownerId},
                "assignment_revision"=${recipient.assignmentRevision},"operation_id"=${receipt.operationId},"granted_at"=(CAST(${new Date(receipt.at)} AS TIMESTAMPTZ) AT TIME ZONE 'UTC'),value=CAST(${value} AS JSONB)`;
          }
        }
        for (const task of state.customerTasks) {
          const choice = plan.tasks.find(row => row.kind === "customer" && row.taskId === task.id)!;
          if (choice.decision === "retain") continue;
          const transferred = choice.decision === "transfer";
          const next = CrmCustomerTaskSchema.parse({ ...task, assigneeId: transferred ? plan.customerOwnerId : task.assigneeId,
            revision: increment(task.revision), updatedAt: receipt.at, state: transferred ? "pending" : choice.decision,
            ...(transferred && task.scheduleRevision !== undefined ? { scheduleRevision: increment(task.revision) } : {}),
            resolution: transferred ? undefined : { by: actorId, at: receipt.at, note: choice.note } });
          const changed = await tx.$executeRaw`UPDATE "crm_customer_tasks" SET "assignee_id"=${next.assigneeId},state=${next.state},revision=${next.revision},value=CAST(${JSON.stringify(next)} AS JSONB)
            WHERE "tenant_id"=${tenantId} AND "customer_id"=${customerId} AND id=${task.id} AND "assignee_id"=${task.assigneeId} AND revision=${task.revision} AND state='pending'`;
          if (changed !== 1) throw new CrmError("revision_conflict", "客户待办在交接提交前已变化");
          const version = CrmCustomerTaskVersionSchema.parse({ task: next, action: transferred ? "transferred" : next.state,
            actorId, at: receipt.at, reason: transferred ? plan.reason : choice.note });
          await tx.$executeRaw`INSERT INTO "crm_customer_task_versions" ("tenant_id","task_id",revision,value)
            VALUES (${tenantId},${task.id},${next.revision},CAST(${JSON.stringify(version)} AS JSONB))`;
          changes.push({ kind: "customer-task", id: task.id, revision: next.revision, decision: choice.decision,
            previousOwnerId: task.assigneeId, ownerId: next.assigneeId, reason: transferred ? plan.reason : choice.note });
        }
        for (const task of state.opportunityTasks) {
          const choice = plan.tasks.find(row => row.kind === "opportunity" && row.taskId === task.id)!;
          if (choice.decision === "retain") continue;
          const transferred = choice.decision === "transfer", ownerId = plan.opportunities.find(row => row.opportunityId === task.opportunityId)!.ownerId;
          const next = CrmOpportunityTaskSchema.parse({ ...task, assigneeId: transferred ? ownerId : task.assigneeId,
            revision: increment(task.revision), updatedAt: receipt.at, state: transferred ? "pending" : choice.decision,
            ...(transferred && task.scheduleRevision !== undefined ? { scheduleRevision: increment(task.revision) } : {}),
            resolution: transferred ? undefined : { by: actorId, at: receipt.at, note: choice.note } });
          const changed = await tx.$executeRaw`UPDATE "crm_opportunity_tasks" SET state=${next.state},revision=${next.revision},value=CAST(${JSON.stringify(next)} AS JSONB)
            WHERE "tenant_id"=${tenantId} AND "opportunity_id"=${task.opportunityId} AND id=${task.id} AND revision=${task.revision} AND state='pending'`;
          if (changed !== 1) throw new CrmError("revision_conflict", "商机待办在交接提交前已变化");
          changes.push({ kind: "opportunity-task", id: task.id, revision: next.revision, decision: choice.decision,
            previousOwnerId: task.assigneeId, ownerId: next.assigneeId, reason: transferred ? plan.reason : choice.note });
        }
        const inserted = await tx.$executeRaw`INSERT INTO "crm_customer_handoff_operations" ("tenant_id","operation_id","customer_id","actor_id",fingerprint,result,changes)
          VALUES (${tenantId},${receipt.operationId},${customerId},${actorId},${fingerprint},CAST(${JSON.stringify(receipt)} AS JSONB),CAST(${JSON.stringify(changes)} AS JSONB))`;
        if (inserted !== 1) throw new CrmError("state_conflict", "客户交接原收据未保存");
        await input.audit.recordCoreBusinessReceipt(tx, { tenantId, userId: actorId, coreId: CRM_CORE_ID, targetType: "crm-customer-handoff",
          targetId: customerId, operationId: receipt.operationId, revision: receipt.revision, fingerprint, state: "handed_over" });
      }
    };
    const result = await work(unit);
    for (const [id, expected] of members) {
      const current = await member(id, [...expected.permissions]);
      if (JSON.stringify(current) !== JSON.stringify(expected.member)) throw new CrmError("denied", "交接期间接收资格已变化");
    }
    await lease.revalidate();
    return result;
  }, { isolationLevel: "ReadCommitted" }) };
}
