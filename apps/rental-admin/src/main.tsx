/** 登录与业务工作区复用同一会话。桌面桥接从首个路由开始运行。 */
import "@rental-os/platform-admin/styles";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "motion/react";
import { createPlatformAdminEntry } from "@rental-os/platform-admin/application";
import { ADMIN_BRAND_NAME, AdminBrandMark } from "@rental-os/platform-admin/shell";
import { applyMotionPreference, isMotionReduced } from "@rental-os/platform-admin/motion";
import { createRentalBrowserAdminSession } from "@rental-os/rental-core/admin/browser";
import { rentalAdminMessages } from "@rental-os/rental-core/admin/messages";
import { rentalDesktopHost } from "@rental-os/rental-core/admin/agent-desktop/desktop-host";
import manifest from "virtual:core-manifest";

const session = createRentalBrowserAdminSession({ baseURL: import.meta.env.VITE_API_BASE_URL ?? "/api",
  loginDevelopment: import.meta.env.VITE_SHOW_ACCOUNT_SHORTCUTS === undefined
    ? import.meta.env.DEV : import.meta.env.VITE_SHOW_ACCOUNT_SHORTCUTS === "true",
});
if (manifest.entries.openapi === "dist/http-openapi-portable.json") {
  // 同一运输覆盖 JSON、图片与 CSV，刷新后仍使用该固定发行的业务入口。
  session.http.interceptors.request.use(config => {
    if (config.url?.startsWith("/rental/v1/")) {
      config.url = "/cores/rental/v1/" + config.url.slice("/rental/v1/".length);
    }
    return config;
  });
}
const App = createPlatformAdminEntry({ brandName: ADMIN_BRAND_NAME, brand: <AdminBrandMark />,
  session, loginDisplay: session.loginDisplay, messages: rentalAdminMessages,
}, async () => {
  const { createRentalWorkspace } = await import("./workspace");
  return create => createRentalWorkspace(session, create);
}, Boolean(rentalDesktopHost()));
applyMotionPreference();
MotionGlobalConfig.skipAnimations = isMotionReduced();
const root = createRoot(document.getElementById("root")!);
root.render(<StrictMode><App /></StrictMode>);
if (import.meta.hot) import.meta.hot.dispose(() => { root.unmount(); App.dispose(); session.dispose(); });
