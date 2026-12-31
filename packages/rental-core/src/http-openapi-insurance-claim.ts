/** 报案只接受原授权材料引用，赔款核验只接受受信原交易引用。实际金额不接收客户端输入。 */
import { arrayOf, objectOf, type ContractOperation, type SchemaObject } from "./http-openapi-contract";
import { ASSET_PROFILE_ID_PATTERN, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { INSURANCE_VIEW } from "./rental-insurance";
import { CLAIM_VIEW } from "./inspection-claims";
import { CLAIM_SUBMIT, CLAIM_VERIFY, INSURANCE_CLAIM_ACTIONS, INSURANCE_CLAIM_STATES } from "./insurance-claim";

const object = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const text: SchemaObject = { type: "string", minLength: 1 };
const reference = { ...text, maxLength: 191 }, reason = { ...text, maxLength: 1000 };
const values = (...choices: string[]): SchemaObject => ({ type: "string", enum: choices });
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true,
  ...(schema.enum ? { enum: [...schema.enum, null] } : {}) });
const id = { ...text, pattern: ASSET_PROFILE_ID_PATTERN }, uuid = { ...text, format: "uuid" };
const time = { ...text, format: "date-time" }, digest = { ...text, pattern: "^[a-f0-9]{64}$" };
const operationId = { ...text, pattern: ASSET_PROFILE_OPERATION_PATTERN };
const count: SchemaObject = { type: "integer", minimum: 0, maximum: 2147483647 };
const positive = { ...count, minimum: 1 }, flag: SchemaObject = { type: "boolean" };
const money: SchemaObject = { type: "number", minimum: 0, maximum: 9999999999.99, multipleOf: 0.01 };
const amount = nullable({ type: "number", multipleOf: 0.01 });
const currency = values(...RENTAL_CURRENCY_CODES);
const target = { orderId: id, insuranceId: uuid, caseId: id };
const source = object({ inspectionId: id, exceptionIndex: count });
const material = { materialId: digest, contentHash: digest };
const common = { operationId, expectedRevision: { ...count, maximum: 2147483646 }, sourceVersion: digest,
  confirmed: { ...flag, enum: [true] }, reason };
const action = values(...INSURANCE_CLAIM_ACTIONS), state = values(...INSURANCE_CLAIM_STATES);
const history = objectOf({ revision: positive, recordedAt: time, requestId: uuid, reason, state, evidenceReference: reason,
  action: values(...INSURANCE_CLAIM_ACTIONS, "verify_payment", "observation", "unknown") },
  ["revision", "recordedAt", "action", "requestId"], false);
const check = { requestId: uuid, transactionId: reference, transactionVersion: digest };
const transaction = object({ ...check, direction: values("payment", "recovery"), occurredAt: time,
  amount: { ...money, exclusiveMinimum: true }, currency, originalTransactionId: nullable(reference),
  beneficiary: values("tenant", "order_customer", "repairer"), recipientId: reference,
  evidenceReference: reason, authorityReference: reason, verifiedAt: nullable(time) });
export const RENTAL_INSURANCE_CLAIM_SCHEMAS: Record<string, SchemaObject> = {
  InsuranceClaimSubmission: object({ ...common, action, recipient: reference, permissionReference: reason,
    requirementId: nullable(reference), materials: { ...arrayOf(object(material)), minItems: 1, maxItems: 50, uniqueItems: true } }),
  InsuranceClaimVerify: object({ ...common, ...check }),
  InsuranceClaimOriginal: { oneOf: [object({ status: values("unknown"), retryable: { ...flag, enum: [false] } }),
    object({ ...target, operationId, status: values("committed"), revision: positive, recordedAt: time, requestId: uuid,
      action: values(...INSURANCE_CLAIM_ACTIONS, "verify_payment") })] },
  InsuranceClaimDetail: object({ ...target, revision: count, sourceVersion: digest, caseRevision: positive, insuranceRevision: positive,
    incidentAt: nullable(time), losses: arrayOf(object({ source, allocationId: id, itemGroupId: id, assetId: nullable(id),
      quantity: positive, assessed: nullable(money), customerCharge: nullable(money), waiverReduction: nullable(money) })),
    policy: nullable(object({ policyNo: reference, policyVersion: reference, currency, sumInsured: money, deductible: money })),
    recipient: nullable(object({ id: reference, name: text })), materials: arrayOf(object({ ...material, source })),
    allowed: arrayOf(action), gaps: arrayOf(text), canVerify: flag, canQuery: flag, latestRequestId: nullable(uuid),
    pending: nullable(object({ requestId: uuid, action, status: values("dispatching", "unknown") })),
    decision: nullable(object({ externalClaimId: reference, state, requirementId: nullable(reference), approved: nullable(money),
      reason, observedAt: time, decisions: arrayOf(object({ source, amount: money, decisionReference: reason })) })),
    history: arrayOf(history), remainingLimit: nullable(money), payments: arrayOf(transaction),
    verified: nullable(object({ tenant: amount, order_customer: amount, repairer: amount })),
    reconciliation: nullable(object({ assessed: amount, customerCharge: amount, verifiedTenantPayment: amount,
      reviewRequired: flag, reasons: arrayOf(text) })) })
};

const path = "/api/rental/v1/orders/{orderId}/insurance/{insuranceId}/claims/{caseId}";
const read = { tag: "RentalCore", permissions: [INSURANCE_VIEW, CLAIM_VIEW, "rental-os:order:view"], permissionMode: "all" as const };
const key = { name: "Idempotency-Key", in: "header" as const, required: true, schema: operationId };
export const RENTAL_INSURANCE_CLAIM_OPERATIONS: ContractOperation[] = [
  { ...read, method: "get", path, operationId: "getRentalInsuranceClaim", responseSchema: "InsuranceClaimDetail",
    summary: "按原事件时段核受损份额、材料、保障和累计额度，赔款另核权限" },
  { ...read, method: "get", path: path + "/operations/{operationId}", operationId: "getRentalInsuranceClaimReceipt",
    responseSchema: "InsuranceClaimOriginal", summary: "仅核本人原报案或核款收据" },
  { ...read, method: "post", path: path + "/submit", operationId: "submitRentalInsuranceClaim", successStatus: 200,
    permissions: [...read.permissions, CLAIM_SUBMIT], parameters: [key], requestSchema: "InsuranceClaimSubmission",
    responseSchema: "InsuranceClaimOriginal", summary: "提交报案、补件或重开原申请，受理不代表已获赔" },
  { ...read, method: "post", path: path + "/verify-payment", operationId: "verifyRentalInsuranceClaimPayment", successStatus: 200,
    permissions: [...read.permissions, CLAIM_VERIFY], parameters: [key], requestSchema: "InsuranceClaimVerify",
    responseSchema: "InsuranceClaimOriginal", summary: "按原受益方核对赔付或追回交易，保留所有原收退款" },
  { ...read, method: "post", path: path + "/requests/{requestId}/query", operationId: "queryRentalInsuranceClaim", successStatus: 200,
    responseSchema: "InsuranceClaimDetail", summary: "另核报案或核款权，仅查询已登记的同一外部申请" }
];
