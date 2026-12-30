/** 主关联行锁贯穿原版本核对、事项写入和审计。仅原收据可定位已并入客户，仍须重核当前本人权限。 */
import { empty, join, sqltag as sql } from "@prisma/client/runtime/library";
import type { CoreHostSqlClient } from "@rental-os/core-host/postgres";
import type { PlatformCoreBusinessAudit, PlatformCoreTransaction } from "@rental-os/platform-core-host";
import { CRM_CORE_ID, CrmError } from "./contracts";
import { CrmMatterReceiptSchema, CrmMatterSummarySchema, CrmMatterVersionSchema, CrmMatterMessageProofSchema,
  crmMatterCommitmentPending, type CrmMatterReply, type CrmMatterMessageProof } from "./customer-matter-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmMatterBusinessRecordSchema } from "./customer-matter-business-contracts";
import { crmMatterBusinessContext, type CrmMatterBusinessReader } from "./customer-matter-business";
import { type CrmMatterExecution, type CrmMatterRequest, type CrmMatterUnit, type CrmMatterRequestReader } from "./customer-matter-service";
import { PostgresCrmCustomerRepository } from "./customer-postgres";
import { resolveCrmCustomerId } from "./customer-merge-location";
import { readCrmCustomerTaskContext } from "./customer-task-postgres";
import { readCrmManualActivityContext } from "./manual-activity-postgres";
import { PostgresCrmLeadTasks } from "./lead-task-postgres";
import { PostgresCrmOpportunityTasks } from "./opportunity-task-postgres";
import { lockCrmOpportunityParent } from "./opportunity-postgres";
import type { CrmLeadTaskDestination } from "./lead-task-contracts";
import { lockCrmLeadParent } from "./lead-postgres";
import { CrmLeadConversionResultSchema } from "./lead-conversion-contracts";
import { activeMarketingPause, columns, decode, matterPromiseAt, matterNextAt, outstandingMatter, parent, utc, writeCrmMatterVersion, type Row } from "./customer-matter-records";

const json = (input: unknown) => typeof input === "string" ? JSON.parse(input) : input;

export function createPostgresCrmMatterExecution<Tx extends PlatformCoreTransaction>(input: {
  database: CoreHostSqlClient<Tx>; audit: PlatformCoreBusinessAudit<Tx>;
  observeRequest?: CrmMatterRequestReader<Tx>;
  observeMessage?(tx: Tx, request: Pick<CrmMatterRequest, "principal" | "scope"> & { reply: CrmMatterReply }): Promise<CrmMatterMessageProof | undefined>;
  business?: CrmMatterBusinessReader<Tx>;
  authorizeTasks(tx: Tx, request: Omit<CrmMatterRequest, "scope"> & { scope: { objectType: "customer" | "lead" | "opportunity"; objectId: string } }):
    Promise<{ tenantId: string; userId: string; mattersAvailable?: boolean; opportunityProjections?: boolean; opportunityFields?: unknown; revalidate(): Promise<void> }>;
  authorizeActivity?(tx: Tx, request: CrmMatterRequest): Promise<{ tenantId: string; userId: string; mattersAvailable?: boolean; revalidate(): Promise<void> }>;
  authorize(tx: Tx, request: CrmMatterRequest | { principal: CrmMatterRequest["principal"]; action: "read"; purpose: "business";
    scope: Pick<CrmMatterRequest["scope"], "objectType"> }): Promise<{ tenantId: string; userId: string; mattersAvailable?: boolean; businessLinksAvailable?: boolean; continuationsAvailable?: boolean; commitmentEvidenceAvailable?: boolean; taskClosureAvailable?: boolean; waitingDispositionsAvailable?: boolean; replyConfirmationsAvailable?: boolean; revalidate(): Promise<void> }>;
}): CrmMatterExecution {
  return { run: (request, work) => input.database.$transaction(async tx => {
    const lease = await input.authorize(tx, request), { tenantId, userId } = lease;
    if (!lease.mattersAvailable || tenantId !== request.principal.tenantId || userId !== request.principal.subjectId)
      throw new CrmError("denied", "当前成员或绑定版本不能办理客户事项");
    const mutation = request.action === "update", { objectType, objectId } = request.scope;
    const current = objectType === "customer" && request.purpose === "original_receipt" ? await resolveCrmCustomerId(tx, tenantId, objectId) : objectId;
    if (!current) throw new CrmError("not_found", "无法定位当前主关联");
    const scope = { objectType, objectId: current };
    const customers = new PostgresCrmCustomerRepository(tx, tenantId, async () => { throw Error("Matter cannot update customer"); });
    const record = objectType === "lead" ? await lockCrmLeadParent(tx, tenantId, userId, current, mutation)
      : await customers.customer(current, userId);
    let targetLease: { revalidate(): Promise<void> } | undefined;
    const taskLeases: Array<{ revalidate(): Promise<void> }> = [];
    const activityLeases: Array<{ revalidate(): Promise<void> }> = [];
    if (!record || record.tenantId !== tenantId || record.id !== current || record.ownerId !== userId || mutation && record.archived)
      throw new CrmError("not_found", "当前主关联不可用或不允许更新");
    const where = sql`"tenant_id"=${tenantId} AND ${parent(scope)}`;
    const checked = (row: Row) => {
      const value = decode(row, scope);
      if (value.ownerId !== userId) throw new CrmError("state_conflict", "尚有未确认的事项责任，请核对原交接");
      return value;
    };
    const messages = new Map<string, { reply: CrmMatterReply; proof: CrmMatterMessageProof }>();
    const receivingTask = async (destination: CrmLeadTaskDestination) => {
      const objectId = destination.objectType === "customer" ? await resolveCrmCustomerId(tx, tenantId, destination.objectId) : destination.objectId;
      if (!objectId) throw new CrmError("not_found", "原接收待办主关联不可核");
      const scope = { objectType: destination.objectType, objectId };
      const access = await input.authorizeTasks(tx, { ...request, action: "read", purpose: "business", scope });
      if (!access.mattersAvailable || access.tenantId !== tenantId || access.userId !== userId
        || scope.objectType === "opportunity" && !access.opportunityFields) throw new CrmError("denied", "当前不能核对原接收待办");
      taskLeases.push(access);
      const owner = scope.objectType === "opportunity"
        ? await lockCrmOpportunityParent(tx, tenantId, userId, objectId, false, access.opportunityProjections === true)
        : await customers.customer(objectId, userId);
      if (!owner || owner.archived) throw new CrmError("not_found", "原接收待办责任待核");
      const task = scope.objectType === "opportunity" ? await new PostgresCrmOpportunityTasks(tx, tenantId, owner.id, userId).read(objectId, destination.taskId)
        : await readCrmCustomerTaskContext(tx, tenantId, objectId, userId, destination.taskId);
      if (!task || task.state === "pending" && task.assigneeId !== userId) throw new CrmError("not_found", "原待办尚未核到有效接收责任");
      return { source: { scope, id: task.id, revision: task.revision }, state: task.state, assigneeId: task.assigneeId,
        title: task.title, dueAt: new Date(task.dueAt).toISOString() };
    };
    const unit: CrmMatterUnit = {
      parentRevision: record.revision, archived: record.archived,
      taskClosureAvailable: lease.taskClosureAvailable,
      waitingDispositionsAvailable: lease.waitingDispositionsAvailable,
      replyConfirmationsAvailable: lease.replyConfirmationsAvailable,
      commitmentEvidenceAvailable: lease.commitmentEvidenceAvailable,
      async messageEvidence(reply) {
        const value = await input.observeMessage?.(tx, { principal: request.principal, scope, reply });
        const proof = value && CrmMatterMessageProofSchema.parse(value);
        if (proof) messages.set(reply.id, { reply, proof });
        return proof;
      },
      businessLinksAvailable: lease.businessLinksAvailable,
      continuationsAvailable: lease.continuationsAvailable,
      businessOptions: row => input.business?.options(tx, crmMatterBusinessContext(request.principal, row, record.revision))
        ?? Promise.resolve({ status: "unavailable" as const }),
      observeBusiness: (row, source) => input.business?.observe(tx, { ...crmMatterBusinessContext(request.principal, row, record.revision), source })
        ?? Promise.resolve({ status: "unavailable" as const }),
      async businessLink(matterId, linkId) {
        if (!lease.businessLinksAvailable) return;
        const [stored] = await tx.$queryRaw<Array<{ revision: bigint | number; value: unknown }>>`SELECT "matter_revision" AS revision,value
          FROM "crm_matter_business_links" WHERE "tenant_id"=${tenantId} AND "matter_id"=${matterId} AND "link_id"=${linkId}`;
        if (!stored) return;
        const value = CrmMatterBusinessRecordSchema.parse(json(stored.value));
        if (value.matterId !== matterId || value.linkId !== linkId || value.matterRevision !== Number(stored.revision))
          throw new CrmError("state_conflict", "项目关联原件与本事项修订不符");
        return value;
      },
      async saveBusinessLink(record) {
        if (!lease.businessLinksAvailable) throw new CrmError("state_conflict", "关联数据版本尚未准备");
        const value = CrmMatterBusinessRecordSchema.parse(record);
        if (await tx.$executeRaw`INSERT INTO "crm_matter_business_links" ("tenant_id","matter_id","link_id","matter_revision",value)
          VALUES (${tenantId},${value.matterId},${value.linkId},${value.matterRevision},CAST(${JSON.stringify(value)} AS JSONB))` !== 1)
          throw new CrmError("state_conflict", "项目关联原件未保存");
      },
      async read(id) {
        // 已结束且未交接的历史不随负责人变更自动授权。
        const [row] = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE ${where} AND id=${id} AND "owner_id"=${userId} FOR UPDATE`);
        return row && checked(row);
      },
      async list({ state, after, limit }) {
        const cursor = !after ? empty : after.nextAt === null ? sql`AND id>${after.id}`
          : sql`AND (${matterNextAt()},id)>(${utc(after.nextAt)},${after.id})`;
        const rows = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE ${where}
          AND "owner_id"=${userId} AND state=${state} ${cursor} ORDER BY ${matterNextAt()},id LIMIT ${limit + 1}`);
        return rows.map(checked);
      },
      async summary(asOf) {
        // next_at 取检查、有效承诺及各项未结追办的最近时点。内部到期检查仍只比较 checkAt。
        const [stats] = await tx.$queryRaw<Array<{ openCount: number; checksDue: number; promiseCount: number;
          overduePromises: number; marketingPauseCount: number; nextAt: Date | null; other: number }>>(sql`SELECT
          (COUNT(*) FILTER (WHERE state='open'))::int AS "openCount",
          (COUNT(*) FILTER (WHERE ${activeMarketingPause}))::int AS "marketingPauseCount",
          (COUNT(*) FILTER (WHERE "owner_id"<>${userId}))::int AS other, MIN(${matterNextAt()}) AS "nextAt",
          (COUNT(*) FILTER (WHERE state='open' AND (value->>'checkAt') COLLATE "C"<=${asOf}))::int AS "checksDue", COUNT(${matterPromiseAt()})::int AS "promiseCount",
          (COUNT(*) FILTER (WHERE ${matterPromiseAt()}<${utc(asOf)}))::int AS "overduePromises"
          FROM "crm_customer_matters" WHERE ${where} AND ${outstandingMatter}`);
        if (!stats || stats.other !== 0) throw new CrmError("state_conflict", "请先核对事项交接范围");
        let nextPromise;
        if (stats.promiseCount) {
          const [row] = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE ${where}
            AND state='open' AND ${matterPromiseAt()} IS NOT NULL ORDER BY ${matterPromiseAt()},id LIMIT 1`);
          const first = row && checked(row), promise = first?.commitment;
          if (!promise || !crmMatterCommitmentPending(promise)) throw new CrmError("state_conflict", "未找到当前承诺原件");
          nextPromise = { id: first.id, revision: first.revision, ownerId: first.ownerId, reply: promise.reply, kind: promise.kind, dueAt: promise.dueAt, timeZone: promise.timeZone };
        }
        return CrmMatterSummarySchema.parse({ asOf, openCount: stats.openCount, checksDue: stats.checksDue, promiseCount: stats.promiseCount,
          overduePromises: stats.overduePromises, marketingPauseCount: stats.marketingPauseCount,
          nextAt: stats.nextAt?.toISOString() ?? null, nextPromise });
      },
      async history(id, before, limit) {
        const rows = await tx.$queryRaw<Array<{ revision: bigint | number; value: unknown }>>(sql`SELECT revision,value FROM "crm_customer_matter_versions"
          WHERE "tenant_id"=${tenantId} AND "matter_id"=${id} ${before === undefined ? empty : sql`AND revision<${before}`} ORDER BY revision DESC LIMIT ${limit}`);
        return rows.map(row => {
          const version = CrmMatterVersionSchema.parse(json(row.value));
          if (version.matter.id !== id || version.matter.revision !== Number(row.revision)) throw new CrmError("state_conflict", "事项历史与原修订不符");
          return version;
        });
      },
      async checkActivity(reference, occurredAt, channel) {
        if (reference.scope.objectType !== objectType || reference.scope.objectId !== current)
          throw new CrmError("state_conflict", "只能引用本次客户或线索的销售活动");
        const access = await input.authorizeActivity?.(tx, request);
        if (!access?.mattersAvailable || access.tenantId !== tenantId || access.userId !== userId)
          throw new CrmError("denied", "当前不能引用销售活动");
        activityLeases.push(access);
        const activity = await readCrmManualActivityContext(tx, tenantId, scope, reference.id);
        if (!activity || activity.revoked || activity.revision !== reference.revision || activity.occurredAt !== occurredAt
          || channel !== undefined && activity.kind !== channel)
          throw new CrmError("revision_conflict", "原活动已变化或与本次沟通不符，请核对原记录");
      },
      async checkTasks(references, mode = "link") {
        if (mode === "link" && (!mutation || references.some(ref => ref.scope.objectType !== objectType || ref.scope.objectId !== current)))
          throw new CrmError("state_conflict", "只能引用本次客户或线索的待办");
        const result = [];
        // 按原定位读取并保留各自授权到事务结束。核对模式允许原待办已完成，不能据此代办或结案。
        for (const reference of [...references].sort((a, b) => a.id.localeCompare(b.id))) {
          const sourceId = reference.scope.objectType === "customer" ? await resolveCrmCustomerId(tx, tenantId, reference.scope.objectId) : reference.scope.objectId;
          if (!sourceId) throw new CrmError("not_found", "无法定位关联待办，请保留原追办");
          const source = { ...reference.scope, objectId: sourceId };
          const access = await input.authorizeTasks(tx, { ...request, action: "read", purpose: "business", scope: source });
          if (!access.mattersAvailable || access.tenantId !== tenantId || access.userId !== userId)
            throw new CrmError("denied", "当前待办读取资格已变化");
          taskLeases.push(access);
          const owner = source.objectType === "lead" ? await lockCrmLeadParent(tx, tenantId, userId, sourceId, false)
            : await customers.customer(sourceId, userId);
          if (!owner || owner.ownerId !== userId || owner.archived) throw new CrmError("not_found", "关联待办主关联当前不可读");
          const task = await ("conversionId" in owner ? new PostgresCrmLeadTasks(tx, tenantId, sourceId, userId, async () => owner,
            async () => { throw new CrmError("denied", "核对待办不能改变待办"); }).read(reference.id)
            : readCrmCustomerTaskContext(tx, tenantId, sourceId, userId, reference.id));
          if (!task || mode === "link" && (task.assigneeId !== userId || task.state !== "pending" || task.revision !== reference.revision))
            throw new CrmError("revision_conflict", "关联待办 " + reference.id + " 的归属、状态或修订已变化，请重新核对");
          const destination = "conversion" in task ? task.conversion?.destination : undefined;
          let receiving: Awaited<ReturnType<typeof receivingTask>> | undefined;
          if (mode === "review" && task.state === "transferred" && destination) {
            try { receiving = await receivingTask(destination); }
            catch (error) {
              if (!(error instanceof CrmError) || !["denied", "not_found", "state_conflict", "revision_conflict"].includes(error.code)) throw error;
            }
          }
          result.push({ status: "observed" as const, source: { scope: source, id: task.id, revision: task.revision },
            title: task.title, state: task.state, assigneeId: task.assigneeId, dueAt: task.dueAt,
            destination, receiving });
        }
        return result;
      },
      observeRequest: item => input.observeRequest?.(tx, { principal: request.principal, scope, source: item.source })
        ?? Promise.resolve({ status: "unavailable" as const }),
      async write(version) { await writeCrmMatterVersion(tx, tenantId, version); },
      async locate(receipt) {
        if (request.purpose !== "original_receipt" || receipt.scope.objectType !== objectType) return;
        if (receipt.scope.objectId !== objectId && (objectType !== "customer" || objectId !== current
          || await resolveCrmCustomerId(tx, tenantId, receipt.scope.objectId) !== current)) return;
        const ids = receipt.results.map(item => item.id);
        const found = async (owner: typeof scope, selected: string[]) => {
          const rows = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE "tenant_id"=${tenantId}
            AND "owner_id"=${userId} AND ${parent(owner)} AND id IN (${join(selected)}) ORDER BY id FOR UPDATE`);
          return new Set(rows.map(row => {
            const item = decode(row, owner), original = receipt.results.find(result => result.id === item.id);
            if (!original || item.revision < original.revision) throw new CrmError("state_conflict", "当前事项早于原操作修订");
            return item.id;
          }));
        };
        const local = await found(scope, ids);
        if (local.size === ids.length) return current === receipt.scope.objectId ? {} : { destination: { customerId: current, matterIds: ids } };
        // 仅原线索转化允许一份收据分属两处。须核对原映射，并独立锁定当前有权的最终客户。
        if (!("conversionId" in record) || record.state !== "converted" || !record.conversionId) return;
        const [mapped] = await tx.$queryRaw<Array<{ customerId: string; result: unknown }>>`SELECT "customer_id" AS "customerId",value->'result' AS result
          FROM "crm_lead_conversions" WHERE "tenant_id"=${tenantId} AND "lead_id"=${objectId} AND id=${record.conversionId}`;
        if (!mapped) return;
        const mapping = CrmLeadConversionResultSchema.parse(json(mapped.result)), moved = ids.filter(id => !local.has(id));
        if (mapping.conversionId !== record.conversionId || mapping.customerId !== mapped.customerId || mapping.leadId !== objectId
          || moved.some(id => !mapping.matters?.some(item => item.id === id))) return;
        const target = await resolveCrmCustomerId(tx, tenantId, mapping.customerId);
        if (!target) return;
        const destination = { objectType: "customer" as const, objectId: target };
        const access = await input.authorize(tx, { ...request, scope: destination });
        targetLease = access;
        if (!access.mattersAvailable || access.tenantId !== tenantId || access.userId !== userId) throw new CrmError("denied", "当前客户读取资格已变化");
        const customer = await customers.customer(target, userId);
        if (!customer || customer.id !== target || customer.ownerId !== userId || customer.tenantId !== tenantId
          || (await found(destination, moved)).size !== moved.length) return;
        return { destination: { customerId: target, matterIds: moved } };
      },
      async original(operationId) {
        const [row] = await tx.$queryRaw<Array<{ matterId: string; fingerprint: string; result: unknown }>>`SELECT "matter_id" AS "matterId",fingerprint,result
          FROM "crm_customer_matter_operations" WHERE "tenant_id"=${tenantId} AND "actor_id"=${userId} AND "operation_id"=${operationId}`;
        if (!row) return;
        const receipt = CrmMatterReceiptSchema.parse(json(row.result));
        if (receipt.operationId !== operationId || receipt.results[0].id !== row.matterId
          || new Set(receipt.results.map(item => item.id)).size !== receipt.results.length)
          throw new CrmError("operation_conflict", "事项收据与原操作不一致");
        // 一次登记的分项可分别转化、合并。整批核对提交时的原版本，不用当前内容替代当时的依据。
        const versions = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT v."matter_id" AS id
          FROM "crm_customer_matter_versions" v JOIN (VALUES ${join(receipt.results.map(result => sql`(${result.id}, ${result.revision}::bigint)`))})
            AS r(id,revision) ON r.id=v."matter_id" AND r.revision=v.revision
          WHERE v."tenant_id"=${tenantId} AND v.value->>'actorId'=${userId} AND v.value->>'at'=${receipt.at}
            AND v.value->>'action'=${receipt.action} AND v.value#>>'{matter,id}'=v."matter_id" AND v.value#>>'{matter,revision}'=v.revision::text
            AND v.value#>>'{matter,scope,objectType}'=${receipt.scope.objectType} AND v.value#>>'{matter,scope,objectId}'=${receipt.scope.objectId}`);
        if (versions.length !== receipt.results.length) throw new CrmError("operation_conflict", "尚未核齐原操作对应的全部事项修订");
        return { fingerprint: row.fingerprint, receipt };
      },
      async save(receipt, fingerprint) {
        const { operationId, action, results } = receipt;
        const count = await tx.$executeRaw`INSERT INTO "crm_customer_matter_operations" ("tenant_id","actor_id","operation_id","matter_id",fingerprint,result)
          VALUES (${tenantId},${userId},${operationId},${results[0].id},${fingerprint},CAST(${JSON.stringify(receipt)} AS JSONB)) ON CONFLICT DO NOTHING`;
        if (count !== 1) throw new CrmError("operation_conflict", "操作号已使用，请核对原收据");
        await input.audit.recordCoreBusinessReceipt(tx, { tenantId, userId, coreId: CRM_CORE_ID, targetType: "crm-customer-matter",
          targetId: results[0].id, operationId, revision: results[0].revision, fingerprint, state: action });
      }
    };
    const result = await work(unit);
    // 原邮件和反馈沿同一事务重读现权，失权或原证据变化使本次事项写入一并回滚。
    for (const { reply, proof } of messages.values()) {
      const current = await input.observeMessage?.(tx, { principal: request.principal, scope, reply });
      if (!current || requestFingerprint(CrmMatterMessageProofSchema.parse(current)) !== requestFingerprint(proof))
        throw new CrmError("revision_conflict", "原消息送达依据已变化，请核原答复，不重发");
    }
    for (const taskLease of taskLeases) await taskLease.revalidate();
    for (const activityLease of activityLeases) await activityLease.revalidate();
    await targetLease?.revalidate();
    await lease.revalidate();
    return result;
  }, { isolationLevel: "ReadCommitted" }),
    // 两个入口分别按主关联核权。先查唯一当前责任人，再分页，转化后原线索不继续提醒。
    promises: (principal, { filter, after, limit }, asOf, objectType) => input.database.$transaction(async tx => {
      const lease = await input.authorize(tx, { principal, action: "read", purpose: "business", scope: { objectType } });
      const { tenantId, userId } = lease;
      if (!lease.mattersAvailable || tenantId !== principal.tenantId || userId !== principal.subjectId)
        throw new CrmError("denied", "当前成员或数据版本不能查询本人承诺");
      const customer = objectType === "customer";
      const found = await tx.$queryRaw<Array<Row & { parentId: string; parentName: string }>>(sql`
        SELECT m.id, m."customer_id" AS "customerId", m."lead_id" AS "leadId", m."owner_id" AS "ownerId", m.state,
          m.revision, m."next_at" AS "nextAt", m."promise_at" AS "promiseAt", m.value, c.id AS "parentId", c.name AS "parentName"
        FROM "crm_customer_matters" m INNER JOIN ${customer ? sql`"crm_customers"` : sql`"crm_leads"`} c
          ON c."tenant_id"=m."tenant_id" AND c.id=${customer ? sql`m."customer_id"` : sql`m."lead_id"`}
        WHERE m."tenant_id"=${tenantId} AND m."owner_id"=${userId} AND m.state='open' AND ${matterPromiseAt(true)} IS NOT NULL
          AND c."owner_id"=${userId} AND c.archived=FALSE
          AND ${customer ? sql`c.value->'mergedIntoId' IS NULL` : sql`c.state IN ('new','following') AND c.value->>'state'=c.state`}
          AND c.value->>'tenantId'=c."tenant_id" AND c.value->>'id'=c.id AND c.value->>'ownerId'=c."owner_id"
          AND c.value->>'archived'='false' AND c.value->>'name'=c.name
          ${filter === "overdue" ? sql`AND ${matterPromiseAt(true)}<${utc(asOf)}` : empty}
          ${after ? sql`AND (${matterPromiseAt(true)},m.id)>(${utc(after.dueAt)},${after.id})` : empty}
        ORDER BY ${matterPromiseAt(true)},m.id LIMIT ${limit + 1}`);
      const result = found.map(row => {
        const matter = decode(row, { objectType, objectId: row.parentId }), promise = matter.commitment;
        if (!promise || !crmMatterCommitmentPending(promise) || matter.state !== "open" || matter.ownerId !== userId)
          throw new CrmError("state_conflict", "承诺状态和事项不一致，请核对原记录");
        const owner = customer ? { customerId: row.parentId, customerName: row.parentName } : { leadId: row.parentId, leadName: row.parentName };
        return { id: matter.id, revision: matter.revision, ...owner,
          reply: promise.reply, kind: promise.kind, dueAt: promise.dueAt, timeZone: promise.timeZone };
      });
      await lease.revalidate();
      return result;
    }, { isolationLevel: "ReadCommitted" })
  };
}
