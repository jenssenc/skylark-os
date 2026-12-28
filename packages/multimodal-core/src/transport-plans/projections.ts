/** 受托企业只取得双边委托的服务、数量、价格和责任；不投影整单报价、客户资料或买方计价配置。 */
import { z } from "zod";
import { BillingMoney, BillingTotals } from "../billing/contracts";
import { CommissionSchema, type Commission } from "./contracts";

export const SupplierCommission: z.ZodObject<Omit<typeof CommissionSchema.shape, "pricingLines" | "calculation"> & {
  agreedPrice: z.ZodNullable<z.ZodObject<{
    currency: z.ZodLiteral<"CNY">; totals: typeof BillingTotals;
    lines: z.ZodArray<z.ZodObject<{
      lineId: z.ZodString; title: z.ZodString; net: typeof BillingMoney; tax: typeof BillingMoney; gross: typeof BillingMoney;
    }, "strict">>;
  }, "strict">>;
}, "strict"> = CommissionSchema.omit({ pricingLines: true, calculation: true }).extend({
  agreedPrice: z.object({ currency: z.literal("CNY"), lines: z.array(z.object({ lineId: z.string(), title: z.string(), net: BillingMoney, tax: BillingMoney, gross: BillingMoney }).strict()), totals: BillingTotals }).strict().nullable()
}).strict();
export const SupplierCommissionPage: z.ZodObject<{
  rows: z.ZodArray<typeof SupplierCommission>; total: z.ZodNumber;
}, "strict"> = z.object({ rows: z.array(SupplierCommission), total: z.number().int().min(0) }).strict();
export function supplierCommission(value: Commission): z.infer<typeof SupplierCommission> {
  const { pricingLines: _pricing, calculation, ...shared } = value;
  const agreedPrice = calculation?.status === "ready" && calculation.totals ? { currency: "CNY" as const,
    lines: calculation.lines.flatMap(line => line.status === "ready" ? [{ lineId: line.lineId, title: line.snapshot.charge.name, ...line.amounts }] : []), totals: calculation.totals } : null;
  return SupplierCommission.parse({ ...shared, agreedPrice });
}
