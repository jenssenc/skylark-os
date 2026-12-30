# Zelo 公共 AI 后台

原页面的数值、时间和文本展示分别使用同版 `@rental-os/ai-native-admin/formatters` 和 `@rental-os/ai-native-admin/safe-display`，不加载额外的页面或会话。

此源码包提供原 SaaS 模型设置页、财务页和原请求会话。宿主使用自己的稳定 `AdminRuntime`，将 `createPublicPlatformModelSettingsPage(session.runtime)` 传入已有 `platformAiPage`。同一宿主已经登记 `PublicPlatformFinanceModule` 及其 Guard 政策时，传入 `{ finance: true }`，在原页显示费率、预算和额度申请。所有调用使用同一当前会话；保存和决定失应答后按原键读取。

公共宿主注册 `PublicTenantModelSettingsModule` 后，可将 `@rental-os/rental-legacy-ai-admin/tenant-model-settings/public-application` 的 `createPublicTenantModelSettingsPage(session.runtime)` 接入受 `system:params:manage` 保护的租户设置入口。同一个编辑器支持平台服务／BYOK、供应商目录和原保存收据；租户操作引用与原 Rental 空间引用分别保存。额度、调用记录和模型连接测试由各自的选装宿主提供。

本包按 `package.public.json` 选取源码，依赖同版 `@rental-os/ai-native-admin` 的设置视图、会话与管理词条。零 Core 的 `assemblePublicAiPackage` 使用公共包自己的清单，不装入本包。浏览器宿主继续用公共后台的构建与主题。租户的申请、空间分配和调用记录仍按其业务宿主选择。
