/** 本人通知沿原送达账读正文、另存个人处理状态；管理与成员入口共用原结果ACL。
 * 成员入口用原operator会话主体围栏，无规则管理权限要求，也不返回管理执行引用。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import type { PersonalInboxPage } from "@rental-os/platform-contracts/automation";
import { PersonalInboxPageSchema, PersonalInboxCommandSchema, PersonalInboxOperationIdSchema, PersonalInboxQuerySchema,
  PersonalInboxStatePageSchema, type PersonalInboxCommand, type PersonalInboxQuery } from "@rental-os/core-contracts/automation/http";
import { readPersonalReceipt, recordPersonalCommand } from "./inbox-state";
import type { AutomationIdentityTransaction } from "./authority";
import type { AutomationRuleAccess } from "./rules";
import type { PlatformPrincipalAuthority } from "../platform/platform-principal.authority";
import { AUTOMATION_TRANSACTION_OPTIONS, parseAutomationJson, type AutomationDatabase, type AutomationTransaction } from "./store";

type Delivered = { id: string; businessId: string | null; requestJson: unknown; sentAt: Date };

async function visibleNotifications<Tx extends AutomationTransaction, Row extends Delivered, Item>(transaction: Tx,
  user: SystemUserRow, access: Pick<AutomationRuleAccess<Tx>, "assertExecution">, scanned: Row[],
  project: (row: Row, executionId: string, message: PersonalInboxPage["rows"][number]) => Item) {
  const rows: Item[] = [];
  for (const row of scanned.slice(0, 50)) {
    if (!row.businessId) continue;
    try { await access.assertExecution(transaction, user, row.businessId); }
    catch (error) { if (error instanceof ForbiddenException || error instanceof NotFoundException) continue; throw error; }
    const content = parseAutomationJson<{ title: string; text: string }>(row.requestJson);
    if (!content || typeof content.title !== "string" || !content.title || content.title.length > 100
      || typeof content.text !== "string" || !content.text || content.text.length > 1000)
      throw new Error("automation_notification_content_invalid");
    rows.push(project(row, row.businessId, { id: row.id, title: content.title, text: content.text, sentAt: row.sentAt.toISOString() }));
  }
  return rows;
}

export async function readAutomationInbox<Tx extends AutomationTransaction>(transaction: Tx, user: SystemUserRow,
  access: Pick<AutomationRuleAccess<Tx>, "assertExecution">, cursor = "") {
  const scanned = await transaction.$queryRaw<Delivered[]>`
    SELECT "id", "businessId", "requestJson", "sentAt" FROM "NotificationSendLog" WHERE "tenantId" = ${user.tenantId}
      AND "targetType" = 'user' AND "targetName" = ${user.id} AND "templateCode" = 'automation-in-app-1' AND "status" = 'delivered'
      AND "businessType" = 'automation' AND "provider" = 'platform' AND "sentAt" IS NOT NULL
      AND "id" > ${cursor} ORDER BY "id" LIMIT 51`;
  const rows = await visibleNotifications(transaction, user, access, scanned, (_, executionId, message) => ({ ...message, executionId }));
  return { rows, nextCursor: scanned.length > 50 ? scanned[49].id : null };
}

export class PlatformPersonalInbox<Tx extends AutomationIdentityTransaction> {
  constructor(private readonly database: AutomationDatabase<Tx>, private readonly principals: PlatformPrincipalAuthority<Tx>,
    private readonly access: Pick<AutomationRuleAccess<Tx>, "assertExecution">) {}

  private run<T>(work: (transaction: Tx, user: SystemUserRow) => Promise<T>) {
    return this.database.$transaction(async transaction => {
      const principal = this.principals.current();
      // 业务原结果参加者可在同一事务取得对象锁，依原锁序先锁会话和成员。
      const lease = await this.principals.lock(transaction, principal, principal.tenantId);
      if (lease.user.isSaasAdmin) throw new ForbiddenException("本人通知只供当前租户成员读取");
      const result = await work(transaction, lease.user);
      if ((await lease.revalidate()).isSaasAdmin) throw new ForbiddenException("当前租户成员身份已变化");
      return result;
    }, AUTOMATION_TRANSACTION_OPTIONS);
  }

  read(cursor = ""): Promise<PersonalInboxPage> {
    return this.run(async (transaction, user) => {
      const page = await readAutomationInbox(transaction, user, this.access, cursor);
      return PersonalInboxPageSchema.parse({ rows: page.rows.map(({ id, title, text, sentAt }) => ({ id, title, text, sentAt })), nextCursor: page.nextCursor });
    });
  }

  query(input: PersonalInboxQuery) {
    const { view, cursor } = PersonalInboxQuerySchema.parse(input);
    return this.run(async (tx, user) => {
      type Row = Delivered & { read: boolean; archived: boolean; revision: number };
      const at = cursor ? new Date(cursor.sentAt) : null;
      const scanned = await tx.$queryRaw<Row[]>`
        SELECT n."id", n."businessId", n."requestJson", n."sentAt", COALESCE(s."isRead", FALSE) AS "read",
          COALESCE(s."archived", FALSE) AS "archived", COALESCE(s."revision", 0) AS "revision"
        FROM "NotificationSendLog" n LEFT JOIN personal_notification_states s
          ON s."notificationId" = n."id" AND s."tenantId" = n."tenantId" AND s."userId" = ${user.id}
        WHERE n."tenantId" = ${user.tenantId} AND n."targetType" = 'user' AND n."targetName" = ${user.id}
          AND n."templateCode" = 'automation-in-app-1' AND n."status" = 'delivered'
          AND n."businessType" = 'automation' AND n."provider" = 'platform' AND n."sentAt" IS NOT NULL
          AND COALESCE(s."archived", FALSE) = ${view === "archived"} AND (${view !== "unread"} OR NOT COALESCE(s."isRead", FALSE))
          AND (${!cursor} OR (n."sentAt", n."id") < ((CAST(${at} AS TIMESTAMPTZ) AT TIME ZONE 'UTC'), ${cursor?.id ?? ""}))
        ORDER BY n."sentAt" DESC, n."id" DESC LIMIT 51`;
      const rows = await visibleNotifications(tx, user, this.access, scanned, ({ read, archived, revision }, _, message) =>
        ({ ...message, read, archived, revision }));
      // 游标按扫描位置前进，连续 50 条无权时仍可到达更早的获权消息。
      const last = scanned[49];
      return PersonalInboxStatePageSchema.parse({ rows, nextCursor: scanned.length > 50
        ? { id: last.id, sentAt: last.sentAt.toISOString() } : null });
    });
  }

  command(input: PersonalInboxCommand, stop = false) {
    const command = PersonalInboxCommandSchema.parse(input);
    return this.run((tx, user) => recordPersonalCommand(tx, user, this.access, command, stop));
  }

  result(id: string) {
    const operationId = PersonalInboxOperationIdSchema.parse(id);
    return this.run(async (tx, user) => {
      const receipt = await readPersonalReceipt(tx, user, operationId);
      return receipt ? { status: "observed" as const, receipt } : { status: "not_observed" as const, operationId };
    });
  }
}
