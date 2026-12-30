# Skylark SaaS

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/platform-admin/public/brand/skylark-logo-white.svg">
  <img src="packages/platform-admin/public/brand/skylark-logo-black.svg" alt="Skylark SaaS" width="240">
</picture>

**An open-source platform for multi-tenant applications with a shared admin shell and Agent workbench.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/jenssenc/skylark-saas?label=Base&color=0F766E)](https://github.com/jenssenc/skylark-saas/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](package-lock.json)
[![NestJS](https://img.shields.io/badge/NestJS-10-E0234E.svg)](apps/platform-api/README.md)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](apps/platform-admin/README.md)

**English** | [简体中文](README.zh-CN.md)

---

**Skylark SaaS** provides tenant identity, organization and role management, auditing, and transactional event handoff. Rental, CRM, Multimodal Transport and the Tickets example plug in as **Business Cores**.

The [Core manifest](packages/core-contracts/src/manifest.ts) requires a `server` entry. `ai` and `admin` are optional. The host chooses compatible entries for each deployment.

1. Cores expose **Agent tools** through [capabilities](packages/core-contracts/src/ai.ts) with a `read`, `simulate`, `draft` or `commit` effect. Host registration, tenant policy and current user permissions determine which tools are available.
2. Cores contribute **admin pages** through [shared components and slots](packages/platform-admin/src/core/README.md#ui-与-token-接入). The platform manages sign-in, navigation, themes and sessions.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/media/skylark-agent-workbench-dark.png">
    <img src=".github/media/skylark-agent-workbench-light.png" alt="Skylark SaaS Workspace" width="100%">
  </picture>
</p>

## Architecture

```mermaid
flowchart TD
  Actor[Tenant member] --> Workbench[Agent workbench]
  Actor --> GUI[Admin shell · Registered pages]
  Workbench --> Runtime[Optional AI Native runtime · Registered tools]
  Runtime --> Cap[Server checks · Current permissions and required approvals]
  GUI --> Cap
  Cap --> Cores[Selected Cores · Rental / CRM / Multimodal Transport / Tickets example]
  Kernel[Platform · Identity, org RBAC, events and audit]
  Kernel -.Shared services.-> Runtime
  Kernel -.Shared services.-> Cap
  Kernel -.Shared services.-> Cores
```

### Core Design Invariants

- The **zero-Core platform** can build, run and [export its source](packages/core-contracts/README.md#单独取出底座源码) on its own. Tenant and role management use the [public schema](apps/platform-api/prisma/schema.prisma) and need no model provider. Each Core owns its business tables, migrations, rules and writes.
- **Cross-Core access** requires authorization on both sides. A [`CoreObjectReference`](packages/core-contracts/src/reference.ts) only identifies an object. [Candidate links](packages/platform-contracts/src/ai-candidate-link.ts) are for analysis only. A commit based on a link requires an active, human-confirmed `CollaborationMapping` and current checks of membership, object access and field permissions on both sides.
- **Planning** uses the public [`GoalSpec` and `PlanGraph` contracts](packages/platform-contracts/src/ai-goal-plan.ts) to describe goals and bounded step dependencies. [Plan validation](packages/ai-native-server/src/runtime/plan-graph-replan.ts) checks CRM renewal plans and partial replanning in Rental. Execution still requires authorization. [Candidate mapping](packages/ai-native-server/src/runtime/cross-core-candidate-link.ts) and [batch delivery verification](packages/ai-native-server/src/runtime/goal-delivery-coordinator.ts) remain internal.
- **Writes and receipts** follow the effect of each tool. A `draft` can persist data before the business action is committed. Both `draft` and `commit` must declare an idempotency policy and a read-only `reconcileRead` capability. For `unknown` outcomes, look up the original operation without resubmitting it. For example, hosts with the [CRM mandate adapter](packages/crm-ai-adapters/src/renewal-mandates.ts) can [retrieve the creation receipt](packages/crm-core/src/agent-goal-http.ts) by the original `operationId`.
- AI Native and OAuth MCP are **optional services** enabled by the host. Server-side model calls go through Model Gateway for permission and budget checks. Installing a Core does not enable a model or publish MCP tools.

## Workspace Layout

Stack: **TypeScript 5.9 · NestJS 10 · React 19 · Vite 8 · Tailwind CSS 4 · UIArc · Prisma 5.22 · PostgreSQL 17** (npm workspaces).

```text
apps/
  platform-api / platform-admin      # Standalone zero-Core API & Web hosts
  rental-api   / rental-admin        # Single-Core Rental hosts
  crm-api      / crm-admin           # Explicit CRM & Rental+CRM multi-Core hosts
  example-tickets-*                  # Minimal 3-table / 4-page reference hosts
packages/
  core-contracts / core-host         # Core manifest, capability/UI/data contracts, validator & kernel
  platform-contracts / platform-*    # Multi-tenant auth, RBAC, events/automation, commerce & React shell
  ai-native-* / mcp-server           # Opt-in Runtime, Model Gateway, budget ledger & OAuth MCP server
  ui-arc / ui-motiq / ui-tablecn     # Shared design system, motion primitives & data table sources
  rental-core / crm-core             # First-party Business Cores developed in-workspace
  example-tickets-core / example-records-core
clients/
  harness-plugin                     # Client-side MCP / Harness integration
```

Under the default PostgreSQL 17 deployment (L1), the platform, selected Cores and optional AI/MCP modules share the host database and can participate in local transactions. Supported hosts can select an empty schema with `?schema=`. [Rental](apps/rental-api/README.md) supports L1 only. The [workspace drill](tests/core-split-db-fault-isolation.test.cjs) tests fault isolation and recovery across separate platform, CRM and Multimodal databases in one temporary cluster. Separate pools or servers (L2/L3) require host integration and verification beyond changing the URL.

Module documentation: [Core Integration Guide](packages/core-contracts/README.md) · [Platform Server](packages/platform-server/README.md) · [Platform Admin Shell](packages/platform-admin/README.md) · [Events & Automation](packages/platform-server/src/modules/automation/README.md) · [Business Components](packages/platform-server/src/modules/business-components/README.md) · [AI Native Server](packages/ai-native-server/README.md) · [MCP Server](packages/mcp-server/README.md).

<a id="本地运行"></a>

## Quick Start

Prerequisites: **Node.js >= 22.12** · **npm** · **PostgreSQL 17**.

### 1. Zero-Core Base

Provision an empty PostgreSQL 17 database (`zelo_platform_*`) and export `ZELO_PLATFORM_DATABASE_URL`, `AUTH_TOKEN_SECRET` (>= 32 bytes), and `SEED_PLATFORM_PASSWORD` (>= 8 chars, alphanumeric). Use a `postgresql://` connection URL; an explicitly selected schema must also be empty:

```bash
npm ci
npm run db:generate && npm run build
npm run db:migrate:deploy && npm run db:initialize
npm run dev:platform
```

Web listens on `http://127.0.0.1:5176` and API on `http://127.0.0.1:3091` (`platform / admin`). Manage tenants, org RBAC, encrypted integrations, and `/platform/core-packages`.

### 2. Monorepo Development (Base + Rental + CRM)

Configure `DATABASE_URL`, `AUTH_TOKEN_SECRET`, and `INTEGRATION_SECRET_KEY` in `.env.development.local`. Dev startup never auto-migrates, seeds, or resets existing databases:

```bash
npm ci
npm run dev:prepare
npm run dev:migration-status   # Run `npm run dev:migrate` only after backup & explicit approval
npm run dev                    # Web: http://127.0.0.1:5175 | API: http://127.0.0.1:3000
```

Frontend TSX/CSS hot-reloads via Vite; contract or backend edits rebuild and verify package boundaries before restarting. Third-party Cores installed from GitHub (`zelo-core` topic) are unpacked immutably under `<install-root>/<coreId>-<version>-<sha256>` and wired via deployment locks without touching `packages/`. See [apps/platform-api](apps/platform-api/README.md) and [README.zh-CN.md](README.zh-CN.md#同仓开发-rental-与-crm) for host configuration details.

The [Rental](apps/rental-admin/src/main.tsx) and [combined Web hosts](apps/crm-admin/src/rental-collaboration-main.tsx) use the [shared sign-in entry](packages/platform-admin/src/application.tsx) to defer business modules. On the home, workbench, profile (`/settings/profile`) and explicit sign-in routes, they check the session and complete sign-in if needed before loading business routes. Tenant aliases, other deep links and desktop integrations load the full router directly.

The [workspace builder](scripts/dev-workspace.cjs) records compiler inputs and output digests in the local development receipt. On a first build with enough CPU and memory, the builder can compile the platform and Core contracts while it generates the three host clients in sequence. Other groups and all reuse checks wait for the three clients. Both CRM and multimodal transport compile against the public AI declarations. This does not activate the optional AI runtime. A first run or an older receipt without these digests requires a full build. On restart or a watched change, it checks sources, configuration, dependency locks, Node, TypeScript, generated Prisma clients and actual outputs. A CRM-only source edit rebuilds CRM and the combined API. Each group checks the configuration inheritance chain it uses. Optional configurations and client Markdown remain in the complete source snapshot and watch set without invalidating compilation. Other client materials affect the native client group. Digest checks read one file at a time; packaging retains its own byte snapshots. Every run still checks the complete packages, migrations and deployment lock. Compilation time includes the separately logged client preparation and input checks. Packaging is timed independently. Fixed releases and opt-in AI candidates use their own builders.

The source API supervisor logs `zelo-source-api-ready` after confirming the current child, deployment lock and build inputs. The monotonic `elapsedMs` starts at preparation for the initial run or at the first observed file event for a rebuild. A rebuild includes debounce, shutdown, compilation, packaging and startup. If an input check discovers the change first, `t0` is `input-recheck` and timing starts at that check. `startupMs` measures the wait for the child to listen. Editor saves, health responses and sign-in require separate measurements.

### macOS Launcher

Run [start-dev.sh](start-dev.sh) from the project directory, or double-click [start-dev.command](start-dev.command) in Finder:

```bash
./start-dev.sh                       # Workspace hosts; keep the terminal open, Ctrl+C to stop
./start-dev.sh --check               # Check dependencies without loading environment files
./start-dev.sh --install --prepare   # Install from the root lock, prepare, then start
./start-dev.sh --platform            # Zero-Core base
```

Use `--api` or `--admin` for one host, `--root <directory>` to select a complete PostgreSQL checkout, and `--dry-run` to inspect the selected directory and commands. The launcher adds common Node.js and Postgres.app 17 tool locations and reuses the host configuration and development checks above. Dependency installation and preparation require their respective flags. The host's existing configuration governs database operations. If the local root contains an old source snapshot, the launcher selects the Git-registered `codex/uxd-wave-one` integration worktree first, then `codex/postgresql-migration-032` when available.

## Build a Business Core

Attach a new domain Core without modifying `platform-*` or `core-*`—full walkthrough in [packages/core-contracts](packages/core-contracts/README.md#五步快速接入):

1. **Manifest & SQL**: Scaffold with `create.js` or follow [example-tickets-core](packages/example-tickets-core/README.md) (`core.manifest.json` + standalone SQL migrations).
2. **Domain API & Events**: Reuse host auth/ALS and transactional event handoff; generate validation and `openapi.json` from a single schema.
3. **UI & Optional AI**: Mount pages via `CorePage` / `CoreList` / `useCoreForm` ([UI & token contract](packages/platform-admin/src/core/README.md#ui-与-token-接入)), and optionally export governed AI capabilities/templates.
4. **Verify & Pin**: Validate package compliance with `check.js`, pin in `CORE_DEPLOYMENT_LOCK`, apply migrations, and grant at tenant → member levels.

```bash
npm run build -w @rental-os/core-contracts
node packages/core-contracts/dist/capabilities.js --query SaveButton --json
node packages/core-contracts/dist/check.js <core-dir> --host <host-json> --json
npm run export:platform -- --repo . --repository https://github.com/jenssenc/skylark-saas --commit <full-sha> --out skylark-saas-platform.tgz
```

## Verification & Compatibility

- **Checks**: `npm run lint` · `npm run build` · `npm run contract:validate` · `npm run dto:validate` · `node scripts/check-selected-prisma-types.cjs --mode <platform|rental|rental-ai>` · deployment & packaging docs in [scripts/ops/deployment](scripts/ops/deployment/README.md).
- The base and Cores keep the `@rental-os` package scope and maintain **separate versions**. `CORE_DEPLOYMENT_LOCK` pins the combination. The [update planner](packages/core-contracts/src/update.ts) checks the [release source](packages/core-contracts/README.md#stable-release-source), versions and migration history for forward upgrades only. Rollback requires separate checks of data compatibility and recovery procedures.

## Contributing, Security & License

- **Contributing**: Keep `platform-*` and `core-*` strictly domain-agnostic. Coding agents must read [AGENTS.md](AGENTS.md) ([CLAUDE.md](CLAUDE.md)) before editing.
- **Security**: Report auth, tenant-isolation, credential, or Core-boundary issues via **GitHub Private Vulnerability Reporting**—never in public Issues.
- **License**: **[MIT](LICENSE)**. Third-party notices: [UIArc](packages/ui-arc/LICENSE) · [Motiq](packages/ui-motiq/LICENSE) · [Tablecn](packages/ui-tablecn/README.md) · [Animate UI](packages/platform-admin/src/components/animate-sidebar/LICENSE.md).
