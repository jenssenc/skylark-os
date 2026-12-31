/** 保险回调先由实际参加者验原始字节，再在宿主精确原对象的事务内追加观察。
 * 回调沿独立系统范围复核原商户与申请，材料、赔款及人类业务动作由原领域办理。 */
import { BadRequestException, HttpException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { getRequestIdentity } from "@rental-os/platform-server/request-identity";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { assertRentalBusinessOperationAccessAfterLock, assertRentalBusinessOrderAccessAfterLock,
  hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { insuranceBinding, insuranceObservation, type InsuranceCallbackReceipt } from "./rental-insurance";
import type { InsuranceCallbackAuthority, InsuranceCallbackRequest, InsuranceScope, RentalInsuranceProvider } from "./rental-insurance-ports";
import { insuranceInconsistent, readRentalInsurance, recordInsuranceObservation } from "./postgres-rental-insurance";

const callbackScope = z.object({ tenantId: assetProfileId, workspaceId: assetProfileId, orderId: assetProfileId, insuranceId: z.string().uuid() });
const verifiedCallback = callbackScope.extend({ observation: insuranceObservation }).strict();
const unavailable = () => new ServiceUnavailableException("原保险回调验签或精确原对象参加者尚未就绪");

export function callbackRequest(input: InsuranceCallbackRequest): InsuranceCallbackRequest {
  if (!input || !insuranceBinding.shape.provider.safeParse(input.provider).success
    || !insuranceBinding.shape.integrationId.safeParse(input.integrationId).success
    || !(input.rawBody instanceof Uint8Array) || !input.rawBody.byteLength || input.rawBody.byteLength > 262144
    || !input.headers || typeof input.headers !== "object" || Array.isArray(input.headers))
    throw new BadRequestException("保险回调缺少有界原始字节、原供应方或集成标识");
  const headers: Record<string, string | readonly string[] | undefined> = Object.create(null);
  const entries = Object.entries(input.headers);
  if (entries.length > 64) throw new BadRequestException("保险回调请求头超过可核范围");
  let size = 0;
  for (const [name, value] of entries) {
    const values = value === undefined ? [] : typeof value === "string" ? [value] : value;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u.test(name) || !Array.isArray(values)
      || values.length > 16 || values.some(part => typeof part !== "string" || part.length > 8192))
      throw new BadRequestException("保险回调请求头缺少可核原值");
    size += name.length + values.reduce((sum, part) => sum + part.length, 0);
    if (size > 32768) throw new BadRequestException("保险回调请求头超过可核范围");
    headers[name] = typeof value === "string" || value === undefined ? value : [...value];
  }
  return { provider: input.provider, integrationId: input.integrationId, rawBody: new Uint8Array(input.rawBody), headers };
}

/** consume 仅在宿主原对象事务内运行。各保险领域另核原申请、原件版本、配置及签名，不外发。 */
export async function withInsuranceCallbackScope<T extends InsuranceScope & { insuranceId: string }, R>(
  entitlement: RentalIndustryEntitlement<Prisma.TransactionClient>, authority: InsuranceCallbackAuthority<T>, subject: T,
  consume: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R> {
  const scope = callbackScope.safeParse(subject).data;
  if (!scope || !authority || typeof authority.withOriginal !== "function") throw unavailable();
  let entries = 0, consumed: { value: R } | undefined;
  const returned = await authority.withOriginal(structuredClone(subject), async (tx, revalidate) => {
    entries += 1;
    const identity = structuredClone(getRequestIdentity());
    if (entries !== 1 || !hasRentalBusinessTenantFence() || !tx || "$transaction" in tx || typeof revalidate !== "function"
      || identity?.userId || identity?.tenantId || identity?.workspaceId || identity?.audience || identity?.accessSession || identity?.isSaasAdmin)
      throw new UnauthorizedException("保险回调缺少精确原对象的独立事务范围");
    await revalidate();
    const { tenantId, workspaceId, orderId } = scope;
    await lockRentalBusinessTenant(tx, tenantId);
    const orders = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_orders
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${orderId} FOR UPDATE`);
    if (orders.length !== 1) throw new UnauthorizedException("保险回执未命中原租户、空间及订单");
    await assertRentalBusinessOrderAccessAfterLock(tx, tenantId, workspaceId, orderId);
    await assertRentalBusinessOperationAccessAfterLock(tx, tenantId, workspaceId, orderId);
    await entitlement(tx, scope, RENTAL_INDUSTRY_FEATURES.claims);
    const result = await consume(tx);
    await entitlement(tx, scope, RENTAL_INDUSTRY_FEATURES.claims);
    await revalidate();
    if (entries !== 1 || !isDeepStrictEqual(identity, getRequestIdentity()))
      throw new UnauthorizedException("保险回调原范围或独立身份已变化");
    consumed = { value: structuredClone(result) };
    return result;
  });
  if (entries !== 1 || !consumed || !isDeepStrictEqual(returned, consumed.value)) throw unavailable();
  return consumed.value;
}

export async function receiveRentalInsuranceCallback(entitlement: RentalIndustryEntitlement<Prisma.TransactionClient>,
  provider: RentalInsuranceProvider | undefined, input: InsuranceCallbackRequest): Promise<InsuranceCallbackReceipt> {
  const authority = provider?.callbackAuthority;
  if (!provider?.verifyCallback || !authority) throw unavailable();
  const request = callbackRequest(input);
  // 原入口标识独立保存，适配层整理请求对象不能改变后续回执的绑定依据。
  const { provider: expectedProvider, integrationId: expectedIntegrationId } = request;
  let value: unknown;
  try { value = await provider.verifyCallback(request, AbortSignal.timeout(8000)); }
  catch (error) {
    if (error instanceof HttpException && [401, 403].includes(error.getStatus()))
      throw new HttpException("保险回执未通过原签名或商户核验", error.getStatus());
    throw unavailable();
  }
  const subject = verifiedCallback.safeParse(value).data;
  if (!subject || subject.observation.binding.provider !== expectedProvider
    || subject.observation.binding.integrationId !== expectedIntegrationId)
    throw new UnauthorizedException("保险回执签名渠道或原集成不符");
  return withInsuranceCallbackScope(entitlement, authority, subject, async tx => {
    const { tenantId, workspaceId, orderId, insuranceId, observation } = subject;
    const record = await readRentalInsurance(tx, subject, insuranceId);
    const original = record?.requests.find(entry => entry.id === observation.requestId);
    if (!record || !original || original.requestHash !== observation.requestHash
      || hash(original.binding) !== hash(observation.binding)) throw insuranceInconsistent();
    const current = await provider.availability(tx, { tenantId, workspaceId, orderId }, structuredClone(original.binding));
    if (current.status !== "available" || hash(insuranceBinding.parse(current.binding)) !== hash(original.binding)) throw unavailable();
    return recordInsuranceObservation(tx, subject, "insurance-provider:" + original.binding.provider,
      record, original.id, observation);
  });
}
