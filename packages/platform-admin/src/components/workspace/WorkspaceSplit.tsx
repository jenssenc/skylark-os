/** Two-pane workspace with one persistent primary view. The original UIArc
 * divider owns drag, keyboard and motion; the host supplies the drawer contents. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ResizablePanel, ResizablePanels } from "@/registry/components/resizable-panels/resizable-panels";
import { Card, type CardProps } from "@/registry/components/card/card";

const compactQuery = "(max-width: 1050px)";

export function WorkspaceSplit({ label, main, side, children, renderSide, renderDrawer }: {
  label: string;
  main: { id: string; label: string };
  side: { id: string; label: string; drawerId: string };
  children: (control: { expanded: boolean; compact: boolean; controls: string; toggle: () => void }) => ReactNode;
  renderSide: (expanded: boolean) => ReactNode;
  renderDrawer: (open: boolean, close: () => void) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(() => window.matchMedia(compactQuery).matches);
  const [expanded, setExpanded] = useState(!compact);
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(compactQuery);
    const measure = () => setCompact(media.matches);
    media.addEventListener("change", measure);
    measure();
    return () => media.removeEventListener("change", measure);
  }, []);
  // The upstream divider has no imperative API. Route the other toggle through
  // the same Enter handler so the previous drag position survives a collapse.
  const divider = () => root.current?.querySelector<HTMLElement>(':scope > [role="group"] > [role="separator"]');
  const toggleDivider = () => divider()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  useEffect(() => {
    if (!compact) setDrawerOpen(false);
    else if (divider()?.dataset.collapsed !== "after") toggleDivider();
  }, [compact]);
  return <>
    <div ref={root} className="workspace-split" data-compact={compact || undefined}>
      <ResizablePanels label={label} onLayoutChange={sizes => setExpanded(sizes[1] > 1)}>
        <ResizablePanel id={main.id} label={main.label} defaultSize={60} minSize={340}>
          {children({ compact, expanded: compact ? drawerOpen : expanded, controls: compact ? side.drawerId : side.id,
            toggle: () => { if (compact) setDrawerOpen(true); else toggleDivider(); } })}
        </ResizablePanel>
        <ResizablePanel id={side.id} label={side.label} defaultSize={40} minSize={310} maxSize={720} collapsible defaultCollapsed={compact}>
          {!compact && renderSide(expanded)}
        </ResizablePanel>
      </ResizablePanels>
    </div>
    {compact && renderDrawer(drawerOpen, () => setDrawerOpen(false))}
  </>;
}

/** Keep the original card and its controls in the shared options grid. */
export function WorkspaceOptionCard(props: Pick<CardProps, "title" | "description" | "avatar" | "meta" | "action">) {
  return <Card className="workspace-option-card" {...props} />;
}
