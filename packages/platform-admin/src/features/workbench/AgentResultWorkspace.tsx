/** 共享成果区的呈现与收展控制；真实内容由执行页消费原任务，空态不推断任务成功或结果为空。 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from 'react-dom';
import { useLocale } from "../../app/locale";
import { Tabs } from "../../components/ui";
import { WorkspaceHeaderScope } from "../../components/workspace/WorkspaceHeader";
import { FileTextOutlined, SafetyCertificateOutlined, CalendarOutlined, HistoryOutlined } from "../../components/ui/icons";
import type { AgentDemoController } from "./AgentDemo";
import type { PlatformAgentDraftContext, PlatformAgentDraftHandoff } from "../../application-context";
import { PlatformApplicationContext } from "../../application-context";
import type { AssistantProfile, AgentCapabilityPreset } from "./agent-capabilities";

export type AgentWorkspaceAttention = 'results' | 'plan' | 'reviews' | 'activity';
type ReportAttention = (view: AgentWorkspaceAttention | null) => void;

/** Unsubmitted notes live only inside the verified session and role revision. */
export type MandateNote = {
  goal: string; trigger: "schedule" | "event"; schedule: string; event: string;
  scope: string; until: string; limits: string;
};

export interface AgentWorkspaceControlValue {
  open: boolean;
  workspaceTaskId?: string;
  toggle: () => void;
  draft: string;
  setDraft: (value: string) => void;
  /** 同一技能下，只有发起回调的这次编辑仍可切换会话。 */
  isDraftCurrent?(): boolean;
  /** Apply an example or preference only to the unchanged draft shown with it. */
  applyDraftSuggestion(value: string): boolean;
  mandateNote?: {
    value?: MandateNote;
    edit(value?: MandateNote): void;
    copyToGoal(text: string): boolean;
  };
  hasMandateNote?(role: AssistantProfile): boolean;
  hasHomeGoal?(): boolean;
  hasRoleGoal?(role: AssistantProfile): boolean;
  stageAssistant?(role: AssistantProfile): boolean;
  contextDraft?: PlatformAgentDraftContext;
  /** Current new-chat capability only. Historical tasks keep their own scope. */
  composerScope?: string;
  businessNames?: Readonly<Record<string, string>>;
  assistants?: readonly AssistantProfile[];
  pinnedAssistants?: readonly string[];
  reportDecisions?(reader: string, decisions?: readonly { role: string; key: string }[]): void;
  pinAssistant?(id: string): void;
  stageGoal?(skill: AgentCapabilityPreset): boolean;
  /** Move an unsubmitted, text-only preparation back to its original assistant. */
  returnPreparedGoal?(role: AssistantProfile, skill: AgentCapabilityPreset): boolean;
  resetPreparedGoal?(): Promise<void>;
  pendingSkill?(skill: AgentCapabilityPreset): boolean;
  /** 只为可在岗位页清空的未发送文字提供操作。业务材料由原对话核对。 */
  restartChatFor?(skill: AgentCapabilityPreset): (() => Promise<void>) | undefined;
  hasConversationDraft?(skill: AgentCapabilityPreset, conversationId: string, admissionKey?: string, taskId?: string): boolean;
  rolePreferences?: {
    get(role: AssistantProfile): RolePreferences;
    update(role: AssistantProfile, preference: RolePreferences): void;
  };
  skillPreferences?: {
    hidden: ReadonlySet<string>;
    show(id: string, visible: boolean): void;
  };
  /** Scope one draft handoff to the composer that requested the original receipt. */
  beginDraftHandoff?(): PlatformAgentDraftHandoff | undefined;
  demoStage: number;
  demoController?: AgentDemoController;
  /** 仅呈现插槽，原页面保持唯一运行状态和订阅。 */
  contentTarget?: HTMLElement | null;
  registerContent?(owner: string): () => void;
  /** Only the registered pane can mark its current presentation as updated. */
  reportAttention?(owner: string, view: AgentWorkspaceAttention | null): void;
  ensureOpen?(): void;
  navigationTarget?: HTMLElement | null;
  navigationQuery?: string;
  navigateFromSidebar?(path: string): void;
  reportNavigationMatches?(matches: boolean): void;
}

export const AgentWorkspaceControls = createContext<AgentWorkspaceControlValue>({
  open: false,
  toggle: () => undefined,
  draft: "",
  setDraft: () => undefined,
  applyDraftSuggestion: () => false,
  demoStage: 0,
});
export const useAgentWorkspaceControls = () => useContext(AgentWorkspaceControls);

/** Portal保留原页面上下文，不能在侧栏新建第二个Runtime/会话提供者。
 * 收起仍保留同一组件树，业务读取由原消费者的visible/current控制。 */
export function AgentWorkspaceContentPortal({ children }: { children: ReactNode | ((reportAttention: ReportAttention) => ReactNode) }) {
  const controls = useAgentWorkspaceControls(), owner = useId();
  const report = useCallback<ReportAttention>(view => controls.reportAttention?.(owner, view), [controls.reportAttention, owner]);
  useLayoutEffect(() => controls.registerContent?.(owner), [controls.registerContent, owner]);
  const target = controls.contentTarget;
  return target ? createPortal(typeof children === 'function' ? children(report) : children, target) : null;
}

const taskViews = ['results', 'plan', 'reviews', 'activity'] as const;
const viewLabels = { results: ['成果', 'Results'], plan: ['计划', 'Plan'], reviews: ['审批', 'Reviews'], activity: ['记录', 'Activity'] };

/** 原任务页提供材料和办理入口，外壳只控制展示。同一编辑器在收展或切换页签时保留。 */
export function OriginalTaskWorkspace({ taskId, active, onChange, sections, update }: {
  taskId: string;
  active: AgentWorkspaceAttention;
  onChange(view: AgentWorkspaceAttention): void;
  sections: Partial<Record<AgentWorkspaceAttention, ReactNode>>;
  update: { key: string; view: AgentWorkspaceAttention };
}) {
  const controls = useAgentWorkspaceControls(), en = useLocale().locale === 'en-US';
  const keys = taskViews.filter(key => !!sections[key]);
  const view = keys.includes(active) ? active : keys[0];
  if (!view) return null;
  const tabs = <Tabs className="uxd-section-tabs" aria-label={en ? 'Task materials' : '任务材料'}
    activeKey={view} destroyOnHidden={false} onChange={value => {
      const selected = keys.find(key => key === value);
      if (selected) onChange(selected);
    }} items={keys.map(key => ({ key, label: viewLabels[key][en ? 1 : 0], forceRender: key === 'results', children: sections[key] }))} />;
  if (taskId !== controls.workspaceTaskId || !controls.registerContent) return tabs;
  return <AgentWorkspaceContentPortal>{report => <TaskMaterials key={taskId} report={report} open={controls.open}
    updateKey={update.key} attention={keys.includes(update.view) ? update.view : view}>{tabs}</TaskMaterials>}</AgentWorkspaceContentPortal>;
}

function TaskMaterials({ report, open, updateKey, attention, children }: {
  report: ReportAttention; open: boolean; updateKey: string; attention: AgentWorkspaceAttention; children: ReactNode;
}) {
  const [seen, setSeen] = useState<string>();
  useEffect(() => {
    if (open) setSeen(updateKey);
    report(!open && seen !== updateKey ? attention : null);
  }, [attention, open, report, seen, updateKey]);
  // 窄屏首次展开才启动材料读口。收起后由原页面按可见期限撤下正文。
  if (!open && seen === undefined) return null;
  return <WorkspaceHeaderScope active={open}>{children}</WorkspaceHeaderScope>;
}

/** Only moves presentation into the shared Agent navigation; the conversation
 * still owns one state, original transport and its current-identity checks. */
export function AgentWorkspaceNavigationPortal({ children }: { children: ReactNode }) {
  const { navigationTarget } = useAgentWorkspaceControls();
  return navigationTarget ? createPortal(children, navigationTarget) : null;
}

export function AgentWorkspaceNavigationTarget({ query, onNavigate, onTarget }: {
  query: string; onNavigate(path: string): void;
  onTarget(target: HTMLDivElement | null, query: string, navigate?: (path: string) => void): void;
}) {
  const target = useRef<HTMLDivElement>(null);
  // The destination supplies only current search/navigation presentation. It
  // cannot inject another Provider or confer authority on a conversation.
  useLayoutEffect(() => { onTarget(target.current, query, onNavigate); });
  useLayoutEffect(() => () => onTarget(null, ''), [onTarget]);
  return <div ref={target} />;
}

export function AgentResultWorkspace({ contentRef, hasContent = false }: {
  contentRef?(element: HTMLDivElement | null): void;
  hasContent?: boolean;
}) {
  const [view, setView] = useState("results");
  const { locale } = useLocale(), en = locale === "en-US";
  const tabs = [
    { key: "results", label: en ? "Results" : "成果", icon: <FileTextOutlined />, title: en ? "Task results appear here" : "任务成果会在这里呈现",
      detail: en ? "Review documents, tables, files and original business receipts beside the conversation." : "文档、表格、文件和业务原始收据，与对话并排查看。" },
    { key: "plan", label: en ? "Plan" : "计划", icon: <CalendarOutlined />, title: en ? "Review the task plan" : "查看任务计划",
      detail: en ? "Follow the proposed steps, dependencies and current progress." : "查看执行步骤、依赖条件和当前进展。" },
    { key: "approvals", label: en ? "Reviews" : "审批", icon: <SafetyCertificateOutlined />, title: en ? "Decisions stay with you" : "需要确认的事项在这里处理",
      detail: en ? "Review the proposed change and its scope before approving. Saved drafts are not executed actions." : "核对草稿、变更范围和依据后再批准；草稿保存不代表业务已执行。" },
    { key: "activity", label: en ? "Activity" : "记录", icon: <HistoryOutlined />, title: en ? "Read the original execution record" : "查看原始执行记录",
      detail: en ? "Inspect original steps and receipts. An unknown outcome must be reconciled before retrying." : "核对原任务步骤与收据。结果未知时先核对原操作，不直接重做。" },
  ];
  const selected = tabs.find(tab => tab.key === view)!;
  return <><div ref={contentRef} className={hasContent ? "agent-result-workspace" : undefined} hidden={!hasContent} />
    {!hasContent && <div className="agent-result-workspace">
    <Tabs className="uxd-section-tabs" activeKey={view} onChange={setView} items={tabs.map(({ key, label }) => ({ key, label }))} />
    <section className="agent-result-empty" aria-label={selected.label}>
      <span className="agent-result-icon">{selected.icon}</span>
      <h2>{selected.title}</h2><p>{selected.detail}</p>
      <p className="agent-result-state" role="status">{en ? "No original Agent task is connected in this environment." : "当前环境尚未接通 Agent 原任务来源。"}</p>
    </section>
  </div>}</>;
}

/** Only explicit display choices are retained. Never persist customer facts,
 * free text, credentials or the contents of a chat in these preferences. */
export type RolePreferences = {
  format?: "table" | "steps" | "brief";
  tone?: "formal" | "plain";
  skill?: string;
};
export type AssistantWorkFilter = {
  role?: AssistantProfile;
  kind?: string;
  from?: number;
  term?: string;
};
export const AssistantWorkScope = createContext<AssistantWorkFilter>({});
export function useAssistantTaskScene() {
  const sources = useContext(PlatformApplicationContext)?.agentTaskSources;
  return (skill: AgentCapabilityPreset) => {
    if (!skill.configuration) return;
    if (skill.conversationScene) return skill.conversationScene;
    const matches = sources?.filter(source => source.coreId === skill.coreId && source.taskBinding?.presetId === skill.id
      && source.taskBinding.templateVersion === skill.configuration?.templateVersion);
    return matches?.length === 1 ? matches[0].taskBinding?.scene : undefined;
  };
}
export function useAssistantWork() {
  const filter = useContext(AssistantWorkScope);
  const taskScene = useAssistantTaskScene();
  const { assistants = [] } = useAgentWorkspaceControls();
  type Task = { sceneCode: string; sceneVersion: string };
  // 只为本次渲染中读到的业务建索引。场景和版本都可含冒号，不能拼接成单个标识。
  const byCore = new Map<string, Map<string, AssistantProfile | undefined>>();
  const profile = (coreId: string, task: Task) => {
    let owners = byCore.get(coreId);
    if (!owners) {
      owners = new Map();
      for (const role of assistants) {
        const keys = new Set<string>();
        for (const skill of role.skills) {
          if (skill.coreId !== coreId) continue;
          const scene = taskScene(skill);
          if (scene) keys.add(JSON.stringify([scene.code, scene.version]));
        }
        // 同岗位多个技能可以对应同一场景。跨岗位命中时不推断所属岗位。
        for (const key of keys) owners.set(key, owners.has(key) ? undefined : role);
      }
      byCore.set(coreId, owners);
    }
    return owners.get(JSON.stringify([task.sceneCode, task.sceneVersion]));
  };
  return { ...filter, profile,
    scene: (coreId: string) => {
      const codes = new Set(filter.role?.skills.flatMap(skill => {
        if (skill.coreId !== coreId) return [];
        const scene = taskScene(skill);
        return scene ? [scene.code] : [];
      }));
      return codes.size === 1 ? [...codes][0] : undefined;
    },
    // Ambiguous scenes remain accessible in the full list without being
    // attributed to either role in its personal view.
    includes: (coreId: string, task: Task) => !filter.role || profile(coreId, task)?.id === filter.role.id,
    roleId: (...args: Parameters<typeof profile>) => profile(...args)?.id,
    label: (...args: Parameters<typeof profile>) => profile(...args)?.name,
  };
}
