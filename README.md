<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/platform-admin/public/brand/skylark-bilingual-white.svg">
  <img src="packages/platform-admin/public/brand/skylark-bilingual-black.svg" alt="云雀 OS（Skylark OS）" width="220">
</picture>

# 云雀 OS（Skylark OS）

**面向自主业务 Core 协同的开源多租户 Agent 原生企业业务操作系统**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/jenssenc/skylark-os?label=Base&color=0F766E)](https://github.com/jenssenc/skylark-os/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](package-lock.json)
[![NestJS](https://img.shields.io/badge/NestJS-10-E0234E.svg)](apps/platform-api/README.md)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](apps/platform-admin/README.md)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1.svg)](apps/platform-api/prisma/schema.prisma)

**简体中文** · [English](README.en.md)

[核心定位](#为什么是云雀-os) · [实机工作流](#实机-agent-工作流) · [系统架构](#系统架构) · [工程不变量](#核心工程不变量) · [快速启动](#快速启动) · [开发业务 Core](#开发与接入新-core)

</div>

---

<a id="为什么是云雀-os"></a>

## 为什么是云雀 OS？

> **基础模型解决通用推理；云雀 OS 解决智能如何安全、受控、可核验地承担真实企业业务后果。**

传统 SaaS 把团队锁死在孤立菜单与手工填表里；通用 Agent 框架擅长对话和流程编排，却缺少多租户权限、业务事务边界、刚性审批与人工接管界面。**云雀 OS（Skylark OS）** 不是某一个垂直行业的 SaaS 软件，而是一套 **零行业耦合的企业业务操作系统**：底座提供统一身份、组织 RBAC、跨核寻址、可靠事件、Model Gateway 与公共外壳；租赁（Rental）、CRM、多式联运（Multimodal / TMS）、工单等垂直业务以独立 **Business Core（自主业务包）** 插装运行。

| 维度 | 传统垂直 SaaS | 通用 Agent 编排框架 | **云雀 OS（Skylark OS）** |
| :--- | :--- | :--- | :--- |
| **交互范式** | 人在菜单与表单间逐项点选 | 对话框 + 松散工具调用 | **Agent 主工作台 + 独立成果侧窗 + 同壳业务 GUI 双模协同** |
| **行业扩展** | 单行业强耦合，跨业务靠外挂集成 | 无业务内核与数据模型 | **零行业底座 + 可插拔自主 Business Core**，各 Core 独占表、规则与版本锁 |
| **权限与写库安全** | 仅覆盖人工界面按钮 | 容易绕过 RBAC 或重复写入 | **实时双侧 ACL、刚性检查点、载荷哈希审批绑定与原收据幂等对账** |
| **人工接管与兜底** | 纯人工，缺少智能推进 | 出错无完整业务界面兜底 | **关键节点原生人工审批与局部重规划；不接 AI 仍为完整业务系统** |

### 一核双态：每个 Business Core 同时为 Agent 与人服务

| 角色 | Core 提供的正式交付物 | 治理与运行边界 |
| :--- | :--- | :--- |
| **面向 Agent · 结构化能力扩展包** | 强类型 `read / simulate / draft / commit` 能力、领域刚性检查点、版本化审批提案与 OAuth MCP 暴露 | 全部受租户收紧后的策略、实时成员/对象/字段 ACL 与 Model Gateway 预算单账约束 |
| **面向人 · 完整业务管理 GUI** | 与 Agent 主工作台共处同一外壳与会话，按 Core 与经营空间切换，完整覆盖日常管理与明细视图 | 随时监督、审批或直接人工接管；完全不依赖模型可用性，零 AI 亦可独立运行 |

---

<a id="实机-agent-工作流"></a>

## 实机 Agent 工作流

以下界面均截取自本地真实运行的多 Core 协作工作台（已同时装配 **Rental**、**CRM** 与 **Multimodal 多式联运** Core）。

### 1. 多式联运双通道编排与刚性人工审批

在多式联运交互演示（`/agent?demo=multimodal`）中，Agent 读取货主订单 `DEMO-001`（64 吨冷轧卷材 · 平顶山 → 苏州 · 72h 交期），自动比选公铁联运与全程公路加急运力，生成节省 ¥4,800 的一单三段运单拆分草稿，并在右侧**独立成果工作区的两级任务计划（Plan）**中严格停驻于 **第 4 步刚性检查点（人工审核方案）**——未经负责人确认，绝不锁定舱位或写入业务单据。

<p align="center">
  <img src=".github/media/skylark-agent-multimodal-plan.png" alt="云雀 OS 多式联运双通道 Agent 工作台与两级计划刚性审批检查点" width="100%">
</p>

### 2. 从批准提交到多 Core 协同的完整闭环

<table>
  <tr>
    <td width="50%" valign="top">
      <p><strong>批准后原子拆单与原收据三轴核验</strong></p>
      <p>负责人批准草稿 v1 后，多式联运 Core 原子生成三段关联运单（<code>DEMO-WB-001～003</code>），并沿原回执 <code>DEMO-RECEIPT-001</code> 核验方案快照、业务回执与安全边界。</p>
      <img src=".github/media/skylark-agent-multimodal-verified.png" alt="多式联运批准后原子拆单与原收据三轴核验" width="100%">
    </td>
    <td width="50%" valign="top">
      <p><strong>Agent 主入口与跨 Core 经营协同</strong></p>
      <p>同一工作台首页聚合租赁、经营、销售 CRM 与多式联运四位岗位助手，并实时汇集当前身份获权的跨 Core 业务待办与审批入口。</p>
      <img src=".github/media/skylark-agent-home.png" alt="云雀 OS Agent 主入口与多 Core 助手首页" width="100%">
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p><strong>多 Core 技能目录与人机边界管理</strong></p>
      <p>统一纳管所有已装 Core 暴露的受控能力，明确区分 <strong>助手技能（准备目标）</strong> 与 <strong>手动办理（直达业务页）</strong>，严格遵循成员权限。</p>
      <img src=".github/media/skylark-agent-skills.png" alt="多 Core 受控技能目录与边界管理" width="100%">
    </td>
    <td width="50%" valign="top">
      <p><strong>同壳业务管理 GUI 无缝人工接管</strong></p>
      <p>无需切换系统或二次登录，在同一套中性视觉外壳内随时进入完整业务工作台与行业表单，支持无 AI 独立运行。</p>
      <img src=".github/media/skylark-business-gui.png" alt="云雀 OS 同壳业务管理 GUI" width="100%">
    </td>
  </tr>
</table>

---

<a id="系统架构"></a>

## 系统架构

云雀 OS 采用四层严格解耦架构：顶层双模人机入口与底层零行业内核分离，中间由受控 Runtime / 能力治理平面统一裁定授权与事务，业务领域以独立 Core 插件形态插装。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/media/skylark-architecture-zh-dark.svg">
    <img src=".github/media/skylark-architecture-zh-light.svg" alt="云雀 OS 分层架构图" width="100%">
  </picture>
</p>

---

<a id="核心工程不变量"></a>

## 核心工程不变量

| 工程不变量 | 具体实现与强制边界 |
| :--- | :--- |
| **零行业入侵与数据主权** | `platform-*` 与 `core-*` 不含任何行业表（见[公共 schema](apps/platform-api/prisma/schema.prisma)），零 Core 即可独立编译、启动与源码导出。每个业务 Core 独占自身 PostgreSQL 表、SQL 迁移、计价／状态规则与写库事务。 |
| **引用 ≠ 权限（`CoreObjectReference`）** | [`CoreObjectReference`](packages/core-contracts/src/reference.ts) 统一跨 Core 对象寻址，但绝不隐式放行访问权。探索态跨核候选只读隔离，确认后才沉淀为正式 `CollaborationMapping`；每次跨核读取或事件交接均实时复核双侧成员、对象与字段 ACL。 |
| **刚性护栏内的两级规划** | Core 声明不可绕过的业务检查点（如拆单／建单前运力核验与人工审批）；Runtime 在租户收紧后的能力策略内生成有界 DAG（`GoalSpec` → `PlanGraph`），异常变更时仅对未执行子图做局部重规划，原位冻结已提交收据。 |
| **读写冷热分层与原收据对账** | `read / simulate / draft` 走只读快照与请求级 ACL 投影，保障连续对话与右侧成果区低延迟响应；`Proposal`、Model Gateway 财务预算单账与 Core `commit` 强制走 Fencing 租约、CAS、载荷哈希审批绑定与幂等原收据核对（`unknown` 只查原收据，绝不盲目重发）。 |
| **独立版本锁与可选 AI** | 底座与各 Core 通过 `CORE_DEPLOYMENT_LOCK` 独立升级与回退；AI Native Runtime 与 OAuth MCP 完全可选，关闭或未接通模型时传统业务 GUI 仍完整可用。 |

---

## 仓库结构与技术栈

**TypeScript 5.9 · NestJS 10 · React 19 · Vite 8 · Tailwind CSS 4 · UIArc · Prisma 5.22 · PostgreSQL 17**（npm workspaces）

```text
apps/
  platform-api / platform-admin      # 零 Core 纯净底座 API 与管理后台宿主
  rental-api   / rental-admin        # Rental 单 Core 宿主
  crm-api      / crm-admin           # CRM 及 Rental + CRM + 多式联运显式多 Core 组合宿主
  multimodal-api / multimodal-admin / multimodal-web   # 多式联运独立宿主与客户门户
  example-tickets-*                  # 最小非租赁 Core 参考宿主（3 表 / 4 页）
packages/
  core-contracts / core-host         # Core 清单、能力/UI/数据契约、包校验器与宿主内核
  platform-contracts / platform-*    # 多租户认证、RBAC、可靠事件/自动化、商业配额与 React 公共外壳
  ai-native-* / mcp-server           # 可选 Runtime、Model Gateway、预算单账与 OAuth MCP 服务
  ui-arc / ui-motiq / ui-tablecn     # 设计系统、动效原语与数据表格源码包
  rental-core / crm-core / multimodal-core  # 同仓维护的官方自主业务 Core
  example-tickets-core / example-records-core
clients/
  harness-plugin                     # 客户端 MCP / Harness 接入插件
```

> **数据部署边界**：当前 PostgreSQL 交付采用 L1（公共服务、所选 Core 与可选 AI/MCP 共用宿主数据库及原事务；适用宿主可通过连接串选择独立空 schema）。分池与跨机隔离（L2/L3）归 UB-DND 另行交付，仅修改连接串不构成该类隔离。

**模块技术导读**：[Core 接入手册](packages/core-contracts/README.md) · [公共服务端](packages/platform-server/README.md) · [公共后台外壳](packages/platform-admin/README.md) · [可靠事件与自动化](packages/platform-server/src/modules/automation/README.md) · [通用业务构件](packages/platform-server/src/modules/business-components/README.md) · [AI Native 服务端](packages/ai-native-server/README.md) · [MCP 服务](packages/mcp-server/README.md)

---

<a id="本地运行"></a>
<a id="快速启动"></a>

## 快速启动

前置依赖：**Node.js >= 22.12** · **npm** · **PostgreSQL 17**。

### 1. 启动零 Core 纯净底座

准备 PostgreSQL 17 独立空库（库名匹配 `zelo_platform_*`），在终端设置 `ZELO_PLATFORM_DATABASE_URL`、`AUTH_TOKEN_SECRET`（≥32 字节）与 `SEED_PLATFORM_PASSWORD`（≥8 位字母加数字）。数据库 URL 使用 `postgresql://`；显式选择的 schema 也须为空：

```bash
npm ci
npm run db:generate && npm run build
npm run db:migrate:deploy  # 迁移角色
# 将 ZELO_PLATFORM_DATABASE_URL 切换为同一数据库的运行角色
npm run db:initialize
npm run dev:platform
```

访问 `http://127.0.0.1:5176`（API `:3091`，默认账号 `platform / admin`），管理租户、RBAC、加密集成与 `/platform/core-packages`。

<a id="同仓开发-rental-与-crm"></a>

### 2. 同仓多 Core 开发（Rental · CRM · 多式联运）

在根目录 `.env.development.local` 配置本机 `DATABASE_URL`、`AUTH_TOKEN_SECRET` 与 `INTEGRATION_SECRET_KEY`。开发启动绝不自动迁移、初始化或重置存量库：

```bash
npm ci
npm run dev:prepare
npm run dev:migration-status   # 仅在核实备份且明确授权推进数据库时执行 npm run dev:migrate
npm run dev                    # Web: http://127.0.0.1:5175 | API: http://127.0.0.1:3000
```

前端页面经 Vite HMR 热更新；契约、后端源码或迁移变更经编译与包边界校验后自动重启。从 GitHub（`zelo-core` 标签）安装的第三方 Core 按 `<Core ID>-<版本>-<SHA256>` 隔离落盘并通过部署锁装配，不覆盖 `packages/` 源码。完整环境变量与宿主说明见 [apps/platform-api](apps/platform-api/README.md)。

### 3. macOS 一键启动脚本

在项目目录运行 [start-dev.sh](start-dev.sh)，或在 Finder 双击 [start-dev.command](start-dev.command)：

```bash
./start-dev.sh                       # 同仓组合；保持终端打开，Ctrl+C 停止
./start-dev.sh --check               # 只检查依赖，不读取环境文件
./start-dev.sh --install --prepare   # 首次按根锁安装并准备，然后启动
./start-dev.sh --platform            # 零 Core 公共底座
```

可用 `--api`、`--admin` 单独启动一端，`--root <目录>` 指定另一份完整 PG 检出，`--dry-run` 查看实际目录和命令。脚本补充常见 Node.js 与 Postgres.app 17 工具路径，复用上述宿主配置和原开发检查；若本地根目录保留旧源码快照，优先选择 Git 登记的 `codex/uxd-wave-one` 集成树，其次选择仍在登记的 `codex/postgresql-migration-032` 工作树。

---

<a id="开发与接入新-core"></a>

## 开发与接入新 Core

无需修改 `platform-*` / `core-*` 底座源码，完整步骤见 [五步快速接入手册](packages/core-contracts/README.md#五步快速接入)：

1. **清单与独立迁移**：用 `create.js` 生成脚手架或参照 [example-tickets-core](packages/example-tickets-core/README.md) 声明 `core.manifest.json`、权限点与独立 SQL 迁移。
2. **领域服务与同源 OpenAPI**：复用宿主身份／ALS 与同事务事件交接，由单一 Schema 生成输入校验与 `openapi.json`。
3. **页面与可选 AI 能力**：通过 `@rental-os/platform-admin/core` 的 `CorePage` / `CoreList` / `useCoreForm` 接入外壳（遵循 [UI 与 token 规范](packages/platform-admin/src/core/README.md#ui-与-token-接入)），按需声明受控 AI 能力与标准模板。
4. **包校验与两级授权**：使用 `check.js` 校验 `.tgz` 产物零违规，写入 `CORE_DEPLOYMENT_LOCK` 并完成“租户开通 → 租户成员分配”两级授权。

```bash
npm run build -w @rental-os/core-contracts
node packages/core-contracts/dist/capabilities.js --query SaveButton --json
node packages/core-contracts/dist/check.js <Core目录> --host <宿主版本JSON> --json
npm run export:platform -- --repo . --repository https://github.com/jenssenc/skylark-os --commit <完整SHA> --out skylark-os-platform.tgz
```

---

## 验证、协作与开源许可

- **CI 与本地校验**：主线 CI 覆盖零 Core、公共 AI、工单 AI/MCP、同仓三 Core PG17 宿主与四端客户端入口（[底座与发行升级](.github/workflows/zelo-platform-ci.yml) · [同仓与固定双仓宿主](.github/workflows/rental-development-ci.yml) · [客户端入口](.github/workflows/zelo-client-ci.yml)）。常用本地命令：`npm run lint` · `npm run build` · `npm run contract:validate` · `npm run dto:validate` · `node scripts/check-selected-prisma-types.cjs --mode <platform|rental|rental-ai>` · 部署规程见 [scripts/ops/deployment](scripts/ops/deployment/README.md)。
- **发行与包名兼容**：内部 workspace 包作用域与部署锁元数据保持既有兼容约定，保障存量安装与独立升级（详见[稳定发行来源](packages/core-contracts/README.md#stable-release-source)）。
- **贡献规范**：请保持底座零行业耦合（`platform-*` 与 `core-*` 不得反向依赖具体业务 Core）；使用 AI 编码工具前须先阅读 [AGENTS.md](AGENTS.md)（[CLAUDE.md](CLAUDE.md)）。
- **安全报告**：鉴权、跨租户隔离、凭据或 Core 越权问题请通过 **GitHub Private Vulnerability Reporting** 私密提交，切勿开启公开 Issue。
- **开源许可**：自有公开源码与文档采用 **[MIT License](LICENSE)**。第三方组件保留原许可：[UIArc](packages/ui-arc/LICENSE) · [Motiq](packages/ui-motiq/LICENSE) · [Tablecn](packages/ui-tablecn/README.md) · [Animate UI](packages/platform-admin/src/components/animate-sidebar/LICENSE.md)。
