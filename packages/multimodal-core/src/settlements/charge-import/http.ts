import { z } from "zod";
import { BillingEvidence } from "../../billing/contracts";
import { ChargeAdjustmentSchema, ChargeSchema } from "../contracts";
import { SettlementReceiptSchema } from "../receipt-contracts";
import { ChargeImportPreview, PrepareImportedCharge, PreviewChargeImport } from "./contracts";
const base = { audience: "operator", purpose: "business", permission: "settlements:prepare", method: "POST", params: z.object({ enterpriseId: z.string().uuid() }).strict() } as const;
const root = "enterprises/:enterpriseId/settlements/charge-import";
type ImportedCharge = z.ZodObject<{
  kind: z.ZodLiteral<"charge">; value: typeof ChargeSchema;
  adjustment: z.ZodNullable<typeof ChargeAdjustmentSchema>; evidence: typeof BillingEvidence;
}, "strict">;
export const CHARGE_IMPORT_HTTP = {
  previewSettlementChargeImport: { ...base, path: `${root}/preview`, summary: "逐行核对真实费用来源和当前计价依据", body: PreviewChargeImport, response: ChargeImportPreview as typeof ChargeImportPreview },
  prepareSettlementImportedCharge: { ...base, path: root, summary: "沿原来源准备一行费用草稿", body: PrepareImportedCharge,
    response: SettlementReceiptSchema.extend<{ settlement: ImportedCharge }>({ settlement: z.object({ kind: z.literal("charge"), value: ChargeSchema, adjustment: ChargeAdjustmentSchema.nullable(), evidence: BillingEvidence }).strict() }) }
} as const;
