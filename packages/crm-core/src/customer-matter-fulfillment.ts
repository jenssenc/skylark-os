/** 履约只核已登记答复或正式行业交付依据。说明、渠道受理和待办状态均不产生交付事实。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmError } from "./contracts";
import { CrmMatterFulfillmentSchema, type CrmMatter, type CrmMatterFulfillmentInput, type CrmMatterRequestFollowup,
  type CrmMatterRequestObservation } from "./customer-matter-contracts";
import type { CrmMatterUnit } from "./customer-matter-service";

export async function verifyCrmMatterProgress(unit: CrmMatterUnit, current: CrmMatter,
  input: Extract<CrmMatterFulfillmentInput, { kind: "progress" }>, now: string) {
  if (current.commitment?.revision && input.revision <= current.commitment.revision)
    throw new CrmError("state_conflict", "所选答复早于本次承诺，请核对本次承诺后的实际答复");
  const version = current.revision === input.revision ? current
    : input.revision < current.revision ? (await unit.history(current.id, input.revision + 1, 1))[0]?.matter : undefined;
  const reply = version?.lastReply;
  if (!reply || version?.revision !== input.revision || reply.id !== input.replyId || reply.revision !== input.revision
    || reply.at < current.source.occurredAt || reply.at > now)
    throw new CrmError("revision_conflict", "未核到选定的原答复及修订，请重新选择实际答复");
  if (reply.channel === "message") {
    const proof = await unit.messageEvidence?.(reply);
    if (!proof || !reply.outreach || proof.intentId !== reply.outreach.intentId || proof.at < reply.at || proof.at > now)
      throw new CrmError("state_conflict", "原消息送达及相应依据仍待核，渠道受理不能履行答复承诺");
    return CrmMatterFulfillmentSchema.options[0].parse({ ...input, at: proof.at, proof: { kind: "message", ...proof } });
  }
  if (!reply.activity) throw new CrmError("state_conflict", "请为实际答复核对原沟通及修订，答复说明不能单独证明已回复");
  await unit.checkActivity(reply.activity, reply.at, reply.channel);
  return CrmMatterFulfillmentSchema.options[0].parse({ ...input, at: reply.at, proof: { kind: "activity", activity: reply.activity } });
}

export async function verifyCrmMatterFulfillment(unit: CrmMatterUnit, current: CrmMatter, input: CrmMatterFulfillmentInput,
  now: string, tenantId: string, observe: (item: CrmMatterRequestFollowup) => Promise<CrmMatterRequestObservation>) {
  if (current.commitment?.kind && current.commitment.kind !== input.kind)
    throw new CrmError("state_conflict", "所选依据与原承诺的交付类型不符，请核对原承诺");
  if (input.kind === "progress") return verifyCrmMatterProgress(unit, current, input, now);
  const item = current.requests?.find(row => row.id === input.requestId && row.requiredResult);
  if (!item || item.disposition?.kind === "withdrawn" || item.source.tenantId !== tenantId)
    throw new CrmError("state_conflict", "请核对本事项必须取得结果的原请求，撤回和完成待办不能证明交付");
  const value = await observe(item);
  if (value.status !== "observed" || value.state !== "answered" || !value.delivery)
    throw new CrmError("state_conflict", "未核到正式原业务交付结果，保留承诺和索赔追办");
  if (value.source.revision !== input.expectedSourceRevision || value.delivery.source.tenantId !== tenantId
    || requestFingerprint(value.delivery.source) !== requestFingerprint(input.expectedResult)
    || value.delivery.at < current.source.occurredAt || value.delivery.at > value.observedAt || value.observedAt > now)
    throw new CrmError("revision_conflict", "原业务交付结果或修订已变化，请重新核对");
  return CrmMatterFulfillmentSchema.options[1].parse({ ...input, source: value.source, at: value.delivery.at });
}
