<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/platform-admin/public/brand/skylark-logo-white.svg">
  <img src="packages/platform-admin/public/brand/skylark-logo-black.svg" alt="Skylark OS" width="240">
</picture>

# Skylark OS

**Open-source, Agent-Native Multi-Tenant Business OS for Autonomous Business Cores**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/jenssenc/skylark-os?label=Base&color=0F766E)](https://github.com/jenssenc/skylark-os/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](package-lock.json)
[![NestJS](https://img.shields.io/badge/NestJS-10-E0234E.svg)](apps/platform-api/README.md)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](apps/platform-admin/README.md)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1.svg)](apps/platform-api/prisma/schema.prisma)

[简体中文](README.md) · **English**

[Why Skylark OS](#why-skylark-os) · [Live Workflows](#live-agent-first-workflows) · [Architecture](#architecture) · [Invariants](#core-engineering-invariants) · [Quick Start](#quick-start) · [Build a Core](#build-a-business-core)

</div>

---

<a id="why-skylark-os"></a>

## Why Skylark OS?

> **Foundation models solve general reasoning; Skylark OS solves how reasoning executes safely, deterministically, and auditably inside real enterprise operations.**

Traditional SaaS traps teams in siloed CRUD menus and manual forms, while generic Agent frameworks orchestrate prompts without real multi-tenant RBAC, transactional boundaries, or human operational fallback UIs. **Skylark OS** is not a single-vertical SaaS app—it is a **zero-Core multi-tenant Business OS** onto which vertical domains (Rental, CRM, Multimodal/TMS, Ticketing, or custom packages) mount as isolated **Business Cores**.

| Dimension | Traditional Vertical SaaS | Generic Agent Frameworks | **Skylark OS** |
| :--- | :--- | :--- | :--- |
| **Interaction Model** | Manual menu navigation & form entry | Chat threads + ad-hoc tool calls | **Agent Workbench + Live Result Side Panel + Unified Operational GUI** |
| **Domain Extensibility** | Single-industry monolith | No business kernel or schema ownership | **Zero-Core Kernel + Pluggable Business Cores** with private tables & locks |
| **Write & Access Safety** | UI-only role checks | Prone to RBAC bypass & blind retries | **Live dual-side ACL, rigid checkpoints, payload-hash approval & receipt checks** |
| **Human Takeover & Resilience** | Pure manual workflow | No complete operational UI on failure | **Native approval & partial re-plan; runs standalone with zero AI enabled** |

### One Core, Dual Form

| Consumer | What Every Business Core Exposes | Governance Boundary |
| :--- | :--- | :--- |
| **For Agents · Typed Capability Pack** | Typed `read / simulate / draft / commit` actions, non-bypassable domain checkpoints, versioned proposal targets, and OAuth MCP surfaces | Enforced by tenant-tightened policies, live member/object/field ACLs, and Model Gateway budget ledger |
| **For Humans · Full Operational GUI** | Complete management screens mounted in the same unified shell and session beneath the Agent Workbench | Instant supervision, approval, and manual takeover—zero dependency on model availability |

---

<a id="live-agent-first-workflows"></a>

## Live Agent-First Workflows

All screenshots below are captured directly from a running multi-Core Skylark OS workspace mounting **Rental**, **CRM**, and **Multimodal (TMS)** Cores together.

### 1. Multimodal Dual-Channel Planning & Rigid Human Checkpoint

In the interactive multimodal workflow (`/agent?demo=multimodal`), the Agent inspects shipper order `DEMO-001` (64t cold-rolled coils, 72h SLA), compares intermodal road–rail–road vs. express road carriers, drafts a 3-leg split plan saving ¥4,800, and **pauses strictly at Step 4 (Rigid Human Checkpoint)** inside the right-hand **Two-Tier Plan** workspace—nothing commits until explicitly approved.

<p align="center">
  <img src=".github/media/skylark-agent-multimodal-plan.png" alt="Skylark OS Multimodal Dual-Channel Agent Workbench and Two-Tier Plan Checkpoint" width="100%">
</p>

### 2. End-to-End Governed Execution & Multi-Core Collaboration

<table>
  <tr>
    <td width="50%" valign="top">
      <p><strong>Atomic Core Commit &amp; Receipt Reconciliation</strong></p>
      <p>Once Draft v1 is approved, Multimodal Core issues three linked leg waybills (<code>DEMO-WB-001..003</code>) and reconciles original receipt <code>DEMO-RECEIPT-001</code> across plan, receipt, and zero-charge boundaries.</p>
      <img src=".github/media/skylark-agent-multimodal-verified.png" alt="Post-approval atomic split waybill commit and original receipt verification" width="100%">
    </td>
    <td width="50%" valign="top">
      <p><strong>Agent-First Multi-Core Home</strong></p>
      <p>One entry surface uniting Rental, Operations, Sales CRM, and Transport assistants alongside live permission-scoped cross-Core todos and approvals.</p>
      <img src=".github/media/skylark-agent-home.png" alt="Skylark OS Agent-First Multi-Core Home" width="100%">
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <p><strong>Governed Multi-Core Skills Directory</strong></p>
      <p>Centralizes every installed Core's capabilities, clearly separating <strong>Agent goal-preparation skills</strong> from <strong>manual operational pages</strong> per member RBAC.</p>
      <img src=".github/media/skylark-agent-skills.png" alt="Multi-Core Agent Skills Directory" width="100%">
    </td>
    <td width="50%" valign="top">
      <p><strong>Unified Operational GUI Takeover</strong></p>
      <p>Drop straight into full business workbenches and vertical management views inside the same shell and session—no re-login, zero AI requirement.</p>
      <img src=".github/media/skylark-business-gui.png" alt="Unified Operational Business GUI in Skylark OS" width="100%">
    </td>
  </tr>
</table>

---

<a id="architecture"></a>

## Architecture

Skylark OS separates the dual-mode interface, the governed AI/MCP execution plane, pluggable domain Cores, and the zero-Core multi-tenant kernel into four strict layers.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/media/skylark-architecture-en-dark.svg">
    <img src=".github/media/skylark-architecture-en-light.svg" alt="Skylark OS Layered Architecture" width="100%">
  </picture>
</p>

---

<a id="core-engineering-invariants"></a>

## Core Engineering Invariants

| Invariant | Concrete Mechanism & Boundary |
| :--- | :--- |
| **Zero-Core Kernel & Data Sovereignty** | `platform-*` and `core-*` define zero industry tables ([public schema](apps/platform-api/prisma/schema.prisma)). The kernel builds, boots, and exports standalone with zero Cores installed; each Core owns its PostgreSQL tables, raw SQL migrations, pricing/state rules, and write transactions. |
| **Reference ≠ Authority (`CoreObjectReference`)** | [`CoreObjectReference`](packages/core-contracts/src/reference.ts) standardizes cross-Core addressing without implicitly granting access. Exploratory cross-Core candidates remain read-only until confirmed as explicit `CollaborationMapping`; every cross-Core read or event handoff re-verifies live membership and object/field ACLs on both sides. |
| **Two-Tier Planning with Rigid Checkpoints** | Cores declare non-bypassable domain checkpoints (such as capacity verification and human approval before splitting orders). Runtime plans bounded DAGs (`GoalSpec` → `PlanGraph`) within tenant-tightened capability policies and performs partial re-planning on changes while freezing settled receipts. |
| **Hot/Cold Split & Receipt Reconciliation** | `read / simulate / draft` run on snapshot reads with request-scoped ACL projection for responsive streaming; `Proposal`, Model Gateway financial budget accounting, and Core `commit` enforce fencing leases, CAS, payload-hash approval binding, and original-receipt reconciliation (`unknown` states reconcile against original receipts—never blind retries). |
| **Pinned Lifecycle & Opt-In AI** | Base and Cores upgrade or roll back independently via `CORE_DEPLOYMENT_LOCK`. AI Native Runtime and OAuth MCP are strictly opt-in; the operational GUI never depends on model availability. |

---

## Workspace Layout & Stack

**TypeScript 5.9 · NestJS 10 · React 19 · Vite 8 · Tailwind CSS 4 · UIArc · Prisma 5.22 · PostgreSQL 17** (npm workspaces)

```text
apps/
  platform-api / platform-admin      # Standalone zero-Core API & Web hosts
  rental-api   / rental-admin        # Single-Core Rental hosts
  crm-api      / crm-admin           # Explicit CRM & Rental+CRM+Multimodal multi-Core hosts
  multimodal-api / multimodal-admin / multimodal-web   # Standalone Multimodal hosts & portal
  example-tickets-*                  # Minimal 3-table / 4-page reference hosts
packages/
  core-contracts / core-host         # Core manifest, capability/UI/data contracts, validator & kernel
  platform-contracts / platform-*    # Multi-tenant auth, RBAC, events/automation, commerce & React shell
  ai-native-* / mcp-server           # Opt-in Runtime, Model Gateway, budget ledger & OAuth MCP server
  ui-arc / ui-motiq / ui-tablecn     # Shared design system, motion primitives & data table sources
  rental-core / crm-core / multimodal-core  # First-party autonomous Business Cores
  example-tickets-core / example-records-core
clients/
  harness-plugin                     # Client-side MCP / Harness integration
```

> **Database Delivery Boundary**: Current PostgreSQL delivery uses L1—public services, selected Cores, and optional AI/MCP share the host database and transaction (supported hosts may select an empty schema via the PostgreSQL URL). Separate pools and cross-host isolation (L2/L3) belong to UB-DND and require dedicated delivery; changing the URL alone does not establish those boundaries.

**Module Guides**: [Core Integration Guide](packages/core-contracts/README.md) · [Platform Server](packages/platform-server/README.md) · [Platform Admin Shell](packages/platform-admin/README.md) · [Events & Automation](packages/platform-server/src/modules/automation/README.md) · [Business Components](packages/platform-server/src/modules/business-components/README.md) · [AI Native Server](packages/ai-native-server/README.md) · [MCP Server](packages/mcp-server/README.md)

---

<a id="本地运行"></a>
<a id="quick-start"></a>

## Quick Start

Prerequisites: **Node.js >= 22.12** · **npm** · **PostgreSQL 17**.

### 1. Zero-Core Base

Provision an empty PostgreSQL 17 database (`zelo_platform_*`) and export `ZELO_PLATFORM_DATABASE_URL`, `AUTH_TOKEN_SECRET` (>= 32 bytes), and `SEED_PLATFORM_PASSWORD` (>= 8 chars, alphanumeric). Use a `postgresql://` connection URL; an explicitly selected schema must also be empty:

```bash
npm ci
npm run db:generate && npm run build
npm run db:migrate:deploy  # migration role
# Switch ZELO_PLATFORM_DATABASE_URL to the runtime role on the same database.
npm run db:initialize
npm run dev:platform
```

Web listens on `http://127.0.0.1:5176` and API on `http://127.0.0.1:3091` (`platform / admin`). Manage tenants, org RBAC, encrypted integrations, and `/platform/core-packages`.

### 2. Multi-Core Monorepo Development (Base · Rental · CRM · Multimodal)

Configure `DATABASE_URL`, `AUTH_TOKEN_SECRET`, and `INTEGRATION_SECRET_KEY` in `.env.development.local`. Dev startup never auto-migrates, seeds, or resets existing databases:

```bash
npm ci
npm run dev:prepare
npm run dev:migration-status   # Run `npm run dev:migrate` only after backup & explicit approval
npm run dev                    # Web: http://127.0.0.1:5175 | API: http://127.0.0.1:3000
```

Frontend TSX/CSS hot-reloads via Vite; contract or backend edits rebuild and verify package boundaries before restarting. Third-party Cores installed from GitHub (`zelo-core` topic) are unpacked immutably under `<install-root>/<coreId>-<version>-<sha256>` and wired via deployment locks without touching `packages/`. See [apps/platform-api](apps/platform-api/README.md) and [README.md](README.md#同仓开发-rental-与-crm) for host configuration details.

### 3. macOS Launcher

Run [start-dev.sh](start-dev.sh) from the project directory, or double-click [start-dev.command](start-dev.command) in Finder:

```bash
./start-dev.sh                       # Workspace hosts; keep the terminal open, Ctrl+C to stop
./start-dev.sh --check               # Check dependencies without loading environment files
./start-dev.sh --install --prepare   # Install from the root lock, prepare, then start
./start-dev.sh --platform            # Zero-Core base
```

Use `--api` or `--admin` for one host, `--root <directory>` to select a complete PostgreSQL checkout, and `--dry-run` to inspect the selected directory and commands. The launcher adds common Node.js and Postgres.app 17 tool locations and reuses the host configuration and development checks above. If the local root contains an old source snapshot, it selects the Git-registered `codex/uxd-wave-one` integration worktree first, then `codex/postgresql-migration-032` when available.

---

<a id="build-a-business-core"></a>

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
npm run export:platform -- --repo . --repository https://github.com/jenssenc/skylark-os --commit <full-sha> --out skylark-os-platform.tgz
```

---

## Verification, Contributing & License

- **Verification**: `npm run lint` · `npm run build` · `npm run contract:validate` · `npm run dto:validate` · `node scripts/check-selected-prisma-types.cjs --mode <platform|rental|rental-ai>` · deployment & packaging docs in [scripts/ops/deployment](scripts/ops/deployment/README.md).
- **Compatibility**: Internal workspace package scopes and lock metadata remain pinned for upgrade compatibility ([details](packages/core-contracts/README.md#stable-release-source)).
- **Contributing**: Keep `platform-*` and `core-*` strictly domain-agnostic. Coding agents must read [AGENTS.md](AGENTS.md) ([CLAUDE.md](CLAUDE.md)) before editing.
- **Security**: Report auth, tenant-isolation, credential, or Core-boundary issues via **GitHub Private Vulnerability Reporting**—never in public Issues.
- **License**: **[MIT](LICENSE)**. Third-party notices: [UIArc](packages/ui-arc/LICENSE) · [Motiq](packages/ui-motiq/LICENSE) · [Tablecn](packages/ui-tablecn/README.md) · [Animate UI](packages/platform-admin/src/components/animate-sidebar/LICENSE.md).
