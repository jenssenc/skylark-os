/** 订单和经营期间共用逐项损失说明。订单原款总额与明确分款分别列示，旧期间可省略整个可选投影。 */
import type { AssetCompensation, AssetCompensationFund, AssetCompensationPartner } from "./asset-accounting-compensation";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { objectOf, type SchemaObject } from "./http-openapi-contract";

const obj = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const arr = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const en = (...values: string[]): SchemaObject => ({ type: "string", enum: values });
const id: SchemaObject = { type: "string", pattern: ASSET_PROFILE_ID_PATTERN };
const text: SchemaObject = { type: "string", minLength: 1 };
const at: SchemaObject = { type: "string", format: "date-time" };
const version: SchemaObject = { type: "integer", minimum: 1 };
const amount: SchemaObject = { type: "number", multipleOf: 0.01 };
const token: SchemaObject = { type: "string", pattern: "^[a-f0-9]{64}$" };
const origin = obj({ inspectionId: id, exceptionIndex: { type: "integer", minimum: 0 } });
const fund = obj({ eventId: id, originalEventId: nullable(id), instrument: en("rental", "deposit", "preauthorization"),
  action: en("receipt", "capture", "refund"), currency: text, occurredAt: at, recordedAt: at, orderAmount: amount,
  allocatedAmount: nullable({ ...amount, description: "本项原款份额。明确排除整笔款项时为 0，未能核验时为 null。" }),
  linkRevision: nullable(version), gaps: arr(text),
  linkRecordedAt: nullable(at), linkVersion: nullable(token),
  receipt: nullable(obj({ kind: en("online_payment", "online_refund", "offline_registration", "offline_disposition"),
    id, originalId: nullable(id), revision: nullable(version), status: text })),
  accounting: en("original_recorded_funds", "simulation_or_unverified_not_real_funds"),
  allocations: arr(obj({ revision: version, recordedAt: at, amount, purpose: en("same_loss", "independent_cost"), contractReference: text }))
} satisfies Record<keyof AssetCompensationFund, SchemaObject>);
const partnerFields = { agreementId: id, settlementId: id, lineId: id, revision: version,
  deduction: obj({ sourceId: id, key: text, revision: text }), amount, recordedAt: at, confirmed: { type: "boolean" }, gaps: arr(text),
  basisRecordedAt: nullable(at)
} satisfies Record<keyof AssetCompensationPartner, SchemaObject>;
const partner = objectOf(partnerFields, Object.keys(partnerFields).filter(key => key !== "basisRecordedAt"), false);
const compensationFields = { orderId: id, source: origin, inspectionRevision: version, caseId: nullable(id),
  caseRevision: nullable(version), caseSourceVersion: token, target: nullable(obj({ kind: en("asset", "lot"), id })),
  allocationId: nullable(id), quantity: nullable(version), locationId: id, currency: text, incidentAt: nullable(at),
  incidentRecordedAt: nullable(at),
  incidentNotBefore: nullable(at), discoveredAt: at, recordedAt: nullable(at),
  review: nullable(en("pending", "approved", "rejected")), reviewedAt: nullable(at),
  waiver: nullable(obj({ decision: en("covered", "excluded"), occurrenceId: nullable(id),
    termsVersion: nullable(text), customerCeiling: nullable(amount) })),
  liability: nullable(en("customer", "normal_wear", "lessor", "third_party", "undetermined")),
  response: nullable(en("not_required", "pending", "confirmed", "disputed")), assessed: nullable(amount), approved: nullable(amount),
  chargeNet: nullable(amount), charges: arr(obj({ code: text, amount })),
  changes: arr(obj({ key: text, amount, occurredAt: nullable(at), recordedAt: at })), funds: arr(fund),
  partner: nullable(arr(partner)), gaps: arr(text), sourceVersion: token
} satisfies Record<keyof AssetCompensation, SchemaObject>;
export const ASSET_COMPENSATION_SCHEMA = objectOf(compensationFields,
  Object.keys(compensationFields).filter(key => !["review", "reviewedAt", "waiver"].includes(key)), false);
