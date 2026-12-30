/** 较早答复从原事项历史按号与创建修订核实。确认只追加当前修订，不倒写原答复或改变其他责任。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmError } from "./contracts";
import { CrmMatterCustomerConfirmationSchema, CrmMatterReplyConfirmationSchema, type ChangeCrmMatter,
  type CrmMatter, type CrmMatterReply } from "./customer-matter-contracts";
import type { CrmMatterUnit } from "./customer-matter-service";

const unconfirmed = ({ confirmation, ...reply }: CrmMatterReply) => reply;

export async function readCrmMatterReply(unit: CrmMatterUnit, matter: CrmMatter, replyId: string, expected?: number) {
  // 兼容旧调用只允许明确的最新答复，不能从缺少修订的请求猜测历史目标。
  const revision = expected ?? (matter.lastReply?.id === replyId ? matter.lastReply.revision : undefined);
  if (!revision || revision > matter.revision)
    throw new CrmError("revision_conflict", "请按原答复号及创建修订重新选择本事项答复");
  const origin = revision === matter.revision ? matter
    : revision < Number.MAX_SAFE_INTEGER ? (await unit.history(matter.id, revision + 1, 1))[0]?.matter : undefined;
  const reply = origin?.lastReply;
  if (!reply || origin?.id !== matter.id || origin.revision !== revision || reply.id !== replyId || reply.revision !== revision)
    throw new CrmError("revision_conflict", "未核到本事项选定的原答复及创建修订");
  let latest = matter.lastReply?.id === replyId ? matter.lastReply : undefined;
  // 旧版确认只在当时 lastReply 留存。沿原历史找该答复最后一次出现，不能因后来有答复而漏掉已有确认。
  let before = matter.revision < Number.MAX_SAFE_INTEGER ? matter.revision + 1 : undefined;
  while (!latest) {
    const entries = await unit.history(matter.id, before, 50);
    if (entries.some((entry, index) => entry.matter.id !== matter.id || entry.matter.revision > matter.revision
      || before !== undefined && entry.matter.revision >= before
      || index > 0 && entry.matter.revision >= entries[index - 1].matter.revision))
      throw new CrmError("revision_conflict", "原答复历史修订不连续可核，请保留确认待核");
    latest = entries.find(entry => entry.matter.revision >= revision && entry.matter.lastReply?.id === replyId)?.matter.lastReply;
    const tail = entries.at(-1)?.matter.revision;
    if (latest || tail === undefined || tail <= revision) break;
    before = tail;
  }
  if (!latest || requestFingerprint(unconfirmed(latest)) !== requestFingerprint(unconfirmed(reply)))
    throw new CrmError("revision_conflict", "原答复内容或对象与创建修订不符，请核原记录");
  const decisions = matter.replyConfirmations?.filter(row => row.replyId === replyId) ?? [];
  const decision = decisions[0];
  if (decisions.length > 1 || decision && (decision.replyRevision !== revision || decision.recipient !== reply.recipient
    || decision.expectedRevision >= matter.revision || decision.at < reply.at))
    throw new CrmError("state_conflict", "原答复客户确认依据与本事项修订不符，请先核原收据");
  const confirmation = decision && CrmMatterCustomerConfirmationSchema.parse({ by: decision.by, at: decision.at,
    recordedAt: decision.recordedAt, evidence: decision.evidence, activity: decision.activity });
  if (confirmation && latest.confirmation && requestFingerprint(confirmation) !== requestFingerprint(latest.confirmation))
    throw new CrmError("state_conflict", "原答复存在不一致的确认依据，请先核原收据");
  return { reply: { ...reply, confirmation: confirmation ?? latest.confirmation }, confirmationRecord: decision };
}

export async function confirmCrmMatterReply(unit: CrmMatterUnit, current: CrmMatter, next: CrmMatter,
  command: Extract<ChangeCrmMatter, { action: "reply_confirmation" }>, by: string, now: string) {
  if (command.replyRevision !== undefined && !unit.replyConfirmationsAvailable)
    throw new CrmError("state_conflict", "原答复逐条确认的数据版本尚未准备，请保留原确认待核");
  const { reply } = await readCrmMatterReply(unit, current, command.replyId, command.replyRevision);
  if (command.replyRecipient !== undefined && command.replyRecipient !== reply.recipient)
    throw new CrmError("revision_conflict", "所选答复对象与原答复不符，请重新核对确认对象");
  if (reply.confirmation) throw new CrmError("revision_conflict", "这条原答复已有客户确认，请按原号回查，不重复登记");
  if (command.at < reply.at || command.at > now)
    throw new CrmError("state_conflict", "客户确认时间须不早于所选答复且不晚于当前时间");
  if (reply.activity) await unit.checkActivity(reply.activity, reply.at, reply.channel);
  await unit.checkActivity(command.activity, command.at);
  const confirmation = CrmMatterCustomerConfirmationSchema.parse({ by, at: command.at, recordedAt: now,
    evidence: command.evidence, activity: command.activity });
  if (current.lastReply?.id === reply.id) next.lastReply = { ...current.lastReply, confirmation };
  if (!unit.replyConfirmationsAvailable) return;
  const result = CrmMatterReplyConfirmationSchema.parse({ ...confirmation, operationId: command.operationId,
    expectedRevision: current.revision, replyId: reply.id, replyRevision: reply.revision, recipient: reply.recipient });
  next.replyConfirmations = [...(current.replyConfirmations ?? []), result];
  return result;
}
