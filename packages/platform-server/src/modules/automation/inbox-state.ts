/** 只在本人收件箱已锁定租户、成员和原会话的同一事务内使用。
 * 跨会话同号命令与停止在原成员锁后先读收据；收据独立于送达记录，不携带正文。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { SystemUserRow } from "@rental-os/platform-contracts";
import { matchesPersonalInboxReceipt, PersonalInboxReceiptSchema, type PersonalInboxCommand,
  type PersonalInboxReceipt } from "@rental-os/core-contracts/automation/http";
import type { AutomationRuleAccess } from "./rules";
import { parseAutomationJson, type AutomationTransaction } from "./store";

const fingerprint = ({ notificationId, expectedRevision, action }: PersonalInboxCommand) =>
  requestFingerprint([notificationId, expectedRevision, action]);

export async function readPersonalReceipt(tx: AutomationTransaction, user: SystemUserRow, operationId: string) {
  const [row] = await tx.$queryRaw<Array<{ requestHash: string; receipt: unknown }>>`
    SELECT "requestHash", "receipt" FROM personal_notification_operations
    WHERE "tenantId" = ${user.tenantId} AND "userId" = ${user.id} AND "operationId" = ${operationId}`;
  if (!row) return null;
  const receipt = PersonalInboxReceiptSchema.parse(parseAutomationJson(row.receipt));
  if (row.requestHash !== fingerprint(receipt) || !matchesPersonalInboxReceipt(receipt, operationId))
    throw new Error("personal_notification_receipt_invalid");
  return receipt;
}

async function applyState<Tx extends AutomationTransaction>(tx: Tx, user: SystemUserRow,
  access: Pick<AutomationRuleAccess<Tx>, "assertExecution">, command: PersonalInboxCommand) {
  const { notificationId, action, expectedRevision } = command;
  const [notification] = await tx.$queryRaw<Array<{ businessId: string | null }>>`
    SELECT "businessId" FROM "NotificationSendLog" WHERE "tenantId" = ${user.tenantId} AND "id" = ${notificationId}
      AND "targetType" = 'user' AND "targetName" = ${user.id} AND "templateCode" = 'automation-in-app-1' AND "status" = 'delivered'
      AND "businessType" = 'automation' AND "provider" = 'platform' AND "sentAt" IS NOT NULL FOR UPDATE`;
  if (!notification?.businessId) throw new NotFoundException("当前通知不可用");
  await access.assertExecution(tx, user, notification.businessId);

  // 版本 0 只允许首次插入。其余版本只能更新对应行，不能把已不存在的修订重建为新状态。
  type Updated = NonNullable<PersonalInboxReceipt["state"]>;
  const rows = expectedRevision === 0 ? await tx.$queryRaw<Updated[]>`
    INSERT INTO personal_notification_states ("notificationId", "tenantId", "userId", "isRead", "archived", "revision", "updatedAt")
    VALUES (${notificationId}, ${user.tenantId}, ${user.id}, ${action === "read"}, ${action === "archive"}, 1, (clock_timestamp() AT TIME ZONE 'UTC'))
    ON CONFLICT ("notificationId", "tenantId", "userId") DO NOTHING
    RETURNING "notificationId" AS "id", "isRead" AS "read", "archived", "revision"` : await tx.$queryRaw<Updated[]>`
    UPDATE personal_notification_states SET
      "isRead" = CASE WHEN ${action === "read" || action === "unread"} THEN ${action === "read"} ELSE "isRead" END,
      "archived" = CASE WHEN ${action === "archive" || action === "restore"} THEN ${action === "archive"} ELSE "archived" END,
      "revision" = "revision" + 1, "updatedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
    WHERE "notificationId" = ${notificationId} AND "tenantId" = ${user.tenantId} AND "userId" = ${user.id} AND "revision" = ${expectedRevision}
    RETURNING "notificationId" AS "id", "isRead" AS "read", "archived", "revision"`;
  return rows[0] ?? null;
}

export async function recordPersonalCommand<Tx extends AutomationTransaction>(tx: Tx, user: SystemUserRow,
  access: Pick<AutomationRuleAccess<Tx>, "assertExecution">, command: PersonalInboxCommand, stop: boolean) {
  const stored = await readPersonalReceipt(tx, user, command.operationId);
  if (stored) {
    if (!matchesPersonalInboxReceipt(stored, command)) throw new ConflictException("原操作号已经用于另一项通知处理");
    return stored;
  }
  // 停止只封住同一尚未提交的命令，既不查通知正文，也不改变已落盘的状态。
  const state = stop ? null : await applyState(tx, user, access, command);
  const [clock] = await tx.$queryRaw<Array<{ at: Date }>>`SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS "at"`;
  const receipt = PersonalInboxReceiptSchema.parse({ ...command, outcome: stop ? "stopped" : state ? "applied" : "conflict",
    state, recordedAt: clock.at.toISOString() });
  if (!matchesPersonalInboxReceipt(receipt, command)) throw new Error("personal_notification_change_invalid");
  const inserted = await tx.$executeRaw`
    INSERT INTO personal_notification_operations ("tenantId", "userId", "operationId", "requestHash", "receipt", "createdAt")
    VALUES (${user.tenantId}, ${user.id}, ${command.operationId}, ${fingerprint(command)}, ${JSON.stringify(receipt)}::jsonb,
      (CAST(${clock.at} AS TIMESTAMPTZ) AT TIME ZONE 'UTC'))`;
  if (inserted !== 1) throw new Error("personal_notification_receipt_not_recorded");
  return receipt;
}
