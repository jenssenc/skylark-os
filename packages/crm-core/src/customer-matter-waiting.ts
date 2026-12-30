/** 原类别等待的逐项解除依据留在原事项及收据。岗位请求沿原项核实，不另建派工、结果或待办。 */
import { CrmError } from "./contracts";
import { crmMatterRequestPending, type CrmMatter, type CrmMatterRequestFollowup, type CrmMatterWaitingInput,
  type CrmMatterWaitingDisposition } from "./customer-matter-contracts";
import type { CrmMatterUnit } from "./customer-matter-service";

type VerifyRequest = (item: CrmMatterRequestFollowup) => Promise<void>;

async function verifyBasis(unit: CrmMatterUnit, current: CrmMatter, input: CrmMatterWaitingInput, verify: VerifyRequest) {
  const { basis } = input;
  if (basis.kind === "communication") {
    if (input.target === "business_result" && basis.disposition === "independent")
      throw new CrmError("state_conflict", "原业务结果仍待核，请选原结果处置或核客户撤回依据，不能凭独立解决跳过");
    await unit.checkActivity(basis.activity, input.at);
    return;
  }
  const item = current.requests?.find(row => row.id === basis.requestId), disposition = item?.disposition;
  if (!item || !disposition || crmMatterRequestPending(item) || input.target !== "blocker" && item.waitingFor !== input.target)
    throw new CrmError("state_conflict", "岗位请求 " + basis.requestId + " 的原分项处置仍待核，不能据类别推断已解除");
  if (item.source.revision !== basis.expectedSourceRevision || disposition.at !== basis.expectedDispositionAt
    || disposition.kind !== basis.expectedDispositionKind || input.at < disposition.at)
    throw new CrmError("revision_conflict", "岗位请求 " + item.id + " 的原修订或处置依据已变化，请重读原项");
  await verify(item);
}

export async function releaseCrmMatterWaiting(unit: CrmMatterUnit, current: CrmMatter, next: CrmMatter,
  input: CrmMatterWaitingInput, by: string, now: string, verify: VerifyRequest) {
  if (!unit.waitingDispositionsAvailable) throw new CrmError("state_conflict", "逐项解除等待的数据版本尚未准备，请保留原追办");
  if (input.at < current.source.occurredAt || input.at > now)
    throw new CrmError("state_conflict", "解除依据时间须在原沟通之后且不晚于当前时间");
  if (input.target === "blocker") {
    const pending = current.requests?.find(crmMatterRequestPending);
    if (!current.blocker || current.waitingFor?.length || pending)
      throw new CrmError("state_conflict", "仍有分项等待" + (pending ? "或岗位请求 " + pending.id : "") + "，请先逐项核实，不能一并清除阻碍");
  } else if (!current.waitingFor?.includes(input.target))
    throw new CrmError("revision_conflict", "等待 " + input.target + " 已变化，请核原项及本次处置，不重复解除");
  await verifyBasis(unit, current, input, verify);
  const decision: CrmMatterWaitingDisposition = { ...input, expectedRevision: current.revision, by, recordedAt: now,
    blocker: input.target === "blocker" ? current.blocker : undefined };
  if (input.target === "blocker") delete next.blocker;
  else {
    const remaining = next.waitingFor?.filter(code => code !== input.target);
    next.waitingFor = remaining?.length ? remaining : undefined;
  }
  next.waitingDispositions = [...(current.waitingDispositions ?? []).filter(row => row.target !== input.target), decision];
  return decision;
}

export async function verifyCrmMatterWaiting(unit: CrmMatterUnit, current: CrmMatter, verify: VerifyRequest) {
  const decisions = current.waitingDispositions ?? [];
  if (decisions.length && !unit.waitingDispositionsAvailable)
    throw new CrmError("state_conflict", "逐项等待依据的数据版本未准备，请保留原追办");
  if (new Set(decisions.map(row => row.target)).size !== decisions.length)
    throw new CrmError("state_conflict", "原等待解除依据存在重复，请先核对原事项");
  for (const decision of decisions) {
    try { await verifyBasis(unit, current, decision, verify); }
    catch (error) {
      if (!(error instanceof CrmError)) throw error;
      throw new CrmError(error.code, "等待 " + decision.target + " 的解除依据待核，请保留追办。" + error.message);
    }
  }
}

// 明确依赖原请求的解除才随原请求恢复。其他类别、其他请求及承诺不联动。
export function restoreCrmMatterWaiting(current: CrmMatter, next: CrmMatter, requestId: string) {
  const dependent = current.waitingDispositions?.filter(row => row.basis.kind === "request" && row.basis.requestId === requestId) ?? [];
  for (const decision of dependent) {
    if (decision.target === "blocker") next.blocker ??= decision.blocker;
    else next.waitingFor = [...new Set([...(next.waitingFor ?? []), decision.target])];
  }
  const remaining = current.waitingDispositions?.filter(row => !dependent.includes(row));
  next.waitingDispositions = remaining?.length ? remaining : undefined;
}
