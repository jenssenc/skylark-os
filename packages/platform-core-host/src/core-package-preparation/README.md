# 固定下载与候选准备

[HTTP](http.ts) → [应用](application.ts) → [原包预检](../core-package-preflight/README.md) → [实际材料与候选文件](bundle.ts) → [一次发布和原回读](file-store.ts)。[固定 Release 读取](github-source.ts)提供同一包来源端口，[校验与端口](ports.ts)保存请求、摘要及 pending 投影，[浏览器协议](protocol.ts)提供同源路径和类型出口。

[管理页面](../../../platform-admin/src/features/core-packages/README.md)消费同一预览、准备与回执，固定引用或候选摘要作为原结果核对入口。协议路径常量可独立供浏览器使用，端口继续再导出原常量。

宿主登记固定 Release pin 或供给已下载包来源。GitHub 下载共用合同包的原 pin 前后复验；官方 Rental 新旧仓库地址经核对同一公开 GitHub 仓库 ID 后，引用保留原稳定发行地址。原 Release、Tag、提交、资产 ID、长度、摘要及包内身份继续逐项核定。同一固定发行的引用合并在途读取，缓存保留一个已下载固定包。新发行仍由宿主另行登记。

候选准备复用原 `prepareCoreInstall` 与 `createCoreMigrationDeployment`。宿主提供原基础组合、完整平台迁移和当前实际 Core 包文件，替换前先按当前部署锁核对全部原材料，再用新包替换指定对象。目标包或原迁移材料已修改、缺失及集合冲突均停止候选生成，保留当前组合和用户改动。底座迁移采用实际 `prisma/migrations/<原目录>/migration.sql` 映射，原组合与候选的全部迁移摘要、Core 包和声明顺序均由原部署生成器核查。

旧 API 许可来自宿主可信 `legacyApiRoutes`，按 Core ID 绑定精确方法和路径。固定 GitHub 下载、原预检、候选材料生成、原部署生成器和文件存储共用同一许可，独立文件存储省略许可仍执行原命名空间拒绝。`prepareGitHubCoreRelease` 在原 fetcher 参数之后接受同一精确集合，并传给原 `prepareCoreInstall`。[宿主供给](../core-package-assembly.ts) · [固定发行合同](../../../core-contracts/src/github.ts)

基础组合已选择的数据能力须由材料来源提供同一固定完整包，经 `requirePlatformDataCapabilityFiles` 核查后进入原部署生成器。候选同时保存能力全部代码、schema、迁移和资料文件，原能力发行及全文件摘要参与同一指纹。缺包、仅有 SQL、额外能力或公共/Core 数据前置不符均拒绝准备。原锁省略能力字段时继续生成原未选装组合。

单能力更新使用已登记的 `platform-capability` 包引用。原预检核当前完整发行与数据观察，再将选中能力的完整归档替换到候选材料映射。底座、Core及其他能力继续使用原固定材料，目标能力代码、schema、历史与新增迁移一并写入其固定版本目录。原部署生成器复核全部材料与候选锁，准备只发布同一 SHA 的 pending 文件及回执。

静态包检查失败时，准备结果保留原文件位置和失败原因，页面就地显示同一诊断。缺实际材料或原迁移执行证据时，沿原 unavailable 返回。

| 入口 | 输入和结果 |
| --- | --- |
| `POST /platform/core-packages/preview-preparation` | 读取固定材料，返回原组合、候选及确定性摘要 |
| `POST /platform/core-packages/prepare` | 使用同一请求与原 `expectedSha256` 发布 pending 文件 |
| `POST /platform/core-packages/preparation-receipt` | 使用原摘要核对已发布文件及原准备记录 |

请求采用 `operation` 和同一预检 `package` 对象。准备再提供原预览摘要。当前组合、包、文件或请求变化时拒绝旧摘要，原候选仍可按原摘要读取。unknown 保留同一引用，原结果 unavailable 表示缺少可核定证据。

网络与包材料读取在主体锁外完成，文件发布持有原账号、会话、角色及租户锁，返回前再核当前授权和原部署。候选目录按摘要固定，同摘要并发准备复用先发布的完整目录、原回执及准备时间。只有确认目标目录缺失才开始暂存，目录读取失败返回 `preparation_read_failed`。新 Core 包由原安装准备写入，完整迁移和记录在同一暂存目录验证后一次发布。发布失应答时沿同一摘要回读，重新打开存储仍可取得原准备时间及回执。普通退出由 `finally` 只清理仍存在的本次暂存目录；强制退出可能留下未发布的 `.core-candidate-*` 目录，须先核明创建者、绝对路径、进程及在用状态和实际文件归属，不能按 TTL 或目录年龄推定安全删除，也不能把已发布的原候选目录当作暂存残留。

摘要目录中的 `deployment/core.deployment.lock.json` 保存完整候选组合，Core 迁移原文位于 `deployment/migrations/core.<Core ID>.<迁移 ID>/migration.sql`。选中 Core 的完整包位于 `package/<Core ID>-<版本>-<包 SHA>/`，所选数据能力的完整包位于 `platform-capabilities/<能力 ID>-<版本>-<包 SHA>/`。重新打开 `createCorePackagePreparationFileStore` 后，用原 SHA 调用 `read` 核对这些文件与原准备时间，再由应用的回执入口复验当前管理权限。

回执入口独立使用当前管理主体与候选存储，可在上游来源、材料或当前部署读取不可用时继续核对原 SHA。摘要目录缺失返回 `preparation_unavailable`，只表示尚无可核定的发布结果；即使取消等待发生在发布前，也不能从目录缺失推断原请求未执行或已终止，原请求仍可能在准备或发布。已存在目录的记录或文件损坏返回 `operation_conflict`。当前管理权限撤销时拒绝读取，文件冲突按原候选记录和实际字节处理。

[管理页面](../../../platform-admin/src/features/core-packages/README.md)的 sessionStorage 指针只覆盖同一标签页会话内的重载，不保证关闭标签页后恢复。关闭标签页前须另行保存原候选 SHA；关闭后使用当前有效 SaaS 会话，通过[正式 HTTP](http.ts)的 `POST /api/platform/core-packages/preparation-receipt` 与 `{"sha256":"<原候选SHA>"}` 读取同一结果。指针和摘要只定位原结果，不授予权限。

完整公共装配使用 `createPlatformCorePackageAudit` 在原事务写入 `requested` 提交意图。审计失败在文件派发前拒绝，审计之后再次核当前主体和原部署。文件派发后遇数据库提交、主体复验或原部署读取失败，继续返回原候选 SHA 的 `unknown`，原操作冲突保持原拒绝状态。[同事务审计](../core-package-audit.ts)

宿主存储返回的成功记录须经原记录 schema、请求 SHA 和完整候选指纹核对。准备已调用存储而回包不可核定时返回携带原 SHA 的 unknown，后续读取同一摘要。原回读发现记录摘要或计划指纹不符时拒绝，写入失应答返回另一摘要时按原操作冲突拒绝。

存储调用返回 `unavailable` 时，准备应用保留原错误并转换为携带原 SHA 的 `unknown`，页面继续使用原指针核对回执。客户端取消等待或连接中断不等于撤销发布，已经派发的准备沿原摘要读取，当前授权在读取时重新核验。下载超时及发布前缺少来源、材料或存储由准备请求的发布前准入返回具体失败；该返回与回执查询的目录缺失 unavailable 分别判断。

候选记录及 HTTP 结果中的 `deployment` 一直为 `pending`。部署交接沿以下四步办理；命令在与固定发行相符、已完成正式源码构建和所选 Client 准备的仓库根执行。示例中的 `C:\checkout`、`C:\release`、原准备 SHA 和完整包目录须替换成实际绝对路径；新文件的父目录须存在，输出文件及新迁移目录不得已存在。

1. 用 `POST /platform/core-packages/preparation-receipt` 和 `{"sha256":"<原准备SHA>"}` 回读原候选，重新核当前管理权限、记录和全部文件。失应答或 `unknown` 继续核同一 SHA；准备摘要与平台/Core 包摘要各有用途，不能互换。回执成功只证明原 pending 材料可核定。
2. 保留候选 `deployment/core.deployment.lock.json`、所选完整包及锁中未变对象的原固定材料。Core 更新的目标包取自候选 `package/<Core ID>-<版本>-<包 SHA>/`，未更新 Core 继续用与候选 pin 一致的原完整包；数据能力同样使用候选保存的完整固定包。底座更新在候选 `platform/` 保存文件，打包仍须提供最初预检的完整底座 `.tgz`，其摘要须等于候选锁的 `platform.sha256`。将锁中的 `platform` 对象单独导出给原准备入口，不能把整份部署锁当发行 JSON：

   ```powershell
   $candidateLock = 'C:\release\candidates\<原准备SHA>\deployment\core.deployment.lock.json'
   node -e "const fs=require('node:fs'); const lock=JSON.parse(fs.readFileSync(process.argv[1],'utf8')); fs.writeFileSync(process.argv[2],JSON.stringify(lock.platform,null,2)+'\n',{flag:'wx'});" $candidateLock C:\release\platform.release.json
   ```

3. Rental 先用[原部署准备](https://github.com/JinPen-G/Zelo-rental-core/blob/dfb929a71e9e5802c0077ca8552f38f7b301f604/workspace/apps/rental-api/src/prepare-deployment.ts)生成完整 schema、迁移和锁。通用候选的 `deployment/schema.prisma` 仅含数据源，不能直接当作 Rental 打包材料。下面是关闭 AI 的 Rental 命令。新迁移目录须是实际 `apps/rental-api` 根的直接子目录，使生成器指向同一 `../generated/client`。生成后比较完整锁，失败即停止交包：

   ```powershell
   node apps/rental-api/dist/prepare-deployment.js C:\release\platform.release.json C:\release\rental-core C:\checkout\apps\rental-api\prisma-update
   node -e "const fs=require('node:fs'); const read=p=>JSON.parse(fs.readFileSync(p,'utf8')); require('node:assert/strict').deepEqual(read(process.argv[1]),read(process.argv[2]));" $candidateLock C:\checkout\apps\rental-api\prisma-update\core.deployment.lock.json
   ```

   已选 AI 时，在三个位置参数后再传候选 `dataCapabilities` 中的固定 AI 数据发行 JSON 和完整 AI 包目录；打包对应使用 `--ai enabled --ai-data-package <同一完整AI包绝对目录>`。此步骤不生成 Client、不执行 SQL、不证明实际迁移就绪；所选 Client 仍按[宿主构建步骤](https://github.com/JinPen-G/Zelo-rental-core/blob/dfb929a71e9e5802c0077ca8552f38f7b301f604/workspace/apps/rental-api/README.md)准备并核对同一 schema。
4. 完整材料与候选锁一致后交原打包器。零 Core 公共宿主直接用候选锁，打包器自行核原公共 schema/迁移；单工单宿主在公共命令后加 `--host example-tickets --tickets-package C:\release\example-tickets-core`。Rental 使用上一步的新完整部署目录。下方无双仓来源回执的 Rental 行仅适用于完整历史检出 `46db0945…`；当前固定双仓按独立宿主导读装配同版材料。`apps/rental-api` 保持为组合内目录：

   ```powershell
   node scripts/package-platform-host.cjs --lock $candidateLock --platform-package C:\release\platform-source.tgz --platform-client C:\checkout\apps\platform-api\generated\client\index.d.ts --output C:\release\platform-host.tgz --deps C:\checkout\node_modules
   node scripts/package-rental-host.cjs --ai disabled --deployment C:\checkout\apps\rental-api\prisma-update --platform-package C:\release\platform-source.tgz --rental-package C:\release\rental-core --client C:\checkout\apps\rental-api\generated\client\index.d.ts --platform-client C:\checkout\apps\platform-api\generated\client\index.d.ts --output C:\release\rental-host.tgz --deps C:\checkout\node_modules
   ```

   按实际组合选择其中一个命令，使用本仓库已生成的专属 Client 和固定完整包。[公共打包器](../../../../scripts/package-platform-host.cjs)与[Rental 打包器](../../../../scripts/package-rental-host.cjs)核源码/包、依赖锁、完整部署材料与启动出口；打包不办理镜像构建、迁移、切换或注册，结果继续为 pending。

Rental 与工单的普通双 Core 开发使用[独立 `multi-core` 工作区](https://github.com/JinPen-G/Zelo-rental-core#rental-与工单双-core-示例)，由其宿主说明选择两份固定包和部署锁。复建旧单仓双 Core 运行包时，在[完整历史检出 `46db0945…`](https://github.com/JinPen-G/Zelo/tree/46db0945dee92ac916f7265e95948943fc8b641d)使用该版的依赖锁、宿主和原材料：部署准备沿原 `--additional-core`，打包沿原 `--host example-multi-core --tickets-package`。现行开发来源回执不能替代旧包的发行来源与部署证据。

前进更新仍由[原更新规划](../../../core-contracts/src/update.ts)拒绝程序或数据降版。兼容程序恢复须使用上次已验证的完整运行包及其原部署锁，先确认当前数据可由旧程序读取、原迁移链和物理结构符合该锁，全部所选底座/Core/能力及合同相互兼容，并核历史与在途操作、当前授权/分配/绑定的保留。同一数据版本不自动证明这些条件；部分迁移或 unknown 继续按原收据核对。旧候选、修改锁、倒写数据版本或放宽包校验均不能作为回退依据。本链没有通用程序回退执行器，实际恢复及不兼容拒绝须由目标环境验证。部署者继续办理当前数据核验、原迁移、切换和注册，租户授权及成员分配沿原入口保持。完整独立运行、真实数据库和宿主验收沿原专项门槛核收。

GitHub 传输复用正式 `@rental-os/core-contracts/github-http`。本模块通过 `@rental-os/platform-core-host/core-package-preparation` 导出，公共 API 使用统一装配供给 Guard、OpenAPI 和宿主文件配置。新候选的存储派发前缺少来源、材料或存储适配时返回 unavailable。源码类型、受控运输/文件 fixture 与真实 GitHub、文件系统、HTTP 和部署验证分别记录。[公共宿主](../../../../apps/platform-api/README.md)

## 零 Core 的受管目标与交付材料

[默认宿主](../../../../apps/platform-api/src/core-assembly.ts)从服务端配置读取可选的 `CORE_DEPLOYMENT_TARGET`，经[原装配](../core-package-assembly.ts)提供 `deployment.review({ sha256, approvalReference })`。这一步在服务端核一份**已准备**的候选；不能从请求指定目录、机器或验签来源。仅支持平台版本前进、数据合同及迁移不变、未选 Core 或数据能力的组合。原部署锁、源码归档、实际运行包及数据观察仍须齐全。无目标的旧宿主可继续预检、准备和核原回执。

运维提供单个 JSON 对象，按[目标和材料格式](deployment-materials.ts)固定目标标识、只读绝对目录、受信仓库地址与 ID、工作流路径与 ID、平台版本区间、观察最长时效以及三个独立的 Ed25519 公钥（SPKI DER 的标准 Base64）。私钥留在对应签发方。每个候选占用目录下一个以原准备 SHA 命名的只读子目录，材料由受信发行方和运维提供：

| 文件 | 来源与核对条件 |
| --- | --- |
| `base/platform-host.tgz`、`candidate/platform-host.tgz` | 两版[原打包器](../../../../scripts/package-platform-host.cjs)产物，按固定源码核六包、入口、公共 Client、部署锁、SQL 和文件清单；原包收据还须与在用编译收据逐字节核同 |
| `base/web.tgz`、`candidate/web.tgz` | 分别将同次构建的 Web dist 按[标准归档](../../../core-contracts/src/archive.ts)封装，根目录有 `index.html`。由发行签名绑定每一对 API / Web 和对应的 CI 运行及尝试次数 |
| `review.json` | 发行方签 `base`、`candidate`，维护批准方签 `approval`，目标观察方签 `observation`。批准绑定原候选、经办主体、引用和窗口；观察绑定当前健康、候选核验、兼容恢复的原收据及无未决变更。两者均核同一目标和两版构建指纹 |

四项分别为 `{ payload, signature }`。按[原指纹](../../../platform-contracts/src/request-fingerprint.ts)计算 payload 的小写 SHA-256 十六进制字符串，签其 ASCII 字节，签名用小写十六进制；构建指纹同取各自 payload。大包在事务外核对，主体和来源在原事务复权，并复读原批准、观察和在用收据。批准撤回、失效或换版后停止新派发。

`checked` 仅表示本次材料核对相符，部署仍为 `pending`。不占用派发 ID，不替代软件许可、目标部署权、独立执行进程、实际运行或恢复核验。原派发沿当前读权查原 ID，不重新读取新办材料。

## 私有候选与实际部署接点

私有发行沿[平台来源配置](../../README.md#githubcom-私有固定发行)取得服务端瞬时凭据。新下载与缓存命中分别复核远端固定 pin 和当前配置；缓存仅按当前主体、会话及配置修订共用。预检继续调用来源 `authorize(reference)`，候选发布前在原主体事务内锁原配置并复验。私有候选的 `plan.privateRelease` 绑定同一包身份、原仓库 ID、Tag、提交、资产与摘要，并参与原候选指纹。公开候选省略该字段，原格式与摘要不变。凭据、密文、配置修订和签名下载地址不进入这些记录。

私有候选只交给提供这些正式出口的同版宿主和部署器。旧版严格 schema 会拒绝新增字段，不能删除 `privateRelease`、重算摘要或修改原记录来降级消费；先升级受控工具并保留原候选。

`composePlatformCorePackagePreparation` 和统一装配均提供 `deploymentSourceGuard.withAccess<T>(sha256, dispatch): Promise<T>`。这是仅服务端可用的原部署派发围栏：先回读同一候选全部文件，再以原请求重做当前来源/缓存、预检、材料和计划核对，最后在原管理事务中锁主体与私有配置、核当前部署和原候选，才调用 `dispatch(record, transaction, revalidate)`。宿主批准检查后、持久提交前再次调用 `revalidate()`，过期事务、变化的来源或候选不能继续派发。不暴露接受任意命令的 HTTP 接口，也不返回可缓存的授权票据。

可信宿主在 `composePlatformCorePackageAssembly` 显式注入 `deploymentExecutor`，其正式类型为 `CorePackageDeploymentExecutor`，由 `@rental-os/platform-core-host/core-package-preparation` 导出。`id` 固定目标身份；`authorize(transaction, operation, record)` 必须沿同一身份事务核当前部署权、软件许可及原维护批准；`submit(operation, record)` 办理真正的有界提交；`observe(operation)` 按原 ID 读取该目标的实际结果。缺执行器或持久意图存储时返回 `deployment_executor_unavailable`，平台没有默认部署许可。目标不能来自请求路径、任意命令、包内代码或凭据字段。

受信宿主也可在同一装配中选 `trustedDeployment`，沿[签名适配](trusted-deployment.ts)提供当前部署权威、独立签发方和目标原通道；与 `deploymentExecutor` 互斥，不能给同一操作装两个执行者。该选项不从请求、包路径或环境字符串加载代码，不提供默认批准或目标实现。默认公共 API 尚未供给这些权威和目标通道时，仍保留原不可用结果，不能据此宣称已能部署。

公共 API 的受信静态变体经 `PlatformHostContribution.deployment`、`createPublicCorePackagesModule` 和 `composePublicCorePackages` 消费同一适配，参加者在原包管理模块内解析依赖，只保留一份 `CORE_PACKAGE_ASSEMBLY`。默认未声明时继续不选执行器。[宿主接法](../../../../apps/platform-api/README.md#固定发行与部署锁)

签名适配的 `authority.authorizeIn` 在原事务内核实际部署权、软件许可及原维护批准，返回绑定目标、原操作、两版完整锁、原文件摘要、权威引用及有效期的决定。原 `deploymentSourceGuard` 的同版材料核对结果交给它继续核验；材料检查不是部署许可。`revalidateIn` 在请求签发前和接受签发后仍核同一决定和当前权利。异步复权返回后，调用签发方前按当前时间同步重核原决定的有效窗口，到点即阻止签发；这不关闭仍获权的原号读取。`signer.issue` 只调用独立的签发来源，须自行核原批准、目标和权利，不是任意摘要签名服务。Web 只持运维固定的 Ed25519 公钥，不存签名私钥。签名按原 `requestFingerprint(payload)` 的 ASCII 摘要核验；返回内容、目标、批准或窗口改变即拒绝。原文件摘要与解析后的锁分别绑定，不把重新排版的 JSON 摘要当成原文件摘要。

源码和数据锁不唯一确定编译产物。原材料验签取得的 `baseBuildSha256/candidateBuildSha256` 是两版构建 payload 的原指纹，已经绑定 API/Web 字节和受信 CI；由服务端沿 review、部署决定、签名意图和原收据传递，不从浏览器、`releaseId` 或源码锁补造。新可信授权须两项齐全且与材料逐项相同。目标持久受理的仍是该完整签名意图，实际运行与核验凭证须沿原构建来源核回相应指纹。旧原件仍可解析并按原号读取；缺两版构建或实际构建依据时不能确认终态，不借当前材料重解释或重新派发。

上述构建身份属于服务端原材料。`review` HTTP 回复沿原白名单投影，浏览器 `deployment-protocol` 的严格 schema、原 OpenAPI 和旧客户端字段保持一致；派发仍从原材料权威取完整 review，不接收页面回传的构建身份，也不因公开投影省略而跳过核验。

本次 `authorize` 可返回不可序列化的短时依据。来源与材料末次复验后、`claimDeployment` 写入原派发前，`revalidateAuthorization` 沿该依据保存的同一事务和原决定调用 `authority.revalidateIn`，返回同步断言，由派发器在落盘前立即核依据仍有效及部署决定的独立时间窗口；材料仍有效也不能替代部署权、许可或决定时限。此时失权或到点不写派发、不签发。该复核不消费短时依据，首次回调的 `submit` 仍须复权并只消费一次；结束、拒绝或竞争未取得首次派发时释放。原双向派发绑定仍是唯一持久权威。确已持久派发后的签发失应答、复权失败或目标受理后丢应答保留该绑定，只查原号，不再次签发或受理。旧执行器可省略新复核口，仍可返回 `void` 并使用原三参数授权/二参数提交合同。

`target.accept` 必须由独立受管进程持久受理原号、独立验签、在切换前复权，并沿同一目标互斥及原发布流程处理实际切换；本适配不执行构建、迁移、命令或重启。`target.readOriginal` 只核原派发，返回独立观察信任根签名的原操作、实际锁及核验收据。成功须有健康和约定冒烟依据，确认失败须有原锁未变及无未决切换依据；其余保持 pending/unknown。原应用还将实际锁与原候选或原基线逐项核同。签发配置、部署权或维护批准失效不关闭仍有权的原读取；缺目标独立读口时拒绝相关新部署。目标读取须重新提供有效观察，不以旧观察到期推断失败或可重做。该适配的离线通过不证明独立部署进程、实际主机身份、数据库权利或版本切换已核收。

### 独立目标端的受理与原号观察

[目标模块](deployment-target.ts)的 `createCorePackageDeploymentTarget` 实现上述同一 `target.accept/readOriginal` 合同，独立受管 Supervisor 经正式服务端出口 `@rental-os/platform-core-host/core-package-preparation/deployment-target` 静态装配。该子路径与既有 Web 使用的包管理入口分开，不自动加载独立目标、安装切换执行器或提供目标权限；没有 Web 路由、命令、作业扫描或自动重试。实际目标仍通过原参加者交接，不经私有深层导入绕过公共装配。

目标配置固定 `targetId`、原候选/派发存储的同一绝对根和分离的意图、观察公钥。新受理先核原 `.deployment-<sha256>.json` 与 `.deployment-id-<dispatchId>.json` 双向绑定，再核签名、原候选、两版锁、原文件摘要和时限。`authority.withAccess(operation, purpose, work)` 须由目标原权威持有当前身份/许可/批准及部署状态的围栏；`work(revalidate)` 前后和持久受理前均复权。`accept` 不消费第二份批准，签名不授予部署许可。缺权威或独立观察来源拒绝新受理。

目标在同一根以独占创建、同步落盘的 `.deployment-accepted-<sha256>.json` 保存收到的原签名意图。它是同一派发的不可变受理凭证，没有新任务号或独立状态账，不能替代原双向绑定、作为切换队列或单凭该文件触发执行。同号重放只按当前原读权核同一凭证，不改有效期、不重签、不再受理。异载、换主体/批准/目标、单边绑定或损坏凭证均拒绝；写入中断、进程重启或失应答只沿原号核对，不清文件后重做。

实际首次交接须装入同一目标的 `lifecycle.withExclusive`，由受管方持有覆盖原发布与人工发布的目标围栏。它在原临界区读取真实 `readCurrent()` 基线，`publish(intent, beforeSwitch)` 真正切换前必须等待 `beforeSwitch()` 复核。原派发文件的目标级独占硬链接只防并发交接，不替代受管方生命周期。交接后未知或中断保留原锁；查询和同号重放均不善后、不重发。显式 `finalizeOriginal` 另需 `authority.withRecoveryAccess`，在原目标围栏核新鲜终态、实际锁及无未决，再释放同一原锁。缺恢复权或证据仍保留锁，不能按租期、PID 或文件年龄释放。

`readCurrent().buildSha256` 必须来自受管方实际运行构建的原凭证。新受理及每次 `beforeSwitch` 均核它与原意图的 `baseBuildSha256` 相同；目标原观察还核两版构建与持久受理原件一致。显式善后时，再核实际构建与终态 `verification.buildSha256` 同为原成功候选或失败基线。旧参加者或旧受理缺原构建依据时保持停新、待核和不解锁，不从源码锁、候选或相等的 `releaseId` 补造；获权原号的 pending/unknown 仍可读取。

受管进程可通过同一目标的 `receive(submission)` 接入可信单次通道，原 `accept/readOriginal/finalizeOriginal` 保留。`submission` 由受管进程静态提供 `targetId` 和 `withRequest(work)`，只将原签名 `intent` 与有界本地 `acknowledge` 交入回调；进程须完整等待 `receive`，覆盖原发布、`beforeSwitch` 复权与善后。受理应答在持久目标锁、独立授权、真实基线与制品核验、原受理落盘回读及复权后、`publish` 前发出，严格包含 `{format:"core-deployment-accepted-1",targetId,operation,intentSha256}`，其中摘要取完整签名意图的 `requestFingerprint`。应答只确认同号受理，实际切换结果仍沿独立原观察核回。通道丢应答或先结束仍等待本次原办理；同号重放仅核已受理原件，不重复发布。通道的身份与交付保证由独立受管方提供，不能从 Web 请求构造或将受理应答当作实际部署验收。

`read_original` 沿独立当前读权调用目标原 `observation.readOriginal(operation, acceptedIntent)`，第二参数是已核受理意图的独立深冻结副本，旧单参数提供方保持兼容。目标核验原签名收据的目标、完整操作、两版锁及文件摘要、结果状态、实际锁和凭证，重读受理绑定并在末次复权后再核观察时效。新办签发配置或原意图过期不撤销独立原读；当前读权撤回、观察过期、缺来源或错绑不返回收据。目标模块不把受理文件或脚本退出当作版本切换。

[原观察提供方](deployment-observation.ts)的 `createCorePackageDeploymentObservation` 可供独立受管进程静态装配到上述 `observation`。它复用传入的原受理，不另读或复制受理校验；沿 `authority.withOriginal` 取得同一原发布、运行锁、健康、约定冒烟及原锁未变凭证，核原号、受理指纹、观察组、版本和时效后调用独立的 `signer.signObservation`。成功须实际候选锁且健康/冒烟通过，确认失败须实际原锁、原失败凭证及无未决；缺证保留 unknown，混合观察或失权不交终态。签名设施异步返回后重读原事实并复权。意图与观察信任根分离，本模块不加载私钥、不新增状态账；真实身份、原观察权及事实来源仍由受管方提供。

发布、运行、健康和冒烟凭证中的 `buildSha256` 各自由原实际构建凭证取得，成功时共同核对原 `candidateBuildSha256`；确认失败时运行与未变或原恢复凭证共同核对原 `baseBuildSha256`。彼此相同的 `releaseId` 只用于观察关联，不替代这项核对。签名收据的终态 `verification.buildSha256` 保留实际核到的构建身份；可信消费者再次核对原期望构建。旧收据缺此依据时只保留 unknown，原操作和读权不变。

失败观察中的 `unchanged` 与签名结果的 `unchangedReceipt` 只接受原发布权威对本次原号从未切换、原版未变且无未决变更的证明。实际锁和构建又等于基线，只能说明当前运行身份，不能产生该证明。已确认切换过或无法证实未切换时，提供方须将 `unchanged` 留为 `null`。旧合同的真实未切换凭证仍沿原号读取，不重发或重新批准。

切换后按批准恢复原版时，受管方可在原观察中选择提供 `recovery`；省略或 `null` 保留旧提供方。它与 `unchanged` 互斥，复用 [原签名合同](trusted-deployment.ts) 的 `CorePackageDeploymentRecoveryEvidenceSchema`，只投影原恢复权威已取得的四项原件：`approval` 绑定原发布失败凭证和获准恢复的基线锁/构建；`compatibility` 绑定该基线、原数据观察摘要及数据/迁移账凭证，证明该程序与数据/迁移兼容；`execution` 关联该批准、兼容判定及同一数据/迁移依据、原切换凭证、原失败和实际恢复开始/完成时间及运行版本；`business` 关联该执行、兼容凭证及同一数据依据，证明未结业务已核且无未决变更。凭证引用只能定位实际原件，不能单凭引用、单一布尔或预检产生这些事实；`authority.withOriginal/revalidate` 仍由原目标权威核身份、当前原读权、各原件的真实性及一致性围栏，不新增批准来源。

`approval.approvedAt` 和 `compatibility.decidedAt` 分别取原批准与原兼容判定的实际产生时间；各自 `effectiveAt/expiresAt` 是原事实的生效窗口。二者须已产生并生效、且在 `execution.startedAt` 开始恢复时仍有效，执行原件必须引用这两项原依据。`observedAt/validUntil` 仅核本次重读的有效期，不能代替上述历史先后关系；先恢复后批准、事后才判兼容、缺开始时间或改用另一份数据/迁移依据均不能确认终态。原批准窗口在真实获权执行后已结束，不阻止当前仍获权且有新鲜原观察的历史读取。

每项恢复原件须核同目标、完整原操作、原受理意图指纹、观察组和有效期。原发布须明确失败，实际完整运行锁及构建须为原基线；健康和约定业务冒烟须在该恢复完成后取得并通过，且与恢复后的运行版本/构建核同。全部齐备才签原 `failed` 结果，在 `verification.recovery` 保留该组证据及恢复后健康/冒烟引用；原签名收据守卫也核同其原号、失败凭证、基线、证据关联及有效窗口。缺件、不兼容、未决或检查未通过保持 `unknown`，冲突、过期或失权拒绝交出终态；异步签名后仍重读原件并复权。该读口零恢复写入，不调用 `finalizeOriginal` 或释放锁；只有原既获权的显式善后链按原条件另行核实处理。

前置 `review.recoveryReceipt` 仅属于提交前材料，不是实际恢复回执；`withRecoveryAccess` 只授显式善后核对，也不证明恢复已办。没有实际恢复批准、执行、数据/迁移兼容及未结业务提供方时，继续保留原号、待核和目标锁，不用候选、源码锁相同或当前又等于基线补齐。本模块不新增恢复动作、授权、账或收据状态，离线合成事实的核验不能代替受管目标的运维实证。

目标提供方仍须交付三类实际依据，缺件仅停止相应路径：受管目标身份及原存储归属；能核原经办人、许可、维护批准/窗口、制品和基线且可重新核权的来源；原发布/恢复生命周期的受控切换、互斥以及按同一派发号取得的实际锁、健康/冒烟或原锁未变/无未决变更的签名观察。现有 `platform-doctor-install` 负责本地安装观察、迁移和初始化，`platform-doctor-upgrade` 负责候选准备；固定 Rental 配对更新器保持原范围，均不能据此冒充上述通用目标。软件边界的离线验证与真实受管目标、运行切换和恢复分别核收。

正式入口为 `POST /api/platform/core-packages/dispatch-deployment`，请求只有 `sha256`、UUID `dispatchId` 和原 `approvalReference`。UUID 在正式合同中统一为小写，大小写写法不能形成另一派发身份。宿主 API 使用原 SaaS 身份及 `system:tenant:manage`，目标许可仍由执行器再核。准备相同候选不会产生新的部署许可。`POST /api/platform/core-packages/deployment-receipt` 只接收同一 `sha256`、`dispatchId`；两条路径及类型由 `.../core-package-preparation/deployment-protocol` 同源导出。

同一[浏览器协议](deployment-protocol.ts)还提供 `review-deployment` 和 `deployment-state` 两个只读入口。前者以 `sha256`、原 `approvalReference` 核对目标与交付材料，`checked` 仍不授予部署许可。后者输入 `sha256` 和可选的原 `dispatchId`，分别投影候选原件、原派发绑定与目标观察；不读取新办批准或取包资格，不调用 `submit`。原主体当前仍有管理读权时，来源撤销或新办材料不可用不阻止原结果核对；原主体、当前读权或绑定不符则拒绝正文。完整候选文件仍标记 `deployment: pending`，实际运行结果只取目标原观察。

已有号的 `dispatch`、首次提交后的读取、`receipt` 和 `state` 共用同一原件核回：先在独立短事务沿原主体、会话和当前 SaaS 管理读权取得候选及双向派发绑定，退出事务后才等待 `executor.observe`；返回前另开短事务逐次复权并比对同一原操作和完整候选。会话复验及事务退出后仍同步核原件，变化、失权或失应答不交旧成功正文。原请求身份只用于前后核同，每段事务仍重新取得当前授权，不缓存读权。慢目标观察不占管理员事务；首次 `authorize/submit` 仍在原 `deploymentSourceGuard` 的身份事务与提交围栏内，未知只核原号，不触发新签发。

`state` 中的 `binding.recorded` 携带原操作及 `pending`、`unknown`、`succeeded` 或 `failed` 观察。FileStore 的可选 `readDeploymentById` 从原派发号反查并核对摘要原件，复用同一份双向文件，不另建派发账。摘要正向原件缺失时，FileStore 核对原反向文件，发现本候选的孤立原号或无法识别的原件即拒绝新提交，不能换号重做。单边、错配和损坏的原件拒绝核定，不补写或重发。`not_observed` 仅表示本次未观察到该摘要的绑定，不能排除并发或未返回的请求；它与 `unknown` 均不证明“从未提交”，不授予重发权。缺存储、执行器或原候选时保留对应待核状态；`submissionAvailable` 只报告宿主必需接点未发现缺配，始终 `executionGranted: false`。原执行器可选的 `assertSubmissionAvailable` 只核接点，不取得部署权或调用签发、受理；可信适配复用原签发方和目标的就绪检查，已知缺配或通道失联即返回 `false`。慢检查与目标观察均在管理事务外等待，返回前仍沿原短事务复核主体、会话、读权及同一候选和双向绑定。新办不可用不阻止获权原号读取，旧执行器省略该口时保留原兼容判断。

旧 `dispatch`／`receipt` 的输入和结果保持不变。自定义旧存储可省略 `readDeploymentById`，旧应用可省略 `state`，仍可使用原回执；新控制器以 `deployment_state_unavailable` 明确这一缺配，旧路由不存在或该明确缺配时，管理端仅读取原回执，其他拒绝或存储故障不触发回退。新状态路由不可用时不能从旧 `unknown` 推断未提交。原管理侧栏仅在候选准备流程中显式核对批准并提交一次，可靠保存原候选和派发号后才发请求；恢复视图只读原号。失应答、缺配或冲突均保留原号，核定相符终态才清本机指针。

HTTP 保留原 `code`／状态码，按同源安全说明分别呈现输入不符、拒绝、操作／版本冲突及依赖不可用，不回传原异常正文。目标观察合同没有公开失败原因时，管理端明确待核；成功须候选实际锁与构建相符，失败须仍为原组合和原构建，不据此认定数据或外部效果已恢复。

应用把真实 `submit` 放进上述围栏，在原候选目录旁以独占文件 `.deployment-<sha256>.json` 及 `.deployment-id-<dispatchId>.json` 持久绑定候选、派发 ID、原主体、执行器及批准引用，两份绑定写完并同步后才提交。文件不包含凭据。候选与派发 ID 双向唯一；并发或重启后的同 ID 请求只核原结果，换候选、ID、主体、批准或执行器不能重派。原文件缺损、单边绑定、部分写入或提交失应答保留 `unknown`／冲突，不能删除意图再试。真正重新执行须交目标执行器的原恢复流程，不由此入口自动重做。

`submit` 返回不代表部署成功。`observe` 的成功必须带同一 ID、摘要、原收据引用及实际候选锁；明确失败须证实当前仍为原组合，部分切换或观察不明保持 `unknown`。等待构建、迁移、进程切换、健康观察和恢复沿原执行器生命周期进行，不占用这段 30 秒主体事务。源失权发生在新派发前时不调用执行器，保留当前组合；已有意图的原结果读取独立于取包凭据。

默认公共 API 未注入部署执行器，私有部署保持不可用。官方 `hourly-update.py` 只消费原固定 Rental 配对镜像，不接任意私有 Core。私有候选不能直接套用上面的公开手工交包步骤跳过来源复权；目标宿主显式接入此适配及原许可/维护批准并验证后，才能宣称该目标支持私有部署。受控 CI 安装目标与最终环境切换分别验收。已有运行包观察和原候选 `receipt` 不调用取包凭据：来源撤销后，当前平台管理员仍能核原结果，原运行、租户授权、成员分配与业务数据保持各自权威。

读取及删除前核对当前路径、原文件身份、长度、修改时间和实际字节；候选存储保留原准备失败与清理失败。打开描述符后、写入内容前再次核对普通父目录及描述符对应路径，发现目录替换立即停止内容写入。Windows的wx打开可能先创建空文件，程序不会据此删除根外或并行文件。

安装准备事务使用独立的30秒期限，用于锁内核对当前完整安装材料和发布前后授权。普通业务事务沿原设置；超过准备期限时停止并沿原SHA核对unknown，不自动重发。

部署来源的 `readInTransaction(transaction)` 在持有当前主体事务时重新核对同一安装材料、迁移账及物理状态。标准零 Core、工单和 Rental 宿主都使用传入的原事务读取，不再占用根连接。自定义来源只有 `read()` 时仍可查询目录，但候选预览/准备明确返回不可用，不能跳过发布前后复验。[正式端口](../core-package-ports.ts) · [应用](application.ts)
