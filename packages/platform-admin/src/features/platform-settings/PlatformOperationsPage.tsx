/** 运维页保留原安全概览。仅在配套宿主中按当前维护权限读取诊断。 */
import { PLATFORM_DIAGNOSTICS_PERMISSION } from "@rental-os/platform-contracts/diagnostics";
import { useLocale } from "../../app/locale";
import { canManagePublicResource } from "../../application-access";
import { Result, Tabs } from "../../components/ui";
import { useAdminSession } from "../../runtime";
import { PageHeader } from "./PlatformPageHeader";
import { PlatformSecurityOverview } from "./PlatformSecuritySettings";
import { PlatformDiagnosticsPanel } from "./PlatformDiagnosticsPanel";

export function PlatformOperationsPage({ diagnosticsEnabled = false }: { diagnosticsEnabled?: boolean }) {
  const { t, locale } = useLocale();
  const { user, sessionVerified } = useAdminSession();
  if (!sessionVerified || !canManagePublicResource(user, "saas", PLATFORM_DIAGNOSTICS_PERMISSION))
    return <Result status="403" title="403" />;
  const title = locale === "en-US" ? "Platform operations" : t("平台运维中心");
  return <><PageHeader title={title} summary={!diagnosticsEnabled && t("安全基线")} />{diagnosticsEnabled
    ? <Tabs aria-label={title} items={[
      { key: "security", label: t("安全基线"), children: <PlatformSecurityOverview /> },
      { key: "diagnostics", label: locale === "en-US" ? "Runtime diagnostics" : "运行诊断", children: <PlatformDiagnosticsPanel /> }
    ]} /> : <PlatformSecurityOverview />}</>;
}
