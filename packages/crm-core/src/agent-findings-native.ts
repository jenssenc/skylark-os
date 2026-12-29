/** 交付已测量的原研究步骤。原任务收据只定位运行，正文仍须对照原计划和全部当前资料。
 * 返回时间、数量和可核对的原档案，不向页面投放完整联系人、活动原文或工具载荷。 */
import type { Prisma } from "@prisma/client";
import type { createPublicTenantTaskAuthority } from "@rental-os/ai-native-server/public-tenant-task-authority";
import type { createPublicAiTaskPersistence } from "@rental-os/ai-native-server/task-persistence";
import { aiTaskAccessFromContext } from "@rental-os/ai-native-server/task-observation";
import { aiStepActionId } from "@rental-os/ai-native-server/task-steps";
import { AiTaskRepositoryError } from "@rental-os/ai-native-server/task-errors";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { CrmAgentGoalService } from "./agent-goal-service";
import { verifyCrmResearchPlan } from "./agent-run-native";
import { CrmAiResearchContextSchema, type CrmAiResearchContext } from "./ai-research-contracts";
import { CrmResearchFindingsSchema, type CrmAgentResearchTaskLink, type CrmAgentResearchTaskRequest } from "./agent-task-contracts";

type Tx = Prisma.TransactionClient;
type Context = Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof createPublicTenantTaskAuthority>["bind"]>>["principalOn"]>>;
type Observation = Awaited<ReturnType<ReturnType<typeof createPublicAiTaskPersistence>["readRunResults"]>>;
type Evidence = Awaited<ReturnType<CrmAgentGoalService<Tx>["researchEvidenceOn"]>>;
const denied = () => new AiTaskRepositoryError("AI_ACCESS_DENIED");

// 只排除本次重新读取产生的时间。引用、修订、归属和字段值必须逐项一致。
function sameEvidence(original: CrmAiResearchContext, current: CrmAiResearchContext) {
  const checked = structuredClone(current), at = original.profile.source.observedAt;
  for (const fact of [checked.profile, ...checked.contacts, ...checked.activities, ...checked.tasks, ...checked.leadTasks])
    fact.source.observedAt = at;
  return requestFingerprint(checked) === requestFingerprint(original);
}

export async function readCrmResearchFindingsOn(tx: Tx, context: Context,
  key: { scopeId: string; link: CrmAgentResearchTaskLink; request: CrmAgentResearchTaskRequest },
  observed: Observation, source: Evidence, now: () => Date) {
  const { taskId, runId } = key.link, { scopeId } = key;
  if (observed.taskId !== taskId || observed.runId !== runId || observed.hasMore
    || observed.coverage !== "all_registered_steps" || observed.execution !== "not_invoked") throw denied();
  const ownerId = context.actor.userId, tenantId = context.scope.tenantId;
  const { prepared } = await verifyCrmResearchPlan(tx, scopeId, source, { taskId, runId, ownerId, tenantId });
  const scope = aiTaskAccessFromContext(context, taskId, now()).scope;
  const steps = await tx.aiStep.findMany({ where: { scopeId, taskId, runId }, take: 33, orderBy: { sequence: "asc" },
    select: { id: true, sequence: true, revision: true, inputRef: true, actionId: true, requestFingerprint: true,
      toolCode: true, toolVersion: true, status: true, resultRef: true } });
  if (observed.items.length !== steps.length || steps.length > prepared.inputs.length) throw denied();
  const rows = [];
  let failed = 0;
  for (const [index, item] of observed.items.entries()) {
    const step = steps[index], input = prepared.inputs[index], result = item.result;
    if (step.sequence !== index + 1 || item.sequence !== step.sequence || step.id !== item.stepId || step.revision !== item.revision
      || step.inputRef !== input.id || step.requestFingerprint !== input.fingerprint || step.status.toLowerCase() !== item.stepStatus
      || step.toolCode !== input.toolCode || step.toolVersion !== input.toolVersion || item.toolCode !== input.toolCode
      || item.toolVersion !== input.toolVersion || step.actionId !== aiStepActionId(scope, taskId, input.registrationRef)) throw denied();
    if (!result || item.observation !== "terminal_result" || !result.completeMeasurement || result.status === "unknown") continue;
    if (result.actionId !== step.actionId || result.resultId !== step.resultRef || result.status !== item.stepStatus) throw denied();
    if (result.status === "failed") { failed++; continue; }
    const payload = input.payload, customer = "customerId" in payload;
    const position = source.views.findIndex(row => row.objectType === (customer ? "customer" : "lead")
      && row.id === (customer ? payload.customerId : payload.leadId) && row.expectedRevision === payload.expectedRevision);
    const value = CrmAiResearchContextSchema.safeParse(result.payload);
    if (position < 0 || !value.success || result.errorCode !== null || !sameEvidence(value.data, source.evidence[position])) throw denied();
    const record = value.data;
    rows.push({ ...source.views[position], sequence: step.sequence, observedAt: record.profile.source.observedAt,
      activityCount: record.activities.length, taskCount: record.tasks.length + record.leadTasks.length, contactCount: record.contacts.length });
  }
  // 最后重读本次运行和任务修订，防止多次读取之间状态已经推进。
  const run = await tx.aiRun.findFirst({ where: { scopeId, taskId, id: runId, sequence: 1, actorKind: "USER", actorId: ownerId,
    revision: observed.runRevision, inputReceiptId: null, resourceOriginRunId: null, gatewayRouteRef: null, promptVersion: null }, select: { status: true } });
  const task = await tx.aiTask.findFirst({ where: { scopeId, id: taskId, revision: observed.taskRevision, archivedAt: null }, select: { status: true } });
  if (run?.status.toLowerCase() !== observed.runStatus || task?.status.toLowerCase() !== observed.taskStatus) throw denied();
  return CrmResearchFindingsSchema.parse({ state: "verified", original: key.request, taskId, runId, revision: observed.taskRevision,
    planned: prepared.inputs.length, registered: steps.length, checkedAt: now().toISOString(), rows, failed });
}
