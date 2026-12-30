/** A readable projection of the original member catalogue. An enabled
 * template does not prove budget, object access or execution authority. */
import { useLocale } from "../../app/locale";
import type { AgentCapabilityPreset } from "./agent-capabilities";
import { useAgentCapabilityDirectory } from "./useAgentCapabilities";

export function AgentCapabilityScope({ skill }: { skill: AgentCapabilityPreset }) {
  const en = useLocale().locale === "en-US";
  const directory = useAgentCapabilityDirectory();
  if (!directory.isCurrent(skill) || !skill.configuration || !skill.tools?.length) return null;
  const names = en ? { read: "Read", simulate: "Simulate", draft: "Save draft", commit: "Submit" }
    : { read: "查询", simulate: "测算", draft: "保存草稿", commit: "正式提交" };
  // 同一级别可有不同要求。企业收紧优先于原条件，不能把某一步的审批套到全部动作上。
  const effects = [...new Set(skill.tools.map(tool => {
    const name = names[tool.effectLevel];
    if (tool.requiresApproval || tool.approvalPolicy === "mandatory_proposal")
      return name + (en ? " (approval required)" : "（须审批）");
    if (tool.approvalPolicy === "policy_conditional") return name + (en ? " (conditional approval)" : "（按条件审批）");
    return name;
  }))];
  return <div className="agent-capability-scope">
    <p>{en ? "Registered actions" : "已登记动作"} · {effects.join(" / ")}</p>
    {skill.tools.some(tool => tool.reconcileRead) && <p>{en
      ? "If the outcome is uncertain, check the original receipt before proceeding."
      : "结果不明时，先从原任务核对收据。"}</p>}
    <p>{en ? "Template" : "模板"} {skill.configuration.templateVersion} · {en ? "Configuration" : "配置修订"} {skill.configuration.configurationRevision}</p>
  </div>;
}
