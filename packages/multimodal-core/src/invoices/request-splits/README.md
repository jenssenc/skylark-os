# 原申请分票

[唯一工厂与出口](index.ts)贡献[子域模块](module.ts)、[HTTP](http.ts)和[原宿主控制器](nest.ts)。[应用服务](service.ts)先通过[准备读取](selection.ts)核对原申请、当前逐项价税和无争议上限，再在原 Native 中调用已有[申请服务](../requests.ts)保存、提交和审核子申请。[不可变关系校验](integrity.ts)验证逐费用金额、原主体和原审核快照；[仓储](postgres.ts)与[独立收据](operations.ts)只追加原申请之间的关系和一次整体操作结果。

## 办理与金额

只有已审核、尚未外发、未关联真实票据或待核观察的业务蓝票申请可以拆分。财务明确提供2～100份子申请，每份1～100行、合计最多200行；逐费用的未税额、税额、含税额之和必须分别等于原审核额。每行继续按原税率、价税口径和舍入校验，不能只保留含税总额、自动均分或补税。销售方、购买方、票种、渠道、服务和价税依据不变。

准备不写入。整体确认须本企业当前 `invoices:prepare` 和 `invoices:review`，政府或运营读权不能取得写权。原申请通过 `decideIn(withdraw)` 转为未外发撤回，各子申请通过 `saveIn → decideIn(submit) → decideIn(approve)` 保存。全部操作位于一个外层原事务，前后原价税额度、蓝票、红票、占用和冻结必须一致；任一步骤或同事务领域观察失败都应由原执行器回滚。没有另一申请账或税务状态机。

准备读取的 `quotaSources.disputeExposureIn(context, chargeId, parentRequestId)` 必须直接绑定原[逐行对账额度](../../settlements/statement-disputes/invoice-changes.ts)的 `statementDisputeParticipants.invoiceExposureIn`。第三参数只排除本次原申请自己的占用。普通[额度读取助手](../quota-read.ts)没有这项排除参数，不能代替它。争议、负可开额或其他真实票据待核冻结继续拒绝新的拆分，不把负额归零，也不以拆分解除已外发或 unknown 的占用。

确认完成后，各子申请独立沿已有真实发票登记与匹配转换占用。拆分和审核不表示已开具、验真、交付或入账；一个子申请仍只关联一张原真实票。原申请及整体收据保留拆分时审核金额，后续子申请更正、开具或匹配不重写该历史。

退回只释放本张的在途占用。修订子申请、重新提交和审核、准备外发或再分票时，[原申请服务](../requests.ts)从同一事务按企业和子申请号核对[原收据与逐行上限](integrity.ts)。保留业务蓝票、销购双方、票种、币种、渠道与重开来源，只能选原分给本张的费用，原服务、计量和计税方式不变。各行未税额、税额和含税额分别受原分票和当前额度约束。外发后的核实及原收据回读仍沿原操作办理。

## 原号与同 Native

`createInvoiceRequestSplitServices` 接受原 `execution`、`visibleEnterprise`、`invoiceSources`、`quotaSources`、可选 `clock` 和必需 `afterSplitIn`。工厂复用原申请服务及来源，私有写围栏只接受本次真实 operator 的审核写调用；`multimodalNative` 必须来自原仓储登记，不能传根客户端或另起事务。

[原仓储](../../postgres.ts)用同一个 Native、tenantId、写权限和审计对象创建 `PostgresInvoiceRequestSplitRepository`。[PostgreSQL 基线](../../../migrations/001-postgres-baseline.sql)包含分票收据与父子关系表。整体操作以 `invoice_request_split` 类型写入统一原号索引，子申请不另造操作收据。

工厂内置[分票红冲观察](red-observer.ts)，直接复用原 `InvoiceRedCorrectionTaskService` 和 `store.invoiceRedTasks`。观察只能在本次真实审核写围栏内启动，逐次回读 `store.invoiceRequestSplits` 的已保存独立收据，核同 Native、原操作号、办理人、企业、指纹及全部历史正文；读取／重放原收据不会建立该围栏。原已确认费用集合继续由原红冲服务核当前额度和待办历史，不新增待办表或账本。

内置红冲观察完成后，[原宿主](../../platform-host.ts)通过 `invoiceSplitAfterIn` 调用[分票消息交接](../../subdomains/invoice-split-communications.ts)，在同一事务核对独立收据、父子关系和本次写入的申请，再登记事件。缺少交接、事件未记录或观察失败时，原外层事务整体回滚。不得在此回调中外发税务、消息、资金或模型请求。

根原号分派复用 `decodeIndependentInvoiceRequestSplitReceipt` 与 `InvoiceRequestSplitReceiptRow` 的 LEFT JOIN 列映射；已在根原事务的调用直接用 `receiptIn(principal, store, access, storedReceipt)`，不能再次调用 `originalReceipt` 开执行器。个人原号入口只向原 actor 返回结果；重复同号先复权读历史，不再按当前额度生成子申请。没有记录继续保留待核号，不换号重发。普通关系读取仍须对拆分时全部原申请和当前全部关联逐业务复权。

## 前后台与装配

后台[原分票页面](../../../admin/invoices/request-splits.tsx)从原申请进入。填齐分摊后，按原费用分别展示未税额、税额和含税额的差额。只读准备成功且输入和原版本一致时才能确认。结果未知时仅按原号查回，撤销写权后仍可按当前读权核对，撤销读权后隐藏缓存金额。

确认或查回后重新读取父子关系。拆分时的逐行核准额取独立收据，各子申请的状态和在途占用取同一次关系读取的当前版本。申请占用沿用[发票合同](../contracts.ts)的 `invoiceHeld`，已外发待核的申请保留占用。当前版本未取得时，不沿用保存前的金额或状态。

客户[只读适配](client.ts)的 `createInvoiceRequestSplitClientPort(http).family` 使用原请求与 Lifetime；`withRequestSplitEntry(existingInvoices.request)` 只从已读申请的 actionBasis 加已登记关系导航。官网[路由贡献](https://github.com/jenssenc/Zelo/blob/c1452a95f987e3eebc37f1a35a3ebbff4e88ee74/apps/multimodal-web/src/finance/invoice-splits.ts)提供 `finance-invoice-split`。中心包装原申请读取并登记路由；子申请仍进入原客户申请页。客户只看本人父子关系、拆分时审核额和当前申请额，不输出内部依据、actor、企业快照或操作指纹，也不提供财务审核动作。

五项原 HTTP 接点为：

| 方法与路径 | 原权限 | 用途 |
| --- | --- | --- |
| POST `enterprises/:enterpriseId/invoices/requests/:requestId/split/prepare` | `invoices:read` | 只读准备 |
| POST `enterprises/:enterpriseId/invoices/requests/:requestId/split` | `invoices:review` | 人工整体确认，领域另核 prepare 和财务岗位 |
| GET `enterprises/:enterpriseId/invoices/requests/:requestId/split` | `invoices:read` | 默认或 `relation=children` 查本次拆分，`relation=origin` 从子申请回查直接来源。两者均逐笔核整组原审批与当前读权 |
| GET `enterprises/:enterpriseId/invoices/request-splits/operations/:operationId` | `invoices:read` | 原办理人的不可变收据 |
| GET `enterprises/:enterpriseId/customers/:customerId/invoices/requests/:requestId/split` | `invoices:self` | 本人关系投影 |

原运行时合同保留总行数 refine 和 ASCII 指纹模式；模块的 `openApiSchema` 仅按同源字段合同给等价文档投影，并标明合计200行约束，不修改领域合同。根需组合此贡献的工厂、仓储、统一原号、OpenAPI、HTTP、Nest、后台、官网与包资产；不以目录或路由定义存在当作安装完成。

## 当前验证边界

固定父 c49e0f7def1332dac27f57c0cc879745d4890177 的最初服务候选通过原源码检查器：1根1295源码、0诊断、内存Prisma声明、0落盘。最终源码核对明确列入全部13份领域入口及两端消费者，加11份原后台声明，共26根2531源码、0诊断；15份本片声明在内存输出，0诊断、0落盘，没有运行生成的JavaScript。最后仅校准一处界面说明文字及本说明，没有重跑同逻辑类型检查。

原方法业务夹具在运行生成后的源码之前被当前工具拒绝，原因是 `Code generation from strings disallowed for this context`，没有改用其他工具重做该被拒动作，不能记业务冒烟通过。整体事务回滚、100元拆60/40、原号恢复、各子票匹配、客户读取、真实 SQL／HTTP／Guard／页面／税务渠道、中心领域观察及完整 Core 验收仍未验。内置红冲观察是对原17件静态候选的独立后继，准确范围及验证另在原开发记录固定，不覆盖原候选证据。
