/** 第三方报案参加者。必须先核原保险人、接收人、目的和每个文件的披露依据，禁止使用本人披露代替对外授权。 */
import type { Prisma } from "@prisma/client";
import type { InsuranceScope } from "./rental-insurance-ports";
import type { z } from "zod";
import type { ClaimProviderEvidence, claimRequest } from "./insurance-claim";

export type InsuranceClaimRequest = z.infer<typeof claimRequest>;
export type InsuranceClaimResult = { status: "observed"; observation: ClaimProviderEvidence } | { status: "unknown" };
export interface InsuranceClaimProvider {
  /** 事务内只核本地配置和原披露授权，不在事务内调用外部网络。 */
  permits(tx: Prisma.TransactionClient, scope: InsuranceScope, actorId: string,
    request: Readonly<InsuranceClaimRequest>, purpose: "send" | "query"): Promise<boolean>;
  /** 相同 requestId 在保险人侧永久对应同一次申请。只发确认过的材料，不附订单或文件地址。 */
  submit(request: Readonly<InsuranceClaimRequest>, attachments: ReadonlyArray<{
    materialId: string; mediaType: string; bytes: Uint8Array }>, signal: AbortSignal): Promise<InsuranceClaimResult>;
  /** 仅查询原申请。必须核验供应方真实性和凭据，返回该外部案件的完整累计决定与交易。 */
  query(request: Readonly<InsuranceClaimRequest>, signal: AbortSignal): Promise<InsuranceClaimResult>;
  verifyCallback?(raw: Uint8Array, headers: Readonly<Record<string, string>>, signal: AbortSignal):
    Promise<{ scope: InsuranceScope; observation: ClaimProviderEvidence } | null>;
}
