/** 清单在构建时选定。登录仅读已核 API 入口，选择的 Core 页面在进入工作区时装配。 */
import "@rental-os/platform-admin/styles";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "motion/react";
import { createPlatformAdminEntry, lazyAdminPage } from "@rental-os/platform-admin/application";
import { ADMIN_BRAND_NAME, AdminBrandMark } from "@rental-os/platform-admin/shell";
import { applyMotionPreference, isMotionReduced } from "@rental-os/platform-admin/motion";
import { createRentalBrowserAdminSession } from "@rental-os/rental-core/admin/browser";
import { rentalAdminMessages } from "@rental-os/rental-core/admin/messages";
import { rentalOpenApi } from "virtual:crm-session";

const sessionOptions = { baseURL: import.meta.env.VITE_API_BASE_URL ?? "/api",
  federation: import.meta.env.MODE === "monorepo" || import.meta.env.VITE_FEDERATION_ENABLED === "true",
  loginDevelopment: import.meta.env.VITE_SHOW_ACCOUNT_SHORTCUTS === undefined
    ? import.meta.env.DEV : import.meta.env.VITE_SHOW_ACCOUNT_SHORTCUTS === "true" };
type HotRuntime = { factory: typeof createRentalBrowserAdminSession; options: string;
  session: ReturnType<typeof createRentalBrowserAdminSession>; root?: ReturnType<typeof createRoot>;
  app: ReturnType<typeof createPlatformAdminEntry> };
const previous = import.meta.hot?.data.runtime as HotRuntime | undefined;
const optionsKey = JSON.stringify([sessionOptions, rentalOpenApi]);
const reuseSession = previous?.factory === createRentalBrowserAdminSession && previous.options === optionsKey;
if (previous && !reuseSession) previous.session.dispose();
const session = reuseSession ? previous.session : createRentalBrowserAdminSession(sessionOptions);
if (!reuseSession && rentalOpenApi === "dist/http-openapi-portable.json") {
  session.http.interceptors.request.use(config => {
    if (config.url?.startsWith("/rental/v1/")) config.url = "/cores/rental/v1/" + config.url.slice("/rental/v1/".length);
    return config;
  });
}
previous?.app?.dispose();
const App = createPlatformAdminEntry({ brandName: ADMIN_BRAND_NAME, brand: <AdminBrandMark />,
  session, loginDisplay: session.loginDisplay, messages: rentalAdminMessages,
  federationLoginPage: session.federation ? lazyAdminPage(() => import("@rental-os/platform-admin/external-integrations")
    .then(module => module.FederationLoginPage)) : undefined,
}, async () => {
  const { createCollaborationWorkspace } = await import("./rental-collaboration-workspace");
  return create => createCollaborationWorkspace(session, create);
});
applyMotionPreference();
MotionGlobalConfig.skipAnimations = isMotionReduced();
const root = document.getElementById("root");
if (!root) throw new Error("组合后台缺少应用挂载节点");
// 页面工厂的更新可传到宿主入口；保留唯一会话和 React root，避免重复 root 与并发刷新。
const reactRoot = previous?.root ?? createRoot(root);
reactRoot.render(<StrictMode><App /></StrictMode>);
if (import.meta.hot) {
  import.meta.hot.data.runtime = { factory: createRentalBrowserAdminSession, options: optionsKey, session, root: reactRoot, app: App } satisfies HotRuntime;
  import.meta.hot.accept();
  import.meta.hot.prune(() => { reactRoot.unmount(); App.dispose(); session.dispose(); });
}
