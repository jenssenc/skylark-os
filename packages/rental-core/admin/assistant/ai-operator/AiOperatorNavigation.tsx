import { AnimatedIcon, Button, Segmented } from "@rental-os/platform-admin/ui";
import { WorkspaceSidebarActions, WorkspaceSidebarControl, useWorkspaceSidebar,
  type WorkspaceSidebarAction, type WorkspaceSidebarSection } from "@rental-os/platform-admin/shell";
import { useLocale } from "@rental-os/platform-admin/locale";
import { useOperator } from "./OperatorContext";

export function OperatorModeSwitch({ ai, onChange }: { ai: boolean; onChange: (ai: boolean) => void }) {
  const { t, locale } = useLocale();
  return <WorkspaceSidebarControl compact={<Button type="text" aria-label={t(ai ? "切换到管理控制台" : "切换到Agent工作台")}
    title={t(ai ? "管理控制台" : "Agent工作台")} icon={<AnimatedIcon name={ai ? "dashboard" : "ai"} />} onClick={() => onChange(!ai)} />}>
    <Segmented block size="small" aria-label={t("工作模式")} value={ai ? "ai" : "admin"} options={[
      { label: locale === "en-US" ? "Agent" : t("Agent工作台"), value: "ai" },
      { label: locale === "en-US" ? "Admin" : t("管理控制台"), value: "admin" },
    ]} onChange={value => onChange(value === "ai")} />
  </WorkspaceSidebarControl>;
}

export function AiOperatorNavigation({ query }: { query: string }) {
  const operator = useOperator();
  const { collapsed } = useWorkspaceSidebar();
  const keyword = query.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(keyword);
  const tools: WorkspaceSidebarAction[] = [
    { key: "new", label: "新对话", icon: "ai", sound: "press", onSelect: () => operator.createConversation() },
  ];
  for (const [view, label, icon] of [["plugins", "插件", "plugins"], ["automations", "自动化任务", "schedule"]] as const) {
    if (matches(label)) tools.push({ key: view, label, icon, sound: "press", onSelect: () => operator.setView(view) });
  }
  const sections: WorkspaceSidebarSection[] = [
    { key: "tools", items: tools },
    { key: "capabilities", label: "经营能力", items: operator.available.filter(item => matches(item.name)).map(item => ({
      key: "capability:" + item.id, label: item.name, icon: item.icon, sound: "press", onSelect: () => operator.chooseCapability(item.id),
    })) },
  ];
  if (!collapsed && operator.capability.nativeScene) {
    const history: WorkspaceSidebarAction[] = [
      { key: "recent", label: "查看最近对话", onSelect: () => void operator.history("active") },
      { key: "archived", label: "查看已归档对话", onSelect: () => void operator.history("archived") },
    ];
    for (const thread of operator.capabilityThreads) {
      if (!(thread.messages.length || thread.native || thread.hasOriginal) || !matches(thread.title)) continue;
      history.push({ key: "thread:" + thread.id, tooltip: thread.title, icon: "messages", sound: "press",
        label: (thread.group === "已归档" ? "已归档 · " : "") + thread.title, onSelect: () => operator.selectConversation(thread.id) });
    }
    const page = operator.historyPage;
    if (page?.next) history.push({ key: "more", label: page.status === "archived" ? "加载更多已归档对话" : "加载更多最近对话",
      onSelect: () => void operator.history(page.status, page.next!) });
    sections.push({ key: "history", label: "当前能力的对话", items: history });
  }
  return <WorkspaceSidebarActions sections={sections}
    selectedKey={operator.view === "chat" ? "capability:" + operator.active.capabilityId : operator.view} />;
}
