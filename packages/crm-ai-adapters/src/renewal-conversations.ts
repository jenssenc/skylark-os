/** 对话只定位原交办，和 Task 同事务追加。前一轮的批准及预算不能复用。 */
import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { aiTaskHasUnresolvedEffects } from '@rental-os/ai-native-server/task-observation';
import { AiTaskRepositoryError } from '@rental-os/ai-native-server/task-errors';
import { CRM_FOLLOWUP_PRESET, CRM_RENEWAL_SCENE, CrmFollowupBindingSchema, CrmRenewalConversationsSchema,
  type CrmRenewalConversations, type CrmRenewalPreparation } from '@rental-os/crm-core/contracts';

type Tx = Prisma.TransactionClient;
type Owner = { scopeId: string; ownerId: string; tenantId: string };
const scene = { capabilityCode: CRM_RENEWAL_SCENE.code, capabilityVersion: CRM_RENEWAL_SCENE.version };
const locator = ({ scopeId, ownerId }: Owner) => ({ scopeId, ownerId, ...scene });
const active = (owner: Owner) => ({ ...locator(owner), status: 'active', deletedAt: null });
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');
const denied = () => new AiTaskRepositoryError('AI_ACCESS_DENIED');

function binding(value: Prisma.JsonValue, owner: Owner) {
  const result = CrmFollowupBindingSchema.safeParse(value);
  if (!result.success || result.data.tenantId !== owner.tenantId || result.data.subjectId !== owner.ownerId) throw denied();
  return result.data;
}

export async function previousRenewalTurn(tx: Tx, owner: Owner, command: CrmRenewalPreparation,
  previous: { inputRef: string; inputHash: string; customerId: string }) {
  const ref = command.continuation;
  if (!ref || previous.customerId !== command.customerId) throw conflict();
  const head = await tx.aiConversation.findFirst({ where: { ...active(owner), id: ref.conversationId, revision: ref.revision } });
  if (!head?.activeTurnId) throw conflict();
  const original = binding(head.coreAiBinding, owner);
  if (original.templateDigest !== command.configuration.templateDigest
    || original.configurationRevision > command.configuration.configurationRevision) throw conflict();
  const turn = await tx.aiConversationTurn.findFirst({ where: { ...locator(owner), conversationId: head.id,
    id: head.activeTurnId, admissionRevision: head.revision - 1, originalRequestId: previous.inputRef, inputHash: previous.inputHash } });
  if (!turn || turn.originalRequestKey !== 'crm-renewal:' + turn.admissionKey) throw conflict();
  // 已结束的主任务仍可能有专业岗位在途或模型账待结清。
  const children = await tx.aiCollaborationDispatch.findMany({ where: { scopeId: owner.scopeId,
    collaborationId: ref.previousTaskId }, select: { taskId: true }, take: 8 });
  if (children.length > 7) throw conflict();
  for (const taskId of new Set([ref.previousTaskId, ...children.map(row => row.taskId)])) {
    if (await aiTaskHasUnresolvedEffects(tx, owner.scopeId, taskId,
      { kind: 'TENANT', tenantId: owner.tenantId, workspaceId: null })) throw conflict();
  }
  return head;
}

export async function registerRenewalTurn(tx: Tx, owner: Owner, command: CrmRenewalPreparation,
  input: { inputRef: string; inputHash: string; operationId: string; requestKey: string; at: Date },
  previous: Awaited<ReturnType<typeof previousRenewalTurn>> | undefined) {
  const { inputRef, inputHash, operationId, requestKey, at } = input;
  const { scopeId, tenantId, ownerId } = owner;
  const conversationId = previous?.id ?? randomUUID(), turnId = randomUUID();
  const revision = previous?.revision ?? 1;
  if (previous) {
    const claimed = await tx.aiConversation.updateMany({ where: { ...active(owner), id: conversationId,
      revision, activeTurnId: previous.activeTurnId }, data: { revision: { increment: 1 }, activeTurnId: turnId, updatedAt: at } });
    if (claimed.count !== 1) throw conflict();
  } else {
    if (command.continuation) throw conflict();
    const coreAiBinding = CrmFollowupBindingSchema.parse({ bindingVersion: 1, tenantId, subjectId: ownerId,
      audience: 'operator', ...CRM_FOLLOWUP_PRESET, ...command.configuration });
    await tx.aiConversation.create({ data: { ...active(owner), id: conversationId, coreAiBinding,
      revision: revision + 1, activeTurnId: turnId, createdAt: at, updatedAt: at } });
    await tx.aiConversationOperation.create({ data: { scopeId, ownerId, conversationId, operationKey: requestKey,
      operation: 'create', inputHash, revision, createdAt: at } });
  }
  await tx.aiConversationTurn.create({ data: { ...locator(owner), id: turnId, conversationId,
    admissionKey: operationId, admissionRevision: revision, inputHash, originalRequestId: inputRef,
    originalRequestKey: requestKey, createdAt: at } });
}

/** 游标从本人原集合查回。按建立时间翻页，追加轮次不会移动已有会话。 */
async function readPage(tx: Tx, owner: Owner, conversationId?: string, beforeId?: string) {
  if (conversationId) {
    const where = { ...locator(owner), conversationId, conversation: active(owner) };
    const anchor = beforeId && await tx.aiConversationTurn.findFirst({ where: { ...where, id: beforeId } });
    if (beforeId && !anchor) throw conflict();
    return tx.aiConversationTurn.findMany({ where: { ...where, ...(anchor && { admissionRevision: { lt: anchor.admissionRevision } }) },
      include: { conversation: true }, orderBy: { admissionRevision: 'desc' }, take: 11 });
  }
  const where = active(owner);
  const anchor = beforeId && await tx.aiConversation.findFirst({ where: { ...where, id: beforeId } });
  if (beforeId && !anchor) throw conflict();
  const heads = await tx.aiConversation.findMany({ where: { ...where, ...(anchor && { OR: [
    { createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }] }) },
    include: { turns: { where: locator(owner), orderBy: { admissionRevision: 'desc' }, take: 1 } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 11 });
  return heads.map(({ turns: [turn], ...conversation }) => {
    if (!turn || turn.id !== conversation.activeTurnId) throw conflict();
    return { ...turn, conversation };
  });
}

export async function renewalConversationsOn(tx: Tx, owner: Owner, query: { conversationId?: string; beforeId?: string },
  read: (taskId: string) => Promise<unknown>, clock: () => Date): Promise<CrmRenewalConversations> {
  const { scopeId, ownerId } = owner;
  const items: CrmRenewalConversations['items'] = [];
  const checked = clock();
  let until = checked.getTime() + 30000;
  const rows = await readPage(tx, owner, query.conversationId, query.beforeId);
  const tasks = await tx.aiTask.findMany({ where: { scopeId, ownerId, audience: 'OPERATOR', ownerKind: 'USER',
    archivedAt: null, sceneCode: scene.capabilityCode, sceneVersion: scene.capabilityVersion,
    inputRef: { in: rows.slice(0, 10).map(turn => turn.originalRequestId) } },
    select: { id: true, status: true, inputRef: true, inputHash: true,
      actionPolicies: { where: { operation: 'read_metadata' }, select: { expiresAt: true } } } });
  for (const row of rows.slice(0, 10)) {
    const head = row.conversation;
    binding(head.coreAiBinding, owner);
    if (row.originalRequestKey !== 'crm-renewal:' + row.admissionKey || row.admissionRevision >= head.revision
      || (row.admissionRevision === head.revision - 1) !== (head.activeTurnId === row.id)) throw conflict();
    const [task, extra] = tasks.filter(task => task.inputRef === row.originalRequestId);
    if (!task) continue;
    if (extra || task.inputHash !== row.inputHash) throw conflict();
    const deadline = task.actionPolicies[0]?.expiresAt;
    if (!deadline || deadline <= checked) continue;
    await read(task.id);
    until = Math.min(until, deadline.getTime());
    items.push({ conversationId: head.id, revision: head.revision, number: row.admissionRevision,
      turnId: row.id, createdAt: row.createdAt.toISOString(), taskId: task.id,
      status: CrmRenewalConversationsSchema.shape.items.element.shape.status.parse(task.status.toLowerCase()) });
  }
  if (clock().getTime() >= until) throw denied();
  const last = rows[9];
  return { items, nextId: rows.length > 10 ? (query.conversationId ? last.id : last.conversationId) : null,
    checkedAt: checked.toISOString(), visibleUntil: new Date(until).toISOString() };
}
