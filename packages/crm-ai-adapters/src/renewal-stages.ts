/** 从首版分工逐版复原每个岗位的输入版本。补充只依赖该岗位的首版成果，
 * 最后一版才冻结汇总依据。任务、派发和额度继续使用原协作记录。 */
import type { Prisma } from '@prisma/client';
import type { AiCollaborationNodeId, AiCollaborationPlan, AiCollaborationPlanNode, AiCollaborationPlanProposal,
  AiCollaborationRole } from '@rental-os/platform-contracts/ai-collaboration';
import { requestFingerprint as hash } from '@rental-os/platform-contracts/request-fingerprint';
import { prepareAiCollaborationPlan } from '@rental-os/ai-native-server/collaboration-plan';
import { AiTaskRepositoryError } from '@rental-os/ai-native-server/task-errors';
import type { CrmRenewalRolePlans } from '@rental-os/crm-core/contracts';
import { initialProposal, type createRenewalAssignments } from './renewal-assignment';

type Assignment = Awaited<ReturnType<ReturnType<typeof createRenewalAssignments>['originalOn']>>;
const conflict = () => new AiTaskRepositoryError('AI_REVISION_CONFLICT');

export function reviseRenewalPlan(plan: AiCollaborationPlan, supplement?: AiCollaborationRole) {
  const coordinator = plan.nodes.find(node => node.role === 'coordinator');
  if (!coordinator || plan.mode !== 'multi') throw conflict();
  const specialists = plan.nodes.filter(node => node !== coordinator);
  const nodes = specialists.map(({ role, roleVersion, generation, required, dependsOn }) =>
    ({ role, roleVersion, generation, required, dependsOn }));
  const dependsOn = specialists.map(node => node.nodeId);
  if (supplement) {
    const base = specialists.find(node => node.role === supplement && node.generation === 1);
    if (!base || specialists.some(node => node.role === supplement && node.generation === 2)) throw conflict();
    nodes.push({ role: supplement, roleVersion: base.roleVersion, generation: 2, required: true, dependsOn: [base.nodeId] });
    const supplementId: AiCollaborationNodeId = `${supplement}:2`;
    dependsOn.push(supplementId);
  }
  nodes.push({ role: 'coordinator', roleVersion: coordinator.roleVersion, generation: 1, required: true, dependsOn });
  const proposal: AiCollaborationPlanProposal = { contractVersion: plan.contractVersion, templateId: plan.templateId,
    templateVersion: plan.templateVersion, expectedRevision: plan.revision, nodes };
  const next = prepareAiCollaborationPlan({ collaborationId: plan.collaborationId, rootCreationKey: coordinator.taskKey,
    mode: plan.mode, currentPlan: plan, dispatchedNodes: new Set(specialists.map(node => node.nodeId)), proposal });
  return { proposal, next };
}

export async function readRenewalStagesOn(tx: Prisma.TransactionClient, { root, limits }: Pick<Assignment, 'root' | 'limits'>,
  assignment: Pick<Assignment['basis']['limits'], 'mode' | 'roles'>) {
  const { scopeId, id: collaborationId, planRevision } = root;
  const versions = await tx.aiCollaborationPlan.findMany({ where: { scopeId, collaborationId, revision: { lte: planRevision } },
    orderBy: { revision: 'asc' }, take: 6, select: { revision: true, content: true, contentHash: true, createdAt: true } });
  // 首版、最多三个岗位各追加一次、最终汇总。
  if (!planRevision || planRevision > 5 || versions.length !== planRevision) throw conflict();
  let plan = prepareAiCollaborationPlan({ collaborationId, rootCreationKey: root.creationKey, mode: assignment.mode,
    currentPlan: null, dispatchedNodes: new Set(), proposal: initialProposal(assignment.roles) });
  const inputs = new Map<AiCollaborationNodeId, AiCollaborationPlan>();
  let ready = plan.mode === 'single';
  for (const [index, version] of versions.entries()) {
    if (version.revision !== index + 1 || hash(version.content) !== version.contentHash) throw conflict();
    if (index > 0) {
      if (ready) throw conflict();
      const stored = version.content as unknown as AiCollaborationPlan;
      if (!Array.isArray(stored?.nodes)) throw conflict();
      const added = stored.nodes.filter(node => !inputs.has(node.nodeId));
      if (added.length > 1 || added.length && (!limits.supplementsPerRole || added[0].generation !== 2)) throw conflict();
      ready = added.length === 0;
      plan = reviseRenewalPlan(plan, added[0]?.role).next;
    }
    if (hash(plan) !== version.contentHash) throw conflict();
    for (const node of plan.nodes) if (!inputs.has(node.nodeId)) inputs.set(node.nodeId, plan);
  }
  function inputPlan(node: AiCollaborationPlanNode) {
    const version = inputs.get(node.nodeId);
    if (!version || node.role === 'coordinator') throw conflict();
    return version;
  }
  // 仅从逐版验过的协作图解释修订。追加分析以该岗位首轮为依赖，汇总只锁定输入。
  function history(): CrmRenewalRolePlans['versions'] {
    if (plan.mode !== 'multi') throw conflict();
    const specialists = assignment.roles.filter(role => role !== 'coordinator');
    return versions.map(({ revision, createdAt }) => {
      const version = { revision, createdAt: createdAt.toISOString() };
      if (revision === 1) return { ...version, change: 'initial' as const, specialists };
      if (ready && revision === plan.revision) return { ...version, change: 'summary' as const };
      const role = specialists.find(name => inputs.get(`${name}:2`)?.revision === revision);
      if (!role) throw conflict();
      return { ...version, change: 'supplement' as const, role };
    });
  }
  return { plan, inputPlan, ready, history };
}
