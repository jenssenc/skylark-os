/** 由已核权并锁定主关联的原业务事务调用。变更归属须追加修订，保留原话、承诺人、最初期限和历次依据。 */
import { empty, sqltag as sql } from "@prisma/client/runtime/library";
import type { CoreHostSqlTransaction } from "@rental-os/core-host/postgres";
import { CrmError } from "./contracts";
import { CrmMatterSchema, CrmMatterVersionSchema, crmMatterRequestPending, type CrmMatter, type CrmMatterScope, type CrmMatterVersion } from "./customer-matter-contracts";
import { crmMatterDeadlines } from "./customer-matter-service";

const json = (input: unknown) => typeof input === "string" ? JSON.parse(input) : input;
export const utc = (at: string | null) => sql`(CAST(${at && new Date(at)} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')`;
export const columns = sql`id, "customer_id" AS "customerId", "lead_id" AS "leadId", "owner_id" AS "ownerId",
  state, revision, "next_at" AS "nextAt", "promise_at" AS "promiseAt", value`;
export type Row = { id: string; revision: number | bigint; ownerId: string; customerId: string | null; leadId: string | null;
  state: string; nextAt: Date | null; promiseAt: Date | null; value: unknown };
export const parent = (scope: CrmMatterScope) => scope.objectType === "customer" ? sql`"customer_id"=${scope.objectId}` : sql`"lead_id"=${scope.objectId}`;
/** 旧在办履行登记缺依据时继续待核。只修正读取排序，不回写原 JSON、历史或已结事项。 */
export function matterPromiseAt(qualified = false) {
  const value = qualified ? sql`m.value` : sql`value`, state = qualified ? sql`m.state` : sql`state`;
  const stored = qualified ? sql`m."promise_at"` : sql`"promise_at"`;
  return sql`CASE WHEN ${state}='open' AND ${value}#>>'{commitment,kind}' IS NULL
    AND ${value}#>>'{commitment,settlement,outcome}'='fulfilled'
    AND ${value}#>'{commitment,settlement,fulfillment}' IS NULL
    THEN (CAST(${value}#>>'{commitment,dueAt}' AS TIMESTAMPTZ) AT TIME ZONE 'UTC') ELSE ${stored} END`;
}
export function matterNextAt(qualified = false) {
  return sql`LEAST(${qualified ? sql`m."next_at"` : sql`"next_at"`}, ${matterPromiseAt(qualified)})`;
}
// 旧数据仍在原可读范围内。普通进展或交接不改旧履行登记的物理投影，待核提醒由读取派生。
export function storedMatterDeadlines(value: CrmMatter) {
  const legacy = value.state === "open" && value.commitment && !value.commitment.kind
    && value.commitment.settlement?.outcome === "fulfilled" && !value.commitment.settlement.fulfillment;
  return crmMatterDeadlines(legacy ? { ...value, commitment: undefined } : value);
}
export function decode(row: Row, scope: CrmMatterScope) {
  const value = CrmMatterSchema.parse(json(row.value));
  const { nextAt, promiseAt } = crmMatterDeadlines(value);
  const stored = storedMatterDeadlines(value);
  const matches = (deadline: { nextAt: string | null; promiseAt: string | null }) =>
    deadline.nextAt === (row.nextAt?.toISOString() ?? null) && deadline.promiseAt === (row.promiseAt?.toISOString() ?? null);
  if (value.scope.objectId !== scope.objectId || value.scope.objectType !== scope.objectType || value.id !== row.id
    || row.customerId !== (scope.objectType === "customer" ? scope.objectId : null) || row.leadId !== (scope.objectType === "lead" ? scope.objectId : null)
    || value.ownerId !== row.ownerId || value.revision !== Number(row.revision) || value.state !== row.state
    || (value.state === "resolved") !== Boolean(value.resolution) || value.state === "resolved" && promiseAt
    || !(matches({ nextAt, promiseAt }) || matches(stored)))
    throw new CrmError("state_conflict", "事项主关联、修订或期限与原记录不一致");
  return value;
}

/** 交接、合并和转化在原事务调用，原收据与修订不随当前主关联改写。 */
export async function writeCrmMatterVersion(tx: CoreHostSqlTransaction, tenantId: string, input: CrmMatterVersion, previous?: CrmMatter) {
  const version = CrmMatterVersionSchema.parse(input), value = version.matter;
  const { id, scope, ownerId, state, revision } = value, { nextAt, promiseAt } = storedMatterDeadlines(value);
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

// 结案后尚未解除的营销暂停仍是需明确交接的责任。
export const activeMarketingPause = sql`(value->'marketingPause' IS NOT NULL AND value#>'{marketingPause,released}' IS NULL)`;
export const outstandingMatter = sql`(state='open' OR "promise_at" IS NOT NULL OR ${activeMarketingPause})`;

export async function requireCrmMattersSettled(tx: CoreHostSqlTransaction, tenantId: string, scope: CrmMatterScope) {
  const [row] = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM "crm_customer_matters"
    WHERE "tenant_id"=${tenantId} AND ${parent(scope)} AND ${outstandingMatter} LIMIT 1 FOR UPDATE`);
  if (row) throw new CrmError("state_conflict", "请先处理未结事项、待答复承诺或仍需核定的营销暂停");
}

export async function lockCrmMatterResponsibilities(tx: CoreHostSqlTransaction, tenantId: string, scope: CrmMatterScope,
  ownerId: string, includeResolved = false) {
  const rows = await tx.$queryRaw<Row[]>(sql`SELECT ${columns} FROM "crm_customer_matters"
    WHERE "tenant_id"=${tenantId} AND ${parent(scope)} ${includeResolved ? empty : sql`AND ${outstandingMatter}`} ORDER BY id FOR UPDATE`);
  return rows.map(row => {
    const value = decode(row, scope);
    if (value.ownerId !== ownerId) throw new CrmError("state_conflict", "事项归属有待核对，不能扩大接收范围");
    return value;
  });
}

export function crmMatterResponsibility(value: CrmMatter) {
  return { id: value.id, revision: value.revision, state: value.state, ...crmMatterDeadlines(value),
    pendingRequests: value.requests?.filter(crmMatterRequestPending).length, replyRecordedAt: value.lastReply?.recordedAt,
    handoffState: value.handoff?.state,
    marketingPaused: Boolean(value.marketingPause && !value.marketingPause.released) };
}

export async function moveCrmMatters(tx: CoreHostSqlTransaction, tenantId: string, matters: readonly CrmMatter[], input: {
  scope: CrmMatterScope; ownerId: string; actorId: string; action: "transferred" | "merged" | "converted"; at: string; reason: string; handoffOperationId?: string; nextCheckAt?: string;
}) {
  const { scope, ownerId, actorId, action, at, reason } = input;
  for (const previous of matters) {
    if (previous.revision >= Number.MAX_SAFE_INTEGER) throw new CrmError("state_conflict", "事项版本无法继续递增");
    const matter: CrmMatter = { ...previous, scope, ownerId, revision: previous.revision + 1, updatedAt: at,
      ...(input.handoffOperationId && input.nextCheckAt ? { checkAt: input.nextCheckAt, handoff: { state: "accepted", fromId: previous.ownerId, by: actorId,
        at, reason, operationId: input.handoffOperationId, accepted: { by: actorId, at, nextAt: input.nextCheckAt, basis: reason } } } : {}) };
    await writeCrmMatterVersion(tx, tenantId, { matter, at, actorId, action, reason }, previous);
  }
}
