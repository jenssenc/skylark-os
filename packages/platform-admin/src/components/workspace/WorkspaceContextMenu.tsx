/** Keep the shared header and route in one main panel. The host decides whether
 * a record was hit and supplies the permitted commands, never the shell styles. */
import type { ReactNode, Ref, SyntheticEvent } from "react";
import { ContextMenu } from "@animate-ui/react/primitives/base-ui/context-menu";

export interface WorkspaceContextMenuProps {
  children: ReactNode;
  contentRef?: Ref<HTMLDivElement>;
  inert?: boolean;
  /** A side panel occupies the trailing edge. Floating controls should avoid it. */
  docked?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  captureTarget: (target: EventTarget | null) => boolean;
  label: string;
  summary?: string;
  items: readonly { key: string; label: string; icon?: ReactNode; onSelect: () => void }[];
}

export function WorkspaceContextMenu({ children, contentRef, inert, docked, open, onOpenChange, captureTarget,
  label, summary, items }: WorkspaceContextMenuProps) {
  function capture(event: SyntheticEvent) {
    // Keep native menus on text, links and controls. Also stop the document
    // listener of the primitive, without cancelling the browser's default.
    if (inert || !captureTarget(event.target)) event.stopPropagation();
  }
  return <ContextMenu.Root open={open && !inert} onOpenChange={onOpenChange}>
    <ContextMenu.Trigger render={<div className="workspace-main-panel workspace-menu-trigger" data-workspace-docked={docked || undefined}
      ref={contentRef} inert={inert} />}
      onContextMenuCapture={capture} onTouchStartCapture={capture}>
      {children}
    </ContextMenu.Trigger>
    <ContextMenu.Portal>
      <ContextMenu.Positioner className="workspace-menu-positioner" sideOffset={5} collisionPadding={8}>
        <ContextMenu.Popup className="workspace-menu" aria-label={label}>
          {summary && <div className="workspace-menu-summary">{summary}</div>}
          {items.map(item => <ContextMenu.Item key={item.key} className="workspace-menu-item" data-sound="press" onClick={item.onSelect}>
            {item.icon}{item.label}
          </ContextMenu.Item>)}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  </ContextMenu.Root>;
}
