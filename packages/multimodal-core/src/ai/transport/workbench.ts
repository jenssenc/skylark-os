/** 组合宿主只受理一项合同线路比较。提交、原键查询和恢复分别调用原承运 Task 参加者。 */
import { z } from "zod";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { AiTaskRepositoryError } from "@rental-os/ai-native-server/task-errors";
import { RouteCompareInput } from "./contracts";
import { OptimizationReference } from "../../optimization/contracts";
import { PreviewRouteSearch } from "../../optimization/route-contracts";
import { createCarrierTaskPublication, TransportTaskOutcomeUnknown } from "./carrier-publication";
import { createOperatorTransportTaskRequests, type OperatorTransportTaskRunObservation } from "./carrier-requests";
import { freightHttp, freightTool, FreightComparison, FreightRecord, FreightObservation,
  type FreightHttpSource, type FreightReceipt, type FreightPolicy } from "./workbench-contracts";

type Options = Parameters<typeof createOperatorTransportTaskRequests>[0];
type Session = Awaited<ReturnType<ReturnType<typeof createOperatorTransportTaskRequests>["bind"]>>;
type Publication = ReturnType<typeof createCarrierTaskPublication>;
type Policy = Awaited<ReturnType<Publication["read"]>>["policy"];
const denied = () => new AiTaskRepositoryError("AI_ACCESS_DENIED");
const conflict = () => new AiTaskRepositoryError("AI_REVISION_CONFLICT");
const storedComparison = FreightComparison.extend({
  page: FreightComparison.shape.page.extend({ offset: z.literal(0), limit: z.literal(20) }),
  ranking: PreviewRouteSearch.pick({ sort: true, weights: true }).extend({
    preference: PreviewRouteSearch.shape.preference.unwrap().nullable(),
  }),
  sourceReferences: z.array(OptimizationReference).min(1).max(100000),
  businessEffect: z.literal("none"), scope: z.literal("operator_confirmed_contract"),
}).strip();
const publicComparison = FreightComparison.strip().extend({ page: FreightComparison.shape.page.strip() });
const actionRequest = (raw: unknown) => {
  const { enterpriseId, query, offset, limit } = RouteCompareInput.parse(raw);
  if (offset !== 0 || limit !== 20) throw denied();
  return { enterpriseId, query };
};
const policyView = (policy: Policy, now: Date): FreightPolicy => ({ revision: policy?.revision ?? null,
  active: !!policy?.enabled && Date.parse(policy.expiresAt) > now.getTime(),
  enabled: !!policy?.enabled && policy.allowedTools.some(tool => tool.code === freightTool.code),
  tools: policy?.allowedTools.map(tool => tool.code) ?? [], maxSteps: policy?.limits.maxSteps ?? null,
  maxOutputBytes: policy?.limits.maxOutputBytes ?? null, expiresAt: policy?.expiresAt ?? null });

/** 共用原发布行。混合目录只增减线路工具，保留其他业务的期限、预算和开关。 */
async function changePolicy(publication: Publication, raw: unknown, clock: () => Date) {
  const command = freightHttp.freightPolicyChange.body.parse(raw);
  const { policy } = await publication.read();
  const other = policy?.allowedTools.filter(tool => tool.code !== freightTool.code) ?? [];
  if ((policy?.revision ?? null) !== command.expectedRevision || other.length && (!policy?.enabled || command.expiresAt !== policy.expiresAt)) throw conflict();
  const allowedTools = command.enabled || !other.length ? [...other, freightTool] : other;
  const result = await publication.save({ ...command, allowedTools, enabled: command.enabled || other.length > 0,
    limits: policy?.limits ?? { maxSteps: 1, maxCalls: 1, maxConcurrent: 1, maxTotalMs: 120000, maxStepMs: 5000, maxOutputBytes: 524288 } });
  return { operationId: result.operationId, policy: policyView(result.policy, clock()) };
}

async function resolveAssignment(session: Session, operationId: string, start: boolean): Promise<FreightReceipt> {
  const { original, invalidated, closed } = await session.observeInput(operationId);
  if (!original) {
    if (start) throw conflict();
    return { operationId, state: closed ? "closed" : "not_observed", taskId: null, request: null, expiresAt: null };
  }
  if (original.row.creationClosedAt || original.row.creationCloseKey) {
    if (!original.row.creationClosedAt || original.row.creationCloseKey !== operationId) throw conflict();
    return { operationId, state: "closed", taskId: null, request: null, expiresAt: null };
  }
  const request = actionRequest(original.frozen.actions[0].input);
  const created = await session.creation({ inputRef: original.row.id }, start);
  const pending = invalidated ? "invalidated" : "prepared";
  return { operationId, taskId: created.task?.taskId ?? null, request,
    expiresAt: original.row.expiresAt.toISOString(), state: created.task ? "created" : created.state === "not_observed" ? pending : "unknown" };
}

export function createFreightWorkbench(input: Options & {
  workbench: NonNullable<Options["workbench"]>;
  publication: Omit<Parameters<typeof createCarrierTaskPublication>[0], "platform">;
}): FreightHttpSource {
  const requests = createOperatorTransportTaskRequests(input);
  const publication = createCarrierTaskPublication({ ...input.publication, platform: input.platform });
  const clock = input.clock ?? (() => new Date());

  async function record(session: Session, run: z.infer<typeof OperatorTransportTaskRunObservation>) {
    const [step] = run.steps;
    if (run.steps.length > 1 || step && (step.toolCode !== freightTool.code || step.toolVersion !== freightTool.version)) throw denied();
    return session.readOn(run, async (tx, subject, raw, expiresAt, next, usage) => {
      const request = actionRequest(raw), { enterpriseId, query } = request;
      const saved = step?.result?.status === "succeeded" ? step.result.payload : null;
      // 原工具还返回排名和完整引用。先校验原窗口，再收紧对外字段。
      const stored = saved && storedComparison.parse(saved);
      if (stored) {
        const { orderId, expectedOrderRevision, sort, weights, preference } = query;
        const { page } = stored;
        if (stored.orderId !== orderId || stored.orderRevision !== expectedOrderRevision || stored.enterpriseId !== enterpriseId
          || !stored.sourceReferences.some(ref => ref.kind === "order" && ref.id === orderId && ref.revision === expectedOrderRevision)
          || requestFingerprint(stored.ranking) !== requestFingerprint({ sort, weights, preference: preference ?? null })
          || page.rows.length !== Math.min(page.limit, page.total) || page.hasMore !== (page.total > page.rows.length)
          || new Set(page.rows.map(row => row.key)).size !== page.rows.length) throw denied();
      }
      const comparison = stored && publicComparison.parse(stored);
      const basis = await input.core.readFreightBasisIn(tx, subject, request, stored ? { projectId: stored.projectId,
        references: stored.sourceReferences } : undefined);
      const checked = clock(), until = Math.min(expiresAt.getTime(), checked.getTime() + 30000);
      if (until <= checked.getTime()) throw denied();
      return FreightRecord.parse({ taskId: run.taskId, runId: run.runId, taskRevision: run.taskRevision, runRevision: run.runRevision,
        next: !basis?.executable && (next === "start" || next === "continue") ? "closed" : next, request,
        status: run.taskStatus, stepId: step?.stepId ?? null, resultId: step?.result?.resultId ?? null,
        observedAt: step?.result?.observedAt ?? null, comparison, cargo: basis?.cargo ?? null,
        routeWindow: basis?.window ?? null, currentBasis: !!basis?.executable, ...usage,
        checkedAt: checked.toISOString(), visibleUntil: new Date(until).toISOString() });
    });
  }

  return { async consume(action, request, value, signal) {
    signal.throwIfAborted();
    if (action === "freightPolicy") return policyView((await publication.read()).policy, clock());
    if (action === "freightPolicyChange") return changePolicy(publication, value, clock);
    if (action === "freightPolicyReceipt" || action === "freightPolicyClose") {
      const result = await publication.reconcile(value, action === "freightPolicyClose");
      return result.state === "published" ? { ...result, policy: policyView(result.policy, clock()) } : result;
    }
    const assignment = action === "freightPrepare" ? freightHttp.freightPrepare.body.parse(value) : undefined;
    const session = await requests.bind(request, signal, assignment?.configuration);
    try {
      if (action === "freightQuery") return await session.list(freightHttp.freightQuery.body.parse(value));
      if (action === "freightLocator") return await session.locate(freightHttp.freightLocator.body.parse(value).operationId);
      if (assignment) {
        const { request: command, operationId } = assignment;
        await session.prepare({ operationId, actions: [{ toolCode: freightTool.code, toolVersion: freightTool.version,
          input: { ...command, offset: 0, limit: 20 } }] });
        // 登记后的复核失败不能按写前拒绝处理，调用方只保留原号。
        try { return await resolveAssignment(session, operationId, false); }
        catch { throw new TransportTaskOutcomeUnknown(); }
      }
      if (action === "freightClose") {
        const { operationId, unobserved } = freightHttp.freightClose.body.parse(value);
        await session.closePrepared(operationId, unobserved);
        return await resolveAssignment(session, operationId, false);
      }
      if (action === "freightReceipt" || action === "freightCreate") {
        const { operationId } = freightHttp[action].body.parse(value);
        const original = await resolveAssignment(session, operationId, false);
        if (action === "freightReceipt" || original.state !== "prepared") return original;
        return await resolveAssignment(session, operationId, true);
      }
      if (action === "freightCancel") return await record(session, await session.cancel(freightHttp.freightCancel.body.parse(value)));
      const execution = action === "freightExecute" || action === "freightRecover" ? freightHttp[action].body.parse(value) : undefined;
      const { taskId } = execution ?? freightHttp.freightResult.body.parse(value);
      const run = action === "freightExecute" ? await session.execute(taskId, execution)
        : action === "freightRecover" ? await session.recover(taskId, execution) : await session.result(taskId);
      const result = await record(session, run);
      if (action === "freightObservation") return FreightObservation.strip().parse({ ...result,
        resultId: result.comparison ? result.resultId : null, observedAt: result.comparison ? result.observedAt : null });
      return result;
    } finally { session.close(); }
  } };
}
