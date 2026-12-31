/** 开始处理工单：只组合已安装的原请求，不登记新工具，不替代服务端逐笔复权与批准消费。 */
import type { z } from "zod";
import { defineCoreBlueprint, type CoreDomainBlueprint } from "@rental-os/core-contracts/blueprint";
import { defineCoreAction, type CoreActionRequest } from "@rental-os/core-contracts/resource";
import type { AgentApprovalDiffArtifact, AgentSchemeComparisonArtifact, AgentStructuredArtifactCallbacks } from "@rental-os/platform-admin/core";
import { ChangeTicketStateSchema, TICKETS_CORE_ID as coreId, TICKETS_CORE_VERSION as version } from "../../src/contracts";
import { TICKETS_AI_TASK_HTTP as http, ticketsOriginalReceiptReference, type TicketsAiTaskResponses as Responses } from "../../src/ai-http";

type Policy = CoreDomainBlueprint["actions"][number];
function policy(actionId: string, sideEffect: Policy["sideEffect"], receipt?: string): Policy {
  const original = actionId === "original-input" || actionId === "result";
  const commit = sideEffect === "commit";
  return { actionId, entity: "example-ticket", version, sideEffect, inputSchema: actionId + ".input", outputSchema: actionId + ".output",
    audiences: ["operator"], entries: sideEffect === "simulate" ? ["gui"] : ["gui", "http"], scopeKinds: ["tenant"],
    permissions: (original ? ["read"] : ["read", "start"]).map(name => coreId + ":ticket:" + name),
    purpose: original ? "original_receipt" : "business", projectionPolicy: "ticket.visible",
    preconditions: original ? ["ticket.visible"] : ["ticket.visible", "ticket.assignment", "ticket.revision"],
    approvalPolicy: commit ? "mandatory_proposal" : "none", from: [], events: [],
    ...(commit && { approvalBasis: "ticket.start-input", from: ["open"], to: "in-progress" }),
    ...(receipt && { idempotencyPolicy: "ticket.operation", receiptReaderActionId: receipt }) };
}

// 只描述开始处理这一段。in-progress 对应原 DTO 的 in_progress，不另写工单状态机。
export const startBlueprint = defineCoreBlueprint({
  format: "zelo-core-blueprint-1", coreId, version, packageName: "@rental-os/example-tickets-core", scope: { kind: "tenant" },
  entities: [{ id: "example-ticket", name: "开始处理工单", keyPrefix: "ticket", initialState: "open", precision: [],
    states: [{ id: "open", terminal: false }, { id: "in-progress", terminal: true }] }],
  permissions: ["read", "start"].map(action => ({ resource: "ticket", action, name: action, grant: "member" })),
  actions: [policy("read-facts", "read"), policy("compare", "simulate"), policy("prepare-input", "draft", "original-input"),
    policy("original-input", "read"), policy("execute", "commit", "result"), policy("result", "read")],
  events: [], pages: [], pendingRules: []
});

type Command = z.infer<typeof ChangeTicketStateSchema>;
type Original = Responses["readFacts"]["original"];
type Task = { taskId: string; runId: string };
export type Locator = { command: Command; inputRef?: string; task?: Task };
type Host = {
  request: CoreActionRequest; tenantId: string; subjectId: string; signal: AbortSignal; current(): boolean;
  /** 宿主在发出写入前按当前成员保留定位，失败即停止。只存原键和引用，不存正文。 */
  remember(ref: Locator): void;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("请按原操作重新核对工单和提案");
}

const steps = { readFacts: "读取受权事实", prepareInput: "保存原输入", originalInput: "读取原草稿",
  createTask: "从原输入建任务", originalTask: "核对原任务", prepareApproval: "准备逐笔批准", approval: "读取原提案",
  decide: "记录本人决定", execute: "执行已批准的原步骤", result: "核对原业务收据" };

function reader(host: Omit<Host, "remember">, ref: Locator) {
  const command = ChangeTicketStateSchema.parse(ref.command);
  const current = () => check(!host.signal.aborted && host.current());
  // 原任务 HTTP 用 taskId/runId 定位已冻结的业务键，不把 operationId 塞进执行请求。
  async function post<K extends keyof typeof steps>(key: K, value: unknown): Promise<Responses[K]> {
    const route = http[key];
    const action = defineCoreAction({ method: "POST", path: route.path, summary: steps[key], startsNewBusiness: false,
      inputSchema: route.body, outputSchema: route.response,
      errorCodes: { AI_ACCESS_DENIED: 403, AI_PROPOSAL_STALE: 409, AI_RESULT_UNKNOWN: 409, AI_RESOURCE_UNAVAILABLE: 503 } });
    current();
    const response = await host.request(action.path, { method: "post", data: action.inputSchema.parse(value),
      retryAuthentication: false, signal: host.signal });
    current();
    return action.outputSchema.parse(response) as Responses[K];
  }
  function match(original: Original) {
    check(original.principal.tenantId === host.tenantId && original.principal.subjectId === host.subjectId
      && original.command.operationId === command.operationId && original.command.ticketId === command.ticketId
      && original.command.expectedRevision === command.expectedRevision);
  }
  async function result(task: Task) {
    const row = await post("result", { taskId: task.taskId });
    check(row.taskId === task.taskId && row.runId === task.runId && row.ticketId === command.ticketId
      && row.operationId === command.operationId);
    const receipt = row.originalReceipt;
    if (receipt) check(receipt.operationId === command.operationId && receipt.ticket.id === command.ticketId
      && receipt.ticket.tenantId === host.tenantId && receipt.ticket.revision === command.expectedRevision + 1
      && receipt.ticket.state === "in_progress");
    if (row.business === "committed") check(ticketsOriginalReceiptReference(row));
    return row;
  }
  return { command, post, match, result };
}

/** 断线或重开只走原读口。已知任务时不依赖普通详情仍可用；空查不能重试。 */
export async function recoverTicketStart(host: Omit<Host, "remember">, saved: Locator) {
  const ref = structuredClone(saved);
  const { command, post, match, result } = reader(host, ref);
  if (!ref.task) {
    const { binding } = await post("originalInput", { operationId: command.operationId });
    if (!binding) return { state: "unknown" } as const;
    match(binding.original);
    check(!ref.inputRef || ref.inputRef === binding.source.recordId);
    const observed = await post("originalTask", { inputRef: binding.source.recordId });
    if (!observed.task) return { state: "draft_observed", revision: binding.source.revision, task: observed.state } as const;
    ref.task = { taskId: observed.task.taskId, runId: observed.task.runId };
  }
  const row = await result(ref.task);
  if (row.business === "committed") return { state: "committed", receipt: row.originalReceipt,
    taskReconciliationRequired: row.taskReconciliationRequired } as const;
  if (!row.step) return { state: "unknown" } as const;
  const approval = await post("approval", { taskId: ref.task.taskId });
  match(approval.original);
  check(approval.taskId === ref.task.taskId);
  return { state: "not_confirmed", approval: approval.status, taskReconciliationRequired: row.taskReconciliationRequired } as const;
}

export function simulate(original: Original): AgentSchemeComparisonArtifact {
  const option = { totalAmount: null, etaText: null, constraintsMet: true, constraintNotes: [], risks: [], missingFacts: [] };
  return { title: "工单 " + original.fact.id + " · 第 " + original.fact.revision + " 版", options: [
    { ...option, optionId: "hold", title: "保留待处理状态，无需操作", selectable: false },
    { ...option, optionId: "start", title: "准备开始处理，提交前须本人批准", selectable: true }
  ] };
}

export function difference(proposal: Responses["approval"]): AgentApprovalDiffArtifact {
  const { proposalId, proposalRevision, payloadHash, original: { fact } } = proposal;
  check(proposal.status === "PENDING_CONFIRMATION" && !proposal.decision && fact.state === "open" && fact.assigneeId);
  return { proposalId, proposalRevision, payloadHash, status: "pending_confirmation", amount: null,
    targetResourceType: "core:" + coreId + ":example-ticket", targetResourceId: fact.id, targetVersion: String(fact.revision),
    scopeSummary: "租户 " + fact.tenantId + " · 受派成员 " + fact.assigneeId,
    diffs: [{ field: "工单状态", beforeText: "待处理", afterText: "处理中" }] };
}

/** 只用于新意图。一次写尝试就关闭该入口，包括并发点击和失应答。重开用 recoverTicketStart。 */
export async function openTicketStart(host: Host, input: Command) {
  const { command, post, match, result } = reader(host, { command: input });
  const { original } = await post("readFacts", command);
  match(original);
  const fact = JSON.stringify(original);
  check(original.fact.state === "open" && original.fact.assigneeId);
  let phase: "choose" | "saved" | "review" | "approved" | "closed" = "choose";
  let inputRef: string, task: Task, proposal: Responses["approval"], approvalId: string;
  function enter(expected: typeof phase) {
    check(phase === expected && host.current() && !host.signal.aborted);
    phase = "closed";
    host.remember(structuredClone({ command, inputRef, task }));
  }
  const draft = async (optionId: string) => {
    check(optionId === "start");
    enter("choose");
    const saved = await post("prepareInput", command);
    check(JSON.stringify(saved.original) === fact);
    inputRef = saved.source.recordId;
    phase = "saved";
  };
  const propose = async () => {
    enter("saved");
    const created = await post("createTask", { inputRef });
    // 建单成功也由 readCreation 核回，replayed 描述读回方式，不能证明是否已准备提案。
    check(created.state === "observed" && created.task.status === "queued");
    task = { taskId: created.task.taskId, runId: created.task.runId };
    host.remember(structuredClone({ command, inputRef, task }));
    const row = await result(task);
    check(row.taskRevision === created.task.revision && row.taskStatus === "queued" && row.runStatus === "queued"
      && !row.step && !row.taskReconciliationRequired && !row.originalReceipt
      && row.approvalConsumption === "not_observed" && row.business === "not_confirmed");
    proposal = await post("prepareApproval", { ...task, expectedRevision: row.taskRevision });
    check(proposal.taskId === task.taskId && JSON.stringify(proposal.original) === fact);
    difference(proposal);
    phase = "review";
    return { ...task, get diff() { return difference(proposal); }, decide };
  };
  function sameProposal(value: Responses["approval"]) {
    check(value.taskId === task.taskId && value.proposalId === proposal.proposalId
      && value.proposalRevision === proposal.proposalRevision && value.payloadHash === proposal.payloadHash
      && JSON.stringify(value.original) === fact);
  }
  const decide: NonNullable<AgentStructuredArtifactCallbacks["onApprovalDecision"]> = async choice => {
    enter("review");
    const { proposalId, proposalRevision, payloadHash } = proposal;
    check(choice.proposalId === proposalId && choice.proposalRevision === proposalRevision && choice.payloadHash === payloadHash
      && (choice.decision === "approve" || choice.decision === "reject"));
    const decision = choice.decision === "approve" ? "approved" : "rejected";
    const observed = await post("decide", { taskId: task.taskId, proposalId, proposalRevision, reviewedPayloadHash: payloadHash, decision });
    sameProposal(observed);
    check(observed.decision?.decision === decision);
    if (decision === "approved" && observed.status === "CONFIRMED") {
      approvalId = observed.decision.approvalId;
      phase = "approved";
    }
  };
  const commit = async () => {
    enter("approved");
    const current = await post("approval", { taskId: task.taskId });
    sameProposal(current);
    check(current.status === "CONFIRMED" && current.decision?.decision === "approved" && current.decision.approvalId === approvalId);
    const row = await result(task);
    check(row.taskStatus === "running" && row.runStatus === "running" && row.step?.status === "pending"
      && row.step.effect === "none" && !row.taskReconciliationRequired && !row.originalReceipt
      && row.approvalConsumption === "not_observed" && row.business === "not_confirmed");
    await post("execute", { ...task, expectedRevision: row.taskRevision });
    return recoverTicketStart(host, { command, inputRef, task });
  };
  return { get comparison() { return simulate(original); }, draft, propose, commit };
}
