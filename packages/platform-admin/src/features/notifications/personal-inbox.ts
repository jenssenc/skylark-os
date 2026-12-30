/** 本人通知沿原会话复权；兼容原 GET，筛选使用独立只读查询。 */
import type { AuthUser } from "@rental-os/platform-contracts";
import { PLATFORM_PERSONAL_INBOX_PATH } from "@rental-os/platform-contracts/automation";
import { PersonalInboxPageSchema, PersonalInboxQuerySchema, PersonalInboxStatePageSchema, type PersonalInboxQuery } from "@rental-os/core-contracts/automation/http";
import type { AdminRuntime } from "../../runtime";

export const PERSONAL_INBOX_PAGE_PATH = "/work/notifications";
export const canReadPersonalInbox = (user?: AuthUser) => Boolean(user?.id && user.tenantId && !user.isSaasAdmin && !user.mustChangePassword);

function assertCurrent(runtime: AdminRuntime, signal: AbortSignal, current: () => boolean) {
  if (signal.aborted || !current() || !canReadPersonalInbox(runtime.getSession().user))
    throw new DOMException("原通知读取范围已失效", "AbortError");
}

export async function readPersonalInbox(runtime: AdminRuntime, cursor: string | undefined, signal: AbortSignal, current: () => boolean) {
  assertCurrent(runtime, signal, current);
  const result = await runtime.request<unknown>(PLATFORM_PERSONAL_INBOX_PATH, { params: { cursor }, signal });
  assertCurrent(runtime, signal, current);
  const page = PersonalInboxPageSchema.parse(result);
  if (page.nextCursor && cursor && page.nextCursor <= cursor) throw new Error("本人通知后续位置无效");
  return page;
}

export async function queryPersonalInbox(runtime: AdminRuntime, input: PersonalInboxQuery, signal: AbortSignal, current: () => boolean) {
  assertCurrent(runtime, signal, current);
  const result = await runtime.request<unknown>(`${PLATFORM_PERSONAL_INBOX_PATH}/query`, {
    method: "post", data: PersonalInboxQuerySchema.parse(input), signal, retryAuthentication: true });
  assertCurrent(runtime, signal, current);
  const page = PersonalInboxStatePageSchema.parse(result), previous = input.cursor, next = page.nextCursor;
  if (previous && next && (next.sentAt > previous.sentAt || next.sentAt === previous.sentAt && next.id >= previous.id))
    throw new Error("本人通知后续位置无效");
  return page;
}
