# 公共平台与 Core 宿主

客户网站采用公共租户账号时，从 `/client-access` 选择 [composePlatformClientCoreHttpAccess](src/platform-client-core-http-access.ts)，配合[显式客户认证与 Guard](../platform-server/src/modules/client-auth/README.md)。它复用原 Core 授权／成员／部署和统一期限，领域客户关系及提交点仍由 Core 核验，不将 `client` 转换成 `operator`。

`@rental-os/platform-core-host` 把标准 Core 授权、绑定和 HTTP 接到真实公共身份、当前角色、有限数据库事务、订阅与审计。它不依赖 `apps/api`、Rental、shared 行业合同或生成的 Prisma 模型。具体 Core 和所需数据观察由宿主显式选择。[正式出口](package.json) · [公共身份服务](../platform-server/README.md) · [Core 合同](../core-contracts/README.md)

## 核对成员首次办理

[成员分配读取](src/platform-core-management-reads.ts) 可携带 `firstResult: { version, revision }`，分别绑定页面已选业务版本和当前分配修订，与分配预览分开调用。只供当前租户的完整成员管理及企业设置权限读取；管理员不切换成员身份、不取得业务正文或业务操作号。旧宿主和未提供核对器的 Core 继续使用原分配入口，核对结果保持不可用。

Core 在原 `CoreServerContribution` 选装 `readMemberFirstResult`，使用本包正式出口的 [defineMemberFirstResultReader](src/member-first-result.ts) 把自己的只读参加者接到原管理事务。回调只取得本次有效的有限读取口、管理员主体、原绑定、目标成员及该 Core 的精确成员权限。宿主在原身份与双方角色锁内核成员当前分配、租户使用权、部署和可读数据版本，返回前再核成员与绑定；请求复制、回调结束后的重放不能取得事务。当前通用参加者仅支持租户范围；需要成员本人会话投影或业务容器的 Core 缺少相应权威时返回不可用，不借管理员空间替代。

`verified` 只能由原业务所有者核对正式对象和同笔原收据后返回。`pending` 表示尚未核到正式结果，不能证明可以重发；`not_ready`、`restricted`、`unavailable` 分别保留配置、当前权限和证据缺口。登录、草稿、授权记录及单独审计均不能替代原结果。没有模型依赖，也不会自动创建业务、调用模型或发送通知。[工单宿主](../example-tickets-core/src/platform-host.ts) 复用原创建指纹、本人第一笔工单与初版收据，只返回状态；成员本人仍在原业务页按原操作号查回正文。

## 核对成员遗留责任

原 `readMemberAssignment` 读取可携带 `handoff: { version, container? }`，与 `preview`、`firstResult` 分开调用。[公共合同](../core-contracts/src/member-handoff.ts)只接受原事项、修订、责任人、处理类别及本 Core 登记页面定位；不提供通用改派命令。旧宿主或没有参加者的 Core 不会被推定为空清单，原分配、授予收据和紧急停用入口仍可独立使用。

Core 在 `CoreServerContribution` 选装 `readMemberHandoff`，从本包原 `platform-core-management-reads` 出口使用 [defineMemberHandoffReader](src/member-handoff.ts) 接同一次管理事务的有限读取口。回调第三个参数为该事务已锁定的当前管理员权限，只供 Core 继续按原业务规则收紧读取，不从客户端、请求起始权限或目标成员补权；原二参数回调继续兼容。请求中的主体始终是当前管理员。宿主核原管理员会话、完整成员管理及企业设置权限、管理员自己的 Core 使用权、准确实现版本、原绑定和可读数据版本；停用或已撤回分配的目标成员仍可有遗留责任。容器范围必须符合清单，并由原 `authorizeContainer` 在同一事务核权；缺容器依据不借管理员当前空间补齐。返回前再核管理员权限、目标成员、Core 授权及绑定。复制请求、结束回调后重放不能取得原事务。

参加者继续沿本 Core 原服务逐项核当前管理员的对象／字段读权、原责任与业务修订，并明确本次范围是完整还是部分覆盖。平台不按表名、状态或模板推断类别，不由名单重建批准或操作键。超过本次 200 条投影上限时应保留部分覆盖并由原业务入口继续核实；缺来源、读取受限与合法空集合分别返回。结果未明项只能提供原操作核对或人工核实，不能以新成员身份重做。个人草稿、私聊、签名、令牌、个人记忆不进入该清单。

原成员页仅展示获权摘要、原责任人、原修订和处理依据。点击已登记的原页面后，实际改派、重审、核原号或未接项追办仍由原业务服务核当前接收资格并留下原收据；查看不执行这些动作，也不代表交接完成。没有接手人的追办责任必须由原权威提供，平台不自动改写对象权或复制原批准。紧急账号撤权不等待清单读取或交接成功。真实 Core 尚未选装时，本公共接点仅可交付为不可核实，不能据此宣称业务交接完成。

## 企业工作能力配置

协作模板另选装[公共配置应用合同](../core-contracts/src/ai-collaboration-configuration.ts)。`composePlatformCoreApplication({ ...ports, collaborationConfiguration })` 接收原 settings 的 `CoreAiCollaborationConfigurationAuthority`，不反向引入可选 AI 包，也不新建设置或执行账。该应用的四个方法自行在原身份与配置事务中核当前管理/成员权限、精确模板分配、原修订和原操作；不能接恒真权限或只按当前行拼历史收据的适配器。

同一管理前缀下新增 `collaborations/templates/read`、`collaborations/read`、`collaborations/change` 和 `collaborations/operations/read`。前者只投影本次正式装配的精确目录、缺少的提供方及配置接点可用性；后三者只交原应用。按原号读取不要求恢复当前模板准入，响应必须匹配原引用和操作。成员使用独立的 `/api/platform/core-host/ai-collaborations/read`，只读本人当次投影，不能用管理身份替成员办理。

原 settings、创建和领取权威可在同一 Native、沿原锁序调用 `aiConfiguration.readCollaborationRoleRestrictions(tx, reference, nodeId)`，核对准确角色、原技能版本与摘要、当前技能分配和业务权限交集。返回的 `subject:{tenantId,subjectId,activeRoleIds}` 仅供服务端使用，不属于 HTTP 投影。`aiConfiguration.readCollaborationMemberOn(tx, reference)` 为原创建/领取提供同一主体和有效岗位；两口均重核准确模板、原会话、Core 范围和返回前关系，拒绝根 Client，不另开事务。`SystemUserRow.roleIds` 含停用岗位，不能代替这里同事务读取的有效岗位。模板显式分配及后续复权仍由原协作权威负责；这些读取不签发 Task、模型或工具执行权。

未选装、缺方法或旧宿主不能新配置/启用协作；目录可继续说明缺项，原技能配置与 GUI 不增加协作依赖。本人合法读取在未选装时得到 `supported:false` 和空协作集合。提供方缺失不隐藏已获权的独立历史读口，目录和成员投影均不表示业务已执行或账务已结清。

[公共应用工厂](src/platform-core-application.ts) 装配 [企业配置服务](src/platform-core-ai-configuration.ts)，由 [Controller](src/core-ai-configuration.controller.ts)、原 Guard 和 [正式合同/OpenAPI](../core-contracts/src/ai-http.ts) 接入五个 POST 入口，前缀为 `/api/platform/core-host/ai-configuration/`：`configurations/read`、`templates/read`、`read`、`change`、`operations/read`。需要当前租户管理员，或全数据范围及原 `system:user:manage` 权限；管理能力不授予任何业务工具权限。旧应用不提供此服务时明确返回不可用。零Core或未贡献AI的Core没有可执行模板。

已有配置目录按原租户、配置命名空间和当前版本行，以稳定 ID 游标每页最多100条投影 Core／模板版本、开关及修订；不返回人员、限制正文或操作历史。模板撤下、Core 停用或当前目录读取失败不隐藏原配置。每页重核原管理身份，校验记录归属和完整性；游标不授予权限，也不提供跨页快照保证。

[存储](src/core-ai-configuration.store.ts) 使用原 `SystemParameterSet` 的独立命名空间，原租户/主体锁先于配置锁。当前配置、不可变原操作及 `OperationLog` 在同一事务提交，原键精确定位收据。当前配置缺失但有历史记录时拒绝重新初始化。应答未知只查询原操作；原结果查询仍验证当前管理员与原提交人，不因模板卸载或后续停用而抹掉记录。此能力不新增表、迁移或业务执行账。

保存采用修订比较，核验标准模板上限、精确模板摘要以及原成员/角色的租户归属和启用状态。只关闭原开关时允许保留旧配置，避免模板缺失、Core停用或被分配人员失效阻碍停止新工作。启用或修改配置须重新核验。模板摘要包含Core实现版本和原能力/工具版本元数据；不序列化或执行 schema 对象，旧版本的实际实现仍由部署来源负责保留。

启用时，[配置服务](src/platform-core-ai-configuration.ts)对收紧后的工具集合逐项检查结果读取路径。每一步都要匹配登记版本并能到达只读终点。缺少依赖、同一版本有歧义或间接成环时，不能保存为已启用。成员目录按当前权限再次计算可用集合，单项撤权只移除它和依赖它的动作。停新及按原操作键查回执沿原路径办理。

结果读取还须覆盖上游动作声明的每种业务范围。例如写入仅限容器、原结果仅能从租户范围读取时，该组合不予启用。成员目录不会自动把容器操作提升到租户范围。已保存的旧配置按同一条件过滤受影响的动作，其他可用能力和历史读取各自复权。

`composePlatformCoreAiConfiguration(...).readMemberRestrictions(tx, reference)` 是当前operator原事务内的附加限制读取，不是HTTP授权票据。它按当前配置、明确分配、启用中的原角色、原业务权限、Core使用权与部署/订阅取交集，并保留只读核对路径。原用户投影为管理展示保留停用角色，因此这里另核角色启用状态；管理员身份本身不绕过能力分配。结果含 `executionGranted: false`，不得缓存为执行许可，不能在身份事务内调用模型或外部服务。

成员目录、原会话绑定和逐次工具检查使用同一份成员可用能力集合。每个草稿或正式动作的 `reconcileRead` 须在收紧后的模板内按准确版本找到获权的只读能力。读取项若还依赖其他读取项，须一直核至末端。缺项、版本不符或循环时撤下依赖它的动作，同模板中无关的能力仍可独立使用。历史原结果仍按原对象与历史读权核对。

同一服务的会话接点不增加 HTTP 路由或数据库写入：

- `captureConversationBinding(tx, reference)` 在当前 operator 原事务内核权，返回冻结的主体／Core／模板版本／摘要／创建时配置修订及当前限制。原会话生产者须在同一 Native 事务保存绑定和原创建收据；原键重放先读原收据，不能重新捕获或改变旧绑定。
- `readConversationRestrictions(tx, persistedBinding)` 只接原会话记录中的绑定，核当前主体和准确模板，重读启用状态、分配、权限、部署／订阅及限制。配置修订前进时采用当前限制，低于创建时修订、摘要变化或空绑定均拒绝新工作；不补造历史绑定。
- `readConversationToolRestrictions(tx, persistedBinding, tool)` 在上述检查后核实际工具代码和版本，拒绝已被企业或成员权限排除的工具。`minimumApprovalRequired` 只描述模板和企业配置的审批下限；`policy_conditional` 仍由原政策求值，返回值不证明已获批准。

选装公共 Runner 时，把 [原应用](src/platform-core-application.ts)的 `aiConfiguration` 传给 [原计量工厂](../ai-native-server/src/task-measured-effects.ts) 的 `capabilities.configuration`；同一对象内传入原任务的 `binding`、`source`、真实 `readHostReadiness`、适用的 `drafts` 和 `actions`。工厂调用 [bindTaskRuntime(binding, source, actions)](src/platform-core-ai-configuration.ts) 绑定已部署版本、模板、当前成员、租户配置及动作核验。已绑定的旧宿主仍直接传原 `capabilities`。HTTP 管理投影不传执行参加者；零 Core 不传行业能力，未选 AI 的宿主无需加载 AI 服务端包。

跨 Core 保存或提交时，`actions.assertActionEvidence(context, tx)` 复核原动作、适用批准、载荷和检查点，返回原 `{ evidenceRef, mapping }`（已选择的完整 `CollaborationMapping`）。`actions.collaboration` 使用同一部署的[协作服务](../platform-server/src/modules/collaboration/runtime.ts)。宿主核双方版本，沿原租户锁和双方对象、字段权限回调执行。缺映射接点或必需证据权威，相关新工作与准备计划在预留前拒绝。当前关系、权限和版本仍在原事务逐笔核对，独立原读口不需要恢复写权。

`readCurrentPrincipal`、`readCurrentTenantConfig` 和 `readHostReadiness` 仍是新工作的必需宿主合同；`bindTaskRuntime` 不提供或推定就绪值。公共计量工厂各绑定一次原读口，保留其原 `this`。运行时缺租户配置或就绪读口时，独立原收据读取仍逐次核当前主体与读权；缺主体读口明确拒绝读写。包含该 Core 已登记工具的新工作／准备计划在任一必需读口缺配时，均在资源预留前以 `AI_RESOURCE_UNAVAILABLE` 拒绝，不新增保存、提交或计量，不转交普通工具。读口存在时，配置返回 `null`、已停用或抛错，以及装配、数据、Runtime 和模型未就绪，继续沿原通道分别裁定；不会把缺读口换成空配置或就绪值。原收据仍只按当前主体、准确能力、原定位及完整原证据核原键；缺证、失权或结果不符不返回正文。完整装配的普通预览和零 Core 原路径保持。

`originalSources.readBindingIn(tx)` 必须从当前获权的原 Task／会话读取已保存绑定，`readScopeIn(tx, binding)` 必须核原业务范围并返回正式 `CoreScopeReference` 和适用的原 `workspaceId`。两者只读并使用传入的同一事务，不把浏览器预设、成员目录或登录空间转成授权。绑定缺失、被替换、摘要不符、配置回退及当前成员撤权均拒绝；旧任务不补捕获新绑定。原精确权限投影只输出已登记的权限码，不能在 Runtime 重新解释为更宽的通配授权。

`bindTaskRuntime.readCurrentPrincipal` 的 `executionIdentity` 仅证明当前原 operator 会话的本人用户：沿 `memberContext` 的公共主体共享锁及同事务 `lease.revalidate` 核当前会话、租户、账号和权限后，以原用途与复验账号生成 `{ audience: "operator", actor: { kind: "user", userId } }`，返回前仍复验原绑定与成员权限。身份不从 Task、绑定字段或客户端补齐，也不把同名客户、自动化或其他用途账号视为本人；缺会话、撤权、用途或归属不符均拒绝。该接点不提供代表其他主体的证明，代理仍须所属服务端身份来源及原关系／用途权威逐次裁定。投影不授对象写权或批准，不证明行业办理已接通；停新后的合法原读权及普通预览继续沿原边界核验。

传入 Native 时每次读取及返回前复核均沿该事务，不回退根连接；只有省略参数时才开启一个至多五秒的原主体读取事务。显式空值、根连接或缺少 SQL 方法的对象在读取原身份和绑定前拒绝，不能悄悄换一个事务。配置读口核新业务准入、期限及当前限制。主体读口保留当前 Core 成员与数据可用性核验，但不要求 AI 配置仍启用或部署仍接收新工作，供独立 `reconcileRead` 按当前只读权限核原键。原 Task、对象与字段读权仍由上述原来源和 Core 收据读口核定；失去原读权即拒绝。

公共 `createPublicAiTaskMeasuredRunnerPorts` 的 `commitWithResult` 在开始前读取原 GUI 接管围栏，并在 Core 保存与计量的同一 Task 事务内复核同一围栏代次。暂停、接管、取消或期间发生过续接，均不能让旧派发继续保存。GUI 围栏代次不替代原 Run 租约；只是查看页面不改变派发权。宿主的控制写须沿同一原 Task 临界区办理。恢复仅在原事务内读计划、Artifact、计量和当前原结果权限，核对原执行代次与收据归属，不调用工具、不要求重新启用模型或新工作配置。缺收据或计量不完整仍待核。原人工输入、行业专用工具和未装配公共草稿的旧任务仍沿原入口，不能按工具名称补造执行步骤。

草稿保存须按准确能力版本装配 `capabilities.drafts` 的 `readInputIn` 和 `readReceiptIn`：前者从原冻结输入核原业务键和基版，后者独立按该键、基版与输入摘要读取原收据，并核当前对象／字段读权。工厂在原工作及准备计划准入处复用 `draftForTool` 检查完整装配，早于启动时间、准备和步骤资源预留；缺整个端口或任一方法时，包含该保存的计划停新，不回落普通工具。同宿主的无关 read／simulate 预览、无 Core 组合和完整能力继续沿原路。只缺新保存输入时，仍可用的独立收据读口保留给历史读取；缺收据读口时只返回原计量及业务 unavailable，不补造定位或正文。

这些接点只适用于原请求的当前 operator。调用方继续核原会话拥有者、AI scope／业务范围、原 Task／Run、对象／用途、批准及资源账；worker须通过原任务主体权威接入，不能伪造 ALS。绑定与限制不可跨事务缓存；受理后的模型／外部调用不能持有这些身份锁。停用后的历史和 unknown 只沿原结果读权核对，不能调用新工作接点重派。尚未由实际 Core 贡献、会话持久层和 Runner 消费时，不能视为业务对话已接通。

原计量器还经 [`task-measured-effects`](../ai-native-server/src/task-measured-effects.ts) 提供 `readCurrentAiTaskFirstEffectIn(tx, reference, lease)`，只供原提交权威在当前 `commitWithResult` 的首次回调中核对。这里的 `reference` 精确包含 `taskId / runId / stepId / stepRevision / actionId`，`lease` 为本次 Runner 原租约。读口在同一 Native 复核原主体、租约、步骤与未完成开始标记，返回原标记、输入、指纹和工具登记引用；无当前回调时返回 `null`，定位失配则拒绝。返回对象只是本次观察，不可缓存为下一次执行凭据；原批准、业务键、计划和 Core 原收据仍由各原权威检查。首次标记提交失应答、回调抛错或完成后，重启、换事务和重放均不能从持久未完成标记重获此依据。后续只能核原结果。

正式提交另由同一工厂的 `commits` 显式选装，不把普通工具统一改成提交。`commits.ports` 逐项绑定已登记的准确 commit 能力版本；新提交每项必须提供 `readInputIn(native, step)`、独立只读定位 `readReferenceIn(native, originalStep)` 及所属 Core 的 `coreReceipts`。输入读口从原冻结输入核当前对象／字段权限、原业务键、字符串目标版本、检查点及本节点应有的提交依据；独立定位从原持久输入／操作核回同一业务键，不能调用输入读口代替。Core 收据参加者须具备 `readOriginalReceiptIn` 和同事务原操作核验。配置还须提供区分新办与原结果读权的 `resolveExecutionContext`、原 GUI 围栏 `fence` 和 `fenceInTransaction`。与草稿复用收据中的原键、基版不同，正式提交恢复需要 Core 交付独立原定位；类型中的 `readReferenceIn?` 仅保留旧来源兼容，不是新提交的可选条件。缺配在原工作／准备计划准入处停相关新提交，早于额外资源预留，原效果入口也继续拒绝；旧来源的获权历史读取、普通工具和其他完整能力保留。

受托计划逐节点选择提交依据。同一工具可以在一笔使用原 C05 批准，另一笔按明示的低风险委托办理。Worker 使用已绑定的 `capabilities` 提供准确版本声明、当前 `automation` 主体、原企业限制、`delegation.mandates` 及 `delegation.decideIn`；`commits` 提供原代表关系、业务输入和收据。执行和本人查询复用原委托服务。登录成员的 `bindTaskRuntime` 和只读巡检均不签发后台执行权。`readInputIn` 只对原计划的 `delegated_low_risk` 省略批准，其余正式提交仍须原 C05。模板或企业要求逐笔批准时，禁止按低风险执行。

在 `createReadMandates` 选装[原待办接手来源](../ai-native-server/src/delegation/mandate-handoff.ts)后，调度方在持有原 `task_control` 的事务中调用 `handoff.advanceIn`。`lockIn` 按用途锁定原对象、委托、任务和待办，核实租户、当前业务范围、原事件、版本及权限。首次应办时间不能随重启、提醒或改版变化。每级按原事项和级别去重，`escalateIn` 返回原待办的新修订；`noticeIn` 分别核对送达、已读、失败及当前候选资格。未知只查原通知。原巡检成功或有漏检记录都不能据此创建待办。

末级提醒时刻与末级响应截止是两项依据。`lockIn` 从原待办的生效政策取 `finalResponse`（`policyHash` 对应原政策 `sourceHash`，`deadline` 是晚于末次计划提醒的绝对 UTC 毫秒时间）。缺失、错版或不合法时末级响应待核，不能用委托或通知到期时间代替。明确失败、失权且名单用尽，或已送达乃至已读但截止仍无人接手，`restrictIn` 按原键在管理者待处理清单登记一条受限告警，保留原责任并提供仅限该任务的暂停授权。原 GUI 围栏同步暂停，失败须回滚整笔。

候选成员在本人持有的原事务用 `offerIn` 核接手资格，`acceptIn` 重核当前岗位、原通知接收人、对象与期限，同一次提交写原接手记录和 GUI 围栏。失应答只用 `receiptIn` 按原命令和当前读权查原操作，原来源须按接受前的定位提供该次接手凭据。接手不继承委托人的批准或执行权限。未装接手来源的宿主仍可按权查看原委托。

尚未开启事务时，[原委托工厂](../ai-native-server/src/delegation/read-mandates.ts)的 `handoff.advance(locator)` 供获权的原待办作业调用。成员接口使用 `handoff.offer(request, actor, locator)`、`accept(request, actor, command)` 和 `receipt(request, actor, command)`。`actor` 来自服务端当前会话，沿 `withMember` 和原主体锁核权。每次只授权本笔原事项的 `task_control`，不把调度口开放给成员。已持有授权事务时仍用上述 `In` 方法。

在[工作台](../platform-admin/src/features/workbench/README.md)本人待办来源同时登记 `attentionKinds` 中的 `handoff`、`readAttention` 和 `mandateHandoff` 的三个成员方法。传输层禁止自动重试接手，包括续登后重发。本机按成员、来源、业务范围、任务与事项隔离原操作引用和锁；修订、级别与操作号保留在原命令中。落选、未决或明细已消失只查原号，不影响另一项。旧来源只保留原来的查看动作。

本人核对已过期或已撤销委托的原业务结果时，另按当前本人和业务范围装配 `commits.delegatedReceipts`。在已获权的原任务事务调用 `effects.readDelegatedReceiptIn`，由 `readReferenceIn` 和 `resolveOriginalIn` 从原操作只读取键和事件，再核本人、原收据权及 Core 投影。仅核回业务结果，不会恢复委托或结清计量。见[原收据接入](../ai-native-server/README.md#长期委托与事件唤醒)。

正式提交及原收据通道的 `readCurrentPrincipal` 须从当前原服务端主体权威提供 `executionIdentity`，原操作权威逐次核其 audience、actor 和业务范围与原 Task 当前授权一致。成员代表另一主体时，宿主经 `commits.assertPrincipalRelationship(context, principal, operation, native, signal)` 接入原关系／政策权威。工厂把同一个核验来源分别交给新提交和原收据权威，并保留原方法绑定与同一 Native；核验实际收到 `transition_task` 或 `read_step_terminal`，不把读权升级成写权，不因停新撤下仍合法的原读权。缺关系证据、撤权、主体或用途错配时拒绝执行和正文返回；Task 字段、客户端输入和旧委托记录不能补出当前身份或关系。本人对应同一用户时不额外要求代表关系回调，普通 read／simulate 预览也不因此增加提交依赖。

草稿首次保存复用原通道的主体前后核验，已提供的 `executionIdentity` 变化也会使旧选择失效；没有提供该字段的普通草稿仍保留原路径。草稿回读同时将它纳入首读主体与通道前后观察的绑定，不能先用一种代表身份选正文，再以另一种稳定身份通过回读检查。

草稿计量接点保留原通道明确的 `AI_ACCESS_DENIED` 和 `AI_REVISION_CONFLICT`，分别表示本次失权或原基版／收据冲突；原收据待核的 `AI_RECONCILE_UNAVAILABLE` 转为计量器的 `AI_RESULT_UNKNOWN`。只转换原通道错误类型，不透出异常正文，也不按任意异常上的同名 `code` 判断。存储故障仍沿原仓储分类。上述错误码不证明原效果未发生；已留开始标记、结果待核或保存应答丢失时，Runner 仍只核原任务、原操作和原收据，不能据此重做或覆盖旧版。

首次新保存还在原工具调用前，用同一 Native 的 `evidence.assertExecutable` 复核当前计划、目标截止点和原租约，并在等待前后核取消。读原收据、核证据或复权期间跨过截止点时不再新保存；已存在收据的只读分支不增加这次写权检查。停新后的原结果与未决计量仍经原恢复读口核回，不续开新步骤。

人工接管、暂停、取消与续接复用[原 GUI 围栏](../ai-native-server/src/runtime/gui-takeover-fence.ts)。宿主的 `authorizeTaskControl` 必须在原 Task 事务中逐次核当前权威；协调器在原收据、在途键和续接依据的等待之后、保存控制状态或拒绝回执之前，以及交付正文之前复核原用途。`inspect`、`control`、`resume`、`reconcile` 各沿原权限，不以接管权代替原结果读权。若原状态和操作收据已提交，后续撤权不证明已回滚；当前失权时拒绝交付正文，重获相应用途的授权后只读原回执，不再次推进围栏或重做业务。

人工保存后，宿主须在原事务登记业务对象的 `coreId`、`resourceType`、`resourceId`、修订与摘要。续接须逐笔重读并确认；另一对象即便修订和摘要相同也不能代替。按记录里的三个定位字段匹配，勿拆分或拼接围栏存储键，标识本身可以含冒号。历史记录按原字段继续核对。

核对交付时，从 [任务观察出口](../ai-native-server/src/task-observation.ts) 选装 [原账来源](../ai-native-server/src/task-delivery-evidence.ts)。将 `createPublicTaskDeliveryEvidenceSource({ readAuthorityOn: bound.readActionOn, clock })` 传入 `verification.delivery` 的前提，是原策略已允许通过 `read_step_terminal` 核本人的任务和用量。若账务另有授权，须在同一回调中一并核准，不能借任务读取或执行资格查看原账。

`db`、`planDb` 和 `verification.db` 指向同一原库视图。启用正文保护时三处传同一份 `bodyDatabase`，回调直接使用传入的包装事务。每次核账均按本次名单逐项复权，原业务依据回读后再核一遍。单人协作仍核协作版本；缺范围、少成员、缺原账、仍在途或工作空间未装配相应来源时不显示全清，撤权或改版须撤回旧结论。已释放是已核实的原尝试；只有完整核过调用登记与预占关联才可报告零调用。

协作任务按[创建时的模板与计划](../ai-native-server/src/collaboration-plan.ts)核对全部已派发成员，补充节点也计入人数。首版最多 7 个节点，新版最多 256 个，不能按当前并发数截断。Gateway 依据[原政策快照](../ai-native-server/src/collaboration-policy.ts)限制核账笔数。缺原额度依据时账务仍待核，独立获权的业务结果可继续读取；两次核账间政策修订变化须重新核对。

若原任务属于工作空间，`readAuthorityOn` 须从当前空间成员权威返回完整的 `workspace` 上下文，不能从任务记录补填空间或沿用租户级授权。通用来源仅核 `operator` 或 `staff` 本人的独立任务。模型配置可以来自租户或平台，财务凭证必须逐笔匹配原空间。另有独立计数预占时，须由配套来源在同一事务核全原回执，否则显示待核。

公共任务核验展示使用可选 [`createPublicTaskDeliveryView`](../ai-native-server/src/task-delivery-presentation.ts)：只把同版 `createPublicTaskObservation` 的原 `delivery` 读口交给它，读取一次后投影同份结果。若已有当次获权的 `TaskDeliveryObservation`，可直接调用 `projectPublicTaskDeliveryView`，不再读取。前端 `AgentTaskPlanSource.delivery` 接受 [`/ai-task-delivery`](../platform-contracts/src/ai-task-delivery.ts) 的封闭投影；原 `verification` 合同不变，也不会同时调用两个核验读口。

展示投影不含内部操作键、账目引用或自由文本理由，不提供业务写入、批准或账目修改。原业务收据、Gateway 财务账、任务资源账与协作全体成员范围继续由原读口核权；任一来源缺失、成员不齐或仍待核时不显示两账全清。它不会给未配业务读口的零 Core 文本诊断补造目标、步骤或财务依据；关闭 AI 与原人工路径仍沿各自已有授权办理。

实际调用沿[原效果适配器](../ai-native-server/src/runtime/runner/task-measured-effects.ts) → [原计量回调](../ai-native-server/src/runtime/runner/task-run-evidence.repository.ts) → [工厂内的 `dispatchSteps`](../ai-native-server/src/task-measured-effects.ts)。计量器在原 Task／Run 临界区核正式提交节点，并经原计划仓储的 `resolveVersion` 取得 `planVersion`；工厂把本次 Native、准确 lease、计划版本、原 Step 修订与 GUI 代次原样交给原派发器。原登记工具仍是唯一写入者，须声明 `commitWithResult: true`，在同一 Native 使用收到的 `invocation.commit` 业务输入、幂等键与目标版本办理，并返回与原 Core 收据一致的载荷，不能再套一次派发器。只有唯一已核提交结果才能完成计量；拒绝或 unknown 抛出并保留原开始标记，后续只核原键，不能改记成功或重做。缺少 `commits` 的正式提交节点不会回落到普通工具；既有草稿和普通只读工具仍走原分支。

`effects.readOriginalResult(plan, signal, lease)` 复用上述计量仓储的一次只读观察，分别返回 `measurement` 与 `business`。仓储在同一 Native 读取原发布计划、Step、Artifact 和原资源凭证，再用原计划中的准确能力选取 Core 读口；返回前重核原 Task／Run 的当前读权和租约。业务读取复用 `executeReconcileRead`，将主体读取绑定到这个 Native，只要求当前原结果读权与对象／字段投影，不调用模型、工具、写入输入、当前计划准入或 GUI 派发围栏。AI 停新、GUI 接管或关闭新工作配置不抹掉原结果；原读权撤销则不返回正文。Runner 的 `reconcile／readInterrupted` 复用同一观察，只有完整成功计量与当次 Core 收据内容核同才返回成功；旧的普通读取和未使用公共草稿／提交节点的原计量路径保持原读取语义。

草稿的完整成功 Artifact 已保存原 `DraftReceipt`，可据其中的原业务键、基版与输入摘要调用已选装的 `drafts.readReceiptIn`。正式提交的 Core 另提供 `commits.ports[].readReferenceIn(native, originalStep)`，从原持久冻结输入／原操作读取 `OriginalCommitOperationReference`，并复核原 Task、Run、Step、action、输入摘要与业务键的绑定；随后经既有 `getKeyState` 和 Prisma 原操作权威核原发布计划、能力版本及原批准消费，再调用原 `coreReceipts.readOriginalReceiptIn`。该权威选装 `readTransactions` 复用本次 Native，`resolveExecutionContext` 仅接收 `read_step_terminal`，不提供 `currentRun` 执行参加者；Core 继续核当前对象／字段读权和原结果。缺原登记或原批准消费时，即使 Core 有结果也不释放正文。定位读口不能复用要求写权的 `readInputIn`、当前批准或新的目标版本；传入 Step 修订只是当前元数据，不是当时执行版本。旧来源未提供该只读定位、准确能力未装配或收据端口缺失时，仅此业务观察为 unavailable，不补造原键。

本地 `commitWithResult` 的同事务保证覆盖 Core 保存、原业务收据及完整计量 Artifact；它不把预先独立提交的开始标记也变成成功证明。只有开始标记或计量未决时，`measurement` 仍为 unknown，即使 Core 已能核回 committed，也不补计量、不结账或升级步骤。完整计量遇到空查、模糊收据或内容不符时同样不能确认业务成功，空查不表示未提交。读取要求原 Runner 当前有效的读租约，含正式恢复的只读代次；不从过期或已释放的 lease 另造执行权。已终结／释放的 Run 仍经原任务结果入口及所属 Core 的历史结果读取，本读口不自动 claim、续办或改变原收据。

正式行业接入仍须由原持有方交付三件事：原 Task／会话内已持久绑定的准确模板和业务范围；准确登记的原步骤及冻结输入；沿原 Native 核对象／字段写权、业务键与基版 CAS 的保存和只读收据。将它们装配到同一个 Runner 的 `capabilities.drafts` 和原 `commitWithResult` 工具，不能把人工回答补成步骤或同时保留两条执行链。接入时沿同一原操作核连续预览零业务写入、一次保存和重复保存只有一份修订、旧页无覆盖、失应答只核原收据，并分别核撤权、接管和 AI 关闭后的人工路径。类型与离线观察不能代替这份实办证据。

采用[原交办扩展](../platform-contracts/src/ai-goal-plan.ts)时，[任务创建与创建收据](../ai-native-server/src/task-persistence.ts)的 `creation.resolve` 和 `creationReceipt.resolve` 必须从原持久来源返回同一个 `assignment`，核定原主体、提供方、目标、原交办键和代表范围摘要。创建命令仍沿 `assignment.originalKey`，同一交办的改稿在原 Task 内提交业务修订与执行计划修订。成员目录、当前页面或本包的模板绑定均不能补出这些业务事实；旧任务未使用该扩展时保留原键和原收据，不补绑或另建根任务。

发布执行计划后继还须由原业务提供方实现 [`TaskRunPlanAuthority.authorizeReplan(previous, proposed, lease, tx)`](../ai-native-server/src/runtime/runner/task-run-plan.repository.ts)。该来源使用传入的同一 Native，复核当前对象／字段权限、事实、准确贡献、刚性检查点及批准范围，只交付当前目录、原检查点、仍有效批准门和已核原收据。原仓储自行核旧版步骤状态、原资源用量、租约和唯一后继；新工作缺配置、缺事实或修订已过期时停新。不能把静态计划校验、旧批准、模型文本或连通性检查当作 `authorizeReplan`，也不能另建执行器绕过缺配。原结果读取继续按当前原读权办理。

本人目录通过 `POST /api/platform/core-host/ai-capabilities/read` 接入原operator Guard，与五个管理员接口分开。只接收Core标识，当前租户／成员来自原会话；SaaS不可读，普通员工不要求企业配置管理权。一个Core最多64个版本模板，当前配置用一次有界SQL读取，角色与Core准入不逐模板重复检查。未装AI贡献的获权Core返回空目录；配置损坏或准入失效明确失败，不构造可用结果。

目录和`readMemberRestrictions`共用原身份锁、启用角色、成员分配、业务权限、准确模板摘要、订阅与部署准入，过滤写工具时同时保留其可读恢复工具。公共应用的可选`permissionProjection`与本人Core会话共用；选中Core必须采用原精确投影，不能用管理身份的宽权限替代空间业务权限。返回前复核同一身份和权限，目录只投影本人模板／修订／必要工具摘要及有效强制审批，不泄露分配名单，也不发执行票据。

模板已声明的 `conversationScene` 同时投影到本人目录，供[共享工作台](../platform-admin/src/features/workbench/AgentWorkbench.tsx)配对原会话消费者；没有映射则不能按模板名称猜执行场景。目录服务不加载 Runtime、模型配置或凭据，也不证明该 Web／API／数据组合已就绪。

自行组合细粒度工厂的宿主也须显式提供 `aiConfiguration` 与同实例的 `aiCapabilities: aiConfiguration.members`。[独立 CRM](../../apps/crm-api/src/assembly.ts) 和 [Rental／双 Core](../../apps/rental-api/src/assembly.ts) 已沿各自原装配接入，保留唯一绑定运行时。Rental 复用[正式权限投影工厂](../rental-core/src/core-session.ts)，按“公共主体 → 经营空间身份 → Core 授权与成员分配”顺序持共享锁；记录仅限当前事务，后续复验仍读取原权限。配置/目录服务不自动选装 AI 数据或执行器。

营运成员的只读会话在锁定角色及角色权限关系后，从 [公共主体围栏](../platform-server/src/modules/platform/platform-principal.authority.ts)按原权限主键分批持共享锁，每批最多 128 项。租户与 Rental 空间投影共用这个读法；写入用的排他锁顺序和返回前的会话、角色复核保持原路径。

实际会话/任务生产者和 Runner 尚须在创建、调用与恢复各边界消费这些限制；后台worker必须沿原任务主体权威，不伪造operator请求上下文。历史结果仍沿原结果权限读取，不用本新工作目录阻断善后。对象、用途、数据投影、审批、模型/资源政策、Gateway预算和原收据继续由原Runtime/Core裁定。此源码装配不意味着现有宿主已重启、企业管理页面已接入或真实业务流程已验收。

本人 Core 目录、范围前后复核和 HTTP 粗准入是只读事务：原主体及租户授权/成员分配使用共享锁，允许并发读取，仍阻止撤权或停用写入与本次读取交错。迁移账、物理状态、部署停新、会话及返回权限继续按当前事务实际检查，不缓存就绪或扩大事务时限。范围读取释放宿主事务后才调用 Core，HTTP 粗准入完成后才进入业务；所属 Core 的对象授权和业务写事务保持原边界。会话 `permissionProjection.project` 也必须只读、沿同一事务共享原身份锁，不能升级为排他锁或写入；Rental 使用原 `lockMemberSessionUser` 的显式共享读取模式。管理、绑定、业务写入继续使用原排他锁入口。

物理观察仍在每次调用中读取原五组结构信息，仅将本次结果按表名索引后核对，保留原顺序、重复行、完整约束与摘要。该局部索引不会跨请求、事务或部署缓存结构，也不将部署锁声明当作已应用的物理证据。

| 阅读路线 | 源码与职责 |
| --- | --- |
| 受控组合 | [应用工厂](src/platform-core-application.ts)、[Nest模块](src/core-host.module.ts)；一个实际工厂供给管理、本人目录和范围读取 |
| 真实依赖 | [窄端口](src/ports.ts)；公共主体仓储、同一SQL事务、新业务订阅政策及同事务审计 |
| 授权与绑定 | [授权](src/platform-core-management.ts)、[绑定](src/platform-core-bindings.ts)、[使用权](src/platform-core-access.ts)；复用当前主体、租户Core授权、成员分配与原绑定 |
| 部署权限登记 | [登记函数](src/platform-core-permissions.ts)只消费所选Core清单及窄Permission事务；登记业务角色可选择的精确权限，保留原ID/关联，冲突先拒绝 |
| 当前读取 | [目录](src/platform-core-session.ts)、[范围](src/platform-core-scope.ts)、[管理事实](src/platform-core-management-reads.ts)；当前角色和修订在返回前复验 |
| HTTP和资料 | [准入与OpenAPI组合](src/platform-core-http.ts)、[业务粗准入](src/platform-core-http-access.ts)、[Controller](src/core-management.controller.ts)；政策/字段沿唯一合同，具体对象和提交点仍由所属Core核验 |
| Core包管理 | [公共装配](src/core-package-assembly.ts)、[提交意图审计](src/core-package-audit.ts)、[接口资料](src/core-packages/openapi.ts)供给发现、固定发行、包预检、候选及原结果读取 |
| 移除与审计 | [移除预检](src/platform-core-removal.ts)、[审计](src/platform-core-audit.ts)；缺平台依赖读取拒绝移除，原收据的引用同事务保存 |
| PostgreSQL 17 结构观察 | 从[固定迁移](src/postgres-structure.ts)取得预期，[单次目录读取](src/postgres-physical.ts)核对持久表、列、默认值及时间精度、已声明列的枚举顺序、主键、唯一性、CHECK 与外键。持久表变为 `UNLOGGED` 表或普通列变为标识列、生成列时拒绝就绪。现有迁移使用默认列排序规则。索引核对访问方法、全部键列、默认操作符类与排序规则、排序方向和空值位置。追加表达式键会改变索引，`INCLUDE` 只增加覆盖列。CHECK 按原值比较字符串和带引号的标识符，保留截断或取整的类型转换。每次核对当前验证状态，仅在声明和目录的两份表达式原文都相同时复用上次的匹配结果。 |
| 直接消费者 | [公共宿主](../../apps/platform-api/src/core-assembly.ts)、[原组合兼容适配](https://github.com/JinPen-G/Zelo/blob/46db0945dee92ac916f7265e95948943fc8b641d/apps/api/src/modules/core-host/README.md) |

```ts
import { composePlatformCoreApplication, createPlatformCoreHttpAccess, CoreHostModule } from "@rental-os/platform-core-host";

const application = composePlatformCoreApplication({
  database, users, term, audit, catalogue,
});
const coreModule = CoreHostModule.register({ useFactory: () => application });
const access = createPlatformCoreHttpAccess(application);
```

`database` 和 `users` 是宿主实际公共存储及当前身份，`term.requireNewBusiness` 消费真实统一订阅规则，`audit` 在同一事务保存关联，`catalogue` 是固定受控服务和真实物理 / 迁移观察的目录。字段从端口源码读取。Core 新增只在自己的包与宿主装配登记，不给公共Guard增加行业分支。Nest子模块须通过 imports/export 提供注入依赖；父模块的本地provider不会自动进入子模块。

SQL宿主通过 `deploymentForTransaction(tx)` 将同一固定目录的部署观察绑定到当前事务。授权、成员分配、初始化、业务范围与HTTP准入在持主体锁时复用该事务，不另占根连接；非SQL宿主仍可使用原可用性对象。实际组合见[Rental宿主](https://github.com/JinPen-G/Zelo-rental-core/blob/dfb929a71e9e5802c0077ca8552f38f7b301f604/workspace/apps/rental-api/src/assembly.ts)与[单工单宿主](../../apps/example-tickets-api/src/assembly.ts)。

`createEmptyCoreCatalogue()` 表示宿主明确选择零Core，返回空目录并拒绝所有Core准入。它不生成业务表、默认授权或可用数据。当前公共宿主已使用此组合，本人目录无需查询Core授权表即可返回合法空集合。选中Core须改用 `createCoreDeployedCatalogue` 并提供真实数据观察，不能继续用空目录或默认成功适配。[部署目录](../core-host/README.md)

标准管理流为注册 → SaaS授权租户 → 租户管理员分配成员 → 绑定 / 配置 → 普通业务。新Core不自动分配给所有成员，Core开通与业务角色分别核验。单Core停用保留成员记录、绑定、配置及原收据；重新开通按当前条件恢复，不重放初始化或业务。已撤回的成员分配不会随重开自动恢复。

在[成员 Core 分配](../platform-admin/src/core/CoreAccessPanel.tsx)选择一个成员和一项业务，先核对账号、业务版本、角色、数据范围及匹配和未匹配的权限。增加或撤回只改变该成员的业务入口。角色匹配不代表已取得空间、对象、助手或敏感操作的批准。无变化或不可授予时不能确认；停用账号仍可撤回已有分配。

管理端和宿主须按同版[管理合同](../core-contracts/src/management-http.ts)升级。向 `member-assignments/read` 传 `preview: "assigned" | "revoked"` 获取差异；不传仍只读当前分配。确认时 `member-assignments` 必须带本次的 `expectedRevision`、新操作号和 `expectedPreview`（预览的 `fingerprint`）。[宿主复核](src/member-assignment-preview.ts)从原事务的 `memberManifest`、双方账号与岗位、分配及新增所需的开通和准入修订重新计算差异。岗位或授权已变须重新预览，摘要不替代管理权限。独立的服务端参加者继续按原来源复验。

失应答只用原成员、业务和操作号请求 `member-assignment-operations/read`，由原经办人凭当前管理权核回。旧操作无需补交预览；未读到收据也不自动重发。

物理读取的外键关联同时限定库、所属表和约束名，避免在持有业务锁时反复扫描整个库的约束。每次仍读取当前结构并核对完整外键规则；不以缓存结果或延长事务超时替代当前数据就绪检查。

CHECK 元数据从 `pg_catalog.pg_constraint` 按当前 schema 与所选表限定读取，避免全库扫描；原关联谓词、参数、排序、执行状态及表达式核验保持，返回行和结构摘要含义不变；读取异常仍拒绝就绪，不缓存授权或改变事务、计量期限。

## 部署准入与存量切换

[部署准入服务](src/platform-core-admission.ts) 使用当前 SaaS 主体及 `system:tenant:manage` 管理同一公共数据库内的 Core 准入。`accepting` 允许继续按原授权检查普通业务，`stopped` 关闭新绑定、普通业务和新的任务准入；缺失、损坏或读失败是 `unknown`，拒绝新准入。三者都不代表物理数据就绪、租户授权或已经排空。原 [availability](../core-host/src/deployment.ts) 继续只核注册和实际数据；已派发结果、原收据和精确登记的善后仍由原对象与权限裁定。

管理端消费 [唯一 HTTP 合同](../core-contracts/src/management-http.ts) 的 `readAdmission`、`changeAdmission`、`readAdmissionOperation`。首次登记用 `expectedRevision: 0` 和唯一 `operationId` 明确提交目标状态；此后以当前修订做比较更新。应答未知只读原操作，后续状态已变化也返回原不可变收据，未观察到收据不证明未提交。停止、重开及首次登记都不修改租户授权、成员分配、绑定或业务数据，也不触发初始化。

状态复用原公共 `SystemParameterSet`：固定平台租户和 `core-deployment-admission:<coreId>` 模块，版本 1 是当前记录，后续版本保存不可变原收据。控制写先锁原管理主体与平台 Tenant，再锁当前记录；当前状态、原收据和 `OperationLog` 同事务提交。业务通过 [同事务 SQL reader](../core-host/src/postgres-deployment-admission.ts) 持当前记录共享锁直到原提交，不能用另一连接、缓存或进程变量代替。同库 replica 共用同一逻辑部署；升级的发行 SHA 不作为状态 key。原收据版本使用有符号 Int，达到上限拒绝写入，不回绕。

既有部署接入时按以下顺序进行，不能把缺行补成默认开放，也不能直接把尚未登记状态的宿主切到现有流量：

1. 保持原宿主处理现有业务，固定实际发行、已选择 Core、数据观察和原活动／主动停用依据。逐 Core 核定要保留的状态；单租户停用、订阅到期、进程停止或队列为空都不能代替部署状态。缺少可信依据时保留旧组合并核清，不批量停用现有租户。
2. 在同库受控候选中仅开放当前 SaaS 管理接点，由原管理身份逐 Core 登记明确状态，保存操作键并读回原收据及当前修订。已有记录按原状态和修订继续，禁止覆盖 `stopped` 或重放旧初始化。此步不需要新表、迁移或业务 seed。
3. 使用 [Rental 原授权对照与单项接管](https://github.com/JinPen-G/Zelo-rental-core/blob/78edf34dea4ca7ee7d20abe318f6f9696413beb2/README.md#历史与业务收尾) 核定原权限等价映射；保留已关闭授权、已撤回成员及原绑定，差异通过原受控事务处理。新 Core 继续按独立授权和初始化办理。
4. 核定 API、worker、AI 和前端均消费同一持久准入后再切换业务流量；各 Core 普通入口、原收据和收尾分别冒烟。旧进程未全部退出业务消费前，不能宣称部署停新已覆盖全部执行者。失败保留原组合和同一状态／操作记录，不能删记录或自动开放来回退。

会话目录投影当前准入及修订，保留原授权与权限配置；页面及缓存依此撤下普通业务。服务端仍在原事务复核，隐藏菜单不能代替门禁。真实 PostgreSQL 锁等待、实际切换和业务运行须在部署环境按原权限验证。[持久状态回归](../core-host/test/deployment-admission.test.cjs)

成员分配沿公共人员管理的同一权限规则：租户管理员，或当前租户内具有全部数据范围及 `system:user:manage`（或原 `*`）权限的营运主体。会话目录、管理读取和写入均使用同一正式权限匹配函数，并保留原身份、租户锁及返回前复验；`core:rental:*` 等业务权限不能取得公共人员管理权。[公共权限规则](../platform-server/src/modules/platform/platform-permissions.ts) · [唯一匹配函数](../platform-server/src/permission-match.ts)

部署者在核定标准包并应用所选迁移后，显式调用 `registerPlatformCorePermissions(tx, manifests)`，`tx`须来自同一公共库的Serializable事务。它先核全部清单、重复Core与现存权限归属/类型，再登记 `${coreId}:${resource}:${action}`，供原权限树和角色接口消费；不会创建角色、授予成员、初始化Core或删除历史权限。兼容升级可更新声明名称并保留原权限ID/角色关系。不同模块或原BUTTON占用同码时停止，先核清来源。[工单部署命令](../../apps/example-tickets-api/src/register-permissions.ts)展示实际调用。

所选 Core 可通过第三参数提供固定 `CorePermissionRegistrationParticipant`，每项登记仍须唯一对应已核定清单中的权限声明。Rental 宿主使用 `registerPlatformCorePermissions(tx, manifests, [createRentalPermissionRegistrationParticipant()])`，从原业务声明提供旧码、名称、说明及 ACTION / BUTTON 类型。其他 Core 继续登记规范码。全部清单、参加者、重复码和历史归属在首项写入前核对，已存在的权限 ID 与模块保留。[Rental 参加者](https://github.com/JinPen-G/Zelo-rental-core/blob/78edf34dea4ca7ee7d20abe318f6f9696413beb2/src/public-management-compatibility.ts)

登记前先固定参加者声明。支持 `permission.createMany` 的宿主整批新增权限，旧事务接口沿用逐项登记。已登记的名称和说明相同时省略写入，未提供说明时保留原值。登记结果统计本次声明的权限总数。并发占用新码或写入数量不符时，原事务整体回滚。

标准 Nest 宿主通过 `CoreHostModule.register({ permissions: { inject, useFactory } })` 提供同一 `CoreHostPermissionStartup`。启动对象只固定已校验清单与参加者，在 `onModuleInit` 的同一公共库 Serializable 事务登记定义，事务预算30秒。显式 `initialize()` 与 Nest 钩子共用一次 Promise。零 Core 使用空启动对象，权限登记读取为零。独立生命周期宿主在连接后、业务初始化前等待该对象，再恢复和启动作业。停止时 `stop()` 阻止尚未开始的登记，已进入的事务仍须等待原结果。登记失败由宿主排空并释放连接。[标准启动](src/core-host.module.ts) · [Rental 生命周期](https://github.com/JinPen-G/Zelo-rental-core/blob/dfb929a71e9e5802c0077ca8552f38f7b301f604/workspace/apps/rental-api/src/lifecycle.ts) · [单工单接线](../../apps/example-tickets-api/src/app.module.ts)

Rental 与双 Core 从同一已核部署目录取得全量所选清单，只为 Rental 提供固定原码参加者，其他 Core 按清单登记规范码。旧宿主省略新增启动配置时保留原显式登记方式，升级底座可继续消费其原 Core 和宿主代码。权限定义登记后的角色选择、租户授权及成员分配仍分别经原受控接口办理。

身份围栏复用 [公共原会话](../platform-server/src/modules/platform/platform-principal.authority.ts)，锁原账号 / 角色 / 租户后进入Core锁。旧签名wid只作为原会话一致性证据；公共workspace为空，业务容器仍由Core自身解析。租户和成员撤权、角色变化、令牌到期及提交条件分别复验。原收据只读核对原主体/原键，不用当前状态代替原结果。

受信 PostgreSQL 17 宿主可在 `PlatformCoreAccess` 第四参数显式选择 `postgres_with_tenant_lock`，前提是同一原 Native 已持当前租户父锁。`requireMember` 用参数化派生表和依赖它的 `LEFT JOIN LATERAL`，两个查询块各自 `FOR UPDATE`，按 grant→assignment 定位与锁顺序读取两份当前原行。`LIMIT 1` 阻止唯一行派生表合并；成员查询依赖锁后 grant，停用授权不读取成员。缺成员仍先解析并裁定 grant，随后用同一合同解析成员原修订、状态和操作引用。默认三参及旧宿主保留原两次读取。每次调用仍现场读取，两份授权不缓存；原 deployment、admission、binding 和调用方的所有当前主体复验保持。工单选装宿主从静态装配启用该项，客户端或包数据不能启用它。

公共平台的授权与绑定迁移单份归 [公共宿主迁移链](../../apps/platform-api/README.md)，包含在 PG 17 公共基线迁移中。这里不自动应用迁移；原组合库须按固定数据版本和部署顺序引入相同增量，不能使用新公共基线覆盖已有库。Core自身迁移继续归Core。[公共基线SQL](../../apps/platform-api/prisma/migrations/20261219000000_pg_public_foundation/migration.sql)

公共宿主的 [数据计划](../../apps/platform-api/src/platform-data.ts) 核固定迁移摘要后提供 `readPhysical`，用于 `createPostgresCoreDeploymentObservation` 读取原Prisma账与实际结构。预期从已登记SQL构造，建表内与后续ALTER的外键共用同一解析，保留引用列和删除/更新规则；未知DDL明确报错。实际PostgreSQL元数据须匹配，不能直接返回清单版本。CHECK保留布尔优先级/NULL/范围含义，额外唯一键或未执行约束不会被当成当前数据版本。构造计划只读源码，真正的物理读取需要数据库许可。

结构解释器支持固定迁移使用的枚举类型、列与表注释、独立索引、列修改、默认值移除及 CHECK / 外键增删；引号内的逗号和分号保持原含义。CHECK 使用有限表达式解析，覆盖原 JSONB、长度、正则、CAST 和范围约束，保留业务字符串大小写及混合 AND / OR 的优先级。DECIMAL 默认值因列精度补齐的小数位按精确字符串数值比较，例如 `0` 与 `0.00` 相同；不同数值、NULL、文本及 ENUM 默认值仍区分，不使用浮点运算。生成默认表达式中的业务字面量仍须精确匹配。未支持的函数、索引表达式、可执行 SQL 注释和数据回填均拒绝进入结构预期；数据回填及迁移账必须由对应部署方案另行核定。

文件、通知、作业及公共邮件数据沿公共宿主的同一迁移链维护，版本和摘要从数据计划读取。引用表名和列括号间的合法空格沿原SQL识别，约束语义及未知DDL拒绝保持。文件/上传两表保留原清理状态和键，缺列、错误外键或迁移摘要变化不能取得当前观察。标准部署准备消费同一完整迁移链，输出仍是待部署文件。

所选Core在自己的迁移中给公共表追加外键时，宿主通过 `postgresForeignKeyExtension(statement)` 解析固定SQL，再把结果交给 `createPublicPlatformDataPlan(extensions)`。`extendPostgresPublicForeignKeys` 返回新的预期，不修改公共基线；只接受已存在的公共列和唯一的约束名称。物理观察继续核对目标表/列、删除和更新规则，缺少约束或出现未声明约束均不就绪。Prisma关系源码沿[公共组合入口](../core-contracts/README.md#组合-prisma-源码)追加。

`createPlatformCoreOpenApi` 先组合标准平台管理 / 目录 / 范围资料，再调用原Core贡献检查；业务路径/schema保留各Core命名空间，缺引用或冲突拒绝。公共宿主通过同一 `/api/openapi.json` 返回组合资料；原Rental文档与客户端路径继续由其兼容装配维护。

## Core 包管理接入

`composePlatformCorePackageAssembly` 共用当前 Core 应用的 `database`、`users` 和 `catalogue`，由 `CorePackageAssemblyModule.register` 在同一 Nest 容器供给读取、预检、发行选择、候选准备、私有来源及有界部署六组 Controller。通过 `createPlatformCorePackageAssemblyHttpAccess(packages, coreHttp)` 合并原 Core 准入，再交给唯一 `coreHttpProvider`。当前主体经过原签名 Guard 和应用事务复验，重复或未登记路径拒绝。[完整读取路线](src/core-packages/README.md)

宿主使用 `createPlatformCorePackageAudit<HostTransaction>()` 写入原 `operationLog` 事务。发行与候选发布前记录 `requested` 提交意图并复验当前主体，文件发布后的提交失应答或撤权沿原引用 / SHA 返回 `unknown`。发行引用与候选分别保存到 `storageDirectory/releases` 和 `storageDirectory/candidates`。根目录使用宿主配置的绝对路径，部署方须预先准备普通目录与服务账户访问权。[发行存储](src/core-package-selection/README.md) · [候选准备](src/core-package-preparation/README.md)

`localArtifacts` 供给已下载的固定包，`deployment` 供给实际活动组合、使用包和原迁移账，`materials` 供给该组合的完整原包与迁移。未供给的来源保留 `unavailable`。旧 API 兼容许可通过 `legacyApiRoutes` 从宿主可信策略按 Core ID 供给精确的 `METHOD /api/path` 集合，同一集合用于下载检查、预检、迁移组合和候选写入。请求与包清单的额外许可字段沿原严格 schema 拒绝。[预检端口](src/core-package-preflight/README.md)

### GitHub.com 私有固定发行

统一装配接受 `sourceVault: new SecretBox(config)`，复用 [原 SecretBox](../platform-server/src/common/secret-box.ts) 的 AES-GCM 信封、密钥版本及历史密钥环。来源配置复用原 `tenant_integration_configs`，固定为平台租户 `tenant_platform`、能力 `core-package`、提供方 `github`；不新增表或向普通租户开放集成能力。缺 Vault、密钥不可用、身份不符或来源未启用均拒绝获取。[来源实现](src/core-package-source-settings.ts) · [公共 API 装配](../../apps/platform-api/src/core-assembly.ts)

SaaS 管理员沿原 operator 会话及 `system:tenant:manage` 权限，在“Core 包管理 → 私有来源”配置允许仓库和凭据。只接受规范 `https://github.com/owner/repository`，不支持 GitHub Enterprise、任意地址或自动发现私有仓库。GitHub 凭据应仅获选定仓库的 Metadata/Contents 读取权，并完成所属组织要求的批准。页面每次保存使用当前 `expectedRevision`；新 token 轮换旧值，留空保留，撤销同时停用获取并清空密文。未知保存结果先刷新修订，不自动重发。生产环境仍由原服务端配置提供 `INTEGRATION_ENCRYPTION_KEY`，加密密钥轮换沿原 SecretBox 密钥环办理，不把 GitHub token 当加密密钥。

`GET/POST /api/platform/core-packages/private-source` 复用原 Guard、主体/会话/角色锁和配置行 CAS。响应只含允许仓库、启用状态、配置修订与 `credentialConfigured`，不返回 token、密文或临时 URL；响应禁缓存，审计只记状态、修订和保留/轮换/撤销动作。首次输入的 token 只用于本次安全提交，不进入查询缓存、本机存储或表单快照。允许仓库列表也是受限管理信息，不对公网发现或普通租户投影。[HTTP](src/core-package-source-http.ts) · [浏览器协议](src/core-package-source-protocol.ts)

固定发行的选择、下载、缓存命中与候选准备均核当前来源配置、原身份和 GitHub 远端完整 pin。缓存和在途下载按当前主体/会话及配置修订隔离；新主体不能复用他人的私有获取资格。远端不可达、撤权、移动 Tag 或资产变化即拒绝新的材料操作。凭据只发送到已核仓库的 GitHub API 首次请求，后续重定向均不带凭据。[固定发行规则与许可](../core-contracts/README.md#私有固定发行的服务端合同)

私有候选摘要包含原 `privateRelease` 身份，凭据及配置修订不进候选或归档。可信宿主可静态注入 `deploymentExecutor`，由原管理事务和 `deploymentSourceGuard.withAccess` 复核候选、当前组合、来源及主体，再持久绑定唯一派发 ID 并有界提交。执行器独立核部署/软件许可批准，沿同 ID 提供真实结果与失败恢复；失应答不自动重派。固定 HTTP 只接受候选摘要、UUID 和原批准引用，不接受路径、命令或凭据。默认公共 API 未注入执行器，官方双仓更新器仍只消费原 Rental 配对镜像，私有候选保持待部署。[正式端口、原结果与目标限制](src/core-package-preparation/README.md#私有候选与实际部署接点)

撤销取包权只阻止新的受限获取、准备和派发。已安装组合继续核本地原包及原数据观察，原回执仍由当前管理权限读取；不自动停用 Core、改租户授权、撤回成员、删除候选或业务数据。停用、运行权益及模型消费账分别沿原管理权威。商业授权只预留在原部署准入/租户授权/成员分配接点，收费、期限和离线宽限未实现，缺许可依据不得用下载成功补成允许。

独立受管签发进程通过服务端子路径 `@rental-os/platform-core-host/core-package-preparation/deployment-issuer` 的 `createCorePackageDeploymentIssuer` 实现原 `signer.issue`。[签发模块](src/core-package-preparation/deployment-issuer.ts)重读同一 FileStore 的双向原派发、候选清单与文件，按原 artifact 来源和 `CorePackageDeploymentMaterialsSource` 独立核材料、目标、原锁与目标锁、批准和有效窗口。零 Core 可复用原 `createPublicDeploymentMaterials`；其他组合只有提供相应真实材料来源才可办理。它不提供 HTTP、部署命令或默认权威，也不自动进入 Web 装配。

原材料读取器将发行签名核定的两版构建指纹交给原部署决定，指纹包含各自 API、Web 字节与 CI 来源。独立签发须把原材料、决定和意图中的两版指纹逐项核同；同源码、同锁下更换构建也拒绝。缺完整指纹停止新签发，不能从请求或同名发行号补出依据；旧原号继续按其独立读权核对。

签发方的 `authority.withFirstIssue` 须独立认证当前调用方与原主体，按 `authorityReference` 读取原决定，核当前部署权、软件许可、维护批准和当前首次提交依据，并在整个回调内持原围栏、提供复权。未知或重启后的旧号不能因本地没有尝试文件而补签；普通材料核验、管理员读权和旧决定均不能替代这份当前依据。受管签名设施只向独立签发进程注入与固定公钥匹配的 Ed25519 私有 `KeyObject`；沿原平台租约的签名方式签 `requestFingerprint(payload)`，不加载密钥文件、不把私钥放入 Web 配置或客户端。

签名前在原根旁独占持久化 `.deployment-issue-<候选摘要>.json`，只记录该原号的不可重用尝试及载荷摘要，不授予部署权、不创建新的派发身份。任何既有文件、残件、并发、签发失败或丢应答均拒绝再次签发，不删除或按到期解锁；调用方沿原 `receipt/observe` 只读核回。当前权威、许可、签名设施与真实目标仍须受管方提供，离线签发通过不表示目标已经受理、部署或切换。

独立目标通过服务端子路径 `@rental-os/platform-core-host/core-package-preparation/deployment-observation` 的 `createCorePackageDeploymentObservation`，将原发布、实际运行锁、健康和冒烟凭证接到目标的 `observation.readOriginal`。[观察模块](src/core-package-preparation/deployment-observation.ts)仅核同一已受理意图和当前获权观察组，缺证据保持待核；停新或原意图到期不替代当前独立读权。观察签名设施和意图签发使用不同信任根，两份权威各自独立。这两个子路径均须显式由受管服务端进程装配，不从包根、原准备出口或 Web 自动加载。

原 `trustedDeployment.target` 可使用独立服务端子路径 `@rental-os/platform-core-host/core-package-preparation/deployment-ipc` 的 `createCorePackageDeploymentIpcTarget({ targetId, channel })`。`channel` 只能由受管启动器静态交入已连接的 Node `ChildProcess`；本模块不创建进程、不读取模块名或命令、不重连或重发。Web 只持该代理，仍沿原静态装配注入签发方和当前权威，不持受管目标对象、私钥或主机权限。新代理的 `assertSubmissionAvailable` 在授权和首次签发前核处理器装配，并消费原目标的同名可选检查，缺发布生命周期时在占号前停新；原号观察不调用该检查。这只是有界就绪检查，不能代替当前部署权、许可或批准。旧自有通道不要求新增此方法。

同一服务端子路径的 `createCorePackageDeploymentIpcSigner({ targetId, channel })` 实现 Web 的原 `signer.issue`，使用与目标分离的静态 Node IPC 连接。独立签发进程构造原 `createCorePackageDeploymentIssuer`，并等待 `serveCorePackageDeploymentIssuerIpc({ targetId, channel: process, signer: issuer, onFailure })`。此端仅受理固定目标的严格原意图载荷及就绪检查，不开放任意摘要签名；原 issuer 继续独立复核材料、双向派发、当前权利和首次依据。`assertIssueAvailable` 在原授权和首次签发前消费签发方同名可选检查；原 issuer 核已捕获的制品读取、材料读取和首次签发权威，缺件在占号前停新，就绪探测不调用这些来源或签名。实际签发和首次受理由原工厂逐项核验；已受理合法重放仍沿目标的原读围栏，不因新办停用失去核回能力。省略可选就绪口的旧合规参加者保持原合同；断线或应答丢失不补签。两端均不接收浏览器凭据、命令或密钥，Web 和目标不持签发私钥。

受管进程静态构造原目标后，必须等待 `serveCorePackageDeploymentIpc({ targetId, channel: process, target, onFailure })`。它仅接受就绪、完整签名意图提交和原号观察三种封闭消息，无通用方法调用或恢复入口。原 `target.receive` 在互斥、独立复权、原受理落盘验回后应答；Web 严格比对同目标、完整原操作及签名意图摘要后即退出提交等待，不等待发布或健康核验。受管进程继续等待同一次发布、切换前复权及善后；连接断开也不取消或补办。`onFailure` 供受管进程记录，不能据此重派。

受理应答只证明原意图已持久受理，不是部署成功。缺处理器在签发前停新；缺配、超时、背压、失应答或不一致应答均不证明未提交，调用方保留原派发 ID。只有显式原号查询才走独立 `readOriginal`，仍由原目标逐次核读权，并由原执行器核独立观察签名、有效期、实际锁及终态凭证。停新不关闭仍获权的原读。代理的 `close()` 只清理本代理等待和监听，不断开或终止受管进程；受管启动器负责进程及通道生命周期，不能让请求结束杀死已受理发布。

配置 `storageDirectory` 时，本地包默认从 `archives/index.json` 的正式登记读取，归档位于同一普通目录。部署人员准备 `.tgz`、原完整发行投影和唯一引用，后台通过“使用已下载包”进入原校验链。首次成功读取固定本进程登记，原文件路径和字节每次复核；宿主显式提供 `localArtifacts` 时消费该来源。[登记与读取](src/core-package-preflight/README.md)

`createPublicCorePackageDeploymentSources` 为零 Core 标准底座读取启动锁及本地底座引用。宿主从当前运行入口固定底座根和六个服务端模块目录，读取器核当前 Node / 已加载合同版本，复用原发行检查及 `readPackageArtifacts` 核完整标准包，再核数据计划与锁定合同。版本读取委托原 `createPostgresCoreDeploymentObservation`，候选材料供给同一原迁移字节。缺证据、目录/源码差异及原账失败保留不可用，启动锁固定到本次进程。[源码](src/core-package-deployment.ts) · [默认宿主配置](../../apps/platform-api/README.md)

装配同版完整模块后，调用 `createPlatformCorePackageOpenApi(createPlatformCoreOpenApi(createPlatformOpenApi()))` 组合实际接口资料，路径或 schema 冲突立即拒绝。浏览器从正式协议子出口读取路径常量，Web 宿主在 dev、build 和 lint 前构建本包，准备同版本运行时出口。[公共 API 装配](../../apps/platform-api/src/app.module.ts) · [页面接入](../platform-admin/src/features/core-packages/README.md)

### 分阶段新装的只读运行证据

`@rental-os/platform-core-host/core-package-deployment` 的 `readPhasedPlatformRuntimeEvidence(input: PhasedPlatformRuntimeEvidenceInput): boolean` 专供完整 v2 新装观察。参数沿原 `readPlatformRuntimeEvidence` 的部署目录、公共六包实际 `runtimeDirectories/runtimeEntries`、已核底座归档 `platformFiles`、原 `receiptFile/deploymentLockFile`，唯独 `lock` 必须是完整 `CorePhasedMigrationLockSchema`。没有收据返回 `false`；收据、文件摘要或完整锁冲突会抛错，不能降级成成功。

该函数复用原 `platformBuild` 检查编译来源、公共 Client 依据和实际公共六包/入口，逐项读取原 v2 上下文文件表，再把实际锁连同 `postCapability` 与调用方的完整固定锁核同。根 `docs/` 私有资料、环境凭据、依赖和临时目录继续拒绝；标准 Core 包内公开说明沿原上下文摘要核验，不因目录也叫 `docs` 被误拒。原 v1 函数仍严格解析 v1，包管理及升级范围不变。受控文件摘要不是外部签名，不读取配置凭据，也不产生新运行收据。[实现](src/core-package-deployment.ts)

这一步只提供公共运行材料证据。完整安装观察还必须组合所属宿主原选择器对真实 Core、公共 AI 包、实际生成 Client 的 schema/模型及后置扩展的核验，以及同次原账/物理读取和初始化状态。Rental 使用其 `readFreshRentalAiSelection`；任一缺项均不能设置 `runtimeIdentityVerified`。HTTP 封套统一消费 `@rental-os/core-contracts/phased-installation`，接入及字段责任见[公开安装诊断](../../apps/platform-api/README.md#core公共-ai-的完整-v2-观察)。

纯 PostgreSQL 数据计划从 `@rental-os/platform-core-host/postgres-structure` 与 `@rental-os/platform-core-host/postgres-physical` 消费结构解析和物理读取，两个窄出口直接对应原实现，类型与运行时出口保持同版本。[结构解析](src/postgres-structure.ts) · [物理读取](src/postgres-physical.ts)

外键按最终结构逐条核对，含后置约束。每个子表必须有已声明的全表 B-tree 索引，以同序的完整外键列开头。迁移归属核对、同库补键和宿主共用 `postgresBtreePrefix`。宿主在同一目录快照核实索引有效、可写且未删除；部分索引、同列哈希索引及仅在 `INCLUDE` 中出现的列不能补足前导键。

同库归属补键保留原即时外键的级联与置空动作。只有保留原单键、前置归属列均非空且目标复合键唯一时，才接受延迟到事务结束的无动作补键。可空来源还须声明同一函数和两侧约束触发器，按最终关联核对；关联既有父行会以调用者权限更新同值主键，令旧快照下的并发换归属与该写入冲突。宿主按约束 ID 配对目录，核对两表、事件、时机、启用状态与函数原文。含该声明的摘要采用已核对的 CHECK 结构，兼容恢复时的等价类型转换；原组合沿用原摘要。

[逐表归属清单](../../scripts/ops/postgres-table-ownership.cjs)核对 [Rental 同库候选](../../scripts/ops/postgres-rental-relations.cjs)的原关系。隔离验证使用原结构和 `postgresOptionalScopeGuard` 生成计划，在同一事务调用 `prepareIn` 先锁表再查存量，返回异常摘要时保留原行并停止，只有核对通过后才可在该事务验证候选。结构预览不授权安装，正式启用仍走固定数据版本、备份、迁移原账与物理观察。

本包已有类型、实际Nest容器、明确离线SQL下的授权/成员/绑定/收据与停用恢复证据。真实数据库、选中Core业务HTTP/页面、安装升级和完整独立接手尚未验收。

## 分池平台事实与短时执行租约

`@rental-os/platform-core-host/platform-bridge` 提供同协议的 `createInProcessPlatformBridge` 与 `createRemotePlatformBridge`。平台事实只能调用已登记、带版本与摘要的固定读口，不能传 SQL 或把 Core 事务句柄交给平台。节点 RPC 核 HMAC、原访问证明与持久 nonce；服务端通过 `createPlatformBridgeEndpoint` 和 `createPlatformBridgeHttpHandler` 显式挂载，默认不启动监听器。超时、断线、坏签名与来源缺失明确拒绝或保持 `unknown`，不自动换键或重发。[协议与出口](src/platform-bridge.ts) · [平台原事实](src/platform-bridge-data.ts)

租约请求必须包含 `principalKind`、`audience` 与稳定 `itemKey`，原操作、项目、目标版本、对象范围和 `payloadHash` 都进入 `requestSha256`。单项显式取 `default`；协作沿来源 Outbox 的对象或 `mappingId:stepId` 项目键。平台租约与 Core 原操作水位按同一 `operationId + itemKey` 分项保存，使同操作的多 Mapping 可投向同一目标 Core；重复或恢复仍使用原项目，不换键重做。内部员工沿原 `PlatformPrincipalAuthority`；客户、企业成员和供应商可装配 `createPlatformBridgeClientAuthority`，沿原客户 Auth/Principal 核本人、角色和绑定，不要求员工 assignment。服务身份/Webhook 通过 `createPlatformBridgeServiceAuthority` 使用原 `withCredential` 或显式原持久连接；自动化通过 `createPlatformBridgeAutomationAuthority` 使用原 opaque 委托及已保存 invocation。机器与自动化不会创建 User 或人类会话。缺原凭据、调用、权限、开通、版本或绑定均拒绝；其他认证分面须显式装配原权威，不能降级冒用员工。[主体参加者](src/platform-bridge-authorities.ts)

操作登记了用户审批时，客户和自动化参加者须将当前核定的本人或原委托人交给审批函数。只允许服务主体的操作须由原服务身份权威裁定，要求原用户审批的操作对服务主体拒绝签发。

`createPlatformIsolatedCoreExecution` 在开启 Core 业务事务前签发默认 5 秒、至多 30 秒的 Ed25519 租约，并调用 `PlatformLocalLeaseVerifier.prepare`。Core 事务只执行本地验签、`clock_timestamp()` 有效期、主体 `authorityEpoch`、范围 `bindingRevision` 与原操作 `fencingToken` 水位检查，同时保存本 Core 业务、原 operations 收据与 Outbox。持有 Core 行锁和事务池连接期间不调用同步平台 RPC。撤权后的新请求无法取得租约；已签发的在途请求可在极短窗口内完成或进入 `unknown`，不承诺跨库行锁式即时线性化。[独立执行接点](src/platform-isolated-execution.ts) · [本地水位](src/platform-local-leases.ts)

`outboxForOriginal(proof)` 返回单项时，沿用原租约项目键和 `eventId / delivery` 返回值。来源操作有多项投递时，以 `default` 取得来源业务租约，按原收据返回非空数组；每项有独立事件标识与稳定的非默认项目键。返回的 `items` 分别列出 `eventId、kind、itemKey、delivery`。目标各按本项核权。单项和批量的 `dispatching / unknown` 都显示待核，`pending / leased` 显示待投递。

同笔业务审计已调用 `appendIn` 时复用已写项目；首次提交的任一项失败，整笔事务回滚。重复请求只读原清单。提交失应答后，使用 `createPlatformCoreOriginalReader` 核当前读权，在其回调内读取原操作并调用 [`readOriginalItemsIn`](../core-host/README.md#core-本地持久化-outbox)。不得根据当前映射重建项目或重新执行来源业务。

平台租约与重放表由固定摘要的 [可选迁移材料](migrations/001-platform-bridge.sql) 提供，`readPlatformBridgeMigration` 和 `createPlatformBridgeDataPlan` 核原字节与物理结构。各 Core 使用 `postgresCoreLeaseWatermarkMigration(coreId)` 生成本 Core 的三张控制水位表，随其迁移和部署锁显式安装；这些表没有平台物理外键，标识符有界。请求期不自动建表，不在连接池中使用会话级状态。平台签名私钥只归平台，Core 仅持已配置的验证公钥；材料和水位缺失时拒绝执行。

过期租约只在 `observeCoreLeaseOriginalForRenewal` 从可信 Core 原结果读口核实未落库、数据库确认过期且旧 writer 已受围栏约束后续签。平台释放事务再读取 Core 负观察，之后重新复权并 CAS 同一 `operationId`/`itemKey`/`requestSha256`，递增 `fencingToken`；不能使用另一项目的负证明。首次未 prepare 就过期也可沿同键恢复；已有收据、忙锁、缺表、恢复未就绪或不完整观察保持原结果核对，不把 TTL、空数组或断线作为重做许可。

协作目标在 Core 事务前重新读取当前 Mapping 与委托人权限；事件中的旧映射只定位。租约绑定当前来源摘要、原 Outbox 的 `eventId` 与 `stepId`。目标在事务内按[来源收据合同](../core-host/README.md#core-本地持久化-outbox)核定原键、字段集、载荷摘要、引用与提交时间，最后复核本地租约并返回已核定的值。上下文在持锁前后保持同一摘要。源 Core 本地提交仍显示待投递，目标断线或结果不明只核原操作。[协作桥接](src/platform-collaboration-bridge.ts) · [原收据读取](src/platform-original-receipt.ts)

[协议回归](test/platform-bridge.test.cjs)、[主体原权威回归](test/platform-bridge-authorities.test.cjs)、[本地租约回归](test/platform-local-leases.test.cjs)、[本地租约 PG 实证](test/platform-local-leases.postgres.cjs)、[协作回归](test/platform-collaboration-bridge.test.cjs) 与 [原生桥接实证](test/platform-bridge-postgres.test.cjs) 分别核不同层次；明确 metadata fixture 不代表生产外部环境。以上接点提供宿主分池能力，具体 Core 仍须完成全部原事实、移除、恢复与外部副作用检查后才能声明 L2/L3 运行就绪；Rental 及其 AI 双边迁移保持 L1 支持。
