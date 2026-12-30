/** 服务端仅接收条款与原对象引用；报价主体、金额、商业配置与授权均从原域重新取得。 */
import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { assetProfileId, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import type { RentalCycleTerms } from "./recurring-rental";

export const cycleOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
export const cycleHash = z.string().regex(/^[a-f0-9]{64}$/);
export const cycleId = assetProfileId;
const terms = z.object({
  quoteId: cycleId,
  pricing: z.enum(["installments", "per_cycle"]),
  cadence: z.union([z.object({ unit: z.literal("fixed_days"), days: z.number().int().min(1).max(366) }).strict(),
    z.object({ unit: z.enum(["calendar_month", "calendar_quarter", "monthly_anniversary", "yearly_anniversary"]) }).strict()]),
  proration: z.enum(["actual_days", "whole_period"]),
  issueLeadDays: z.number().int().min(0).max(366), dueLeadDays: z.number().int().min(0).max(366),
  liability: z.string().trim().min(1).max(2000), termination: z.string().trim().min(1).max(2000), renewal: z.literal("manual")
}).strict().refine(input => input.issueLeadDays >= input.dueLeadDays, "出账不能晚于约定应付时点") satisfies z.ZodType<RentalCycleTerms>;
const version = z.object({ operationId: cycleOperation, agreementId: cycleId, revision: z.number().int().min(1).max(2147483647), planHash: cycleHash }).strict();
const renewal = version.omit({operationId:true}).extend({ newEndAt: z.string().datetime({offset:true})
  .refine(value=>Number.isFinite(Date.parse(value))).transform(value=>new Date(value).toISOString()) });
export const cycleInputs = {
  terms,
  draft: z.object({ operationId: cycleOperation, terms, planHash: cycleHash }).strict(),
  withdraw: version.extend({ reason: z.string().trim().min(1).max(500) }),
  confirm: version.extend({ acceptTerms: z.literal(true), acceptWholePeriod: z.literal(true).optional() }),
  renewal,
  renew: renewal.extend({operationId:cycleOperation,previewHash:cycleHash,acceptTerms:z.literal(true),acceptWholePeriod:z.literal(true).optional()}),
  issue: version.extend({ sequence: z.number().int().min(1).max(366) }),
  allocate: version.extend({ billId: cycleId, sourceId: cycleId, sourceHash: cycleHash,
    amount: z.number().positive().max(9999999999.99).multipleOf(0.01) }),
  list: z.object({ page: z.number().int().min(1).max(100000).optional(), pageSize: z.number().int().min(1).max(100).optional(),
    locationId: cycleId.optional(), status: z.enum(["draft", "withdrawn", "active"]).optional() }).strict()
};
export function readCycleInput<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException("周期协议输入、折算约定或原操作标识不完整");
  return result.data;
}
