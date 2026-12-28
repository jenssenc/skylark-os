/** 原收据先经客户业务端口核权。官网再匹配本次决定方向，回链只带同次收据内的合同和对客记录定位。 */
import { ClientError, type ClientOperationResult } from "@rental-os/platform-client-contracts";
import type { ExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";

const names = { incident_draft: "异常准备材料", incident: "异常报告", change_request: "变更申请", policy: "保单登记",
  claim: "索赔", emergency: "应急保全", disposition: "数量处置" };
type Kind = keyof typeof names;
type Prepare = Extract<keyof ExceptionsClientPort, `prepare${string}`>;
// 同一服务动作可表示相反的决定。状态取当次收据，不能拿现时状态或按钮文字代替。
export const aftercare = {
  "save-transport-incident-draft": ["prepareIncidentSave", "incident_draft", "draft", "order"],
  "edit-transport-incident-draft": ["prepareIncidentEdit", "incident_draft", "draft", "record"],
  "submit-transport-incident-draft": ["prepareIncidentSubmit", "incident_draft", "submitted", "record"],
  "withdraw-transport-incident-draft": ["prepareIncidentWithdraw", "incident_draft", "withdrawn", "record"],
  "report-transport-incident": ["prepareReport", "incident", "open", "order"],
  "save-transport-change": ["prepareChangeSave", "change_request", "draft", "order"],
  "submit-transport-change": ["prepareChangeSubmit", "change_request", "submitted", "record"],
  "refresh-transport-change": ["prepareChangeRefresh", "change_request", "draft", "record"],
  "withdraw-transport-change": ["prepareChangeWithdraw", "change_request", "withdrawn", "record"],
  "accept-transport-change-agreement": ["prepareChangeAgreementAccept", "change_request", "agreement_accepted", "record"],
  "reject-transport-change-agreement": ["prepareChangeAgreementReject", "change_request", "reviewing", "record"],
  "save-transport-insurance": ["prepareInsuranceSave", "policy", "draft", "order"],
  "withdraw-transport-insurance": ["prepareInsuranceWithdraw", "policy", "withdrawn", "record"],
  "supplement-transport-insurance": ["prepareInsuranceSupplement", "incident", "open", "record"],
  "submit-transport-claim": ["prepareClaimSubmit", "claim", "submitted", "incident"],
  "accept-transport-claim": ["prepareClaimAccept", "claim", "confirmed", "record"],
  "reject-transport-claim": ["prepareClaimReject", "claim", "rejected", "record"],
  "withdraw-transport-claim": ["prepareClaimWithdraw", "claim", "withdrawn", "record"],
  "confirm-transport-emergency": ["prepareEmergencyConfirm", "emergency", "confirmed", "record"],
  "dispute-transport-emergency": ["prepareEmergencyDispute", "emergency", "disputed", "record"],
  "accept-transport-disposition": ["prepareAccept", "disposition", "accepted", "record"],
  "reject-transport-disposition": ["prepareReject", "disposition", "rejected", "record"],
  "confirm-origin-return": ["prepareOriginReturn", "disposition", "executed", "record"],
  "confirm-reverse-return": ["prepareReverseReturn", "disposition", "executed", "record"]
} as const satisfies Record<string, readonly [Prepare, Kind, string, "order" | "incident" | "record"]>;
export const aftercareAction = (id: string): id is keyof typeof aftercare => Object.hasOwn(aftercare, id);
export function aftercareTargetLabel(id: keyof typeof aftercare) {
  const [,kind,,target] = aftercare[id];
  return target === "incident" ? "原异常" : target === "order" ? "运输合同" : names[kind];
}
export function aftercareGroup(id: string) {
  if (!aftercareAction(id)) return;
  const [,kind,,target] = aftercare[id];
  return target === "record" ? kind : target === "order" && (kind === "incident_draft" || kind === "incident") ? "incident-report" : id;
}

const key = Symbol("aftercare-result");
interface Row { id: string; kind: string; revision: number; state: string }
interface Destination { kind: Kind; label: string; id: string; revision: number; orderId: string }
export function aftercareResult(value: ClientOperationResult) {
  if (value.status === "recorded" && value.reference.coreId === "multimodal" && aftercareAction(value.reference.actionId))
    return (value as ClientOperationResult & { [key]?: Destination })[key];
}

export function checkedAftercare(value: Extract<ClientOperationResult, { status: "recorded" }>,
  receipt: { orderId: string; incidentId?: string | null; records: Row[] }): ClientOperationResult {
  const { actionId, targetId } = value.reference;
  if (!aftercareAction(actionId)) throw new ClientError("unavailable");
  const [,kind,state,target] = aftercare[actionId];
  const single = (expected: Kind, state: string, id?: string) => {
    // 处置可能同时更新被接替的旧方案。只认本次指定的处置编号。
    const rows = receipt.records.filter(item => item.kind === expected && (!id || item.id === id));
    if (rows.length !== 1 || rows[0].state !== state) throw new ClientError("unavailable");
    const row = rows[0];
    return { kind: expected, id: row.id, revision: row.revision, label: names[expected], orderId: receipt.orderId };
  };
  if (target === "order" && receipt.orderId !== targetId || target === "incident" && receipt.incidentId !== targetId)
    throw new ClientError("unavailable");
  const saved = single(kind, state, target === "record" ? targetId : undefined);
  const destination = actionId === "submit-transport-incident-draft" ? single("incident", "open") : saved;
  const verified = { ...value, [key]: destination };
  if (actionId === "supplement-transport-insurance")
    return { ...verified, message: "本次保险补件已交给合同企业。请回到原异常核对本人补件、保险人回复和后续进度。" };
  if (actionId === "submit-transport-claim")
    return { ...verified, message: "索赔申请已记录。请查原索赔核对责任认定、赔付方案及费用，实际到账以收款回单为准。" };
  if (actionId === "accept-transport-claim")
    return { ...verified, message: "本版赔付方案已确认。请在原索赔中核对费用和核销进度，实际到账以收款回单为准。" };
  if (actionId === "dispute-transport-emergency")
    return { ...verified, message: "本次保全争议已登记。请从原保全记录核对争议与后续处理。" };
  if (actionId === "confirm-transport-emergency")
    return { ...verified, message: "本次保全事实已确认。企业核结、货物处置、合同变更和费用请分别核对。" };
  return verified;
}
