/** 固定组合版本只读经营归属。成员可沿已获权期间条目回到原件，组合层按原币和税口径汇总。 */
import { ASSET_ACCOUNTING_VIEW, ASSET_PERIOD_METRICS, type AssetPeriodAmounts } from "./asset-accounting-period";
import { ASSET_REPORT_BASES } from "./asset-accounting-report";
import { COMPOSITION_ACCOUNTING_GAPS, type CompositionAccountingEntry, type CompositionAccountingMember,
  type CompositionAccountingView } from "./composition-accounting";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import { objectOf, ref, type ContractOperation, type SchemaObject } from "./http-openapi-contract";

const object = (fields: Record<string, SchemaObject>) => objectOf(fields, Object.keys(fields), false);
const list = (items: SchemaObject): SchemaObject => ({ type: "array", items });
const text = (maxLength: number): SchemaObject => ({ type: "string", minLength: 1, maxLength });
const date = { type: "string", format: "date-time" };
const month = { type: "string", pattern: "^[1-9][0-9]{3}-(0[1-9]|1[0-2])$" };
const basis = { type: "string", enum: [...ASSET_REPORT_BASES] };
const revision = { type: "integer", minimum: 1, maximum: 200 };
const taxBasis = { type: "string", enum: ["tax_included", "unspecified"] };
const currency = { type: "string", enum: [...RENTAL_CURRENCY_CODES] };
const amount = { type: "number", multipleOf: 0.01 };
const metrics: (keyof AssetPeriodAmounts)[] = [...ASSET_PERIOD_METRICS, "contribution", "afterDepreciation", "netCash"];
const amounts = object(Object.fromEntries(metrics.map(key => [key, { ...amount, nullable: true }])));
const gaps = list(text(200));
const entry = object({
  source: { type: "string", enum: ["order", "receipt", "work_order", "depreciation", "disposal"] },
  sourceId: text(191), key: text(2048), revision: text(128), metric: { type: "string", enum: [...ASSET_PERIOD_METRICS] },
  amount, occurredAt: date, recordedAt: date, month, recordedMonth: month, taxBasis
} satisfies Record<keyof CompositionAccountingEntry, SchemaObject>);
const memberFields = {
  source: ref("CompositionMemberSource"), quantity: { type: "integer", minimum: 1, maximum: 10_000_000 }, currency,
  periodVersion: { type: "integer", minimum: 0, nullable: true }, observedAt: { ...date, nullable: true },
  interval: { ...object({ startAt: date, endAt: date }), nullable: true }, entries: list(entry),
  unassigned: list(object({ entry, reason: { type: "string", enum: [...COMPOSITION_ACCOUNTING_GAPS] } })), gaps
} satisfies Record<keyof CompositionAccountingMember, SchemaObject>;
const member = objectOf(memberFields, Object.keys(memberFields).filter(key => key !== "currency"), false);

export const compositionAccountingSchema = object({
  id: { type: "string", format: "uuid" }, revision, headRevision: revision, label: text(200),
  effectiveFrom: date, effectiveTo: { ...date, nullable: true }, recordedAt: date, month, basis,
  startAt: date, endAt: date, timeZone: text(100), observedAt: date, members: { ...list(member), minItems: 1, maxItems: 30 },
  groups: list(object({ currency, taxBasis, amounts })), gaps
} satisfies Record<keyof CompositionAccountingView, SchemaObject>);

export const compositionAccountingOperation: ContractOperation = {
  method: "get", path: "/api/rental/v1/fixed-compositions/{id}/accounting", operationId: "fixedCompositionAccounting",
  tag: "RentalCore", summary: "逐版复核固定组合、历史成员和原期间权限，只累计当时可核的组合份额",
  permissions: [ASSET_ACCOUNTING_VIEW], responseSchema: "CompositionAccountingView",
  parameters: [
    { name: "revision", in: "query", required: true, schema: revision, description: "登记或重组产生的成员版本" },
    { name: "month", in: "query", required: true, schema: month },
    { name: "basis", in: "query", schema: { ...basis, default: "current" } }
  ]
};
