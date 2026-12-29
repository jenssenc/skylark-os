/** CRM 宿主只登记已核定包的页面贡献；公共应用持有唯一会话、请求、缓存、登录和外壳。 */
import "@rental-os/platform-admin/styles";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "motion/react";
import { registerCoreAdminPages } from "@rental-os/core-contracts";
import { createCrmAdmin, createCrmWorkSources } from "@rental-os/crm-core/admin";
import { createPlatformAdminApplication } from "@rental-os/platform-admin/application";
import { createBrowserAdminSession } from "@rental-os/platform-admin/runtime";
import { ADMIN_BRAND_NAME, AdminBrandMark } from "@rental-os/platform-admin/shell";
import { applyMotionPreference, isMotionReduced } from "@rental-os/platform-admin/motion";
import { CollaborationPage } from "@rental-os/platform-admin/collaboration";
import manifest, { collaboration, coreOrder, multimodal, rental } from "virtual:crm-core-manifest";

if (!manifest || manifest.id !== "crm" || collaboration || rental) throw new Error("公共 CRM 后台缺少与当前入口一致的固定清单");
const contributions = [{ manifest, contribution: createCrmAdmin() }, ...multimodal ? [multimodal] : []];
const registered = registerCoreAdminPages(coreOrder.map(id => {
  const selected = contributions.find(entry => entry.manifest.id === id);
  if (!selected) throw new Error("当前后台缺少已核定的 Core 页面");
  return selected;
}));
if (!registered.ok) throw new Error(registered.issues.map(issue => `${issue.field} ${issue.message}`).join("\n"));
const sessionOptions = { baseURL: import.meta.env.VITE_API_BASE_URL ?? "/api",
  storageKey: multimodal ? "zelo:crm-multimodal-admin" : "zelo:crm-admin" };
type HotRuntime = { factory: typeof createBrowserAdminSession; options: string;
  session: ReturnType<typeof createBrowserAdminSession>; root?: ReturnType<typeof createRoot>;
  app: ReturnType<typeof createPlatformAdminApplication> };
const previous = import.meta.hot?.data.runtime as HotRuntime | undefined;
const optionsKey = JSON.stringify(sessionOptions);
const reuseSession = previous?.factory === createBrowserAdminSession && previous.options === optionsKey;
if (previous && !reuseSession) previous.session.dispose();
const session = reuseSession ? previous.session : createBrowserAdminSession(sessionOptions);
previous?.app?.dispose();
const App = createPlatformAdminApplication({ brandName: ADMIN_BRAND_NAME, brand: <AdminBrandMark />, session, pages: registered.pages,
  workSources: createCrmWorkSources(),
  ...(multimodal ? { collaborationPage: CollaborationPage } : {}) });
applyMotionPreference();
MotionGlobalConfig.skipAnimations = isMotionReduced();
const root = document.getElementById("root");
if (!root) throw new Error("CRM 后台缺少应用挂载节点");
const reactRoot = previous?.root ?? createRoot(root);
reactRoot.render(<StrictMode><App /></StrictMode>);
if (import.meta.hot) {
  import.meta.hot.data.runtime = { factory: createBrowserAdminSession, options: optionsKey, session, root: reactRoot, app: App } satisfies HotRuntime;
  import.meta.hot.accept();
  import.meta.hot.prune(() => { reactRoot.unmount(); App.dispose(); session.dispose(); });
}
