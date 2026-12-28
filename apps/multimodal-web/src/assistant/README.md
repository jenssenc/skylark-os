# 货主助手官网贡献

[工作台助手](../portal/assistant-guide.tsx) 通过客户业务页核对本人记录和获权单位范围。发货资料在本机整理，查运按配置复用[原任务面板](../transport/task-panel.tsx)，支付、签收、逐合同确认和原操作恢复保留在原业务入口。

[签收与售后核对](../portal/assistant-records.tsx)只沿已选合同当次返回的链接读取批次、异常、退回处置、索赔、应急及保险。报案、保险补件和定损沿原异常核对。助手显示报案标题和最新公开回复的标题，出险地点、保单号和补件材料留在原异常页。补件提示以同次返回的本人办理入口为准。关键词用于排列入口，不能指定合同或生成办理参数。返回上一级会重新读取，明细失权时清除候选。结果不明时可定位到[本机待核操作](../portal/pending-operations.tsx)，由本人选择原号核对。

[售后摘要](../portal/assistant-aftercare.ts)按本批原位置列实收、拒收、短少和破损，纸签代录单独标明待核。沿[合同列表](../transport/delivery-progress.ts)核对差异类别、交付批次和原异常号尾号。同一异常只合计同一货物行、同一单位的不同货位，多个异常分开显示。客户申请与企业方案分别显示原金额，处置显示本次货量。签收凭据、协商材料、原保单号和保全证据只在原业务页展示。

以下是待装配的通用助手适配器。[index.ts](index.ts) 可消费 Core 的六个 `multimodal.customer-assistant-*` ClientRoute，返回原 `ClientContribution` 与当前会话 `ClientAccessPort`。合并到宿主原同一 Core contribution 和 access 分派；不再创建 Runtime、会话、HTTP或聊天 Shell。

Core 浏览器出口候选为 [customer-assistant/client.ts](../../../../packages/multimodal-core/ai/customer-assistant/client.ts)。正式包出口和根装配由中心负责，当前没有跨包深层源码 import。原 Task/批准/业务依赖、预填编辑与公共客户端路由前缀冲突详见 [模块说明](../../../../packages/multimodal-core/ai/customer-assistant/README.md)。

官网尚无正式的通用客户助手任务和多 Agent 批准入口。工作台关键词匹配和本地填单不会调用模型或代为执行申请。
