/** 保单和保险案件共用原异常服务。保险人回复限合同企业确认岗登记，客户沿本人异常补件。 */
import { z } from "zod";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { ExceptionAction, ExceptionsReceiptSchema, type ExceptionPermission } from "./contracts";
import { CancelInsurancePolicy, InsuranceCoverageQuery, InsuranceCoverageSchema, InsuranceOptionsSchema, InsuranceReferenceQuery,
  InsuranceReferenceRecord, SaveInsurancePolicy, VerifyInsurancePolicy } from "./insurance-contracts";
import { InsuranceCasePage, InsuranceCasePreparation, InsuranceCaseQuery, RecordInsuranceReply, ReportInsuranceCase, SupplementInsuranceCase } from "./insurance-case-contracts";
import type { MultimodalExceptionsService } from "./service";
const enterprise = z.object({ enterpriseId: z.string().uuid() }).strict(), id = z.object({ id: z.string().uuid() }).strict(), owned = enterprise.extend(id.shape),
  reference = owned.extend({ kind: z.enum(["claim", "incident"]) }),
  options = z.object({ orderId: z.string().uuid(), scope: z.enum(["contract", "project"]).default("contract") }).strict();
type Endpoint<Response extends z.ZodTypeAny> = { method: "GET" | "POST"; path: string; purpose: "business"; startsNewBusiness: false;
  permission: ExceptionPermission | "orders:self"; summary: string; response: Response; audience?: "client" };
type Write<Body extends z.ZodTypeAny> = Endpoint<typeof ExceptionsReceiptSchema> & { body: Body };
export interface TransportInsuranceHttp {
  exceptionsInsuranceCases: Endpoint<typeof InsuranceCasePage> & { params: typeof enterprise; query: typeof InsuranceCaseQuery };
  exceptionsInsuranceReference: Endpoint<typeof InsuranceReferenceRecord> & { params: typeof reference; query: typeof InsuranceReferenceQuery };
  exceptionsInsuranceCasePreparation: Endpoint<typeof InsuranceCasePreparation> & { params: typeof owned };
  exceptionsInsuranceReport: Write<typeof ReportInsuranceCase> & { params: typeof owned };
  exceptionsInsuranceSupplement: Write<typeof SupplementInsuranceCase> & { params: typeof owned };
  exceptionsInsuranceReply: Write<typeof RecordInsuranceReply> & { params: typeof owned };
  customerInsuranceSupplement: Write<typeof SupplementInsuranceCase> & { params: typeof id };
  exceptionsInsuranceOptions: Endpoint<typeof InsuranceOptionsSchema> & { params: typeof enterprise; query: typeof options };
  exceptionsInsuranceCoverage: Endpoint<typeof InsuranceCoverageSchema> & { params: typeof enterprise; query: typeof InsuranceCoverageQuery };
  exceptionsInsuranceSave: Write<typeof SaveInsurancePolicy> & { params: typeof enterprise };
  exceptionsInsuranceVerify: Write<typeof VerifyInsurancePolicy> & { params: typeof owned };
  exceptionsInsuranceCancel: Write<typeof CancelInsurancePolicy> & { params: typeof owned };
  exceptionsInsuranceWithdraw: Write<typeof ExceptionAction> & { params: typeof owned };
  customerInsuranceOptions: Endpoint<typeof InsuranceOptionsSchema> & { query: typeof options };
  customerInsuranceCoverage: Endpoint<typeof InsuranceCoverageSchema> & { query: typeof InsuranceCoverageQuery };
  customerInsuranceSave: Write<typeof SaveInsurancePolicy>;
  customerInsuranceWithdraw: Write<typeof ExceptionAction> & { params: typeof id };
}
const read = { method: "GET", purpose: "business", startsNewBusiness: false, permission: "exceptions:read" } as const,
  write = { ...read, method: "POST", permission: "exceptions:manage", response: ExceptionsReceiptSchema } as const,
  customer = { permission: "orders:self", audience: "client" } as const;
export const TRANSPORT_INSURANCE_HTTP: TransportInsuranceHttp = {
  exceptionsInsuranceCases: { ...read, path: "enterprises/:enterpriseId/transport-insurance/cases", params: enterprise,
    query: InsuranceCaseQuery, response: InsuranceCasePage, summary: "按原合同查询报案、保险人回复及补件时限" },
  exceptionsInsuranceReference: { ...read, path: "enterprises/:enterpriseId/transport-insurance/references/:kind/:id", params: reference,
    query: InsuranceReferenceQuery, response: InsuranceReferenceRecord, summary: "核对合同赔付、追偿或保险报案所引保单修订及项目共享范围" },
  exceptionsInsuranceCasePreparation: { ...read, path: "enterprises/:enterpriseId/transport-incidents/:id/insurance-options", params: owned,
    response: InsuranceCasePreparation, summary: "核对原异常的已核保单、运输段和可报案货量" },
  exceptionsInsuranceReport: { ...write, path: "enterprises/:enterpriseId/transport-incidents/:id/insurance-cases", params: owned,
    body: ReportInsuranceCase, summary: "按保险人报案号登记原异常报案" },
  exceptionsInsuranceSupplement: { ...write, path: "enterprises/:enterpriseId/transport-incidents/:id/insurance-cases/supplement", params: owned,
    body: SupplementInsuranceCase, summary: "合同责任企业补充报案材料" },
  exceptionsInsuranceReply: { ...write, path: "enterprises/:enterpriseId/transport-incidents/:id/insurance-cases/reply", params: owned,
    permission: "exceptions:confirm", body: RecordInsuranceReply, summary: "登记保险人受理、补件要求、定损、核准或拒赔原件" },
  customerInsuranceSupplement: { ...write, ...customer, path: "my/transport/incidents/:id/insurance-cases/supplement", params: id,
    body: SupplementInsuranceCase, summary: "本人向原合同企业补充保险案件材料" },
  exceptionsInsuranceOptions: { ...read, path: "enterprises/:enterpriseId/transport-insurance/options", params: enterprise, query: options, response: InsuranceOptionsSchema, summary: "本合同真实保险登记范围" },
  exceptionsInsuranceCoverage: { ...read, path: "enterprises/:enterpriseId/transport-insurance/coverage", params: enterprise, query: InsuranceCoverageQuery, response: InsuranceCoverageSchema, summary: "本合同逐段逐货物保险覆盖证据" },
  exceptionsInsuranceSave: { ...write, path: "enterprises/:enterpriseId/transport-insurance", params: enterprise, body: SaveInsurancePolicy, summary: "登记本合同原保单草稿" },
  exceptionsInsuranceVerify: { ...write, permission: "exceptions:confirm", path: "enterprises/:enterpriseId/transport-insurance/:id/verify", params: owned, body: VerifyInsurancePolicy, summary: "核验原保险人保单凭据，不自动投保" },
  exceptionsInsuranceCancel: { ...write, permission: "exceptions:confirm", path: "enterprises/:enterpriseId/transport-insurance/:id/cancel", params: owned, body: CancelInsurancePolicy, summary: "登记原保险人已生效撤保凭据" },
  exceptionsInsuranceWithdraw: { ...write, path: "enterprises/:enterpriseId/transport-insurance/:id/withdraw", params: owned, body: ExceptionAction, summary: "原登记人撤回未核验草稿" },
  customerInsuranceOptions: { ...read, ...customer, path: "my/transport/insurance/options", query: options, response: InsuranceOptionsSchema, summary: "货主原合同或项目保险范围" },
  customerInsuranceCoverage: { ...read, ...customer, path: "my/transport/insurance/coverage", query: InsuranceCoverageQuery, response: InsuranceCoverageSchema, summary: "本人合同逐段保险证据与缺口" },
  customerInsuranceSave: { ...write, ...customer, path: "my/transport/insurance", body: SaveInsurancePolicy, summary: "货主登记已有保单或统一项目保单草稿" },
  customerInsuranceWithdraw: { ...write, ...customer, path: "my/transport/insurance/:id/withdraw", params: id, body: ExceptionAction, summary: "本人撤回未核验保单登记" }
};
type Handler = (principal: CorePrincipal, params?: unknown, input?: unknown) => Promise<unknown>;
export type TransportInsuranceHandlers = { [K in keyof TransportInsuranceHttp]: Handler };
export function createTransportInsuranceHandlers(service: MultimodalExceptionsService): TransportInsuranceHandlers {
  return {
    exceptionsInsuranceCases: (principal, params, input) => service.insuranceCases.page(principal, enterprise.parse(params).enterpriseId, input),
    exceptionsInsuranceReference: (principal, params, input) => {
      const p = reference.parse(params); return service.insuranceCases.referencedPolicy(principal, p.enterpriseId, p.kind, p.id, input);
    },
    exceptionsInsuranceCasePreparation: (principal, params) => {
      const p = owned.parse(params); return service.insuranceCases.preparation(principal, p.enterpriseId, p.id);
    },
    exceptionsInsuranceReport: (principal, params, input) => {
      const p = owned.parse(params); return service.insuranceCases.report(principal, p.enterpriseId, p.id, input);
    },
    exceptionsInsuranceSupplement: (principal, params, input) => {
      const p = owned.parse(params); return service.insuranceCases.supplement(principal, p.enterpriseId, p.id, input);
    },
    exceptionsInsuranceReply: (principal, params, input) => {
      const p = owned.parse(params); return service.insuranceCases.reply(principal, p.enterpriseId, p.id, input);
    },
    customerInsuranceSupplement: (principal, params, input) => service.insuranceCases.supplement(principal, null, id.parse(params).id, input),
    exceptionsInsuranceOptions: (principal, params, input) => { const q = options.parse(input); return service.insurance.options(principal, enterprise.parse(params).enterpriseId, q.orderId, q.scope); },
    exceptionsInsuranceCoverage: (principal, params, input) => service.insurance.coverage(principal, enterprise.parse(params).enterpriseId, input),
    exceptionsInsuranceSave: (principal, params, input) => service.insurance.save(principal, enterprise.parse(params).enterpriseId, input),
    exceptionsInsuranceVerify: (principal, params, input) => { const p = owned.parse(params); return service.insurance.verify(principal, p.enterpriseId, p.id, input); },
    exceptionsInsuranceCancel: (principal, params, input) => { const p = owned.parse(params); return service.insurance.cancel(principal, p.enterpriseId, p.id, input); },
    exceptionsInsuranceWithdraw: (principal, params, input) => { const p = owned.parse(params); return service.insurance.withdraw(principal, p.enterpriseId, p.id, input); },
    customerInsuranceOptions: (principal, input) => { const q = options.parse(input); return service.insurance.options(principal, null, q.orderId, q.scope); },
    customerInsuranceCoverage: (principal, input) => service.insurance.coverage(principal, null, input),
    customerInsuranceSave: (principal, input) => service.insurance.save(principal, null, input),
    customerInsuranceWithdraw: (principal, params, input) => service.insurance.withdraw(principal, null, id.parse(params).id, input)
  };
}
