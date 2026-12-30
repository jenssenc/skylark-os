/** 只读当前空间的原短信投递。租户寄件权限不能代替原通知 Guard、Core 准入或订单范围。
 * 草稿（含已擦除草稿）不属于投递。标题和正文可能带变量，只在原业务入口按原规则读取。 */
import { ForbiddenException, UnauthorizedException, type ExecutionContext } from "@nestjs/common";
import { empty, join, sqltag as sql } from "@prisma/client/runtime/library";
import { CoreAccessError } from "@rental-os/core-host";
import type { TenantDispatchBusinessParticipant, TenantDispatchBusinessSource, StoredTenantDispatchBusinessDetail } from "@rental-os/platform-server/messaging";
import { getRequestDataScope, getRequestIdentity, getRequestLocationIds, getRequestUserId, runWithRequestIdentity } from "@rental-os/platform-server/request-identity";
import { matchableRequestPath } from "@rental-os/platform-server/request-path";
import type { RentalApplicationDatabase } from "./application";
import type { RentalApplicationAccess } from "./application-access";
import type { RentalAuthorizationGuard, RentalNotificationLogReader } from "./http-auth";
import { requestRentalOrderVisibilitySql } from "./postgres-core-facts";
import { canManageWorkspaceWideNotifications, canResolveNotificationOrderScope } from "./workbench";

function participant(database: RentalApplicationDatabase, tenantId: string, workspaceId: string): TenantDispatchBusinessParticipant {
  const dataScope = getRequestDataScope(), locations = getRequestLocationIds();
  const conditions = requestRentalOrderVisibilitySql(tenantId, workspaceId, { getRequestLocationIds, getRequestDataScope, getRequestUserId });
  const scope = canManageWorkspaceWideNotifications(dataScope, locations) ? empty
    : !canResolveNotificationOrderScope(dataScope, locations) ? sql`AND FALSE`
    : sql`AND n."businessObjectType" = 'order' AND EXISTS (
        SELECT 1 FROM rental_orders o WHERE o.id = n."businessObjectId" AND ${join(conditions, " AND ")}
      )`;
  // 与 isNotificationDraftCacheLog 使用同一组原写入标记；在 UNION、搜索、分页和计数之前排除。
  const from = sql`FROM rental_notification_logs n
    JOIN business_workspaces w ON w."tenantId" = n."tenantId" AND w.id = n."workspaceId"
    WHERE n."tenantId" = ${tenantId} AND n."workspaceId" = ${workspaceId} AND n.channel = 'sms'
      AND n.status <> 'draft' AND n.provider <> 'not_dispatched' AND n.id NOT LIKE 'notification-draft-%'
      ${scope}`;
  const fields = sql`n.id, 'rental' AS source, n.channel,
    CASE WHEN n.recipient ~ '^[+0-9]{3}[*]{4}[0-9]{4}$' THEN n.recipient END AS recipient,
    n."eventCode" AS subject, n.status, n.provider, w.name AS "workspaceName",
    n."businessObjectType" AS "businessType", n."businessObjectId" AS "businessId", n."createdAt", n."sentAt"`;
  return {
    query(owner) {
      if (owner !== tenantId) throw new ForbiddenException("通知记录不属于当前租户");
      return sql`SELECT ${fields} ${from}`;
    },
    async detail(owner, id, channel) {
      if (owner !== tenantId || channel !== "sms") return null;
      const rows = await database.$queryRaw<StoredTenantDispatchBusinessDetail[]>(sql`
        SELECT ${fields}, n."templateVersion", n."providerMessageId", n.attempts
        ${from} AND n.id = ${id}`);
      const row = rows[0];
      if (rows.length !== 1 || row.id !== id || row.channel !== channel || row.source !== "rental") return null;
      return { ...row, providerMessageId: row.providerMessageId ?? undefined, renderedText: "业务通知正文仅在原通知记录中按权限查看。" };
    }
  };
}

export function createNotificationDispatch(database: RentalApplicationDatabase, access: RentalApplicationAccess,
  authorize: RentalAuthorizationGuard["notificationLogReader"]) {
  // 以本请求的 ALS 对象绑定两次原 Guard，不缓存授权头或跨请求复用读权。
  const scopes = new WeakMap<object, RentalNotificationLogReader>();
  async function bind(context: ExecutionContext) {
    const publicIdentity = getRequestIdentity();
    if (!publicIdentity?.accessSession?.workspaceId || publicIdentity.audience !== "operator" || publicIdentity.isSaasAdmin) return;
    const request = context.switchToHttp().getRequest<{ method: string; url: string; headers: { authorization?: string | string[] } }>();
    const path = matchableRequestPath(request.url);
    if (!["GET", "HEAD"].includes(request.method.toUpperCase()) || path !== "/platform/dispatch" && !path.startsWith("/platform/dispatch/rental/")) return;
    let current;
    try { current = await authorize(request.headers.authorization); }
    catch (error) {
      if (error instanceof ForbiddenException || error instanceof UnauthorizedException) return;
      throw error;
    }
    if (current && current.identity.tenantId === publicIdentity.tenantId && current.identity.userId === publicIdentity.userId
      && current.identity.workspaceId === publicIdentity.accessSession.workspaceId
      && current.identity.accessSession?.sessionId === publicIdentity.accessSession.sessionId
      && current.identity.accessSession.expiresAt === publicIdentity.accessSession.expiresAt) scopes.set(publicIdentity, current);
  }
  const source: TenantDispatchBusinessSource = {
    async withCurrent(tenantId, read) {
      const outer = getRequestIdentity(), scope = outer && scopes.get(outer);
      if (!outer || !scope || scope.identity.tenantId !== tenantId || !scope.identity.workspaceId) return read();
      scopes.delete(outer);
      const workspaceId = scope.identity.workspaceId;
      let started = false;
      try {
        return await runWithRequestIdentity(scope.identity, () => access.run(() => access.withRequest(scope.request, async () => {
          started = true;
          return read(participant(database, tenantId, workspaceId));
        }, { bufferedRead: true })));
      } catch (error) {
        // 尚无业务读权时仍可查公共寄件。读后失权不能带出先前汇总或再执行一次查询。
        if (!started && (error instanceof CoreAccessError && error.code === "denied" || error instanceof ForbiddenException)) return read();
        if (error instanceof CoreAccessError && error.code === "denied") throw new ForbiddenException("当前业务通知读权已变化");
        throw error;
      }
    }
  };
  return { bind, source };
}
