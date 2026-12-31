---
name: zelo-core-builder
description: 在 ZELO / Skylark SaaS 开发、扩展或诊断业务 Core 时，用同版蓝图、原业务动作、公共页面和可选 Agent 审批样板核对交付。适用于开新包或改已有 Core，不用于直接办理业务或部署。
---

从工作区根核对 `platform.source.json` 或固定 Git 提交、Core 的生成来源和目标宿主。先看[公共能力清单](../../../packages/core-contracts/README.md#platform-capabilities)，有同版构建时运行：

```sh
node packages/core-contracts/dist/capabilities.js --repo . --query CorePage --json
```

沿命中项的正式出口追到使用方、注册位置和服务端授权；缺索引时直接读[五关与三级样板](../../../packages/core-contracts/README.md#core-builder)。先说清使用者、受众、范围、事实归属和原结果，再选择直接复用、组合、请宿主接线或请底座补能力。已有 Core 先查原封装。

1. 核业务摘要、状态、精度、作用与批准。预览生成计划，获确认后按原指纹创建。增补只加蓝图，不覆盖手写实现。
2. 原 DTO 同源供服务、路由和 OpenAPI。原事务复核权限、对象及修订；只按原键查未知结果。
3. 从[页面与插槽](../../../packages/platform-admin/src/core/README.md#登记页的可选组合)选入口。移除整页额外留白，保留合规行业布局，不接管外壳、主题和会话。
4. 仅开放已声明且装配的动作，区分试算、草稿、批准和执行。停新后按当前读权核原收据。
5. 按手册核实际候选的 `doctor`、实页、六组观察、`check` 和归档。交付固定来源、摘要、拒绝与恢复结果及未验项；建议与硬错误分列。按原授权处理环境、迁移和部署。
