/** 前后台共用的账务原收据合同；原结果复权与金额校验由服务端receipts执行。 */
import { z } from "zod";
import { EnterpriseSchema, Id } from "../enterprise-contracts";
import { SettlementResultSchema } from "./contracts";
export type SettlementReceiptObject = z.ZodObject<{
  operationId: typeof Id; enterprise: typeof EnterpriseSchema; settlement: typeof SettlementResultSchema;
}, "strict">;
export const SettlementReceiptSchema: SettlementReceiptObject = z.object({ operationId: Id, enterprise: EnterpriseSchema, settlement: SettlementResultSchema }).strict();
export type SettlementReceipt = z.infer<typeof SettlementReceiptSchema>;
