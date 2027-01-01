# Zelo 公共 AI 服务端

`@rental-os/ai-native-server/collaboration-plan` 同时保留首期续租兼容入口和已装模板的通用入口。未传安装绑定的旧入口仍按原续租模板核客户、租赁、政策知识三项分析；新 Core 从正式 AI 贡献登记角色、依赖和模板，由受信宿主用 `bindAiCollaborationTemplate` 绑定完整版本与摘要，再调用 `prepareInstalledAiCollaborationPlan`。默认单人协调，用户明确选择且当前政策允许时才采用所装模板的多角色模式，岗位范围由该模板的正式贡献确定。已派发或结果未明的节点保留原绑定。宿主仍须核当前权限、计划修订、适用的原批准与原收据；计划检查不启动任务或创建业务待办。接入见下文[已装模板](#installed-collaboration)、[独立配置](#collaboration-configuration)及[目标与两账核验](#core-目标结果核验)。

通过 `@rental-os/ai-native-server/delegation` 的 `createPrismaDelegationMandateStore` 接入原租户事务，配合 `createDelegationMandateService` 保存长期委托和控制回执。宿主须提供当前管理权、原收据权、委托主体与预算核验。只读收据不触发派发。

新建委托时，`selectPolicyIn` 在原事务中提供企业政策修订、摘要和生效条件。只读巡检从 `ReadMandatePolicy` 选取，存量计划保留原北京时间规则。使用 `delegationCalendar`、`delegationCatchUpDeadline` 和 `delegationEscalationDeadlines` 核原计划、补查和升级期限。缺升级来源不自动接手。原账必须按 `delegationBudgetPeriod` 提供原时区的准确周期，并确认跨期无未决占用（`pendingUnknown: false`）；切换时区不刷新额度。历史回执只按原操作键核对。

`readDelegationActivePeriodsOn` 供宿主在本人原收据授权事务内核对历史。按最近 32 个生效修订的原回执还原委托有效区间，排除被拒绝的控制命令。缺版、主体不符或定义摘要不同会中断核对。历史区间只用于检查既有触发和回执。

`task-measured-effects` 的 `createPublicAiTaskMeasuredRunnerPorts` 从原委托计划逐节点选择提交依据。Worker 必须提供当前自动化主体、`commits.assertPrincipalRelationship`、`capabilities.delegation` 的委托核权与 `decideIn`、原操作和独立收据来源。`original_proposal_required` 仍走原成员的 C05 批准。只有原 Core 版本明示 `delegatedLowRisk: true`，原节点为 `delegated_low_risk`，且当次政策允许时，`readInputIn` 才能且必须省略 `approvalProof`。旧巡检保持只读。

`createDelegatedRunHost` 的 `readOriginalWakeup` 只核对原运行。本人查受托提交时，在当前获权的 `task_control` 事务调用 `effects.readDelegatedReceiptIn(native, { taskId, runId, stepId }, signal)`。`commits.ports` 的 `readReferenceIn` 取原操作键，`commits.delegatedReceipts` 提供 `resolveOriginalIn` 和 `mandates.authorizeMandateReceiptReadIn`，分别核原任务及正文读权、原事件和委托归属。委托到期后不续用后台身份；仅 `committed` 返回当前获权的 Core 投影。`unknown` 和 `unavailable` 都不能重做；失权拒绝。查回业务结果不代表计量或费用已结清。

`authorizeMandateDispatchIn` 和 `dispatchWakeupRunIn` 通过 `wakeupLimit` 传递单次上限与周期剩余额度的较小值。调用、输入和输出 token、同币种最小货币单位分别核对。仅已确认为无模型路径的只读巡检可用零 token 额度。宿主按本轮限额执行，模型调用仍须经原 Gateway 预占和结算。

公共 `0.2.1` 服务包提供模型配置、SaaS 设置、Task／Run／Step、会话与原结果、唯一 Gateway 及预算账、通用审批、知识和正文保留。业务 Core 的场景、工具、授权、业务执行和结果字段由其所属宿主提供。

### 公共客户账号 Agent

`@rental-os/ai-native-server/public-tenant-task-authority` 显式导出 `createPublicClientTaskAuthority`。客户官网使用[公共 client 认证及主体锁](../platform-server/src/modules/client-auth/README.md)，在原 Guard／ALS 请求内绑定原 bearer；后台继续使用 `createPublicTenantTaskAuthority`。客户账号是 `user/userId + client + tenant`，原行业 `customer/customerId` 不迁移、不复用 ID，客户不能采用 workspace 或平台管理身份。原 Task／提案／批准／Gateway 的归属指纹保留 audience 和 actor kind，因此同一个 User 的后台任务和客户任务仍隔离。

客户工厂必须提供 `clientPermissions(database, { tenantId, userId }, transaction?)`：所属 Core 从传入数据库读取当前客户成员、权益及已发布场景，只返回明确的客户能力名；不能从后台角色、请求体或模型生成权限。投影固定为 `dataScope: own`、空地点范围，不接受通配权限。`assertTaskAction`、`assertReference` 继续核原对象、字段、工具发布、批准、数据准入和原键；写入时所有参加者使用传入的同一 Native，权限变化使当前绑定失效，不能替旧任务换身份继续。后台管理配置及公共文本诊断仍只接受 operator。

客户新装沿同次[数据 SDK](../ai-native-data/README.md)、数据能力发行与部署锁，并在装配时调用 `assertPublicAiClientAccountData(contribution)`，再通过原迁移账和物理观察提供 `assertDataAvailable`。零 Core 数据观察可显式设置 `clientAccounts: true`。持有旧 SDK `0.2.17`／能力发行 `0.2.16`／数据 `0.2.1` 的安装继续按原包、原锁与兼容入口核对，不把旧版本号用于当前新装。缺客户账号数据时不能启用客户任务；不能修改 initial SQL 或用虚假的 availability 回调绕过。

同一 bound 可接原 `task-persistence`、`task-runner-resources`、`task-measured-effects`、批准仓储及 `createPublicTenantTaskGateway`；Gateway 仍按原 Task、保存输入、当前场景、预算、数据和能力证据准入，在最后派发的同一 Native 读取真实 audience。原操作查询保持 Task 归属，不用新调用替代 unknown。这个工厂不自动注册客户 HTTP、工具或产品页面；具体 Core 还须提供上述真实参加者和客户操作界面，并核真实宿主完整流程。现有管理工作中心不能改成货主助手或作为其验收替代。

使用 `public-package.cjs` 的 `publicAiClientPaths(ts, client, expectedSchema, readFile)` 核宿主已选择的公共 AI Prisma Client，并将返回值传给编译 `tsconfig.public.json` 的 `compilerOptions.paths`。`expectedSchema` 来自同一宿主底座及固定公共 AI 数据贡献。该检查只读已生成声明，不生成 Client。

用 `assemblePublicAiPackage('server', sources, emitted, ts)` 从同一固定源码、包相对材料和本次 `dist-public` 相对输出组装安装文件，可交现有确定性归档入口。服务端构建仅使用公共依赖。[package.json](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/package.json) 和 [package.public.json](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/package.public.json) 使用同一公共身份和显式出口；[tsconfig.json](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/tsconfig.json) 与 [tsconfig.public.json](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/tsconfig.public.json) 编译相同入口，输出目录分别是 `dist` 和 `dist-public`。旧兼容 `0.1.0` 由独立 Rental 仓库的固定快照提供，既有安装继续使用原包、原锁和原收据。

- `public-platform-model-settings` 以原 Auth、Guard、主体锁和同一数据库观察安装数据。可读旧操作收据，保存不取得模型调用或业务授权。
- `public-tenant-model-settings` 提供原租户设置读写、旧配置审阅、原键收据、模型目录和协议识别。将 `PublicTenantModelSettingsModule.register` 接到同一公共服务模块及 Client，工厂返回 `{ db, assertDataAvailable }`。用 `withPublicTenantModelSettingsHttpAccess(existingHttpAccess)` 注册原租户权限；在公共 SaaS 模型及财务文档后调用 `createPublicTenantModelSettingsOpenApi(document)`。租户管理员须同时具有已有 `system:params:manage` 和完整租户数据范围，保存须带 `operationKey`。目录读取只提供元数据，模型能力与额度继续按原准入检查。
- `public-platform-finance` 在同一宿主上显式登记原八条 SaaS 财务路由。向 `PublicPlatformFinanceModule.register` 提供同一个 `PlatformServerModule` 和数据库模块，工厂返回 `{ db, profileId, assertDataAvailable }`。`profileId` 由服务器固定选择，`assertDataAvailable` 使用同一个所选数据能力的原账与结构观察。用 `withPublicPlatformFinanceHttpAccess(existingHttpAccess)` 登记原 Guard 政策，并用 `createPlatformFinanceOpenApi(existingDocument)` 合并同版文档。
- `model-configuration` 供宿主接原租户和平台配置服务，写入依赖真实的当前事务参加者。
- `task-persistence` 复用原 Task/Run 仓储和结果读取。宿主注入当前动作权限、原输入和独立收据权威，使用与原预算账相同的 `createAiTaskTransactionBoundary()`。新建和领取受当次事务约束；原结果继续由宿主按来源和字段权限投影，读取不会启动任务。
- `task-observation` 提供显式的分配／参与／监督读取工厂及原关系存储适配。宿主必须登记真实关系生产者、当前成员与字段政策；只可分享封闭的元数据／时间线，结果正文、财务、审批和执行继续沿各自原权限。四份直接实现随公共源码清单投影；缺表、缺政策或关系失效明确不可用，不会用管理员身份或历史批准记录推断读权。关系管理参加原事务和审计，不自动登记 HTTP、创建任务或授默认权限。
- `task-transitions` 的 `completeOriginalInputDeliveryIn` 将单一原输入草稿交付接到原 Task／Run CAS、冻结目标、累计计量和原事件。Core 必须在同一原业务 Native 进入真实 Task 参加者，提供当前业务权限、准确原操作及完整人类回答证据；缺参加者或已有执行／未知占用拒绝。`readOriginalInputDeliveryCompletion` 只观察原完成事件，须先经 Core 原收据权威读取准确结果；不补事件、不重派业务，不表示金融结清。该入口不包含行业规则，多条件／正式提交／外部终态须各自原路径。
- `task-observation` 的 `TaskPlanObservationReader` 只读原保存计划与登记步骤，复用当前元数据、事件和原结果权限。`createPublicTaskObservation` 的计划读取须显式提供同一个数据库的 `planDb`；缺件保持不可用，不建计划或额度。运行／步骤超过封闭合同窗口时不交付局部计划，原目标由所属Core按原输入授权提供。计划不是执行许可或目标完成证明；新增读口的HTTP、审计及客户端消费须同版配对。同口导出 `aiTaskAccessFromContext` 的既有返回范围类型 `AiTaskAccessScope`，供 Core 的声明沿正式出口引用；类型本身不授予读取或执行权，也不开放 `dist` 内部路径。
- 新计划的 `goalPlan` 使用 `@rental-os/platform-contracts/ai-goal-plan`，只保存原目标定位、冻结边界和版本图，不复制目标正文或建立新账。原计划仓储的 `prepareGoalPlan`／`authorizeGoalPlan` 由所属宿主供给；扩展计划须在发布及新工作前复权，旧计划不回填。准备资源定义继续排除目标元数据，入库 JSON 重新校验原指纹。预期完成条件、结构性后继校验与实际交付核验分开，原结果恢复保持原键和原资源来源。
- 带原交办 `assignment` 的首版在发布和新工作时，宿主的 `authorizeGoalPlan` 须在同一事务返回当前 Core 的 `catalogue` 和可选 `attestedCheckpoints`。公共层复核必经检查、审批依赖、工具、顺序与计划限额。仅凭目标摘要不能派发。旧版无交办绑定的宿主仍沿原合同核准，原收据与结清不要求新工作授权。
- 普通改稿由宿主在原任务事务权威下调用 `plans.publishSuccessor(expected, proposal, parent, publishInputs?)`。`createPublicAiTaskMeasuredRunnerPorts` 或 `createPublicAiTaskRunnerResources` 须传入同一主体的 `actionOn`，并由 `planAuthority.authorizeReplan` 在传入事务核实当前能力目录、检查点、适用的批准与原收据。`expected` 使用 `resolveVersion` 返回的完整父版本，`parent` 使用尚有效的父运行工作租约。宿主选定后继 Run ID，任务修订与计划修订各从对应父值加一，业务修订单独核对。
- 后继领取、计划和动作输入登记、释放共用同一事务，`publishInputs` 只能在其中登记本版输入。返回的 `version` 和 `replayed` 不授予执行权；启动前须另行领取并核权。提交失联只沿原交办 `readCreation`、`plans({ taskId, versionProof: AI_TASK_PLAN_VERSION_PROOF })` 和 `aiTaskOriginalPlanVersion` 核对原后继与摘要，不换键重发。准备与执行沿首轮原账，旧版只核原结果。人工回答与模型切换继续使用各自的原凭据。
- `task-resource-ledger` 以同一严格事务边界维护 Task 的累计步骤数、调用数、活动耗时和输出字节。注入当前 Scope、已保存的计划上限及原计量证据。宿主须分别核新工作和原结清的权限，并在写入时复用传入事务。此出口可供 Runner 装配；Gateway 继续拥有模型金额账。
- `task-runner-resources` 将原计划、准备、预占和计量接到 `createPersistentAiTaskRunner` 的 `plan` 与 `resources`。使用同一严格事务边界和当前请求的 `resourceScopes`，通过 `bindEffectEvidence` 绑定原计量证据。领取恢复与释放租约也使用当次 Task 事务权威。实际工具、步骤转换与唯一 Gateway 仍由宿主显式登记。
- `task-steps` 将原 Step 登记、转换和回执接到同一 Runner。实例要求宿主的原证据、当前动作与收据权限、明确发布的工具及版本。写入复用原事务和原 CAS，重开只观察已登记 Step；提交后撤权保留原操作待核对。
- `task-measured-effects` 在实际调用前保存原开始标记，测量原注册工具的活动时间与正文 UTF-8 字节，并与同一 Runner 资源账结清。恢复只读原 Artifact。模型步骤须接原 Gateway 调用准备与同一账本的 `readDispatch`，该模块不会选供应商或派发模型。
- `runtime/capability-execution-channel` 的快通道只接查询与试算。持久化草稿改由 `createPublicAiTaskMeasuredRunnerPorts` 的 `capabilities.drafts` 接入。原 `draft_prepare` 计划、版本与工具必须匹配。Core 通过 `readInputIn` 和 `readReceiptIn` 在同一事务核原键、基版和收据。原工具使用 `idempotent` 和 `commitWithResult`，按 `invocation.draft` 保存并返回 `DraftReceipt`。缺配时拒绝新保存，未知结果只核原键。
- 正式 Core 宿主可将原 `aiConfiguration.bindTaskRuntime(originalBinding, originalSources)` 返回的准确能力、模板、当前成员及配置读取装配到 `capabilities`，再显式补齐真实就绪、Core 草稿和原证据参加者。原来源在同一 Native 读取原 Task／会话绑定与获权范围；旧任务缺绑定、摘要变化或配置回退不补绑。新保存受当前配置、成员及原 GUI 接管围栏约束，围栏在 Core 保存／计量的同一事务复核，旧派发不能跨暂停或续接保存。恢复只在同一原事务核计划、Artifact、计量及当前读权，不执行工具；缺失或不完整收据保持待核，关闭 AI 后原人工入口仍独立办理。
- `gateway-admission` 提供租户级原调用的 `admission` 和 `dispatch` 参加者。使用同一严格 Task 事务边界和当次 `identities`，新建与领取须先绑定原 Invocation、当前主体、配置及期限；只有原令牌可以记录其终态。实际发送仍需原 Gateway 的路由、单账和末次授权。
- `public-tenant-gateway` 将已发布文本步骤的原输入、当前路由及预算接入 C03 和原单账。向 `createPublicTenantTaskGateway` 提供同一次已绑定的 `public-tenant-task-authority`、同一个 Task 边界、进程共享容量门、当前预算动作／权益判断、正式连接和注册协议适配器。将 `invocations`、`tools` 和 `dispatchEvidence` 交给原 Runner 测量。`recovery` 只按原调用读账，或按原已证明的未发／用量办理释放与结清。
- `model-configuration` 的 `createPublicTenantInvocationConfiguration` 读取原租户模式和加密 BYOK 连接，平台托管连接沿 `PrismaPlatformModelConnection`。两者均需当次执行权。管理设置、正常请求路由、场景输入发布、有效能力证明及正式费率／输入上限由现有授权入口提供。
- `model-adapters` 注册原 Chat Completions、Responses 和 Messages 编解码器及受控 HTTPS，从服务端挂到同一 Gateway。普通文本和流式沿原错误、取消、用量和终态合同。媒体、结构化结果及 Embedding 探测按显式协议选项启用，仍须当前能力证据。业务工具由其 Core 贡献，不从模型文本注册。
- `public-tenant-task-authority` 用原签名请求、原主体锁和已保存的 Task action policy 提供当前动作与同事务复核。宿主必须固定实际权限、已发布场景和对象来源，注入真实 `assertTaskAction`、`assertReference` 和数据观察，并在请求结束关闭请求绑定。此入口不登记 HTTP 或任何默认场景。
- `collaboration-plan` 的首期续租入口保留原模板和稳定键；已装模板入口沿正式 Core 贡献核角色、依赖、完整引用和有限计划。原租户 Task 权威在同一 Native 核 Task 关系并观察会话授权来源。`collaboration-persistence` 在原 Task 创建事务登记协作与单次委托，计划修改与派发登记共用修订锁；失应答按原修订/摘要读取，取消保留原 Task/账，重新认证续接先核原效果及 Gateway 结清。当前同源公共组合使用服务 SDK `0.2.1`、数据 SDK `0.3.3`、数据能力发行及数据版本 `0.3.2`；三者身份分别从同次包、部署锁与数据材料核回，不能用 SDK 版本代替迁移版本。后台原会话复权、原 Core 来源、模板政策和根子预算均须实际装配，迁移与类型通过不表示运行链已接通。

<a id="installed-collaboration"></a>

`collaboration-persistence` 的 `createInstalledAiCollaborationPersistence` 和 `public-tenant-task-authority` 的 `createInstalledAiCollaborationWorker` 绑定同一 `bindAiCollaborationTemplate` 结果，使用同一套 `sources`。每个岗位按 Core、角色、版本与摘要登记 `participants`，在当前事务读回服务端冻结的 `aiCollaborationSourceManifest`，逐项复核原对象、字段、用途及依赖成果。计划节点只存清单的 `inputRevision` 和摘要 `inputHash`。等上游时用 `pendingAiCollaborationInput(plan, node)`，待成果就绪后按新计划修订冻结接收输入；等待标记不能领取。已派发节点保留原输入和计划版本。未选择的可选依赖列入 `missing`，必要依赖缺失则停止。

安装目录来自同版 `@rental-os/core-contracts/server` 的 `registerCoreServers` 与 `listCoreAiCollaborationTemplates`，角色、技能和模板必须由所选 Core 的正式 AI 贡献提供，不能从工具名、MCP 或页面推断。用 `/collaboration-persistence` 的 `bindPublicAiCollaborationTaskCreation` 将根命令及 `initialPlan` 接回原 Task 创建权威，在原创建事务登记协作根及初始计划；岗位 Task 继续沿原创建与派发登记接口办理。原号恢复只读取原创建及派发，不再登记或补唤醒。零 Core 公开组合不预装业务模板、Core 对象权限或业务 Worker，独立 Core 仍须提供真实来源、当前对象读权和后台原账户。

每次后台唤醒在原账户认证完成后、`claimDispatch` 前同步调用 `bindSources({ principalOn })`，返回同一个新建 Core scope 的 `{ sources, assertNodeInput, assertTaskAction, assertReference }`。传入视图只含被冻结的原 `principalOn`；来源和三个 guard 必须一起绑定本次账户，不能只换 `sources`、缓存前台 bound 或共享可变的当前账户。工厂失败会关闭本次账户，不回退到静态 guard。旧静态四端口配置保持兼容，但不允许把请求身份跨唤醒复用。实际办理仍走原 Runner、计量、适用的批准与原收据，Worker 工厂不是新调度器或执行许可。

跨 Core 用 `memberReads` 逐笔核原显式映射，两端分别执行 `assertTransferOn`。宿主的 `assertNodeInput` 仍须校验领域输入。前台用 `collaboration.sources.readHandoffOn(tx, scopeId, taskId)`，后台在本次领取事务用 `work.sources.readHandoffOn(tx)`；只取得直接依赖的获权输出。用同一绑定的 `modelSources` 接网关 `sourceAuthority`，`resultSources` 接任务与交付读取。原步骤输入保存同一 `sourceManifest`。交付时沿来源链复核原输入、成果、计量和模型调用；缺少复验口不能交付正文。

客户历史读取单独用 `createInstalledAiCollaborationSources`，绑定 `createPublicClientTaskAuthority` 的本人任务及同一客户模板。由原 Core 的 `client.representationOn` 逐项核本人或获权代表、企业和关系版本，跨 Core 还须 `client.mappedPairOn`。缺关系、切换企业或撤销即停止交付。客户原快照只供来源复验，不授予成员配置、后台派发、计量或新调用资格。
- `collaboration-resource-budget`／`collaboration-model-budget` 在原资源／Gateway账事务内核根总限额和专业合计限额，后者小于总额以保留负责人份额。工厂绑定同一数据库与严格事务，从原不可变输入读有限政策；凭证分别传 Runner 资源工厂与 tenant Gateway 的 `collaborationBudget`。未装配的续租场景拒绝准入；unknown保原占用，原结清不因耗尽停止。不新增模型费用流水，真实并发与调度接线另行验证。
- `public-ai-work-center` 将 `PublicAiWorkCenterModule.register` 接到选装宿主原 `PlatformServerModule` 和 Client。用 `withPublicAiWorkCenterHttpAccess` 和 `createPublicAiWorkCenterOpenApi` 登记同源权限与接口。公共租户须有完整数据范围、`system:params:manage`、在期 `ai.native.use` 订阅权益和已保存的 BYOK 配置。租户显式允许文本检测并发布有期限的计划政策，再通过会话创建、受理、Task 创建和显式启动执行原文本挑战。公共结果只返回原诊断结论。保存、启动或派发失应答时按原定位读取，`reconcile` 只采用原 Run 和效果证据。
- `runtime/budget/public-budget-ledger` 供正式 Gateway 接入原预算账本。新预占和派发需要同一个 Task 事务边界；平台预算、费率和额度 HTTP 本身只管理原政策及人工操作收据。
- `runtime/original-result-reads` 和 `runtime/original-task-recovery-read` 只观察真实原结果；租约、审批、原账和发布字段仍由原权威核对。缺当前授权或原证据时不可用。

工作中心与受控 MCP 的公共读取使用 `@rental-os/platform-contracts/ai-work-center` 的 `AI_PUBLIC_WORK_CENTER_ORIGINAL_READS` 和 `AI_PUBLIC_WORK_CENTER_SCHEMAS`。其中 Task 摘要、Task 结果、会话摘要、会话原结果均只接受定位字段。已安装的公共诊断仅办理 BYOK 文本检测。平台托管执行需接入经审阅费率与原调用的可信输入上限，其他业务场景继续由 Core 提供。

默认首页使用 `POST /ai-native/task-center/textPreparation`，沿原工作中心主体观察当前权益、发布政策、配置和文本许可，只返回能否准备及 `execution: not_granted`。原记录单独读取。此入口不建任务、不连提供方，正式受理和派发仍核原授权。

公共文本会话由服务端在创建时固定能力版本，新轮次在准备、事务重核与CAS时检查；客户端不能提供或改绑版本。历史NULL不回填并停止新轮次，已有请求和结果仍按原ACL／原键读取。unknown不得换键重做。

当前生产者要求[公共数据0.2.2及配套Client](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-data/README.md)。新页面能读旧服务响应，旧页面的严格schema不保证认识新增字段，因此服务端和工作中心页面须配对更新。此修改仅覆盖公共文本诊断，Core模板版本／摘要绑定和企业配置的执行消费仍不由这个诊断入口提供。源码和数据候选不代表已发行、迁移或完成宿主验收。

`start` 和 `reconcile` 的 `AiPublicTaskExecution` 返回原 Task 快照。Runner 要求人工接管时，快照附带 `runner.nextAction = manual_handoff` 和原运行计量观察。`pending_original_time` 表示该 Run 仍有待核的活动时间占用。已核结果通过原 `resultId` 读取，Task 状态继续按原快照展示。调用方应保留原定位并交人工核对；合同不会为此授予重新启动或重派权限。

## 开发观察：原模型能力与结算

宿主将 `PUBLIC_AI_DIAGNOSTIC_OPERATIONS` 作为有限静态贡献登记，向工作中心注入 `@rental-os/platform-server/diagnostics` 的同一 `recorder`。`POST /ai-native/task-center/diagnostics` 在原当前主体和Task/Run范围内调用 `readAuthorizedObjectDiagnostics`，交付前再核原对象；不接受脱敏关联ID作为授权，不返回全局维护状态。采样默认关闭，显式开启后才有有限进程样本；缺样本、重启或超时不证明任务未执行。原Task/收据始终是结果权威。

公共租户设置增加同源只读 `POST /api/ai-native/model-settings/capabilities`，输入仅为已保存配置的 `expectedRevision`。它沿原签名会话、完整租户管理权限、同库数据可用性和主体参加者，使用原 `ProviderCapabilityReader` 与 `PrismaTextCapabilityEvidenceReader` 复核实际证据；不创建scope、不解密凭据、不探测草稿或调用模型。原修订变化返回 `AI_REVISION_CONFLICT`，须先重读当前设置；缺行、查询异常和修订冲突离开事务前仍复权，撤权不会退回根读取。返回能力允许范围、真实/受控记录、适用修订和当前核验状态；缺证据保持未验证。工作空间旧宿主不因同名路由取得此能力。

公共工作中心的 `result` 与 `conversationResult` 共用原 `terminalEvidence` 校验链及可选 `usage` 合同。可见Task本身不释放金融字段：当前场景的 `budgetGrant('read')` 在投影前后核原调用关联、配置、Task/Run/Step、owner和读取政策，原结果随后再读、交付前再复权。只投影已核原结算的tokens/calls或精确金额与币种；reservation从不投影成已扣费用。没有完整原结算时不填零；受控响应明确标识，供应商发票不推算。此扩展不更改原Gateway、累计Task账或unknown恢复。

## Core 宿主的 Task 状态提交

正式 strict Runner 工厂把 scope、计划、原资源定位和前后复权的连续只读组放在同一原 Native 内；工具目录、Gateway、业务回调及所有 marker／Artifact／ledger 写入保持独立边界。每份原计量收据仍单独读取、结清与核交付权。已有显式 `actions.readMetadataInTransaction(taskId, tx)` 权威的宿主，可向 `task-measured-effects` 返回的 `tasks.readMetadata(taskId, tx)` 传入自己的5秒只读事务；仓储会进入同一 strict 参加者并在查询前后核 `read_metadata`。省略 tx 的旧消费者保持根读取，已进入 Native 后失败不回退。观察耗时仍计入原15秒区间及累计资源，不缓存授权、扩大额度或重发 unknown。

同一正式工厂在原 ledger 初始化、预占和逐份结清提交后，将预算回读与交付复权放入独立只读 Native。Run 释放仍走原权限、CAS 与交付复核；释放后的计量结清仅合并 accounting 持有者观察和 `access→policy` 前置，随后才进入原写事务采样及结清。原锁序、开始时间、工具区间扣除、5秒事务及15秒区间保持；旧装配未明确选择时仍走原路径。

从正式出口导入安全提交工厂，并复用同一请求的绑定和 Task／Step／Gateway 事务边界。

```ts
import { createPublicAiTaskTransitions, createPublicAiTaskRunnerOutcomePort }
  from '@rental-os/ai-native-server/task-transitions';

// authority 来自当前原 Guard／ALS 下 taskAuthority.bind(request, signal)。
// tasks 是相同权威、数据库和严格 transactions 的 task-persistence 实例。
const transitions = createPublicAiTaskTransitions({ db, transactions, authority });
const taskOutcome = createPublicAiTaskRunnerOutcomePort(transitions, tasks);
// 将 taskOutcome 交给 createPersistentAiTaskRunner 的原装配。
// 请求结束后沿原 finally 关闭 authority。
```

宿主仍须提供真实的 `assertTaskAction`、`assertReference`、主体锁和数据观察。工厂先核原动作，在 Serializable 事务中进入原 Native 参加者，再按原 Step 事实、Task revision、Run lease/fencing 和事件游标提交。启动使用 `transition_task`；原结果聚合与 external 恢复使用 `read_step_terminal`，事务内通过同一绑定的 `actionOn` 读取，提交后再次核结果交付权。

宿主可显式选择 `createPublicAiTaskRunnerOutcomePort(transitions, tasks, { observeMetadata: true })`，把终态提交前的原 metadata 与 `read_step_terminal` 观察放入一个5秒 Native。此选项只接受正式转换工厂持有的参加者，metadata 由同一请求权威下的原仓储读取，保留前后 `read_metadata` 及空行／异常后的复权。观察结束后才进入原写事务；提交和交付仍各自核当前权限，waiting_external 的 resume 与终态仍是两份原 CAS 收据。省略选项保持原路径。

`createPublicAiTaskTransitions` 可选 `diagnostic` 仅在每个 Native 结束后给出固定阶段、耗时、有限错误码和写入尝试／回调完成标记，不传对象定位、正文或授权内容。它用于区分观察、原提交和交付失败；外层 Runner 的5秒等待与原编排剩余仍同时生效，诊断结果不证明回滚或允许重发。

`transition(command)` 接受原 taskId、expectedRevision、目标状态、reason 和完整 lease。它仅处理 queued／running／waiting_external 的原 Runner 转换，目标为 running／succeeded／partially_succeeded／failed／waiting_external。人工输入、批准确认和取消仍走各自原专用仓储。公共工作中心使用同一工厂。

提交应答丢失或提交后撤权返回 `AI_RESULT_UNKNOWN`、`retryable=false`、`nextAction=reconcile`。保留原 Task／Run／Step 定位，通过原 `task-persistence` 和 `task-observation` 读取事实；不得换键重派或以错误证明回滚。该出口不写业务结果或模型金额账。

## Core 目标结果核验

`task-persistence` 与 `verification.resultSources` 共用 `AiTaskResultSourceAuthority`。装配后按当前场景逐份核原始依赖，批量返回前再核整批。续租协作和冻结输入带 `sourceManifest` 的文本模型结果缺参加者时不可交付正文，模型登记及外发另需 `sourceAuthority`。依赖由原步骤、父成果、Core 事实版本和文件 ACL 确定，不能从回答里的引用反推。

选用平台 Core 宿主时，`createPublicAiTaskMeasuredRunnerPorts` 的 `capabilities` 可直接传 `TaskCoreCapabilities`：`configuration` 取自同一应用的 `aiConfiguration`，`binding`、`source` 取自原任务，另传就绪读口、适用的草稿与动作参加者。工厂调用 `bindTaskRuntime`，不经 HTTP 配置投影。跨 Core 时，`actions.assertActionEvidence` 返回原 `{ evidenceRef, mapping }`，`actions.collaboration` 传同版协作服务，宿主将二者绑定成通道所需的原证据。缺必要接点时仅停相关新写，独立原读权保留。也可沿用已绑定的 `capabilities`；不选 Core 时省略。

跨 Core 草稿和正式提交须为能力版本登记 `collaboration.mapping` 检查点。`assertActionEvidence(context, tx)` 在原事务核原批准、载荷与检查点后，持原租户锁返回 `runtime/cross-core-candidate-link` 的 `CrossCoreActionEvidence<Tx>`。公共通道按 `evidenceRef` 和已选 `mapping` 锁定唯一生效版本，业务回调必须在原双方 `objects.withPair` 授权内完成。只有候选、缺任一端或关系变化均拒绝新写；失联只核原键。

通用协作模板的草稿和正式提交共用 `task-measured-effects` 的原计量入口。宿主用 `createAiCollaborationActionAuthority({ authority, readIntentOn, work })` 创建 `collaborationActions`，交给 `createPublicAiTaskMeasuredRunnerPorts`。`authority` 来自原租户成员请求。`work` 只供新办理：同版 `binding`、原协作持久层 `collaboration`、它返回的原 `claim` 对象及审批所用 `catalogue`。同一领取也须绑定原 Task 事务。

- 原 Core 用 `{ tenantId, coreId, intentId }` 唯一定位已确认的业务意图。`readIntentOn` 按请求岗位、用途和当前权限返回 `AiCollaborationIntent`，办理时在同一事务锁定意图并核对象和字段。不得因改稿、重提、改派或换模板重分已办理或待核的意图及业务键。
- 在原事务调用 `resolveOn(tx, 请求岗位的任务号, 定位)`。只有责任岗位在原动作尚未登记时取得 `prepare`；将 `collaborationAction` 和原 `sourceManifest` 一并冻结到步骤输入，提案使用其原记录、完整输入指纹、意图修订和 `core:<coreId>:<resource>` 目标。其他岗位和已有步骤只返回 `read_original`。准备结果不授予执行权。
- 正式提交须持有该步骤的原批准领取，随同业务办理走原 C05 `authorizeOn`、`prepare` 和 `commit`。不要求批准的草稿用普通新办领取。重放领取、同意图或同业务键出现第二份动作输入、授权或依据失效均停止新办理。
- 查询正式结果可省略 `work`。先用 `receiptReferenceOn` 定位责任 Task，在其原读取事务内调用计量入口返回的 `readCollaborationReceiptOn(tx, 请求岗位的任务号, 定位, signal)`。保留原版本收据端口和当前成员读权，核对请求岗位、原批准消费与 Core 原收据。`ambiguous` 只可按原键核回。

`task-observation` 的 `TaskGoalVerificationReader` 将目标条件、原计划、Step／Artifact 绑定和交付前复权统一在公共层。Core 通过 `TaskGoalEvidenceSource` 登记准确的 Core／能力版本／条件／证据规则／来源及工具版本，提供原业务读取和当前源 ACL。重复、缺件或未登记的来源不能核实，升级须保留历史版本读取规则，不从模型文字或页面状态推断成功。

`createPublicTaskObservation({ ..., planDb, verification: { db, sources } })` 要求数据库引用完全相同；`verification({ taskId }, signal)` 使用原计划和当前权限。需要原目标正文投影的 Core 可直接创建 reader，计划端口仍必须读取同一原库及受权原输入。来源返回值复用正式合同逐条件校验；已核实来源在交付前复读，临时失败仅撤下对应证明，权限拒绝、Task／计划或证据内容变化撤回整份结果。整次读取限制5秒，取消后停止后续读取；没有模型调用、任务转换、重派、批准或金融账结清。

同库宿主可把 `/task-observation` 的 `createPublicTaskDeliveryEvidenceSource({ readAuthorityOn })` 交给 `verification.delivery`。该回调在传入的同一事务逐项核原任务、当前成员及账务读权；缺少协作成员、原版本或账目依据时不能宣称已核清。使用 `/task-delivery-presentation` 的 `createPublicTaskDeliveryView(reader).delivery({ taskId }, signal)` 一次取得正式 `@rental-os/platform-contracts/ai-task-delivery` 的业务与用量核对状态。原目标来源、岗位 Artifact、Task 资源和 Gateway 原账分别取证；单岗成功、两份正文或单步 `completeMeasurement` 均不证明整次结清，`UNKNOWN` 编排占用保留待核。零模型路径也须经原调用与预占的完整读取确认，不能仅凭声明填零。原 `verification` 调用不读账，查询不结清、不唤醒或重发。

工作空间仅支持 `operator` 或 `staff` 成员本人的独立任务。回调须返回该空间当前获权的完整执行上下文。原准入、预算预占和 Gateway 回执必须属于同一租户、同一空间；不能借用租户账或其他空间的账。独立输入计数等额外预占缺少对应原凭证时保留待核。

当前只接分析成果、原输入草稿和原 Core 提交证据；外部终态仍不可核实。该源码接点不自动装配 HTTP，也不表示其他 Core 业务已验收。实现见[公共核验读取器](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/runtime/task-goal-verification.reader.ts)。

## 审批、知识与保留

`knowledge-persistence.createPublicAiKnowledgeSourceReader` 只在当前Native读取同租户原成员选定的workspace知识。宿主必须提供原权威的空间上下文及当前ACL参加者，不能直接修改tenant Task的scope。内部复用原知识仓储、SourceService及正文证据，核已发布/有效期/版本/ACL/定位和hash；当前文档行锁与原快照修订不一致时拒绝。无跨调用正文缓存、不另开事务、不导出发布/删除接口。每次最多6片段、每片沿原2000字符上限，整批64KiB；末尾复核全批，读回仍标`untrusted_data`。文件、知识Auth和物理准入仍由宿主的原参加者提供。

`createPublicAiTaskPersistence({ resultSources })` 的原 `readResult/readRunResults` 对 `crm-customer-renewal@1` 正文强制执行完整来源门禁。参加者必须读取服务器保存的输入依赖、父成果和版本，并按当前Core/知识权复核，不能以模型删减后的引用列表降低权限。缺参加者、错版本或撤权拒绝正文；unknown仅返回原无正文状态。批量结果在最后一项读取后再次核全批来源，当前所有者检查仍保留。此门禁不产生来源清单，持久清单与真实来源消费者须另外接通，不能配置恒真回调启用。

`attachEffect` 的 `recoverOn` / `replayOn` 可在调用方已持有的原 Task Native 中核对消费与 Core 收据，避免 Core 持锁时另开恢复连接。此接点要求同一严格事务参加者，使用 `task_control` 原结果目的；宿主仍须明确核原读取动作，不能授予新执行、续期或重置消费。`replayOn` 同时调用原 Core 的 `assertCommitted` 并末次复权；缺失/冲突/未结清消费保持拒绝。`authorizeOn` 在 Core 获取业务锁之前核原 Task/Run/批准，但不预占消费，后续 `prepare` / `commit` 继续完整重验。原独立 `recover` / `replay` 的15秒只读边界保持。

- [approval-persistence](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/approval-persistence.ts) 和 [runtime/public-approval-persistence](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/runtime/public-approval-persistence.ts) 复用原提案版本、批准、单次消费、CAS 与原收据。宿主提供原对象权限和同事务业务参加者。
- [knowledge-persistence](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/knowledge-persistence.ts) 保留原知识版本、索引、来源 ACL、记忆与撤回规则。源文件及读取权威由宿主显式注入。
- [platform-retention](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/platform-retention.ts) 和 [runtime/platform-retention-http](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/runtime/platform-retention-http.ts) 使用原删除账、正文保护与恢复屏障。观察保持只读，维护在原 Native 事务中末次核权；提交未知按原键读取。
- [task-observation](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/task-observation.ts) 按当前权限读取原 Task 和事件；[runtime/public-rental-adapter-ports](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/src/runtime/public-rental-adapter-ports.ts) 提供 Core 适配需要的窄事务与结果端口，其源码仅依赖公共合同与服务。

## 源码与构建边界

[公共保留清单](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-server/public-source-files.json) 列出本包的公共 TypeScript 源、metadata、构建配置、装包函数和说明。入口清单继续标识原7个后继出口，已在正式 metadata 中完整登记；投影仅接受与之完全一致的声明。通过 `projectPublicAiServerSources(sources, ts)` 取得同一次固定公共投影，再以同次宿主 schema 对应的 Client 编译和装包，不依赖默认混合 Client 或固定模型数量。

直接宿主见 [公共 API 选装入口](https://github.com/JinPen-G/Zelo/blob/main/apps/platform-api/src/ai-main.ts)及[公共数据准入](https://github.com/JinPen-G/Zelo/blob/main/packages/ai-native-data/README.md)。服务端依赖公共 `platform-contracts`、`platform-server`、NestJS Common、Ajv、Ajv Formats、Zod 和宿主的 Prisma 5.22 Client。包本身不提供依赖默认混合 Client 的构建钩子，固定宿主构建沿 [prepare-platform-public-ai](https://github.com/JinPen-G/Zelo/blob/main/scripts/prepare-platform-public-ai.cjs)。

维护者从固定完整提交运行原 `scripts/prepare-platform-public-ai.cjs --repo <源码目录> --repository <稳定来源仓库> --commit <完整SHA> --deps <已有依赖目录> --out <新tgz绝对路径>`，保留同源 SDK、投影锁及待部署材料。使用该公开组合时，从[组合安装入口](../../README.md)和[选装 API 说明](../../apps/platform-api/README.md#选装公共-ai-管理)进入；`public-ai.workspace.json` 固定源码、SDK 摘要、schema 和文件清单，`apps/platform-api/prisma-deployment/core.deployment.lock.json` 固定平台及数据能力发行，`public-ai-data` 保留独立数据包原件。源码网页链接仅作导航，精确版本以归档原文件与这些固定引用核回。`deployment: pending` 表示尚待获权部署，不代表安装、迁移或运行通过；本包不提供业务 Core 的事实、授权或可执行默认模板。

业务兼容源码和测试由[独立 Rental 仓库](https://github.com/JinPen-G/Zelo-rental-core)维护。源码迁移期间保留清单外的旧叶供固定对照，统一移除由集成方在原兼容验证闭合后办理。公开使用只依赖清单内的源码和正式出口。

`collaboration-policy` 校验有限并发、期限、纯读重试、角色配额、上下文/输出、模型总额与专业份额，并把创建时政策保存在协作根。`createPublicAiCollaborationBudgets` 从该原快照绑定两类原账参加者；补充分析与同角色首节点共用角色额度。`collaboration-settings` 的读/保存/停用沿原租户配置主体参加者办理，宿主须检查真实路由和工具登记；未提供这些检查不可启用。默认单 Agent，显式多 Agent仍须当前原权限。管理页面和 HTTP 按宿主选装。

<a id="collaboration-configuration"></a>

公开协作配置从 `@rental-os/ai-native-server/collaboration-configuration` 导入 `createInstalledAiCollaborationConfigurationAuthority`，将结果静态传给原宿主的 `collaborationConfiguration` 选项，管理和成员 HTTP／OpenAPI 复用 `@rental-os/core-contracts/ai/collaboration-configuration` 的同版合同。配置按完整模板引用独立保存，不能借用公共文本诊断或其他模板的政策。`defaultMode` 仍为 `single`；成员明确选择多角色时，原交办命令的 `mode` 才取 `multi`，不是改写配置默认值。

```ts
const collaborationConfiguration = createInstalledAiCollaborationConfigurationAuthority({
  bindings: installedBindings,
  settings: originalSettingsDependencies,
  context: currentTenantConfigurationContext,
  members: {
    withRead: withOriginalMemberRead,
    readCollaborationRoleRestrictions: (tx, reference, nodeId) =>
      hostAiConfiguration.readCollaborationRoleRestrictions(tx, reference, nodeId),
  },
});
```

`installedBindings` 来自服务端 `bindAiCollaborationTemplate` 的完整引用（含摘要）；`originalSettingsDependencies` 沿 `createInstalledAiCollaborationSettings` 原参数，不含 `binding`，复用原身份参加者、配置授权、登记检查和时钟。`context()` 只取当前服务端租户/经办人。公开限制不含路由；保存所需路线来自原 settings 的当前已核文本路线，不生成默认政策。

`withOriginalMemberRead(coreId, work)` 必须沿宿主已有只读 Native 核该 Core 的当前成员与范围，并将同一 `tx` 和原 `principalOn` 权威传给 `work`，返回前复权。原 `readInstalledAiCollaborationForMemberOn` 在该 Native 核本人分配与节点原技能配置修订，适配不重复查询角色或另开事务。成员只看获权模板和节点的白名单，名单、路线和内部政策不外传；`executionGranted: false` 不授执行权，原 Task 和业务权限保持独立。

运行宿主还须把原成员窄读接到 `public-tenant-task-authority` 的 `readCollaborationMemberOn`，并沿同一 Native 的 `readCollaborationRoleRestrictions` 核准确技能配置修订。管理设置权、成员可见性与实际任务／对象执行权分别核对；停用只阻止相关新办理，原 Task、原号、原成果和两账核验继续按当前独立读权处理，不能以成员投影授执行权或用当前政策重建旧快照。

管理 `read` 缺原操作号或原凭据时返回 `unavailable`；`change` 核同号原结果与可编辑字段，异载拒绝。失应答只用 `readOperation({reference, operationId})` 核原号，不能换号补存。停用、升级或路线撤下不妨碍原主体按当前读权核原收据，不以当前版本重建旧政策。未选装 AI 的宿主不必引用此包，旧首期配置入口保持原语义。

协作派发登记、获批待办从等待恢复和 `collaboration-persistence.claimDispatch` 都在原 scope 和协作根锁下核对并发。等待人工时释放空闲槽，未决步骤、可能生效的动作和外部待核占用沿原证据处理。新分析只接受未开始的原首轮。执行获批待办时还须核对当前审批版本、原动作指纹及未执行的待办步骤。续签和恢复都沿用原任务、操作键和余额。启动证据、资源占用或结果待核时，先核原账。`bindPublicAiCollaborationDispatchAuthority` 返回的领取权威只在原绑定内有效。

`reconcileApprovedWait` 仅供原负责人核对进程中断的待办。以原任务、运行、审批修订和摘要定位，核对原分析、未启动的步骤及原账。恢复等待、回收过期租约和推进围栏在同一事务内完成，恢复后仍须单独确认执行。

`runtime/plan-graph-replan` 按原账扣除已用资源和新计划的步数、模型调用次数。传入 `attestedCheckpoints` 时按 `JSON.stringify([coreId, checkpointId])` 定位。只有在目录内唯一的检查点名才可单独使用。重规划时，直接和间接依赖的保留步骤均需已核实的 `originalReceiptRef`。

审批关口须由宿主在对应能力版本登记 `approvalGate`。新动作使用原关口时，宿主须核对原批准仍适用于当前对象、内容和依据，再在 `revalidatedApprovalGates` 中传入 `JSON.stringify([原关口节点 ID, 新动作节点 ID])`。计划检查通过后仍需原审批消费和实时权限。
