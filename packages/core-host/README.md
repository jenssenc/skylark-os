# 平台 Core 宿主服务

`@rental-os/core-host`维护平台自己的Core授权、成员分配和初始化绑定。当前已有管理/绑定服务、PostgreSQL事务适配及独立迁移源码，原Auth/管理入口、实际部署注册及无Core运行宿主按PCH接线。[公共宿主接线](../platform-core-host/README.md)

## 授权和成员分配分别办理

`CoreAccessService.changeTenantGrant(actor, input)`使用正式`ChangeTenantCoreGrantSchema`，只有当前获权SaaS管理员可办理目标租户的Core开通/停用。开通要求已注册且当前部署/数据/能力可用；停用允许在业务不可用时办理，保留成员分配、绑定与数据，不触发业务初始化。

`changeMemberAssignment(actor, input)`使用`ChangeMemberCoreAssignmentSchema`，租户来自当前主体，body不能选择租户。原租户管理员仅管理自己的成员，新增分配要求租户已开通Core且当前部署可用；撤回不要求先恢复停用的Core。Core开通不自动分配全员，成员分配不赋予该Core全部业务权限。

两类写入都使用原operationId/expectedRevision。不存在记录的expectedRevision是0，保存后从1递增；同键同输入复核当前管理权限后读原收据，不回写旧状态。同键不同输入拒绝，原收据与当前状态分开。停用重开不会恢复主动撤回的成员权限，也不延长原租户统一订阅期限。

结果未知时使用 `readTenantGrantOperation(actor, { tenantId, coreId, operationId })` 或 `readMemberAssignmentOperation(actor, { coreId, userId, operationId })`。两者只读本人原结果，仍核当前管理权、租户/Core及成员；缺收据返回unavailable，不能视为可重发。已停用的部署不要求先恢复才能核对原结果。PostgreSQL读取只锁已有锁行，零事实/收据/审计写入；取得旧收据后另读当前状态，避免把旧开通结果当当前授权。

## 当前部署注册

`createCoreDeployedCatalogue({ lock, registrations, observations })`将真实部署锁与直接导入的Core服务端贡献核对。清单、版本、源码和所选Core集合与锁一致后提供 `registrations` 及授权服务使用的 `availability`。原迁移所有者通过 `observations.read()`返回当前实际数据版本、不可变迁移摘要和执行状态。[部署目录](src/deployment.ts)

`requireRegistered`核当前受控服务组合，授权撤回可在业务数据不可用时办理。`requireAvailable`要求平台和目标Core的实际数据/完整迁移账与部署锁匹配、执行状态为ready。一个Core未就绪只影响它自己的新准入，平台公共迁移未就绪则影响所有Core。空Core组合合法。该目录保存组合时的清单快照和绑定原服务实例的方法引用；`registrations` 每次返回隔离清单，调用方修改目录副本或原输入不会替换当前登记的方法。仓储与业务状态仍由原服务实时维护，后续部署变更重新创建核定组合。

Core有HTTP入口时，组合向 `createCoreDeployedCatalogue`额外传 `http: [coreHttpContribution]`。贡献必须属于当前已登记的Core/版本并通过[公共HTTP政策检查](../core-contracts/README.md#登记core的http政策)，失败不能创建可用目录。目录的 `http.resolve`只返回当前受控政策，输出元数据为隔离副本；目录/可用性/政策方法在组合后固定，后续升级重新建立组合。Core可无HTTP贡献，但未登记路径不能据此开放。Controller实际装配、原Guard和业务提交复验仍由宿主完成。

固定部署可先调用 `createCoreDeployedCatalogueFactory({ lock, registrations, http })`，核定一次清单、服务方法与HTTP政策，再由返回的 `bind({ observations })` 或 `bind({ historical })` 为根数据库及每个实际事务分别建立目录。读取来源必须且只能选择一种；新装和旧账桥接不混用。部署变更须重新建立工厂，不能原地替换清单或服务方法。原 `createCoreDeployedCatalogue` 保留同一检查与调用方式。

同一业务事务需要多次核验时，可用 `createCoreTransactionCatalogues(transaction => bind({ observations: observe(transaction) }))` 复用该事务的目录。`observe`由宿主提供，必须绑定传入的同一SQL事务；新事务取得独立读取器。两个工厂只复用固定定义与组合对象，不保存任何准入结果、迁移账、物理状态或当前权限。每次可用性核验仍实际读取，原身份、锁序和提交复验保持；不能把根数据库读取器交给事务目录。[Rental实际组合](../../apps/rental-api/src/assembly.ts) · [工单实际组合](../../apps/example-tickets-api/src/assembly.ts)

## PostgreSQL 17 角色

宿主从 `@rental-os/core-host/postgres-deployment` 使用[角色核验](src/postgres-role.ts)。用原连接调用 `observePostgresRole` 只返回用途或固定原因；显式写入前调用 `requirePostgresRole`，未核定即停止。API 在原生命周期里等待 `verifyPostgresRuntime`，随后才登记权限和启动作业。不要为预检另建池，也不要把检查结果跨连接缓存。

| 用途 | 目标库要求 |
| --- | --- |
| 迁移 | 目标 Schema 的 USAGE、CREATE，并持有其中已有表、视图、序列等目标对象。新表上线后重新核定所需授权。 |
| 运行 | 对业务表和序列按宿主需要授权；对 `_prisma_migrations` 只读。不能拥有目标对象、在任意 Schema 建表、建临时表、截表、建触发器或维护表。独立库也要核对 PUBLIC 默认的 TEMP 权限。 |
| 备份维护 | 目标表 SELECT、MAINTAIN（原一致性锁）和序列 SELECT，无业务写权限、建表权和目标对象所有权。 |

三者均使用独立登录身份，禁止切换身份、库主、超级用户、创建角色或数据库、绕过行策略、复制及可取得这些权限的成员关系。部署方负责准备这些角色；原授权、逐表范围、行策略和业务结果仍分别核定。

## 读取原迁移账与实际结构

已有标准安装追加能力时，从 `@rental-os/core-host/postgres-capability-activation` 使用[原账和物理基线读取器](src/postgres-capability-activation.ts)。平台、每个所选 Core 及其后置扩展各提供自己的真实数据计划和物理检查，在调用者的同一事务核完整原账、顺序和结构；返回准备／观察证据，不连接数据库、不执行 SQL、不改变原授权。结果与[公共存量准备合同](../core-contracts/src/capability-activation.ts)配对，未核定的历史或结构保持不可用。

v3 观察函数接受原事务读取器及可选 `coreId`。省略目标的启动核验、`inspect` 和能力准入继续核全部增量及物理结构。无能力前置的普通 Core 请求保留冻结的完整原账前缀，并只核平台及目标 Core 的物理状态；已登记但失败或未完成的选装增量不牵连该请求。未知、重复、改写原历史的账仍拒绝；声明能力前置的 Core 继续核完整链。宿主须原样传递目标准入参数，不能另开事务或把 v3 换成 v1 观察。

从 `@rental-os/core-host/postgres-deployment`导入 `createPostgresCoreDeploymentObservation({ database, platform, cores, dataCapabilities })`，将返回值直接作为部署目录的 `observations`。每个模块提供自己的正式 `data`合同、与迁移ID逐项对应的原Prisma `migrationNames`，以及读取实际表/列/约束的 `readPhysical`。平台与Core均由原数据所有者提供真实检查；不能用清单版本、文件存在或刚执行过迁移代替检查结果。没有选装平台数据能力时省略 `dataCapabilities`，保持原组合。[只读适配](src/postgres-deployment.ts)

部署准入调用 `observations.read(coreId)`，物理检查限于平台、目标Core及显式登记能力；升级预检调用 `read()`检查全组合。读取器每次读取完整 `_prisma_migrations`，保留原完成收据的checksum和执行顺序，不加载logs正文。旧迁移名称按宿主的显式映射归属，正式名称按 `core.<coreId>.` 或 `platform-capability.<capabilityId>.` 精确区分。跨模块重名或冒用别的模块命名空间时拒绝登记。

本版未声明的所属迁移使该模块观察不可用，包括已完成、失败、结果未知或已标记回退的未来迁移。新增表和纯数据回填可能不改变旧表结构；Prisma回退账标记也不证明DDL或数据已恢复，不能据此允许旧实例继续运行。无法归属的公共时间戳或旧混合库记录使公共平台观察不可用；未选择Core或能力的正式命名空间不影响无依赖的其他Core。兼容回退须先核定完整原账、实际结构及历史读取条件，不能只换回旧程序。

原账必须是当前 Schema 的普通持久表，不能沿搜索路径借用其他 Schema 的同名表，也不接受受行策略过滤或参与继承的账表。回退尝试须与原迁移摘要一致，且不能同时标记成功。合法回退后沿原迁移重试只计成功收据；回退标记不证明实际结构或数据已经恢复。完成记录带失败标记、终态早于开始时间或已应用步数为负时，该模块不可用。未结束的收据按原失败标记返回 `failed` 或 `unknown`，不从步数推断执行结果。

同库缺迁移时保留不完整链，由部署目录和升级预检拒绝。重复未回退收据、损坏摘要、物理观察缺失或其读取异常只省略所属模块，其他已就绪且无依赖的 Core 仍可用。平台缺观察、原账读取失败或记录名称无法核定时整体拒绝。

可选平台能力通过部署锁的 `dataCapabilities` 独立固定版本与包摘要，观察项使用 `capabilityId`，执行状态必需。`catalogue.requireDataCapabilityAvailable(id)` 核所选能力、公共数据及其Core数据前置；缺项或unknown拒绝。Core只有在 `manifest.requires` 明确要求该能力时才增加对应数据门禁，普通Core不会因能力的未知执行自动停新。所需能力依赖另一Core数据时，目录读取全组合；这仍不授予跨Core业务读取或AI权限。[能力合同](../core-contracts/src/data-capability.ts) · [AI数据示例](../ai-native-data/README.md)

工单已提供 `readTicketsPhysicalData`，可以在受控宿主组合中直接传入。示例中的平台数据检查和原迁移名称必须来自目标部署已核定的真实来源；这里只建立只读观察，不登记或执行迁移。[工单检查](../example-tickets-core/src/postgres.ts)

```ts
import { createPostgresCoreDeploymentObservation } from "@rental-os/core-host/postgres-deployment";
import { readTicketsPhysicalData } from "@rental-os/example-tickets-core/postgres";

const observations = createPostgresCoreDeploymentObservation({
  database,
  platform: { data: lock.platform.data, migrationNames: platformMigrationNames, readPhysical: readPlatformPhysicalData },
  cores: [{ coreId: tickets.manifest.id, data: tickets.manifest.data,
    migrationNames: ticketsMigrationNames, readPhysical: readTicketsPhysicalData }]
});
const catalogue = createCoreDeployedCatalogue({ lock, registrations: [tickets], observations });
```

公共平台、Rental 和工单宿主分别提供原迁移链与完整物理检查。[原账恢复回归](https://github.com/JinPen-G/Zelo/blob/46db0945dee92ac916f7265e95948943fc8b641d/apps/rental-api/test/multi-core-recovery-cases.cjs)覆盖未知结果、未来所属迁移和可选能力读取失败；在同一完整历史检出运行 `node tests/rental-host-package.test.cjs`，用原双 Core 宿主按原准备收据重建底座和单 Core 更新候选，再读取同一份授权、绑定和业务收据。版本候选及 SQL / 身份存储是明确夹具；内存安装和根模块构造不代表真实数据库迁移、服务启动或程序回退已经完成。

### 显式按数据目标观察

`@rental-os/core-host/postgres-deployment` 的 `createPostgresCoreDeploymentObservationByTarget` 接收原 v1 `lock`、与锁中 Core 完整对应的 `coreTargets`，以及 `databases: ReadonlyMap<CoreDataTarget, Pick<CoreHostSqlTransaction, "$queryRaw">>`。目标类型由 `@rental-os/core-contracts/deployment` 提供；宿主明确选择平台或该 Core 自身目标，不从 URL 自动切换。平台、Core 和能力的 `data` 必须与原锁一致，Core／能力迁移名沿原正式格式生成。

```ts
const observations = createPostgresCoreDeploymentObservationByTarget({
  lock, coreTargets, databases,
  platform: platformDataPlan,
  cores: coreDataPlans,
  dataCapabilities: capabilityDataPlans,
});
const current = await observations.read();
```

登记时按部署锁核对平台版本、Core 组合和能力前置。平台使用标准 Prisma 目录时，原账名必须与锁内迁移目录名一致；其他历史材料沿用宿主显式映射。

每次调用分别从所需目标读取完整 `_prisma_migrations`；同目标在该次调用内复用一次原账读取，不缓存跨调用的状态。每个 `readPhysical` 只收到自己的目标读取器，独立 Core 的物理检查只核它自己的表／列／约束，平台与公共能力始终使用平台来源。独立 Core 缺源、账读取失败、陌生或跨目标迁移、摘要失配或缺物理观察时省略该 Core，健康且无依赖的其他 Core 保留；平台缺源、坏账或缺物理观察则拒绝整个观察。未结束的原收据保持 `failed/unknown`，缺链或回退标记不会拼成 `ready`。

原单读取器 `createPostgresCoreDeploymentObservation` 的 L1 行为保持。后置及存量安装锁仍由宿主原专用入口核定，不能扁平化传给这个 v1 入口。分目标观察不授予业务权，不建立跨库事务，也不表示 Rental 或任何 Core 已完成 L2/L3 的平台事实桥接、Outbox、移除和恢复核验。[分目标准备](../core-contracts/README.md#显式按数据目标准备迁移)

## 同库数据目标

使用 `@rental-os/core-host/postgres-deployment` 的 [createSharedPostgresDeploymentFactory](src/postgres-deployment.ts)，把受控部署锁、实际原池配置、平台与所有 Core 的原观察计划和 [CoreSharedDataTargetSchema](../core-contracts/src/deployment.ts) 配置一起交给宿主。仅支持 v1 同库目标 `platform`。每个 Core 必须有登记范围，每个租户与 Core 的组合必须唯一。禁止从请求选库，禁止缺配时改用其他连接。

部署方按[单 CRM 示例](../../apps/crm-api/README.md#启动与开通)在原事务中调用 `registerSharedPostgresPlacement`。`initialize` 仅允许从路由修订和写入代次均为 1 的未登记状态开始，锁定租户后同事务写入平台配置与审计。`verify` 只核对原结果。该操作不授予租户或成员权限，不办理切换或迁移。

将工厂产生的观察器分别接入根目录和当前事务目录。`requireAvailable(coreId, tenantId)` 核定[当前放置](src/postgres-target.ts)及原迁移账和物理状态；只需核放置的绑定读取可用同一事务的 `requireDataTarget`。原池预算、数据库、Schema、部署、租户、Core、版本、路由修订、写入代次和可用状态必须一致，并持有配置共享锁至事务结束。停用授权仍沿原服务办理。独立库、跨租户作业和旧安装锁需要各自的受控入口。

[PG17 租户行策略](src/postgres-tenant-policy.ts)由宿主按 Core 固定策略编号与表清单，放置只记录 `tenantPolicyId`。部署方可用 `postgresTenantPolicyStatements` 生成待核 DDL；登记和业务入口只核原结构、策略与当前运行角色的实际生效状态。试点同一 Core 的所有放置须一致。普通组合仍拒绝未声明的行策略。

试点在原业务事务调用 `requireDataTarget`，锁定原放置和表，核验策略后将事务号与租户写入事务局部范围。同一事务不得换租户，提交、回滚或取消后重新核定。行策略只约束固定表的租户行，主体、委托、操作与对象权限仍由原服务逐次核定。不得向不受信调用方提供原连接或任意 SQL 执行权。

## 接原身份与事务

[管理服务](src/access.ts)依赖`CoreManagementExecution`和`CoreDeploymentAvailability`。前者由当前宿主提供原管理权限、目标租户/成员核验和事务；后者读取真实部署/注册，不从本地源码目录推断已经安装。没有实现这两个适配不能将页面开放为可办理状态。

PostgreSQL实现从`@rental-os/core-host/postgres`导入`createPostgresCoreManagement(client, authority)`。`authority.authorize`先按原固定顺序锁租户/人员/角色并确认本次SaaS或租户管理权；返回的lease绑定同一原主体/目标租户/成员，`revalidate()`用于提交前检查会话/期限。`authority.audit`调用原平台同事务审计，失败抛出。PostgreSQL适配只接驱动窄接口，不引入Rental/AI模型。

可信管理及绑定lease可供给当前事务的 `deployment` 观察。开通、分配与初始化复用该观察，原结果读取不重新取得新业务准入；未提供此字段的非SQL适配继续使用服务构造时的可用性对象。SQL公共宿主的实际供给由[统一应用](../platform-core-host/src/platform-core-application.ts)维护。

执行顺序是原人员/租户授权锁 → 本tenant/Core锁行 → 检查原操作/当前修订 → 授权或成员事实 → 原收据及审计 → 同一lease期限复核 → 提交。所有SQL参数化并带tenant/Core复合条件。不同Core不共用授权记录，旧原操作返回不覆盖后续停用或撤权。当前实现没有热部署/网络下载/业务初始化或跨库事务。

[公共 PostgreSQL 17 初始迁移](../../apps/platform-api/prisma/migrations/20261219000000_pg_public_foundation/migration.sql)包含平台授权/成员/原操作/锁四表，不引用Rental。当前公共基线由宿主单源维护。它尚未应用到数据库，进入真实宿主时须固定平台数据版本及迁移账；既有组合只做获准的增量迁移，不重放原历史SQL。租户/账号事实继续由原平台维护，本包不复制用户表或建立另一套登录。

## 首次绑定与原结果

`CoreBindingService.bind(actor, input)`读取已登记的Core服务端贡献，租户从原身份确定。输入为Core标识、可选自身容器、原operationId和expectedRevision，以及该Core需要时提供的初始化配置。正式输入schema来自 `@rental-os/core-contracts`，已有绑定的修订通过读取取得，初次使用0。

首次绑定在当前授权/范围锁下由Core唯一初始化schema解析配置，业务写入、平台绑定、原操作和审计同事务。没有初始化数据的轻量Core可以省略初始化器。重复相同操作读取原收据，重复键输入不同会拒绝。重开时复用原绑定，已有Core的配置调整走它自己的业务接口。[应用服务](src/binding.ts)

`readOperation(actor, input)`专门读取原初始化收据，结果为 `recorded` 或 `unavailable`，仍核当前原身份和必要历史读取权限。停用及结果未知时沿这条读取路径核对，缺收据保持准确缺失状态。

PostgreSQL私有入口 `@rental-os/core-host/postgres-bindings` 导出 `createPostgresCoreBindings(client, authority)`，提供执行器和仅供Core仓储适配使用的事务句柄解析。`authority.lockPrincipal`先锁原身份/成员/会话/角色，返回在tenant/Core锁下复核当前授权和范围的方法。回调中的初始化器可由宿主私有适配将句柄解析为本Core的受限仓储，scope和回调寿命都核验，结束后句柄失效。`authority.audit`将原审计加入相同事务，提交前lease再核同一会话/期限。[PostgreSQL绑定适配](src/postgres-bindings.ts)

授权锁、事实、绑定与原操作已汇入[公共 PostgreSQL 17 初始迁移](../../apps/platform-api/prisma/migrations/20261219000000_pg_public_foundation/migration.sql)，由公共宿主单源维护，当前只提供源码。范围键含Core/租户/容器类型与ID，原绑定和收据保存后持续保留。原收据读取只锁已存在的Core锁行并读事实，实际适配验证为零写入。

## 移除代码前读取依赖

`CoreRemovalService(catalogue, platformSource).inspect({ coreId })`只读汇合Core的assessRemoval与平台实际依赖观察，返回当前时间、实现版本和blockers。平台Source读取真实新准入状态、任务、回调/作业及历史读取依赖，并说明是否完整；不从租户停用、超时或无活动进程推断已排空。[检查服务](src/removal.ts)

缺Core检查器、平台准入accepting/unknown或依赖不完整都会blocked；Core返回错误结构/错误Core的原操作则明确不可用。两个检查都完成、准入stopped且无阻碍时返回clear。clear不执行删除、迁移、业务取消或停用，实际部署仍需复核当前状态；在途/unknown只按原操作收尾。未提供平台Source时管理入口不可用，普通Core使用不因此增加空成功依赖。

## 构建和源码路线

```sh
npm run build -w @rental-os/core-host
```

构建先编译本树core-contracts，再编译本包。已有锁文件中的Prisma5是postgres适配的可选peer，只复用驱动SQL接口，无需生成行业模型。当前源码包不等于已发布npm发行。

[正式出口](src/index.ts) → [部署目录](src/deployment.ts) / [授权服务](src/access.ts) / [绑定服务](src/binding.ts) → [原账与结构观察](src/postgres-deployment.ts) / [授权PostgreSQL](src/postgres.ts) / [绑定PostgreSQL](src/postgres-bindings.ts) → [公共宿主迁移](../../apps/platform-api/prisma/migrations)。输入/输出复用[公共生命周期合同](../core-contracts/src/lifecycle.ts)，实际原身份与部署接线由所选宿主提供。

验证输入应使用真实授权生产者、所选部署锁和原迁移名称；离线事务替身仅核参数、调用顺序和拒绝行为。真实数据库锁、HTTP/UI、绑定初始化与缓存通知分别验收，不能以离线授权替身证明生产准入。

## Core 本地持久化 Outbox

`@rental-os/core-host/postgres-outbox` 的 `createPostgresCoreOutbox` 在宿主原 Core 事务中追加受控事件。业务表、`<core>_operations` 原收据与 `<core>_outbox` 同一次本地提交；平台 OperationLog 和公共事件是异步目标。`postgresCoreOutboxMigration(coreId)` 提供固定有界标识符的显式迁移材料，不在请求期间建表，也不使用跨库两阶段提交。[实现](src/postgres-outbox.ts)

来源在原事务中为每个投递项生成并保存一个 [`eventId`](../core-contracts/src/events.ts)，同一 Outbox 表内跨租户唯一。长度 1～128，首位为小写 ASCII 字母或数字，其余还允许 `_.:-`。平台自动化事件另按 `(tenantId, id)` 定位，不能把租户内业务编号直接当成 Outbox 事件号。重复交接、恢复与因果链都取原号。

业务唯一键为 `(tenantId, coreId, operationId, kind, itemKey)`。租户、操作、项目和收据引用沿[执行标识合同](../core-contracts/src/reference.ts)取 1～191 个 UTF-16 码元，区分大小写，拒绝控制字符和孤立代理项。不同租户可有同号操作。单项可取 `default` 或对象主键，扇出按稳定项目逐项核对；组合键必须整体满足上限，不截断、不换键。通用对象和绑定仍可到 200，事件信封的对象编号上限为 191，进入具体 Core 还须满足该业务原合同。payload 禁止凭据、完整文件正文和未授权跨租户数据。

`parsePostgresCoreOutboxDeliveryReceipt(event, value)` 供目标提交前和来源核回时共用。收据只含原事件号、业务五列键、`payloadHash`、`receiptReference` 和 `committedAt`。核定后返回独立值；不匹配不能确认投递，未知结果只查原收据。

`readOriginalItemsIn(reader, items, receiptReference)` 在原事务中一次核对同一租户、Core、操作及收据引用的全部投递项，按原清单顺序返回。由 Core 先核当前读权并从不可变的操作记录还原清单；逐项核对完整键、载荷摘要和因果链。缺项保持待核，多项、串项或改载拒绝。该读口只使用 `$queryRaw`，不补写事件。

领取、dispatch 与失败变更保留原 worker/fencing/租期检查。目标已返回合法不可变 `deliveryReceipt` 时，`delivered` 核原完整键、`payloadHash`、因果链与收据引用，即使租期刚过也单调收敛到 delivered；重复相同收据只读返回，不同收据冲突。目标不可达保持 pending/unknown，不能显示为跨库已完成。[原生 PG 回归](test/postgres-outbox.test.cjs) · [平台宿主桥接](../platform-core-host/README.md#分池平台事实与短时执行租约)

投递前已确认的拒绝保存为 `rejected`。原协作桥在读取平台事实、申请租约或最后复核时确认尚未调用目标，遇临时失联、版本冲突或租约过期，保留原事件为 `pending`，退避后按同一项目重新核权。缺原来源、原操作冲突或签发结果待核时只核原键。调度器收到本项目、同一持有者和代次的 `dispatching` 确认后才调用发送口；派发提交失应答或目标可能已执行时只核原收据。接收合法收据后，若并发领取使本地确认事务被数据库明确回滚，则沿同一收据重试一次本地写回。

`ready` 和 `unresolved` 分别按租户和 Core 返回到期的待投递、待核项目。待核扫描与按键领取均要求 `nextAttemptAt` 已到且没有有效租约；过期的 `dispatching` 只查原收据。列表按项目可领取时间、创建时间和事件标识排序，刚退避的旧项目让位于更早到期的后批。投递次数只随投递领取递增；核对次数取领取代次减去投递次数。两者独立指数退避，基数最多 48 秒，按原事件、代次与状态增加 0～25% 抖动，总计不超过 60 秒。已取得的合法原收据可随时确认，无须等待下次核对。

同一 Core 的所有执行者应在 `createPostgresCoreOutbox` 使用一致的 `tenantConcurrency`（每租户 1～50，默认 5）。投递、派发和核账共用有效租约额度。扫描最多返回本批上限与剩余额度中的较小值，按键领取在原可串行化事务内再核额度。并发额度大于 1、有到期待核项且无人核账时，给核账留一个位置。只有数据库明确回滚并发冲突时才重试一次本地领取。

两种扫描均检查本租户未结项目（含退避中）。达到 `alertThreshold`（1～100000，默认 50）时，事务结束后向 `onBacklog` 报告数量下界 `atLeast` 与原定位键 `original`，不附业务正文。未配置或回调失败时发出 `CORE_OUTBOX_BACKLOG` 警告，可按 Core 与事件号定位。每个队列实例缓存最近 256 个告警租户，持续积压时同一租户一分钟内去重，扫描发现低于阈值即解除。

### 显式历史迁移账

[部署目录](src/deployment.ts)支持互斥的普通 `observations` 与 `historical` 受控来源。后者沿[历史合同](src/historical-deployment.ts)读取完整原账身份、实际追加迁移及每个数据所有者的当前物理证据，分别核所选平台/Core/能力合同；不把历史等价写成新装迁移已执行。只有具体宿主已核定旧来源、全部原账和物理映射时才显式装配，普通宿主不会自动降级。历史观察不属于原v1更新预检输入，旧库宿主必须停用该更新材料来源，直到有对应的旧账升级计划。
