/** 成果与原记录分别授权。只读目标取自宿主，不能用成果正文提供的路径替代。 */
import type { ComponentProps } from "react";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useLocale } from "../app/locale";
import { AgentRegisteredStructuredArtifactView } from "./artifacts";
import { CorePage, useCorePageHost, type CoreAdminPageAction } from "./CorePage";
import { useCoreSession } from "./useCoreSession";

export type CoreArtifactArchetypeProps = ComponentProps<typeof AgentRegisteredStructuredArtifactView> & {
  original?: CorePageLocation;
};

export function CoreArtifactArchetype({ original, ...view }: CoreArtifactArchetypeProps) {
  const host = useCorePageHost(), session = useCoreSession(), { locale } = useLocale();
  const actions: CoreAdminPageAction<never>[] = [];
  const originalPath = () => {
    if (!original || original.coreId !== host.page.coreId) return;
    const page = host.pages.get(corePageKey(original.coreId, original.pageId));
    if (!page || page.definition.purpose !== "original_read" || !session.canReadPage(page)) return;
    try { return resolveCorePageLocation(host.pages, original); } catch { return; }
  };
  if (originalPath()) actions.push({ id: "original", kind: "open", slot: "navigation",
    label: locale === "en-US" ? "Open original record" : "查看原记录", open: () => {
      const path = originalPath();
      if (path && host.isActive?.() !== false) host.navigate(path);
    } });
  return <CorePage<never> actions={actions}><AgentRegisteredStructuredArtifactView {...view} /></CorePage>;
}
