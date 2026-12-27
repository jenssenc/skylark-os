/** Sidebar slots for actions that are not routes. Only the host knows which
 * items are permitted; collapse, mobile dismissal and selection stay shared. */
import type { ReactNode } from "react";
import { Highlight, HighlightItem } from "@animate-ui/react/primitives/effects/highlight";
import { SidebarGroup, SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../animate-sidebar/runtime/sidebar";
import { AnimatedIcon, type AnimatedIconName } from "../ui/AnimatedIcon";

export function useWorkspaceSidebar() {
  const { state, isMobile, setOpenMobile } = useSidebar();
  return { collapsed: !isMobile && state === "collapsed", closeMobile: () => setOpenMobile(false) };
}

export function WorkspaceSidebarControl({ children, compact }: { children: ReactNode; compact: ReactNode }) {
  const { collapsed } = useWorkspaceSidebar();
  return <div className="workspace-sidebar-control" data-compact={collapsed || undefined}>{collapsed ? compact : children}</div>;
}

export interface WorkspaceSidebarAction {
  key: string;
  label: string;
  icon?: AnimatedIconName;
  tooltip?: string;
  disabled?: boolean;
  sound?: "press" | "page";
  onSelect: () => void;
}

export interface WorkspaceSidebarSection {
  key: string;
  label?: string;
  items: readonly WorkspaceSidebarAction[];
}

/** Keys are unique across the visible sections. Filtering out the active item
 * clears the highlight without changing the current selection. */
export function WorkspaceSidebarActions({ sections, selectedKey }: {
  sections: readonly WorkspaceSidebarSection[]; selectedKey: string | null;
}) {
  const active = sections.some(section => section.items.some(item => item.key === selectedKey)) ? selectedKey : null;
  return <Highlight mode="parent" controlledItems value={active} enabled={active !== null} hover={false} click={false}
    containerClassName="rental-sidebar-navigation" className="rental-sidebar-route-highlight">
    {sections.map(section => <SidebarGroup key={section.key}>
      {section.label && <SidebarGroupLabel>{section.label}</SidebarGroupLabel>}
      <SidebarMenu>{section.items.map(item => <SidebarMenuItem key={item.key}>
        <HighlightItem value={item.key} asChild><div className="rental-sidebar-route-target">
          <SidebarMenuButton disabled={item.disabled} tooltip={item.tooltip ?? item.label} aria-label={item.label}
            data-sound={item.sound} isActive={item.key === active} aria-current={item.key === active ? "page" : undefined}
            onClick={item.onSelect}>
            {item.icon && <AnimatedIcon name={item.icon} />}<span className="rental-sidebar-label">{item.label}</span>
          </SidebarMenuButton>
        </div></HighlightItem>
      </SidebarMenuItem>)}</SidebarMenu>
    </SidebarGroup>)}
  </Highlight>;
}
