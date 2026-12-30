/** 本人周期协议沿正式 SDK。原键仅保存协议版本，断线只查原操作，不重新确认或换键。 */
import { createRentalMiniProgramCycleApi, matchesCycleRefusal, type RentalCycleAgreement, type RentalCycleRenewalPreview } from "@rental-os/rental-core/clients/miniprogram";
import { request } from "../core/http";
import { contextVersion, currentSession, principalVersion } from "../core/session";
import { newKey } from "../core/keys";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../core/storage";

export const cycles = createRentalMiniProgramCycleApi({ request });
// 旧引用只对应首次确认。续约额外绑定原单，原申请状态与后续付款结果分别核对。
type Reference = { operationId: string; agreementId: string; revision: number; planHash: string; orderId?: string };
export const cycleId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/u.test(value);
function identity() {
  const session = currentSession();
  return session?.tenantCode && session.serviceCode && session.customer.customerType === "personal"
    ? JSON.stringify([session.tenantCode, session.serviceCode, session.customer.customerId]) : "";
}
export function captureCycle() {
  const scope = identity(), version = contextVersion(), principal = principalVersion();
  if (!scope) throw new Error("请以本人身份进入当前服务");
  const key = STORAGE_KEYS.actionKeys + ":cycle:" + scope;
  const current = () => scope === identity() && version === contextVersion() && principal === principalVersion();
  const pending = () => {
    const ref = readRequiredStorage(key) as Reference | undefined;
    if (ref === undefined) return;
    if (!ref || (ref.orderId === undefined ? Object.keys(ref).length !== 4 : !cycleId(ref.orderId) || Object.keys(ref).length !== 5)
      || typeof ref.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(ref.operationId)
      || !cycleId(ref.agreementId) || !Number.isSafeInteger(ref.revision) || ref.revision < 1 || typeof ref.planHash !== "string"
      || !/^[a-f0-9]{64}$/u.test(ref.planHash)) throw new Error("周期原操作引用无法读取，请保留原记录核对");
    return ref;
  };
  const run = async (visible: () => boolean, input?: { view: RentalCycleAgreement; wholePeriod: boolean; enterpriseAccepted?: boolean; renewal?: RentalCycleRenewalPreview }, expected?: string) => {
    const check = () => { if (!current() || !visible()) throw new Error("本人、服务或页面已变化"); };
    check();
    const saved = pending();
    if (input ? !!saved : !saved || saved.operationId !== expected) throw new Error("请先核对周期原操作");
    const renewal = input?.renewal;
    if (input && (Boolean(input.view.plan.enterprisePayer) !== Boolean(input.enterpriseAccepted)
      || renewal && input.view.plan.enterprisePayer)) throw new Error("请核对企业合同及付款主体");
    const reference: Reference = input ? { operationId: newKey("cycle"), agreementId: input.view.agreementId,
      revision: input.view.revision, planHash: input.view.planHash, ...(renewal && { orderId: renewal.orderId }) } : saved!;
    if (input) writeRequiredStorage(key, reference);
    const verify = () => { check(); if (JSON.stringify(pending()) !== JSON.stringify(reference)) throw new Error("周期原操作已变化"); };
    verify();
    const { orderId, ...version } = reference;
    const acceptance = { ...version, acceptTerms: true as const, ...(input?.wholePeriod && { acceptWholePeriod: true as const }) };
    const result = !input ? await cycles.original(reference.operationId)
      : renewal ? await cycles.renew({ ...acceptance, newEndAt: renewal.newEndAt, previewHash: renewal.previewHash })
        : await cycles.confirm({ ...acceptance, ...(input.enterpriseAccepted && { acceptEnterprisePayer: true as const }) });
    verify();
    if (!orderId && result.state === "rejected" && matchesCycleRefusal(result, { ...version, action: "confirm" })) {
      removeStorage(key);
      if (pending()) throw new Error("原收据已读取，请继续核对原操作引用");
      throw new Error("原操作已拒绝，门店未能确认该租期的供给，未建立订单。");
    }
    if (result.state !== "committed" || result.action !== (orderId ? "renew" : "confirm") || result.operationId !== reference.operationId
      || result.agreementId !== reference.agreementId || result.planHash !== reference.planHash || result.revision !== reference.revision + 1
      || !cycleId(result.orderId) || orderId && (orderId !== result.orderId || !cycleId(result.extensionId)
        || result.extensionState !== "pending_payment" && result.extensionState !== "effective")) throw new Error("周期办理结果待核，请继续查询原操作");
    removeStorage(key);
    if (pending()) throw new Error("原收据已读取，请继续核对原操作引用");
    return result;
  };
  return { current, pending, run };
}
