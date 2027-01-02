/** 本人的费用回应与后台代记共用原动作。只核收据指向的历史项，不以当前费用或裁定推断是否提交。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { z } from "zod";

const index = z.number().int().nonnegative().safe();
const instant = z.string().datetime({ offset: true });
const legacy = z.object({ inspectionId: z.string().min(1), exceptionIndex: index }).strict();
const receipt = z.union([legacy, legacy.extend({ customerId: z.string().min(1), historyIndex: index, respondedAt: instant })]);
const answer = z.object({ operator: z.string(), decision: z.enum(["confirmed", "disputed"]),
  reason: z.string().min(1), respondedAt: instant });

export const clientFeeResponseAction = "order.inspection-exception.customer-response";

export function originalClientFeeResponse(target: { orderId: string; inspectionId: string; exceptionIndex: number },
  customerId: string, snapshot: unknown, requestHash: string, history: unknown) {
  const source = receipt.safeParse(snapshot).data;
  if (!source || source.inspectionId !== target.inspectionId || source.exceptionIndex !== target.exceptionIndex
    || !Array.isArray(history)) return;
  const verified = (value: unknown) => {
    const row = answer.safeParse(value).data;
    if (!row || row.operator !== "client:" + customerId || row.reason.trim() !== row.reason
      || requestFingerprint({ ...target, decision: row.decision, reason: row.reason }) !== requestHash) return;
    return { decision: row.decision, respondedAt: row.respondedAt };
  };
  if ("historyIndex" in source) {
    if (source.customerId !== customerId) return;
    const original = verified(history[source.historyIndex]);
    return original?.respondedAt === source.respondedAt ? original : undefined;
  }
  // 旧版只存检查号和异常序号。复核后可能再次作相同回应，多笔相同请求不能任选一次。
  let original: ReturnType<typeof verified>;
  for (const value of history) {
    const candidate = verified(value);
    if (!candidate) continue;
    if (original) return;
    original = candidate;
  }
  return original;
}
