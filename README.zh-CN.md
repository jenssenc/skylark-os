# 云雀SaaS（Skylark SaaS）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/platform-admin/public/brand/skylark-bilingual-white.svg">
  <img src="packages/platform-admin/public/brand/skylark-bilingual-black.svg" alt="云雀SaaS Skylark" width="216">
</picture>

**开源多租户业务底座，提供统一管理后台和 Agent 工作台。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/jenssenc/skylark-saas?label=Base&color=0F766E)](https://github.com/jenssenc/skylark-saas/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](package-lock.json)
[![NestJS](https://img.shields.io/badge/NestJS-10-E0234E.svg)](apps/platform-api/README.md)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](apps/platform-admin/README.md)

[English](README.md) | **简体中文**

---

**云雀SaaS（Skylark SaaS）** 提供租户身份、组织与角色权限、审计和事务内事件交接。Rental、CRM、多式联运和工单示例以 **Business Core（业务包）** 接入。

[Core 清单](packages/core-contracts/src/manifest.ts)要求提供 `server` 入口。`ai` 和 `admin` 可分别选装，由宿主按版本装配。

1. Core 在 [**Agent 能力**](packages/core-contracts/src/ai.ts)中按需声明 `read / simulate / draft / commit`。实际可用范围取决于宿主登记、租户配置和当前用户权限。
2. Core 通过[公共组件与插槽](packages/platform-admin/src/core/README.md#ui-与-token-接入)提供**管理页面**。登录、导航、主题和会话由底座管理。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/media/skylark-agent-workbench-dark.png">
    <img src=".github/media/skylark-agent-workbench-light.png" alt="云雀SaaS 工作台" width="100%">
  </picture>
</p>

## 架构设计

```mermaid
flowchart TD
  Actor[当前租户成员] --> Workbench[Agent 工作台]
  Actor --> GUI[管理后台 · 已登记的业务页面]
  Workbench --> Runtime[选装 AI Native · 已登记的工具]
  Runtime --> Cap[服务端校验 · 当前权限与必要审批]
  GUI --> Cap
  Cap --> Cores[所选业务 Core · Rental / CRM / 多式联运 / 工单示例]
  Kernel[公共底座 · 身份、组织 RBAC、事件与审计]
  Kernel -.提供公共服务.-> Runtime
  Kernel -.提供公共服务.-> Cap
  Kernel -.提供公共服务.-> Cores
```

### 核心工程边界

- 在**零 Core** 配置下，底座可独立构建、运行和[导出源码](packages/core-contracts/README.md#单独取出底座源码)。租户和角色管理使用[公共数据模型](apps/platform-api/prisma/schema.prisma)，无需模型服务。业务表、迁移、领域规则和写入由所属 Core 负责。
- **跨 Core 权限**由双方分别核验。[`CoreObjectReference`](packages/core-contracts/src/reference.ts) 只定位对象。[候选关联](packages/platform-contracts/src/ai-candidate-link.ts)只供分析。沿该关联提交前，须核实经人工确认且仍有效的 `CollaborationMapping` 和双方当前的成员资格、对象与字段权限。
- **规划**采用公开的 [`GoalSpec` 和 `PlanGraph`](packages/platform-contracts/src/ai-goal-plan.ts) 描述目标和有界步骤依赖。[公共计划校验](packages/ai-native-server/src/runtime/plan-graph-replan.ts)供 CRM 核对续租计划，供 Rental 校验局部重规划。检查通过不授予执行权。[候选转正式映射](packages/ai-native-server/src/runtime/cross-core-candidate-link.ts)和[批次交付核验](packages/ai-native-server/src/runtime/goal-delivery-coordinator.ts)保留在源码内。
- **原收据**用于核对写入结果。`draft` 可以保存草稿，正式业务提交另行办理。`draft` 和 `commit` 都须声明幂等策略和只读核对能力 `reconcileRead`。结果为 `unknown` 时只查原操作，不重发。例如，装配[CRM 委托适配器](packages/crm-ai-adapters/src/renewal-mandates.ts)后，可按原 `operationId` [查询创建收据](packages/crm-core/src/agent-goal-http.ts)。
- AI Native 和 OAuth MCP 是宿主显式接入的**选装服务**。服务端模型调用经 Model Gateway 核验权限和预算。安装 Core 不会自动启用模型或开放 MCP 工具。

## 仓库目录结构

技术栈：**TypeScript 5.9 · NestJS 10 · React 19 · Vite 8 · Tailwind CSS 4 · UIArc · Prisma 5.22 · PostgreSQL 17**（npm workspaces）。

```text
apps/
  platform-api / platform-admin      # 零 Core 纯净底座 API 与后台宿主
  rental-api   / rental-admin        # Rental 单 Core 宿主
  crm-api      / crm-admin           # CRM 及 Rental+CRM 显式多 Core 组合宿主
  example-tickets-*                  # 最小非租赁 Core 参考宿主（3 表 / 4 页）
packages/
  core-contracts / core-host         # Core 清单、能力/UI/数据接入契约、包校验器与宿主内核
  platform-contracts / platform-*    # 多租户认证、RBAC、可靠事件/自动化、商业配额与 React 公共外壳
  ai-native-* / mcp-server           # 可选 Runtime、Model Gateway、预算单账与 OAuth MCP 服务
  ui-arc / ui-motiq / ui-tablecn     # 设计系统、动效原语与数据表格源码包
  rental-core / crm-core             # 同仓维护的官方业务 Core
  example-tickets-core / example-records-core
clients/
  harness-plugin                     # 客户端 MCP / Harness 接入插件
```

PostgreSQL 17 默认采用 L1 部署，平台、所选 Core 和选装的 AI/MCP 共用宿主数据库，可共用本地事务。部分宿主支持用 `?schema=` 选择空 schema。[Rental](apps/rental-api/README.md) 仅支持 L1。[同仓分库演练](tests/core-split-db-fault-isolation.test.cjs)在一个临时集群的独立库中核对平台、CRM 和多式联运的故障隔离与恢复。分池或跨机部署（L2/L3）仍须逐宿主装配和验证，无法仅靠修改 URL 启用。

模块入口：[Core 接入手册](packages/core-contracts/README.md) · [公共服务端](packages/platform-server/README.md) · [公共后台外壳](packages/platform-admin/README.md) · [可靠事件与自动化](packages/platform-server/src/modules/automation/README.md) · [通用业务构件](packages/platform-server/src/modules/business-components/README.md) · [AI Native 服务端](packages/ai-native-server/README.md) · [MCP 服务](packages/mcp-server/README.md)。

## 快速启动

前置依赖：**Node.js >= 22.12** · **npm** · **PostgreSQL 17**。

### 1. 启动零 Core 纯净底座

准备 PostgreSQL 17 独立空库（库名匹配 `zelo_platform_*`），在终端设置 `ZELO_PLATFORM_DATABASE_URL`、`AUTH_TOKEN_SECRET`（≥32 字节）与 `SEED_PLATFORM_PASSWORD`（≥8 位字母加数字）。数据库 URL 使用 `postgresql://`；显式选择的 schema 也须为空：

```bash
npm ci
npm run db:generate && npm run build
npm run db:migrate:deploy && npm run db:initialize
npm run dev:platform
```

访问 `http://127.0.0.1:5176`（API `:3091`，默认账号 `platform / admin`），管理租户、RBAC、加密集成与 `/platform/core-packages`。

### 同仓开发 Rental 与 CRM

在根目录 `.env.development.local` 配置本机 `DATABASE_URL`、`AUTH_TOKEN_SECRET` 与 `INTEGRATION_SECRET_KEY`。开发启动绝不自动迁移、初始化或重置存量库：

```bash
npm ci
npm run dev:prepare
npm run dev:migration-status   # 仅在核实备份且明确授权推进数据库时执行 npm run dev:migrate
npm run dev                    # Web: http://127.0.0.1:5175 | API: http://127.0.0.1:3000
```

前端页面经 Vite HMR 热更新。契约、后端源码或迁移变更经编译与包边界校验后自动重启。从 GitHub（`zelo-core` 标签）安装的第三方 Core 按 `<Core ID>-<版本>-<SHA256>` 隔离落盘并通过部署锁装配，不覆盖 `packages/` 源码。完整环境变量与宿主说明见 [apps/platform-api](apps/platform-api/README.md)。

[Rental](apps/rental-admin/src/main.tsx) 和[组合 Web 宿主](apps/crm-admin/src/rental-collaboration-main.tsx)通过[公共登录入口](packages/platform-admin/src/application.tsx)延后加载业务模块。首次访问首页、工作台、个人资料（`/settings/profile`）或显式登录地址时，先核验会话，按需登录，再加载业务路由。租户短别名、其他深链和桌面桥接直接加载完整路由。

[同仓准备器](scripts/dev-workspace.cjs)在普通开发收据中记录各组编译输入和产物摘要。处理器和内存充足时，首次准备可在依次生成三个宿主 Client 的同时编译平台合同和 Core 合同。其余编译组和已有收据的复用检查均等待三个 Client 就绪。CRM 和多式联运均需编译公共 AI 声明，普通宿主仍不启用选装 AI 运行入口。首次准备或旧收据无摘要时全量编译。后续启动和监听重建会复核源码、配置与依赖锁、Node 与 TypeScript、所选 Prisma Client 以及实际产物。某组失配时重编该组及下游。例如只改 CRM 服务端源码时，会重编 CRM 和组合 API。各组只核实际使用的配置继承链；选装配置和客户端 Markdown 仍进入完整源码快照与监听，不触发普通编译失效，其余客户端材料只影响原生客户端组。摘要核对逐件读取文件，打包仍独立保留字节快照。每次仍核全部选中包、迁移和部署锁。日志单列 Client 和输入核对的耗时，这段时间包含在编译与核对总耗时内。打包单独计时。固定发行和选装 AI 候选仍按各自流程独立构建。

普通源码 API 完成监听并复核当前子进程、部署锁和编译输入后，输出 `zelo-source-api-ready`。`elapsedMs` 用单调时钟计时，首次从准备开始，重建从该批首个文件监听回调开始，含防抖、旧进程排空、编译、打包和启动。只在摘要复核中发现变更时，`t0` 标为 `input-recheck`，从这次复核起算。`startupMs` 单列等待子进程监听的时间。编辑器保存、健康请求及登录完成时间须另测。

完成同仓 `npm run dev:prepare` 后，`npm run test:payment-provider-currency`、`npm run test:tenant-integration-default`、`npm run test:integration-connectivity` 和 `npm run test:saas-subscription` 分别核对收单币种、原商户与文件依赖、离线探针和订阅。

`node --test tests/rental-coupling.test.cjs` 需要首父提交。[同仓检查](tests/rental-coupling.test.cjs)按文件与目标比较 Rental 公共表静态访问和旧 AI 兼容导入的增量，并核对公共平台与 AI Native 源码的反向导入、`tests/` 下的测试和夹具对退役宿主的直接依赖。模块导入检查只识别字面量路径。历史 Git 原件和独立组合夹具里的路径参数不代表当前宿主已通过回归。

完成同仓 `npm run dev:prepare` 并准备本机 PG17 工具后，`npm run test:saas-foundation` 运行[同仓恢复与租户回归](tests/pg17-workspace-restore.test.cjs)。它自行新建和清理独占集群，分别恢复零 Core、Rental、Rental 选装 AI 和三 Core。单 Rental 还原后通过[真实宿主](tests/fixtures/rental-access.cjs)检查开户、首次改密、撤销空间授权、重置管理员密码和冻结租户。普通 Rental 与三 Core 副本还会检查[库存争抢、退款并发及迟到收款](tests/helpers/rental-pg17-contention.cjs)。

三个含 Rental 的组合都检查[订单附件和读取权限](tests/fixtures/rental-attachment.cjs)。[选装 AI 样本](tests/fixtures/rental-ai-in-flight.cjs)还按原键核对公共和兼容仓储返回的同一订单、批准消费、已结用量和未决预留。演练使用合成数据，不调用模型、访问业务库或办理真实收退款。增量只覆盖同仓 MM 迁移，旧发行升级需要单独验证。

[退役宿主用例](tests/legacy-checkout)按原相对目录保留为只读文本。旧整库流程、内存租户、原宿主打包和旧本地 Prisma 生成器依赖各自版本的宿主与工具，不能在当前树执行。旧版断言可追溯到[归档前的文件](https://github.com/jenssenc/skylark-saas/tree/55b679071c8b4c4d813f681597071bac0af70377/tests)。恢复单项验证时应先核当前消费者与数据来源，历史结果不计入现行覆盖。AI 历史索引只读原提交的本地 Git 对象，浅检出缺少对象会报错。独立 Rental 的 MCP 身份检查仍需显式指定[配套源码](tests/fixtures/mcp/original-identity.cjs)。

`node --test tests/core-split-db-fault-isolation.test.cjs` 依赖 PATH 中的 PG17 工具和同仓构建。它在单个临时集群中分库应用平台、CRM 和多式联运的迁移，验证 CRM 故障期间的隔离、恢复后附件撤权及平台不可用时的拒绝行为。缺少工具会报错，演练不使用外部数据库连接。

同仓准备完成后，`node --test tests/rental-workspace-clients.test.cjs` 构建 [独立 Rental 后台](apps/rental-admin)、[商户官网](apps/tenant-website)、[企业门户](apps/enterprise-portal)、[客户小程序](apps/miniprogram) 和 [员工小程序](apps/staff-miniprogram)。后台与 PG17 恢复演练复用[同一归档生成的单 Rental 部署锁](tests/helpers/rental-workspace-deployment.cjs)。两个小程序仅供本地预览。五端离线构建不覆盖实页、微信审核、真实交易或正式发布。

[同仓 CI](.github/workflows/rental-development-ci.yml) 设置 `RENTAL_WORKSPACE_VERIFY_IMAGES=1`，用本次提交和同一部署锁构建临时 API、Web 镜像，核对镜像 ID、标签和文件摘要。它在[四组 PG17 恢复](tests/helpers/pg17-workspace-restore.cjs)中的普通单 Rental 副本上启动这对镜像，经 HTTPS 核对首页和平台首次登录，再用镜像内的 Rental 仓储[回读原收据](tests/fixtures/rental-image-readback.cjs)。订单读取不经过商户界面。测试使用隔离网络、一次性证书和本地套接字，结束后移除临时资源，不推送镜像。

### macOS 启动

在项目目录运行 [start-dev.sh](start-dev.sh)，或在 Finder 双击 [start-dev.command](start-dev.command)：

```bash
./start-dev.sh                       # 同仓组合；保持终端打开，Ctrl+C 停止
./start-dev.sh --check               # 只检查依赖，不读取环境文件
./start-dev.sh --install --prepare   # 首次按根锁安装并准备，然后启动
./start-dev.sh --platform            # 零 Core 公共底座
```

可用 `--api`、`--admin` 单独启动一端，`--root <目录>` 指定另一份完整 PG 检出，`--dry-run` 查看实际目录和命令。脚本补充常见 Node.js 与 Postgres.app 17 工具路径，复用上述宿主配置和原开发检查。安装、准备由对应参数开启，数据库操作沿用原宿主配置与授权。若本地根目录保留旧源码快照，优先使用 Git 登记的 `codex/uxd-wave-one` 集成树，其次选择仍在登记的 `codex/postgresql-migration-032` 工作树。

## 开发与接入新 Core

无需修改 `platform-*` / `core-*` 底座源码，完整步骤见 [五步快速接入手册](packages/core-contracts/README.md#五步快速接入)：

1. **清单与独立迁移**：用 `create.js` 生成脚手架或参照 [example-tickets-core](packages/example-tickets-core/README.md) 声明 `core.manifest.json`、权限点与独立 SQL 迁移。
2. **领域服务与同源 OpenAPI**：复用宿主身份／ALS 与同事务事件交接，由单一 Schema 生成输入校验与 `openapi.json`。
3. **页面与可选 AI 能力**：通过 `@rental-os/platform-admin/core` 的 `CorePage` / `CoreList` / `useCoreForm` 接入外壳（遵循 [UI 与 token 规范](packages/platform-admin/src/core/README.md#ui-与-token-接入)），按需声明受控 AI 能力与标准模板。
4. **包校验与两级授权**：使用 `check.js` 校验 `.tgz` 产物零违规，写入 `CORE_DEPLOYMENT_LOCK` 并完成“SaaS 租户开通 → 租户成员分配”两级授权。

```bash
npm run build -w @rental-os/core-contracts
node packages/core-contracts/dist/capabilities.js --query SaveButton --json
node packages/core-contracts/dist/check.js <Core目录> --host <宿主版本JSON> --json
npm run export:platform -- --repo . --repository https://github.com/jenssenc/skylark-saas --commit <完整SHA> --out skylark-saas-platform.tgz
```

## 验证与兼容约定

日常主线 CI 使用触发提交的完整 SHA，覆盖零 Core、公共 AI、工单 AI/MCP、同仓三 Core 的 PG17 宿主和五个 Rental 客户端入口。固定独立 Rental 组合与跨正式 PG17 Release 升级通过手动工作流参数选择，继续核验完整 SHA、版本、Tag、真实 Release 和原迁移。[底座与发行升级](.github/workflows/zelo-platform-ci.yml) · [同仓与固定双仓宿主](.github/workflows/rental-development-ci.yml) · [客户端入口](.github/workflows/zelo-client-ci.yml)

- **静态与构建校验**：`npm run lint` · `npm run build` · `npm run contract:validate` · `npm run dto:validate` · `node scripts/check-selected-prisma-types.cjs --mode <platform|rental|rental-ai>` · 独立打包与部署规程见 [scripts/ops/deployment](scripts/ops/deployment/README.md)。
- 底座与 Core 沿用 `@rental-os` 包作用域，**分别维护版本**。`CORE_DEPLOYMENT_LOCK` 固定所选组合。[升级预检](packages/core-contracts/src/update.ts)按当前锁核对[发行来源](packages/core-contracts/README.md#stable-release-source)、版本和迁移记录，只支持向前升级。回退须另行验证数据兼容性和恢复方案。

## 贡献、安全与许可

- **开发协作**：请保持底座零行业耦合（`platform-*` 与 `core-*` 不得反向依赖具体业务 Core）；使用 AI 编码工具前须先阅读 [AGENTS.md](AGENTS.md)（[CLAUDE.md](CLAUDE.md)）。
- **安全报告**：鉴权、跨租户隔离、凭据或 Core 越权问题请通过 **GitHub Private Vulnerability Reporting** 私密提交，切勿开启公开 Issue。
- **开源许可**：自有公开源码与文档采用 **[MIT License](LICENSE)**。第三方组件保留原许可：[UIArc](packages/ui-arc/LICENSE) · [Motiq](packages/ui-motiq/LICENSE) · [Tablecn](packages/ui-tablecn/README.md) · [Animate UI](packages/platform-admin/src/components/animate-sidebar/LICENSE.md)。
