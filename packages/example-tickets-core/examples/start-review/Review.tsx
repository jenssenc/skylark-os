/** 登记成果页消费宿主的当次读凭据；批准只记录决定，执行另由原页明确确认。 */
import { CoreArtifactArchetype, parseRegisteredStructuredArtifact,
  type AgentStructuredArtifactBinding, type AgentStructuredArtifactViewRole } from "@rental-os/platform-admin/core";
import { TICKETS_CORE_ID } from "../../src/contracts";
import type { openTicketStart } from "./flow";

type Start = Awaited<ReturnType<typeof openTicketStart>>;
type Review = Awaited<ReturnType<Start["propose"]>>;

function register(kind: string, role: AgentStructuredArtifactViewRole) {
  return { kind, view: role.replaceAll("_", "-"), schema: { parse(value: unknown) {
    const parsed = parseRegisteredStructuredArtifact(role, value);
    if (!parsed) throw new Error("请重新读取原成果");
    return parsed.data;
  } } };
}
export const comparison = register("ticket-options", "scheme_comparison");
export const approval = register("ticket-change", "approval_diff");

// 比选的 binding 来自发起比选的原工作区。建单后必须换成该工单任务及提案的获权读取。
export function ReviewPage({ binding, stage }: { binding: AgentStructuredArtifactBinding; stage: Start | Review }) {
  if (binding.coreId !== TICKETS_CORE_ID) return null;
  if ("comparison" in stage) return <CoreArtifactArchetype binding={binding} registration={comparison}
    artifact={{ kind: comparison.kind, payload: stage.comparison }} callbacks={{ onSelectSchemeOption: stage.draft }} />;
  if (stage.taskId !== binding.taskId || stage.runId !== binding.runId || stage.diff.proposalId !== binding.artifactId
    || stage.diff.proposalRevision !== binding.revision) return null;
  return <CoreArtifactArchetype binding={binding} registration={approval}
    artifact={{ kind: approval.kind, payload: stage.diff }} callbacks={{ onApprovalDecision: stage.decide }} />;
}
