/** 主关联行锁贯穿原版本核对、事项写入和审计。仅原收据可定位已并入客户，仍须重核当前本人权限。 */
import { empty, sqltag as sql } from "@prisma/client/runtime/library";
import type { CoreHostSqlClient, CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import type { PlatformCoreBusinessAudit, PlatformCoreTransaction } from "@rental-os/platform-core-host";
import { CRM_CORE_ID, CrmError } from "./contracts";
import { CrmMatterReceiptSchema, CrmMatterSchema, CrmMatterSummarySchema, CrmMatterVersionSchema,
  type CrmMatter, type CrmMatterScope, type CrmMatterVersion } from "./customer-matter-contracts";
import { crmMatterDeadlines, type CrmMatterExecution, type CrmMatterRequest, type CrmMatterUnit } from "./customer-matter-service";
import { PostgresCrmCustomerRepository } from "./customer-postgres";
import { resolveCrmCustomerId } from "./customer-merge-location";
import { lockCrmLeadParent } from "./lead-postgres";

const json = (input: unknown) => typeof input === "string" ? JSON.parse(input) : input;
const utc = (at: string | null) => sql`(CAST(${at && new Date(at)} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')`;
const columns = sql`id, "customer_id" AS "customerId", "lead_id" AS "leadId", "owner_id" AS "ownerId",
  state, revision, "next_at" AS "nextAt", "promise_at" AS "promiseAt", value`;
type Row = { id: string; revision: number | bigint; ownerId: string; customerId: string | null; leadId: string | null;
  state: string; nextAt: Date | null; promiseAt: Date | null; value: unknown };
const parent = (scope: CrmMatterScope) => scope.objectType === "customer" ? sql`"customer_id"=${scope.objectId}` : sql`"lead_id"=${scope.objectId}`;
function decode(row: Row, scope: CrmMatterScope) {
  const value = CrmMatterSchema.parse(json(row.value));
  const { nextAt, promiseAt } = crmMatterDeadlines(value);
  if (value.scope.objectId !== scope.objectId || value.scope.objectType !== scope.objectType || value.id !== row.id
    || row.customerId !== (scope.objectType === "customer" ? scope.objectId : null) || row.leadId !== (scope.objectType === "lead" ? scope.objectId : null)
    || value.ownerId !== row.ownerId || value.revision !== Number(row.revision) || value.state !== row.state
    || (value.state === "resolved") !== Boolean(value.resolution) || value.state === "resolved" && promiseAt
    || nextAt !== (row.nextAt?.toISOString() ?? null) || promiseAt !== (row.promiseAt?.toISOString() ?? null))
    throw new CrmError("state_conflict", "事项主关联、修订或期限与原记录不一致");
  return value;
}

/** 交接、合并和转化在原事务调用，原收据与修订不随当前主关联改写。 */
export async function writeCrmMatterVersion(tx: CoreHostSqlTransaction, tenantId: string, input: CrmMatterVersion, previous?: CrmMatter) {
  const version = CrmMatterVersionSchema.parse(input), value = version.matter;
  const { id, scope, ownerId, state, revision } = value, { nextAt, promiseAt } = crmMatterDeadlines(value);
  const customer = scope.objectType === "customer" ? scope.objectId : null, lead = scope.objectType === "lead" ? scope.objectId : null;
  const prior = previous?.scope ?? scope;
  if (previous && (previous.id !== id || previous.revision + 1 !== revision) || (version.action === "created") !== (revision === 1))
    throw new CrmError("revision_conflict", "事项修订不连续");
  const changed = revision === 1 ? await tx.$executeRaw(sql`INSERT INTO "crm_customer_matters"
      ("tenant_id",id,"customer_id","lead_id","owner_id",state,revision,"next_at","promise_at",value)
      VALUES (${tenantId},${id},${customer},${lead},${ownerId},${state},${revision},${utc(nextAt)},${utc(promiseAt)},CAST(${JSON.stringify(value)} AS JSONB))`)
    : await tx.$executeRaw(sql`UPDATE "crm_customer_matters" SET "customer_id"=${customer},"lead_id"=${lead},"owner_id"=${ownerId},
      state=${state},revision=${revision},"next_at"=${utc(nextAt)},"promise_at"=${utc(promiseAt)},value=CAST(${JSON.stringify(value)} AS JSONB)
      WHERE "tenant_id"=${tenantId} AND id=${id} AND ${parent(prior)} AND "owner_id"=${previous?.ownerId ?? ownerId} AND revision=${revision - 1}`);
  if (changed !== 1) throw new CrmError("revision_conflict", "事项归属或修订已变化");
  if (await tx.$executeRaw`INSERT INTO "crm_customer_matter_versions" ("tenant_id","matter_id",revision,value)
    VALUES (${tenantId},${id},${revision},CAST(${JSON.stringify(version)} AS JSONB))` !== 1)
    throw new CrmError("state_conflict", "未保存事项修订");
}

export function createPostgresCrmMatterExecution<Tx extends PlatformCoreTransaction>(input: {
  database: CoreHostSqlClient<Tx>; audit: PlatformCoreBusinessAudit<Tx>;
  authorize(tx: Tx, request: CrmMatterRequest | { principal: CrmMatterRequest["principal"]; action: "read"; purpose: "business"; scope?: never }): Promise<{ tenantId: string; userId: string; mattersAvailable?: boolean; revalidate(): Promise<void> }>;
}): CrmMatterExecution {
  return { run: (request, work) => input.database.$transaction(async tx => {
    const lease = await input.authorize(tx, request), { tenantId, userId } = lease;
    if (!lease.mattersAvailable || tenantId !== request.principal.tenantId || userId !== request.principal.subjectId)
      throw new CrmError("denied", "当前成员或绑定版本不能办理客户事项");
    const mutation = request.action === "update", { objectType, objectId } = request.scope;
    const current = objectType === "customer" && request.purpose === "original_receipt" ? await resolveCrmCustomerId(tx, tenantId, objectId) : objectId;
    if (!current) throw new CrmError("not_found", "无法定位当前主关联");
    const scope = { objectType, objectId: current };
    const record = objectType === "lead" ? await lockCrmLeadParent(tx, tenantId, userId, current, mutation)
      : await new PostgresCrmCustomerRepository(tx, tenantId, async () => { throw Error("Matter cannot update customer"); }).customer(current, userId);
    if (!record || record.tenantId !== tenantId || record.id !== current || record.ownerId !== userId || mutation && record.archived)
      throw new CrmError("not_found", "当前主关联不可用或不允许更新");
    const where = sql`"tenant_id"=${tenantId} AND ${parent(scope)}`;
    const checked = (row: Row) => {
      const value = decode(row, scope);
      if (value.state === "open" && value.ownerId !== userId) throw new CrmError("state_conflict", "尚有未确认的事项责任，请核对原交接");
      return value;
    };
    const unit: CrmMatterUnit = {
      parentRevision: record.revision, archived: record.archived,
      async read(id) {
        const [row] = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE ${where} AND id=${id} FOR UPDATE`);
        return row && checked(row);
      },
      async list({ state, after, limit }) {
        const cursor = !after ? empty : after.nextAt === null ? sql`AND id>${after.id}`
          : sql`AND ("next_at",id)>(${utc(after.nextAt)},${after.id})`;
        const rows = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE ${where}
          AND state=${state} ${cursor} ORDER BY "next_at",id LIMIT ${limit + 1}`);
        return rows.map(checked);
      },
      async summary(asOf) {
        const [stats] = await tx.$queryRaw<Array<{ openCount: number; checksDue: number; promiseCount: number;
          overduePromises: number; nextAt: Date | null; other: number }>>(sql`SELECT COUNT(*)::int AS "openCount",
          (COUNT(*) FILTER (WHERE "owner_id"<>${userId}))::int AS other, MIN("next_at") AS "nextAt",
          (COUNT(*) FILTER (WHERE "next_at"<=${utc(asOf)}))::int AS "checksDue", COUNT("promise_at")::int AS "promiseCount",
          (COUNT(*) FILTER (WHERE "promise_at"<${utc(asOf)}))::int AS "overduePromises"
          FROM "crm_customer_matters" WHERE ${where} AND state='open'`);
        if (!stats || stats.other !== 0) throw new CrmError("state_conflict", "请先核对事项交接范围");
        let nextPromise;
        if (stats.promiseCount) {
          const [row] = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters" WHERE ${where}
            AND state='open' AND "promise_at" IS NOT NULL ORDER BY "promise_at",id LIMIT 1`);
          const first = row && checked(row), promise = first?.commitment;
          if (!promise || promise.settlement) throw new CrmError("state_conflict", "未找到当前承诺原件");
          nextPromise = { id: first.id, revision: first.revision, ownerId: first.ownerId, reply: promise.reply, dueAt: promise.dueAt, timeZone: promise.timeZone };
        }
        return CrmMatterSummarySchema.parse({ asOf, openCount: stats.openCount, checksDue: stats.checksDue, promiseCount: stats.promiseCount,
          overduePromises: stats.overduePromises, nextAt: stats.nextAt?.toISOString() ?? null, nextPromise });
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
      async write(version) { await writeCrmMatterVersion(tx, tenantId, version); },
      async original(operationId) {
        const [row] = await tx.$queryRaw<Array<{ matterId: string; fingerprint: string; result: unknown }>>`SELECT "matter_id" AS "matterId",fingerprint,result
          FROM "crm_customer_matter_operations" WHERE "tenant_id"=${tenantId} AND "actor_id"=${userId} AND "operation_id"=${operationId}`;
        if (!row) return;
        const receipt = CrmMatterReceiptSchema.parse(json(row.result));
        if (receipt.operationId !== operationId || receipt.results[0].id !== row.matterId) throw new CrmError("state_conflict", "事项收据与原操作不一致");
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
    await lease.revalidate();
    return result;
  }, { isolationLevel: "ReadCommitted" }),
    // 清单只查本人负责的当前客户。与事项在同一语句内核对归属，过滤先于游标和条数限制。
    promises: (principal, { filter, after, limit }, asOf) => input.database.$transaction(async tx => {
      const lease = await input.authorize(tx, { principal, action: "read", purpose: "business" });
      const { tenantId, userId } = lease;
      if (!lease.mattersAvailable || tenantId !== principal.tenantId || userId !== principal.subjectId)
        throw new CrmError("denied", "当前成员或数据版本不能查询本人承诺");
      const found = await tx.$queryRaw<Array<Row & { customerId: string; customerName: string }>>(sql`
        SELECT m.id, m."customer_id" AS "customerId", m."lead_id" AS "leadId", m."owner_id" AS "ownerId", m.state,
          m.revision, m."next_at" AS "nextAt", m."promise_at" AS "promiseAt", m.value, c.name AS "customerName"
        FROM "crm_customer_matters" m INNER JOIN "crm_customers" c ON c."tenant_id"=m."tenant_id" AND c.id=m."customer_id"
        WHERE m."tenant_id"=${tenantId} AND m."owner_id"=${userId} AND m.state='open' AND m."promise_at" IS NOT NULL
          AND c."owner_id"=${userId} AND c.archived=FALSE AND c.value->'mergedIntoId' IS NULL
          AND c.value->>'tenantId'=c."tenant_id" AND c.value->>'id'=c.id AND c.value->>'ownerId'=c."owner_id"
          AND c.value->>'archived'='false' AND c.value->>'name'=c.name
          ${filter === "overdue" ? sql`AND m."promise_at"<${utc(asOf)}` : empty}
          ${after ? sql`AND (m."promise_at",m.id)>(${utc(after.dueAt)},${after.id})` : empty}
        ORDER BY m."promise_at",m.id LIMIT ${limit + 1}`);
      const result = found.map(row => {
        const matter = decode(row, { objectType: "customer", objectId: row.customerId }), promise = matter.commitment;
        if (!promise || promise.settlement || matter.state !== "open" || matter.ownerId !== userId)
          throw new CrmError("state_conflict", "承诺状态和事项不一致，请核对原记录");
        return { id: matter.id, revision: matter.revision, customerId: row.customerId, customerName: row.customerName,
          reply: promise.reply, dueAt: promise.dueAt, timeZone: promise.timeZone };
      });
      await lease.revalidate();
      return result;
    }, { isolationLevel: "ReadCommitted" })
  };
}
