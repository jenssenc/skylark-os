/** 同一合法主关联下，由两项本人事项的当前负责人确认接收一项追办。原岗位请求与承诺独立保留。 */
import { coreObjectKey } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmError } from "./contracts";
import { CrmMatterContinuationSchema, CrmMatterSchema, crmMatterRequestPending, type ChangeCrmMatter,
  type CrmMatter, type CrmMatterRequestFollowup } from "./customer-matter-contracts";
import type { CrmMatterUnit } from "./customer-matter-service";

const sameScope = (left: CrmMatter, right: CrmMatter) => left.scope.objectType === right.scope.objectType && left.scope.objectId === right.scope.objectId;
const awaiting = (row: CrmMatter) => row.handoff && row.handoff.state !== "accepted";

export async function acceptCrmMatterContinuation(unit: CrmMatterUnit, current: CrmMatter, next: CrmMatter,
  command: Extract<ChangeCrmMatter, { action: "request_transfer" }>, by: string, at: string) {
  if (!unit.continuationsAvailable) throw new CrmError("state_conflict", "当前数据版本未准备另案承接，请保留原追办");
  const item = current.requests?.find(row => row.id === command.requestId);
  if (!item || item.disposition || current.id === command.targetMatterId)
    throw new CrmError("revision_conflict", "请选择仍在追办的原项和另一项本人事项");
  const target = await unit.read(command.targetMatterId);
  if (!target || !sameScope(current, target) || current.ownerId !== by || target.ownerId !== by)
    throw new CrmError("not_found", "接收事项不在当前本人及主关联范围，请保留原追办");
  if (target.revision !== command.expectedTargetRevision) throw new CrmError("revision_conflict", "接收事项已变化，请重新核对当前接收去向");
  if (target.state !== "open" || awaiting(current) || awaiting(target) || target.revision >= Number.MAX_SAFE_INTEGER)
    throw new CrmError("state_conflict", "接收事项未在办或责任尚待接手，请保留原追办");
  // 原操作按成员隔离，继承的追办和接收编号仍须在各自原事项内唯一。
  if ([...(current.continuations ?? []), ...(target.continuations ?? [])].some(row => row.operationId === command.operationId)
    || target.requests?.some(row => row.id === command.operationId || coreObjectKey(row.source) === coreObjectKey(item.source)))
    throw new CrmError("state_conflict", "原请求或接收定位已有记录，请核对两边原记录，不能重复登记");
  // 复开原事项不撤销此前接收。重选去向前先核已有接收项，防止并行复制同一追办。
  for (const previous of current.continuations ?? []) {
    if (previous.source.matterId !== current.id || previous.source.requestId !== item.id) continue;
    const destination = await unit.read(previous.target.matterId);
    const prior = destination?.requests?.find(row => row.id === previous.target.requestId);
    if (!prior || crmMatterRequestPending(prior) || prior.disposition?.kind === "transferred" && !prior.disposition.result)
      throw new CrmError("state_conflict", "此前接收项仍需核对，不能重复交往另一事项");
  }
  const continuation = CrmMatterContinuationSchema.parse({ operationId: command.operationId, scope: current.scope,
    source: { matterId: current.id, requestId: item.id, expectedRevision: current.revision, revision: next.revision },
    target: { matterId: target.id, requestId: command.operationId, expectedRevision: target.revision, revision: target.revision + 1 },
    acceptedBy: by, at, basis: command.basis });
  const { id: _id, recordedAt: _at, recordedBy: _by, disposition: _disposition, ...request } = item;
  return { continuation, source: CrmMatterSchema.parse({ ...next,
    requests: current.requests!.map(row => row.id !== item.id ? row : { ...row, disposition: { kind: "transferred",
      continuationId: command.operationId, by, at, reason: command.reason } }),
    continuations: [...(current.continuations ?? []), continuation] }),
  target: CrmMatterSchema.parse({ ...target, revision: target.revision + 1, updatedAt: at,
    requests: [...(target.requests ?? []), { ...request, id: command.operationId, recordedBy: by, recordedAt: at }],
    continuations: [...(target.continuations ?? []), continuation] }) };
}

/** 结案仍核当前接收事项，历史接收记录不能掩盖失权、无人接手或缺失的必需原结果。 */
export async function verifyCrmMatterContinuation(unit: CrmMatterUnit, current: CrmMatter, item: CrmMatterRequestFollowup) {
  const link = current.continuations?.find(row => row.operationId === item.disposition?.continuationId
    && row.source.matterId === current.id && row.source.requestId === item.id);
  const target = link && await unit.read(link.target.matterId);
  const counterpart = target?.continuations?.find(row => row.operationId === link!.operationId);
  const received = target?.requests?.find(row => row.id === link!.target.requestId);
  if (!link || !target || !sameScope(current, target) || awaiting(target) || !counterpart || !received
    || current.revision < link.source.revision || target.revision < link.target.revision
    || coreObjectKey(received.source) !== coreObjectKey(item.source) || received.source.revision !== item.source.revision
    || received.requiredResult !== item.requiredResult || received.dueAt !== item.dueAt || received.waitingFor !== item.waitingFor
    || requestFingerprint([link]) !== requestFingerprint([counterpart]))
    throw new CrmError("revision_conflict", "未核齐另案接收依据和当前责任，请保留原追办");
}
