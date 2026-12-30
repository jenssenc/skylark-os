'use strict';
/** 同仓 Rental 与显式选入 CRM／多式联运的开发入口。
 * 普通启动沿原本地准备；公共 AI 准备和启动使用独立的存量启用候选。prepare 不连接数据库。
 * 生成物只归本树，启动不迁移、不播种、不重置账号。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { createRequire } = require('node:module');
const { isDeepStrictEqual } = require('node:util');
const { spawn, execFileSync } = require('node:child_process');
const { collaborationAdapters, collaborationCores, requireOptionalCorePeers } = require('./rental-host-lock.cjs');
const root = path.resolve(__dirname, '..');
const target = path.join(root, 'apps/rental-api/prisma-development');
const receiptFile = path.join(root, 'output/development/workspace.json');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const slash = file => file.split(path.sep).join('/');
const children = new Set();
const watchers = [];
let closing = false;
const stopping = new WeakSet();
const candidateApis = new WeakMap();

function run(args, extra = {}) {
  if (closing) return Promise.reject(Error('开发进程正在退出。'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, windowsHide: true,
      stdio: 'inherit', env: { ...process.env, ...extra } });
    children.add(child);
    child.once('error', error => { children.delete(child); reject(error); });
    child.once('exit', code => { children.delete(child); code === 0 ? resolve() : reject(Error(`${args[0]} 退出 ${code}`)); });
  });
}
function ordinary(file) {
  const actual = fs.realpathSync(file);
  const relative = path.relative(root, actual);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw Error('开发依赖或源码越出当前工作区：' + file);
  return actual;
}
function dependencies(publicAi = false) {
  const metadata = json(path.join(root, 'package.json')), lock = json(path.join(root, 'package-lock.json'));
  for (const relative of metadata.workspaces) {
    const p = json(path.join(root, relative, 'package.json'));
    if (lock.packages[relative]?.version !== p.version) throw Error('workspace 与根锁不一致：' + relative);
    const link = ordinary(path.join(root, 'node_modules', p.name));
    if (link.toLowerCase() !== path.join(root, relative).toLowerCase()) throw Error('workspace 链接未指向当前源码：' + p.name);
    // npm 的本地别名须复用同一工作区；不能从别树、旧 vendor 或残留安装读到第二份模块。
    const fromWorkspace = createRequire(path.join(root, relative, 'package.json'));
    for (const [name, specification] of Object.entries(p.devDependencies ?? {})) {
      if (!specification.startsWith('file:')) continue;
      if (!publicAi && relative === 'apps/rental-api' && name === '@rental-os/public-ai-data') continue;
      const destination = path.resolve(root, relative, specification.slice(5));
      const destinationWorkspace = slash(path.relative(root, destination));
      if (!metadata.workspaces.includes(destinationWorkspace)
        || lock.packages[relative]?.devDependencies?.[name] !== specification)
        throw Error('同仓开发别名必须指向根锁中的工作区：' + relative + ' -> ' + name);
      const installed = fromWorkspace.resolve.paths(name).map(directory => path.join(directory, name))
        .find(directory => fs.existsSync(directory));
      if (!installed) throw Error('同仓开发别名尚未按根锁安装：' + relative + ' -> ' + name);
      const installedRelative = slash(path.relative(root, installed));
      const lockedAlias = lock.packages[installedRelative];
      if (lockedAlias?.link !== true || lockedAlias.resolved !== destinationWorkspace
        || ordinary(installed).toLowerCase() !== ordinary(destination).toLowerCase())
        throw Error('同仓开发别名与根锁或当前源码不一致：' + relative + ' -> ' + name);
    }
  }
  for (const name of ['typescript', 'prisma', 'vite']) ordinary(require.resolve(name + '/package.json', { paths: [root] }));
}
function* walkFiles(directory, filter = () => true, prefix = '') {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix + item.name, absolute = path.join(directory, item.name);
    if (item.isSymbolicLink()) throw Error('开发材料不能经过链接：' + absolute);
    if (!filter(relative, item.isDirectory())) continue;
    if (item.isDirectory()) yield* walkFiles(absolute, filter, relative + '/');
    else if (item.isFile()) yield [relative, absolute];
  }
}
function walk(directory, filter, prefix) {
  return new Map(Array.from(walkFiles(directory, filter, prefix), ([name, file]) => [name, fs.readFileSync(file)]));
}
// 摘要只保留路径和哈希；打包需要的不可变字节快照仍由 walk 单独读取。
function* fileDigests(directory, filter) {
  for (const [name, file] of walkFiles(directory, filter)) yield [name, hash(fs.readFileSync(file))];
}
function write(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || !fs.readFileSync(file).equals(Buffer.from(bytes))) fs.writeFileSync(file, bytes);
}
const encode = value => JSON.stringify(value, null, 2) + '\n';
function generated(file, value) { write(file, encode(value)); }
const offline = { DATABASE_URL: 'postgresql://offline:offline@127.0.0.1:1/zelo_build', PRISMA_SKIP_POSTINSTALL_GENERATE: 'true' };

async function ensureClient(mode, options = {}) {
  const host = mode === 'platform' ? 'platform-api' : 'rental-api';
  const input = path.join(root, 'apps', host, options.schemaPath ?? 'prisma-development-schema/schema.prisma');
  const { compose } = require('./prepare-selected-prisma-schema.cjs');
  const clientRelative = options.clientDir ?? 'generated/client';
  const client = path.join(root, 'apps', host, clientRelative);
  let expected = compose(mode, path.join(root, 'node_modules'));
  if (options.clientDir) {
    const outputPath = slash(path.relative(path.dirname(input), client));
    expected = expected.replace(/(generator\s+\w+\s*\{[\s\S]*?\boutput\s*=\s*)"[^"]+"/u, `$1"${outputPath}"`);
  }
  const { samePrismaSchema } = require('./build-selected-prisma.cjs');
  const schema = path.join(client, 'schema.prisma');
  const declaration = path.join(client, 'index.d.ts');
  const ready = () => [path.join(client, 'index.js'), declaration, schema].every(file => fs.existsSync(file))
    && samePrismaSchema(fs.readFileSync(schema, 'utf8'), expected);
  write(input, expected);
  if (!ready()) {
    await run(['node_modules/prisma/build/index.js', 'generate', '--schema', input], offline);
    if (!ready()) throw Error('宿主 Client 生成后材料缺失或与源码不符：' + mode);
  }
  return declaration;
}
/** 源码选择只来自明确工作区；已有开发锁的 Core 不得因删工作区而消失或重排。 */
function sourceCoreSelection() {
  require('./development-workspace-publication.cjs').requireNoPendingSourcePublication(root);
  const metadataFile = path.join(root, 'package.json'), npmLockFile = path.join(root, 'package-lock.json');
  const metadataBytes = fs.readFileSync(metadataFile), npmLockBytes = fs.readFileSync(npmLockFile);
  const { workspaces } = JSON.parse(metadataBytes);
  if (!Array.isArray(workspaces) || workspaces.some(value => typeof value !== 'string') || new Set(workspaces).size !== workspaces.length)
    throw Error('同仓源码须逐项声明唯一工作区');
  const npmLock = JSON.parse(npmLockBytes);
  if (npmLock.lockfileVersion !== 3 || !isDeepStrictEqual(npmLock.packages?.['']?.workspaces, workspaces))
    throw Error('普通源码的完整工作区选择与原 npm 锁不同');
  const selected = [...collaborationCores].filter(([, directory]) => workspaces.includes(directory)).map(([id]) => id);
  if (!selected.includes('rental') || selected.length < 2)
    throw Error('普通源码协作入口须选择 Rental 及 CRM／多式联运；单 Rental 使用原独立宿主或固定普通候选');
  const lockFile = path.join(target, 'core.deployment.lock.json');
  const hasLock = fs.existsSync(lockFile), hasReceipt = fs.existsSync(receiptFile);
  if (hasLock !== hasReceipt) throw Error('原开发锁与准备收据缺件，拒绝当作新装覆盖');
  const previous = hasLock ? require('./rental-platform-baseline.cjs').readSourceDevelopmentReceipt() : undefined;
  if (previous?.coreArchives.size) require('./package-rental-host.cjs').readFixedCorePackages(root, previous.previous, undefined, previous.coreArchives);
  const installed = previous?.previous.cores.map(({ manifest }) => manifest.id) ?? [];
  for (const id of installed) if (!selected.includes(id))
    throw Error('普通源码选择缺少原锁 Core，须保留原工作区及其依赖：' + id);
  const coreOrder = [...installed, ...selected.filter(id => !installed.includes(id))];
  const hostMetadata = new Map();
  for (const directory of ['apps/crm-api', 'apps/crm-admin']) {
    if (!workspaces.includes(directory)) throw Error('普通源码选择缺少配对宿主工作区：' + directory);
    const file = path.join(root, directory, 'package.json'), bytes = fs.readFileSync(file);
    requireOptionalCorePeers(JSON.parse(bytes), coreOrder);
    requireOptionalCorePeers(npmLock.packages[directory], coreOrder);
    hostMetadata.set(file, bytes);
  }
  const sourceTools = new Map(sourcePreparationFiles.map(file => [path.join(root, file), fs.readFileSync(path.join(root, file))]));
  const unchanged = (file, bytes) => bytes ? fs.existsSync(file) && fs.readFileSync(file).equals(bytes) : !fs.existsSync(file);
  const requireConfigurationUnchanged = () => {
    if (!unchanged(metadataFile, metadataBytes) || !unchanged(npmLockFile, npmLockBytes)
      || [...hostMetadata].some(([file, bytes]) => !unchanged(file, bytes)))
      throw Error('工作区、npm 锁或配对宿主声明变化，须重新启动原开发入口');
    if ([...sourceTools].some(([file, bytes]) => !unchanged(file, bytes)))
      throw Error('源码准备工具已变化，须重新启动原开发入口以加载同一版生产者');
  };
  return { coreOrder, has: id => coreOrder.includes(id), previousCompilation: previous && JSON.parse(previous.receiptBytes).compilation,
    requireConfigurationUnchanged, requireUnchanged() {
    requireConfigurationUnchanged();
    if (!unchanged(lockFile, previous?.previousBytes) || !unchanged(receiptFile, previous?.receiptBytes))
      throw Error('准备期间根工作区、npm 锁或原开发记录变化，停止发布混合材料');
  } };
}
/** 普通开发按实际声明依赖编译。每个最终输出目录归一组，收据失配也按同一依赖关系向下游传播。 */
function buildGroups(selection) {
  const crm = selection.has('crm'), multimodal = selection.has('multimodal');
  const group = (requires, ...stages) => ({ requires, stages });
  return {
    contracts: group([], ['packages/platform-contracts']),
    coreContracts: group([], ['packages/core-contracts']),
    server: group(['contracts', 'coreContracts'], ['packages/platform-server', 'tsconfig.json', 'platform']),
    coreHost: group(['coreContracts'], ['packages/core-host']),
    // shared 只读两类公共合同和 Rental 合同，可与服务端并行。完整 Rental 必须等 shared 读完再写 dist。
    shared: group(['contracts', 'coreContracts'], ['packages/rental-core', 'tsconfig.contracts.json'], ['packages/shared']),
    platformHost: group(['server', 'coreHost'], ['packages/platform-core-host', 'tsconfig.json', 'platform']),
    // CRM 和多式联运都消费公共 AI 声明。普通宿主只编译这些依赖，不装配 AI 运行入口。
    aiServer: group(['server'], ['packages/ai-native-server', 'tsconfig.json', 'rental-ai']),
    ...(multimodal ? { clientContracts: group(['coreContracts'], ['packages/platform-client-contracts']),
      // 运输巡检引用 Prisma 事务类型。与 CRM 共用宿主已核定的声明，不能依赖本机默认 Client。
      multimodal: group(['platformHost', 'aiServer', 'clientContracts'], ['packages/multimodal-core', 'tsconfig.json', 'rental-ai']) } : {}),
    rental: group(['platformHost', 'shared'], ['packages/rental-core', 'tsconfig.json', 'rental']),
    ...(crm ? { crm: group(['platformHost', 'aiServer'], ['packages/crm-core', 'tsconfig.json', 'rental-ai']) } : {}),
    platformApi: group(['platformHost'], ['apps/platform-api', 'tsconfig.json', 'platform']),
    rentalData: group(['platformHost'], ['packages/rental-legacy-ai-data']),
    rentalApi: group(['rental', 'platformApi', 'rentalData'], ['apps/rental-api', 'tsconfig.json', 'rental']),
    host: group(['rentalApi', ...(crm ? ['crm'] : []), ...(multimodal ? ['multimodal'] : [])],
      ['apps/crm-api', 'tsconfig.rental-collaboration.json', 'rental']),
    aiData: group(['platformHost'], ['packages/ai-native-data']),
    desktop: group(['rental'], ['packages/shared', 'tsconfig.agent-desktop.json']),
    native: group(['rental'], ['packages/rental-core', 'tsconfig.native-clients.json']),
  };
}

/** 只调度前置全部完成的组。失败时等其余编译子进程退出，以免下一轮重建与旧写入交叠。 */
async function compileGroups(groups, compile) {
  const memory = Math.min(process.constrainedMemory() || os.totalmem(), os.totalmem());
  const limit = os.availableParallelism() < 4 || memory < 8 * 1024 ** 3 ? 1 : memory < 12 * 1024 ** 3 ? 2 : 3;
  const waiting = new Set(Object.keys(groups)), active = new Map(), completed = new Map();
  try {
    while (waiting.size || active.size) {
      for (const name of waiting) {
        if (active.size >= limit) break;
        const { requires } = groups[name];
        if (!requires.every(key => completed.has(key))) continue;
        waiting.delete(name);
        active.set(name, compile(name, requires.some(key => completed.get(key))).then(changed => ({ name, changed })));
      }
      if (!active.size) throw Error('编译依赖缺失或循环：' + [...waiting].join(', '));
      const { name, changed } = await Promise.race(active.values());
      active.delete(name);
      completed.set(name, changed);
    }
  } finally {
    await Promise.allSettled(active.values());
  }
}

const sourcePreparationFiles = [
  'config/workspace-source.cjs', 'scripts/dev-workspace.cjs', 'scripts/rental-host-lock.cjs',
  'scripts/build-selected-prisma.cjs', 'scripts/prepare-selected-prisma-schema.cjs',
  'scripts/development-core-archives.cjs', 'scripts/development-workspace-publication.cjs', 'scripts/rental-platform-baseline.cjs',
  'scripts/package-rental-host.cjs', 'scripts/rental-platform-build.cjs',
];

/** 准备、打包与监听核完整输入和生产工具，编译再按消费范围取值；派生的 dist/Client/锁不进入摘要。 */
function sourceBuildInputs(selection) {
  const groups = buildGroups(selection);
  const inputs = [...new Set(Object.values(groups).flatMap(group => group.stages).map(([directory]) => directory))].flatMap(directory => [
    path.join(directory, 'src'), path.join(directory, 'package.json'),
    ...fs.readdirSync(path.join(root, directory)).filter(name => /^tsconfig.*\.json$/.test(name)).map(name => path.join(directory, name))]);
  inputs.push('package.json', 'package-lock.json', 'tsconfig.base.json', 'apps/crm-admin/package.json', ...sourcePreparationFiles,
    'packages/rental-core/clients', 'packages/rental-core/prisma', 'apps/platform-api/prisma',
    ...(selection.has('crm') ? ['packages/crm-core/migrations'] : []),
    ...(selection.has('multimodal') ? ['packages/multimodal-core/migrations'] : []));
  const snapshot = () => new Map(inputs.map(input => {
    const source = path.join(root, input);
    if (!fs.existsSync(source)) return [input, 'missing'];
    const files = fs.statSync(source).isDirectory() ? fileDigests(source) : [['', hash(fs.readFileSync(source))]];
    return [input, hash([...files].sort(([a], [b]) => a.localeCompare(b))
      .map(([name, sha]) => name + '\0' + sha).join('\n'))];
  }));
  const signature = (values = snapshot()) => hash(JSON.stringify([...values]));
  return { inputs, signature, snapshot, groups };
}

/** 收据记录当次全部工作区源码；后台、说明和包资产也须在打包期间保持同一快照。 */
function sourceSnapshotSha256() {
  const sourceFiles = new Map();
  for (const directory of json(path.join(root, 'package.json')).workspaces) {
    for (const [name, sha] of fileDigests(path.join(root, directory), name =>
      !/(^|\/)(?:node_modules|dist[^/]*|generated|output|prisma-development[^/]*|\.git)(\/|$)/.test(name)
      && !/(^|\/)(?:core\.manifest\.json|CORE_GUIDE\.md|openapi\.json|\.env[^/]*|tsconfig\.tsbuildinfo)$/.test(name)))
      sourceFiles.set(directory + '/' + name, sha);
  }
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.base.json', ...sourcePreparationFiles])
    sourceFiles.set(file, hash(fs.readFileSync(path.join(root, file))));
  return hash([...sourceFiles].sort(([a], [b]) => a.localeCompare(b)).map(([file, sha]) => file + '\0' + sha).join('\n'));
}

/** 同仓入口只编译已选择的静态适配叶。仍用原 Client 校验和 tsc 诊断/emit，
 * 未选模块也从编译读取中排除，意外的静态导入必须报错，不能从残留依赖补齐。 */
function compileCollaboration(args) {
  const { parseArguments, compileSelectedProject } = require('./build-selected-prisma.cjs');
  const input = parseArguments(args), { project, mode } = input;
  const config = mode === 'rental' ? 'tsconfig.rental-collaboration.json'
    : mode === 'rental-ai' ? 'tsconfig.rental-collaboration-ai.json' : undefined;
  if (!config || path.relative(path.join(root, 'apps/crm-api', config), project) !== '')
    throw Error('协作编译须选择原宿主配置及相符的 Client 模式');
  const selection = sourceCoreSelection();
  const requireProject = createRequire(path.join(path.dirname(project), 'package.json'));
  const ts = requireProject('typescript');
  const metadata = json(path.join(root, 'apps/crm-api/package.json'));
  const key = file => {
    const absolute = slash(path.resolve(file));
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  const omitted = new Set();
  for (const adapter of collaborationAdapters) {
    const source = path.join(root, 'apps/crm-api/src', adapter.module + '.ts');
    if (!ts.sys.fileExists(source)) throw Error('协作宿主缺少登记的适配源码：' + adapter.id);
    if (selection.has(adapter.id)) continue;
    const name = `@rental-os/${adapter.id}-core`;
    if (!ts.sys.fileExists(path.join(root, 'apps/crm-api/src', adapter.selection + '.ts'))
      || !metadata.peerDependenciesMeta?.[name]?.optional || !metadata.peerDependencies?.[name]
      || Object.hasOwn(metadata.dependencies ?? {}, name) || Object.hasOwn(metadata.optionalDependencies ?? {}, name))
      throw Error('未选 Core 缺少正式选择边界或可选 peer 声明：' + adapter.id);
    omitted.add(key(source));
  }
  const parsed = ts.getParsedCommandLineOfConfigFile(project, {}, { ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); } });
  if (!parsed) throw Error('无法读取协作宿主原 tsconfig');
  const fileNames = parsed.fileNames.filter(file => !omitted.has(key(file)));
  const { selected, program, diagnostics, failed } = compileSelectedProject(ts, { ...parsed, fileNames }, input, options => {
    const original = ts.createCompilerHost(options);
    return { ...original, fileExists: file => !omitted.has(key(file)) && original.fileExists(file),
      readFile: file => omitted.has(key(file)) ? undefined : original.readFile(file),
      getSourceFile: (file, ...args) => omitted.has(key(file)) ? undefined : original.getSourceFile(file, ...args) };
  });
  const { options } = selected;
  if (diagnostics.length) console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: name => name, getCurrentDirectory: ts.sys.getCurrentDirectory, getNewLine: () => ts.sys.newLine,
  }));
  console.log(JSON.stringify({ project: slash(project), client: selected.client, mode: selected.mode, models: selected.models,
    roots: fileNames.length, sources: program.getSourceFiles().length, omitted: [...omitted].map(file => slash(path.relative(root, file))),
    diagnostics: diagnostics.length, noEmit: Boolean(options.noEmit), status: failed ? 'failed' : 'passed' }));
  if (failed) throw Error('所选 Core 的协作宿主编译失败');
}

// 摘要只用于本树开发编译。对照真实字节，不能把已有 dist、时间戳或上次锁当作编译成功。
function compilationInputs(selection, groups, sources) {
  const ts = require('typescript');
  const configurations = Object.fromEntries(Object.entries(groups).map(([name, { stages }]) => {
    const files = new Map();
    for (const [directory, config = 'tsconfig.json'] of stages) {
      const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, directory, config), {}, { ...ts.sys,
        readFile(file) {
          const relative = path.relative(root, ordinary(file));
          if (!sources.has(relative)) throw Error('编译配置未纳入源码快照与监听：' + relative);
          files.set(relative, sources.get(relative));
          return ts.sys.readFile(file);
        },
        onUnRecoverableConfigFileDiagnostic(diagnostic) { throw Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); },
      });
      if (!parsed || parsed.errors.length) throw Error('无法核定普通编译配置：' + path.join(directory, config));
    }
    return [name, [...files]];
  }));
  const clientSources = 'packages/rental-core/clients';
  // 所有配置与客户端资产仍进入完整快照和监听；编译只消费本组配置链。
  // 原生客户端保守核其余全部材料，Markdown 说明只参与打包，不让 README 触发重编。
  const nativeSources = hash(JSON.stringify([...fileDigests(path.join(root, clientSources), (name, isDirectory) => isDirectory || !name.endsWith('.md'))]
    .sort(([a], [b]) => a.localeCompare(b))));
  const common = [...sources].filter(([file]) => !file.endsWith(path.sep + 'src') && file !== clientSources
    && !/^tsconfig.*\.json$/.test(path.basename(file)));
  const compiler = ordinary(require.resolve('typescript'));
  const installed = path.join(root, 'node_modules/.package-lock.json');
  const clients = ['apps/platform-api/generated/client', 'apps/rental-api/generated/client', 'apps/rental-api/generated/client-ai'];
  const environment = hash(JSON.stringify([root, process.version, process.platform, process.arch, selection.coreOrder,
    common, hash(fs.readFileSync(compiler)), fs.existsSync(installed) && hash(fs.readFileSync(installed)),
    clients.map(directory => directoryDigest(directory))]));
  return Object.fromEntries(Object.entries(groups).map(([name, { stages }]) => [name, hash(JSON.stringify([
    environment, stages.map(([directory]) => sources.get(path.join(directory, 'src'))), configurations[name],
    stages.some(([, config]) => config === 'tsconfig.native-clients.json') ? nativeSources : null,
  ]))]));
}

function directoryDigest(directory) {
  const target = path.join(root, directory);
  if (!fs.existsSync(target)) return null;
  if (path.relative(target, ordinary(target))) throw Error('编译目录不能经过链接：' + directory);
  // 两份接口资料由打包工厂重新生成，仍由原包逐字节核对。
  const files = [...fileDigests(target, name => directory !== 'packages/rental-core/dist'
    || !['http-openapi.json', 'http-openapi-portable.json'].includes(name))];
  if (!files.length) return null;
  return hash(JSON.stringify(files.sort(([a], [b]) => a.localeCompare(b))));
}

function groupOutput(stages) {
  // 合同预编译只为 shared 提供中间输入。最终 dist 的全部文件由 rental 组在完整发射后核对。
  const outputs = new Set(stages.filter(([, config]) => config !== 'tsconfig.contracts.json').map(([directory, config]) => {
    const name = config === 'tsconfig.agent-desktop.json' ? 'dist-agent-desktop'
      : config === 'tsconfig.native-clients.json' ? 'dist-clients'
      : config === 'tsconfig.rental-collaboration.json' ? 'dist-collaboration' : 'dist';
    return directory + '/' + name;
  }));
  const digests = [...outputs].map(directoryDigest);
  return digests.includes(null) ? null : hash(JSON.stringify(digests));
}

function compilationProof(groups, inputs) {
  return Object.fromEntries(Object.entries(groups).map(([name, { stages }]) => {
    const output = groupOutput(stages);
    if (!output) throw Error('同仓编译缺少产物：' + name);
    return [name, { input: inputs[name], output }];
  }));
}

async function build() {
  const started = Date.now();
  const selection = sourceCoreSelection();
  dependencies();
  const { signature, snapshot, groups } = sourceBuildInputs(selection), sources = snapshot(), buildInputSha256 = signature(sources);
  // 首次生成可能补齐同一个 Prisma 引擎，三个模式仍串行。没有上次编译收据时，
  // 只提前编译两份不读生成物的公共合同，限制生成期间的内存竞争。
  const plan = { clients: { requires: [] } };
  for (const [name, { requires }] of Object.entries(groups)) {
    const independent = !selection.previousCompilation && (name === 'contracts' || name === 'coreContracts');
    plan[name] = { requires: independent ? requires : ['clients', ...requires] };
  }
  let publicClient, rentalClient, rentalAiClient, inputs;
  const outputs = {};
  async function prepareClients() {
    const begin = Date.now();
    publicClient = await ensureClient('platform');
    rentalClient = await ensureClient('rental');
    rentalAiClient = await ensureClient('rental-ai-public', { schemaPath: 'prisma-development-schema/ai/schema.prisma', clientDir: 'generated/client-ai' });
    inputs = compilationInputs(selection, groups, sources);
    console.log('[源码准备] Client 与编译输入核对 ' + (Date.now() - begin) + ' ms');
    return false; // 是否重编仍取决于包含 Client 实际字节的输入摘要。
  }
  async function compile([directory, config = 'tsconfig.json', mode]) {
    console.log('[源码构建] ' + directory + '/' + config);
    const project = path.join(directory, config);
    if (mode) {
      const client = mode === 'platform' ? publicClient : mode === 'rental-ai' ? rentalAiClient : rentalClient;
      const compiler = directory === 'apps/crm-api' ? ['scripts/dev-workspace.cjs', 'compile-collaboration'] : ['scripts/build-selected-prisma.cjs'];
      await run([...compiler, '--project', project, '--mode', mode, '--client', client], offline);
    } else if (directory === 'packages/shared' && config === 'tsconfig.json') {
      // composite 的旧 tsbuildinfo 可能仍在，缺少产物时须重新发射全部文件。
      await run(['node_modules/typescript/bin/tsc', '--build', project, '--force'], offline);
    } else await run(['node_modules/typescript/bin/tsc', '-p', project], offline);
  }
  async function group(name, upstreamChanged) {
    if (name === 'clients') return prepareClients();
    const begin = Date.now();
    const { stages } = groups[name], previous = selection.previousCompilation?.[name];
    const reusable = previous && !upstreamChanged && !process.env.RENTAL_PRISMA_CLIENT && !process.env.RENTAL_PRISMA_LEGACY
      && previous.input === inputs[name] && previous.output && previous.output === groupOutput(stages);
    if (!reusable) for (const stage of stages) await compile(stage);
    const output = reusable ? previous.output : groupOutput(stages);
    if (!output) throw Error('同仓编译缺少产物：' + name);
    outputs[name] = output;
    if (stages.length) console.log('[源码分组] ' + name + (reusable ? ' 已核对并复用 ' : ' 已编译 ') + stages.length + ' 项，' + (Date.now() - begin) + ' ms');
    return !reusable;
  }
  await compileGroups(plan, group);
  selection.requireUnchanged();
  if (signature() !== buildInputSha256) throw Error('编译期间源码输入已变化，停止发布开发锁与准备收据。');
  // 每次用新进程读取刚编译的正式工厂，避免 Node 模块缓存保留上一版清单。
  const compiled = hash(JSON.stringify(Object.keys(groups).map(name => ({ input: inputs[name], output: outputs[name] }))));
  const built = Date.now();
  await run(['scripts/dev-workspace.cjs', 'materialize', '--build-input-sha256', buildInputSha256, '--compiled-sha256', compiled], offline);
  if (signature() !== buildInputSha256) throw Error('准备期间源码输入已变化，不能沿该准备结果启动。');
  console.log('[源码准备] 编译与核对 ' + (built - started) + ' ms，打包与核对 ' + (Date.now() - built) + ' ms');
  return json(receiptFile);
}
function preparePackages(expectedBuildInputSha256, compiledSha256) {
  const selection = sourceCoreSelection();
  const { signature, snapshot, groups } = sourceBuildInputs(selection), buildInputSha256 = expectedBuildInputSha256 ?? signature();
  const requireBuildInputs = () => {
    if (!/^[a-f0-9]{64}$/u.test(buildInputSha256) || signature() !== buildInputSha256)
      throw Error('打包输入与当次编译不同，停止发布开发锁与准备收据。');
  };
  requireBuildInputs();
  const checkCompilation = () => {
    if (!compiledSha256) return undefined; // 独立物化不能为下一次启动背书。
    const proof = compilationProof(groups, compilationInputs(selection, groups, snapshot()));
    if (hash(JSON.stringify(Object.values(proof))) !== compiledSha256)
      throw Error('源码编译输入、所选 Client 或实际编译产物发生变化，停止发布。');
    return proof;
  };
  const compilation = checkCompilation();
  const sourceSha256 = sourceSnapshotSha256();
  // 此记录明确是工作目录材料：HEAD 只标基础提交，实际可变源码另记摘要，不冒充固定发行。
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const source = { repository: 'https://github.com/jenssenc/skylark-saas', commit };
  const api = require('../packages/core-contracts/dist/index.js');
  const { renderCoreGuide } = api;
  const { corePackageFiles, readCorePackageFiles } = require('../packages/core-contracts/dist/package.js');
  const { packCoreDirectory } = require('../packages/core-contracts/dist/install.js');
  const { CORE_ARCHIVE_LIMITS, readCoreArchive, withCoreArchiveCompressionCache } = require('../packages/core-contracts/dist/archive.js');
  const { createPublicPlatformDataPlan } = require('../apps/platform-api/dist/platform-data.js');
  const { createRentalManifest } = require('../packages/rental-core/dist/manifest.js');
  const { rentalHostReleaseOpenApi, rentalHostLegacyApiRoutes } = require('../apps/rental-api/dist/openapi.js');
  const { createRentalDeploymentFiles } = require('../apps/rental-api/dist/prepare-deployment.js');
  const guide = fs.readFileSync(path.join(root, 'packages/core-contracts/README.md'), 'utf8');
  const rentalRoot = path.join(root, 'packages/rental-core');
  for (const file of ['dist/http-openapi.json', 'dist/http-openapi-portable.json'])
    generated(path.join(rentalRoot, file), rentalHostReleaseOpenApi(file));
  const files = Array.from(walkFiles(rentalRoot, relative => /^(?:dist\/|dist-clients\/|src\/|admin\/|clients\/|prisma\/|(?:dist|dist-clients|src|admin|clients|prisma)$|package\.json$|README\.md$|LICENSE$)/u.test(relative)), ([name]) => name);
  const rental = createRentalManifest({ source, assets: files.filter(name => !['README.md', 'LICENSE'].includes(name)),
    contributions: { openapi: 'dist/http-openapi-portable.json' } });
  const additional = [];
  for (const id of selection.coreOrder) {
    if (id === 'crm') additional.push({ directory: path.join(root, collaborationCores.get(id)),
      manifest: require('../packages/crm-core/dist/manifest.js').createCrmManifest(source),
      openapi: require('../packages/crm-core/dist/openapi.js').createCrmOpenApi() });
    else if (id === 'multimodal') additional.push({ directory: path.join(root, collaborationCores.get(id)),
      manifest: require('../packages/multimodal-core/dist/manifest.js').createMultimodalManifest(source),
      openapi: require('../packages/multimodal-core/dist/openapi.js').createMultimodalOpenApi() });
  }
  for (const item of additional) generated(path.join(item.directory, 'openapi.json'), item.openapi);
  for (const [directory, manifest] of [[rentalRoot, rental], ...additional.map(item => [item.directory, item.manifest])]) {
    generated(path.join(directory, 'core.manifest.json'), manifest);
    write(path.join(directory, 'CORE_GUIDE.md'), renderCoreGuide(manifest, guide, source));
    // Every declared file is still required by the normal package reader.
    for (const file of corePackageFiles(manifest)) if (!fs.existsSync(path.join(directory, file)) && file !== 'openapi.json')
      throw Error('同仓构建缺少正式包文件：' + file);
  }
  const publicPlan = createPublicPlatformDataPlan();
  const versions = { platform: json(path.join(root, 'package.json')).version, contract: api.CORE_CONTRACT_VERSION,
    node: process.versions.node, capabilities: {} };
  const read = directory => readCorePackageFiles(directory, CORE_ARCHIVE_LIMITS.fileBytes, CORE_ARCHIVE_LIMITS.totalBytes);
  const platformInputs = walk(path.join(root, 'apps/platform-api/prisma'));
  const publicInput = file => {
    const bytes = platformInputs.get(file);
    if (!bytes) throw Error('当次公共数据快照缺少原材料：' + file);
    return bytes;
  };
  const platformDigest = hash([...platformInputs].sort(([a], [b]) => a.localeCompare(b)).map(([name, bytes]) => name + '\0' + hash(bytes)).join('\n'));
  const release = { versions, source, sha256: platformDigest, data: publicPlan.data };
  const { packaged, prepared, pins } = withCoreArchiveCompressionCache(() => {
    const packedRental = packCoreDirectory(rentalRoot, versions, rentalHostLegacyApiRoutes());
    const packedAdditional = additional.map(item => ({ ...item, packed: packCoreDirectory(item.directory, versions) }));
    // 部署计划和原包保全消费同一 TGZ，不在打包之后从活动目录拼入另一版材料。
    const packaged = new Map([{ directory: rentalRoot, packed: packedRental }, ...packedAdditional].map(item =>
      [item.packed.manifest.id, { ...item, files: readCoreArchive(item.packed.bytes, item.packed.sha256).files }]));
    const prepared = createRentalDeploymentFiles({ release, pin: { manifest: rental, sha256: packedRental.sha256 }, coreOrder: selection.coreOrder,
      coreFiles: packaged.get(rental.id).files, publicSchema: publicInput('schema.prisma').toString('utf8'),
      publicMigrations: publicPlan.migrationNames.map((name, index) => ({ name,
        sql: publicInput(path.posix.relative('prisma', publicPlan.data.migrations[index].file)) })),
      additionalCores: packedAdditional.map(item => ({ pin: { manifest: item.manifest, sha256: item.packed.sha256 },
        files: packaged.get(item.manifest.id).files })) });
    // materialize 也可独立调用；旧 dist 不得忽略 coreOrder 后写出另一组合法但错配的锁。
    const pins = new Map([[rental.id, { manifest: rental, sha256: packedRental.sha256 }],
      ...packedAdditional.map(item => [item.manifest.id, { manifest: item.manifest, sha256: item.packed.sha256 }])]);
    return { packaged, prepared, pins };
  });
  const expectedLock = { lockVersion: 1, platform: release, cores: selection.coreOrder.map(id => pins.get(id)) };
  const lockBytes = prepared.files.get('core.deployment.lock.json');
  if (!isDeepStrictEqual(prepared.lock, expectedLock) || !lockBytes
    || !isDeepStrictEqual(JSON.parse(Buffer.from(lockBytes).toString('utf8')), expectedLock))
    throw Error('准备工厂返回的锁与本次完整 Core 包及原顺序不同，须先重建配套宿主');
  if (fs.existsSync(path.join(target, 'migrations'))) {
    require('./package-rental-host.cjs').readTree(path.join(target, 'migrations'),
      file => prepared.files.has('migrations/' + file),
      directory => prepared.files.has(`migrations/${directory}/migration.sql`));
  }
  for (const [name, bytes] of prepared.files) {
    const file = path.join(target, name);
    if (name.endsWith('/migration.sql') && fs.existsSync(file) && !fs.readFileSync(file).equals(Buffer.from(bytes)))
      throw Error('已准备的迁移原文变化，拒绝覆盖：' + name);
  }
  const receipt = { format: 'zelo-source-development-1', sourceRoot: root, baseCommit: commit, release: false, sourceSha256, compilation,
    lock: path.join(target, 'core.deployment.lock.json'), cores: prepared.lock.cores.map(({ manifest: m }) => ({ id: m.id, version: m.version,
      dataVersion: m.data.version, migrations: m.data.migrations.length })),
    platform: versions.platform, generatedAt: new Date().toISOString(),
    packageSha256: Object.fromEntries(prepared.lock.cores.map(({ manifest, sha256 }) => [manifest.id, sha256])) };
  const requireCurrentMaterials = () => {
    selection.requireConfigurationUnchanged();
    requireBuildInputs();
    if (sourceSnapshotSha256() !== sourceSha256)
      throw Error('准备期间工作区源码或包资产已变化，停止发布开发锁与准备收据；保存完成后重新运行原准备入口。');
    for (const [id, item] of packaged) {
      const current = read(item.directory);
      if (current.size !== item.files.size || [...item.files].some(([file, bytes]) => !current.has(file)
        || !Buffer.from(current.get(file)).equals(Buffer.from(bytes))))
        throw Error('实际完整包已不等于当次 TGZ，停止发布开发锁与准备收据：' + id);
    }
  };
  const requireOriginalMaterials = () => { selection.requireUnchanged(); requireCurrentMaterials(); };
  requireOriginalMaterials();
  receipt.coreArchives = require('./development-core-archives.cjs').preserveSourceCoreArchives(root, lockBytes,
    selection.coreOrder.map(id => packaged.get(id).packed));
  requireOriginalMaterials();
  checkCompilation();
  require('./development-workspace-publication.cjs').publishSourcePreparation(root, prepared.files, receipt,
    requireOriginalMaterials, requireCurrentMaterials);
  console.log(JSON.stringify(receipt));
  return receipt;
}
function settings(candidateVerifier, web, directory, publicAi) {
  const { loadProjectEnvironment, validateApiEnvironment } = require('../config/environment.cjs');
  const env = validateApiEnvironment({ ...loadProjectEnvironment({ appDirectory: root, mode: 'development' }), NODE_ENV: 'development' });
  let database;
  try { database = new URL(env.DATABASE_URL ?? ''); } catch { throw Error('请在根 .env.development.local 配置本机 DATABASE_URL。'); }
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) || database.pathname.length < 2)
    throw Error('同仓开发须指定本机 PostgreSQL 17 及数据库名。');
  const port = (value, fallback) => { const n = Number(value ?? fallback); if (!Number.isInteger(n) || n < 1 || n > 65535) throw Error('开发端口无效'); return n; };
  const apiPort = port(env.API_PORT, 3000), adminPort = port(env.REACT_ADMIN_PORT, 5175);
  if (candidateVerifier && web && apiPort === adminPort) throw Error('固定候选的 API 与后台须使用不同端口。');
  const lock = path.join(target, 'core.deployment.lock.json');
  const selection = candidateVerifier ? candidateVerifier.launchEnvironment(env, web, directory, publicAi) : {
    CORE_DEPLOYMENT_LOCK: lock, RENTAL_DEPLOYMENT_LOCK: lock, RENTAL_AI_MODE: 'disabled'
  };
  return { ...env, ...selection, NODE_ENV: 'development',
    API_HOST: '127.0.0.1', API_PORT: String(apiPort), REACT_ADMIN_PORT: String(adminPort), PORT: String(apiPort),
    API_PROXY_TARGET: `http://127.0.0.1:${apiPort}`, CORS_ALLOWED_ORIGINS: `http://127.0.0.1:${adminPort},http://localhost:${adminPort}`,
    FEDERATION_PUBLIC_ORIGIN: env.FEDERATION_PUBLIC_ORIGIN || `http://127.0.0.1:${adminPort}`,
    CRM_PROCESS_ENV: '1', ZELO_SOURCE_DEVELOPMENT: '1' };
}
async function stop(child) {
  if (!child) return true;
  const candidate = candidateApis.get(child);
  const cooperative = candidate?.shutdown === 'graceful-v1';
  const confirm = (result, forced = false) => {
    if (!cooperative) return true;
    if (candidate.cleanup === 'complete' && !forced && result.signal === null) {
      console.log('本次候选 API 的原生命周期已关闭，进程已退出。');
      return result.code === 0;
    }
    console.error('本次候选 API 退出但排空未确认；不能据此推断业务回滚或安全重发。');
    return false;
  };
  // 子进程可能先于父进程收到终端信号。已退出仍须核原关闭回执，不能按进程消失补成功。
  if (child.exitCode !== null || child.signalCode !== null) return confirm({ code: child.exitCode, signal: child.signalCode });
  stopping.add(child);
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  let forced = false;
  const terminate = () => { forced = true; child.kill('SIGKILL'); };
  if (cooperative) {
    // Windows 的 kill(SIGTERM) 不保证进入 Node/Nest 钩子；同锁通道先请求原应用排空。
    if (child.connected) child.send({ type: 'zelo-candidate-api-stop', lockSha256: candidate.lockSha256,
      ...(candidate.contextReceipt ? { contextSha256: candidate.contextSha256 } : {}), port: candidate.port }, error => {
      if (error && child.exitCode === null && child.signalCode === null) terminate();
    });
  } else {
    if (candidate) console.error('候选 API 未协商关闭回执；本次按进程信号退出，原请求排空状态未确认。');
    child.kill('SIGTERM');
  }
  const timer = setTimeout(terminate, cooperative ? 30000 : 5000);
  try {
    const result = await exited;
    return confirm(result, forced);
  } finally {
    clearTimeout(timer);
  }
}
async function shutdown(code) {
  if (closing) return;
  closing = true;
  watchers.forEach(w => w.watcher.close());
  const results = await Promise.all([...children].map(stop));
  process.exit(results.some(result => !result) ? 1 : code);
}
function launch(args, env, cwd = root, ipc = false) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, windowsHide: true,
    stdio: ipc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit' });
  children.add(child);
  child.once('error', () => { children.delete(child); console.error('开发子进程无法启动：' + args[0]); void shutdown(1); });
  child.once('exit', code => {
    children.delete(child);
    if (!closing && !stopping.has(child)) {
      const candidate = candidateApis.get(child);
      const closed = code === 0 && candidate?.shutdown === 'graceful-v1' && candidate.cleanup === 'complete';
      if (closed) console.log('本次候选 API 的原生命周期已关闭，进程已退出。');
      else console.error('开发子进程已退出：' + args[0] + ' (' + code + ')');
      void shutdown(closed ? 0 : 1);
    }
  });
  return child;
}

function observeCandidateApi(child, lockSha256, port, contextSha256) {
  const candidate = { lockSha256, port, contextSha256, contextReceipt: false };
  candidateApis.set(child, candidate);
  // 终端可先通知子进程；从创建起保存关闭回执，不能等父进程收到信号后才开始监听。
  const stopped = message => {
    if (message?.lockSha256 !== lockSha256 || message.port !== port
      || message.contextSha256 !== undefined && message.contextSha256 !== contextSha256
      || candidate.contextReceipt && message.contextSha256 !== contextSha256) return;
    if (message.type === 'zelo-candidate-api-control' && message.shutdown === 'graceful-v1') {
      candidate.shutdown = message.shutdown;
      candidate.contextReceipt ||= contextSha256 !== undefined && message.contextSha256 === contextSha256;
      return;
    }
    if (message.type !== 'zelo-candidate-api-stopped') return;
    if (message.cleanup === 'incomplete') candidate.cleanup = 'incomplete';
    else if (message.cleanup === 'complete' && candidate.cleanup !== 'incomplete') candidate.cleanup = 'complete';
  };
  child.on('message', stopped);
  child.once('exit', () => child.off('message', stopped));
}

function waitForCandidateApi(child, lockSha256, port, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const candidate = candidateApis.get(child);
    const matchesContext = message => message.contextSha256 === candidate.contextSha256
      || message.contextSha256 === undefined && !candidate.contextReceipt;
    let settled = false;
    // 冷启动包括固定包读取与 Nest 装配。预算只限制本次等待，不能代替实际监听回执或自动重试。
    const timer = setTimeout(() => finish(Error(`${timeoutMs / 1000} 秒内未收到本次候选 API 的监听回执；本次启动尚未确认，子进程将成对关闭。`)), timeoutMs);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', listening);
      child.off('disconnect', disconnected);
      child.off('exit', disconnected);
      child.off('error', disconnected);
      if (error) reject(error); else resolve({ elapsedMs: Math.round(performance.now() - started) });
    }
    function disconnected() { finish(Error('本次候选 API 在确认监听前结束。')); }
    function listening(message) {
      if (message?.type === 'zelo-candidate-api-control') {
        if (message.lockSha256 !== lockSha256 || message.port !== port || message.shutdown !== 'graceful-v1' || !matchesContext(message))
          finish(Error('候选 API 的关闭通道与所选锁、上下文、端口或协议不一致。'));
        return;
      }
      if (message?.type !== 'zelo-candidate-api-listening') return;
      if (message.shutdown !== undefined && message.shutdown !== 'graceful-v1') {
        finish(Error('候选 API 返回未知的进程关闭协议。'));
        return;
      }
      const matched = message.lockSha256 === lockSha256 && message.port === port && matchesContext(message);
      if (matched) {
        candidate.shutdown = message.shutdown;
        candidate.contextReceipt ||= candidate.contextSha256 !== undefined && message.contextSha256 === candidate.contextSha256;
      }
      finish(matched ? undefined : Error('候选 API 监听回执与所选锁、上下文或端口不一致。'));
    }
    child.on('message', listening);
    child.once('disconnect', disconnected);
    child.once('exit', disconnected);
    child.once('error', disconnected);
  });
}

function developmentCandidate(selected) {
  const publicAi = !selected.baseline, verifier = require('./dev-workspace-ai.cjs');
  const directory = publicAi ? require('./rental-host-activation.cjs').candidateDirectory(selected.candidate)
    : require('./rental-platform-baseline.cjs').platformBaselineDirectory(selected.candidate);
  return { verifier, publicAi, directory };
}

/** 每次在新进程使用实际启动选项核固定产物。数据库地址先由 settings 检查，再替换为离线地址。 */
function verifyCandidateLaunch(selected, env, web, apiConfiguration) {
  return run(['scripts/dev-workspace-ai.cjs', selected.candidate, ...(web ? ['--web'] : []),
    ...(selected.baseline ? ['--baseline'] : []), ...(apiConfiguration ? ['--startup-configuration'] : []),
    ...(selected.standardConversations === 'required' ? ['--require-standard-conversations'] : [])], { ...env, ...offline });
}

async function develop(command, selected, sourceStartupTimeoutMs) {
  const web = command !== 'api';
  const { publicAi, verifier, directory } = selected ? developmentCandidate(selected) : {};
  const profile = verifier?.candidateProfile(directory);
  const env = settings(verifier, web, directory, publicAi);
  const apiEntry = profile ? path.join(directory, publicAi ? profile.apiEntry : profile.ordinaryEntry)
    : 'apps/crm-api/dist-collaboration/rental-collaboration-main.js';
  let apiProcess, webProcess;
  const webDirectory = profile ? path.join(directory, profile.web) : 'apps/crm-admin';
  const startWeb = () => launch([path.join(root, 'node_modules/vite/bin/vite.js'), webDirectory, '--config', path.join(webDirectory, 'vite.config.ts'),
    '--configLoader', 'runner', '--mode', profile?.webMode ?? 'monorepo',
    '--host', '127.0.0.1', '--port', env.REACT_ADMIN_PORT, '--strictPort'], env, directory);
  if (selected) {
    const { readOrdinary } = require('./package-rental-host.cjs');
    const { contextFile } = require('./rental-host-activation.cjs');
    const contextPath = path.join(directory, contextFile);
    const readDigest = file => hash(readOrdinary(file, 8 * 1024 * 1024));
    const materialDigests = new Map([...new Set([env.RENTAL_DEPLOYMENT_LOCK, env.CORE_DEPLOYMENT_LOCK, contextPath])]
      .map(file => [file, readDigest(file)]));
    const requireStartupMaterials = () => {
      for (const [file, digest] of materialDigests) if (readDigest(file) !== digest)
        throw Error('启动期间固定候选的部署锁或运行上下文已变化。');
    };
    await verifyCandidateLaunch(selected, env, web, command !== 'admin');
    if (closing) return;
    requireStartupMaterials();
    if (command !== 'admin') {
      const lockSha256 = materialDigests.get(env.RENTAL_DEPLOYMENT_LOCK), contextSha256 = materialDigests.get(contextPath);
      apiProcess = launch([apiEntry], { ...env, CORE_DEPLOYMENT_LOCK: env.RENTAL_DEPLOYMENT_LOCK,
        ZELO_DEV_API_LOCK_SHA256: lockSha256, ZELO_DEV_API_CONTEXT_SHA256: contextSha256,
        ZELO_DEV_API_CONTROL: 'graceful-v1' }, root, true);
      observeCandidateApi(apiProcess, lockSha256, Number(env.API_PORT), contextSha256);
      const listening = await waitForCandidateApi(apiProcess, lockSha256, Number(env.API_PORT), selected.startupTimeoutMs);
      if (closing) return;
      requireStartupMaterials();
      if (apiProcess.connected && candidateApis.get(apiProcess).shutdown !== 'graceful-v1') apiProcess.disconnect();
      if (!candidateApis.get(apiProcess).contextReceipt)
        console.log('旧候选仅提供同锁监听回执；运行上下文已由监督器前后核对，API 未提供上下文回执。');
      console.log(`本次候选 API 已监听：${env.API_PROXY_TARGET}（启动等待 ${listening.elapsedMs} ms）`);
    }
    if (web) webProcess = startWeb();
    console.log(`已核对固定候选：${directory}`);
    return;
  }
  const preparationStartedAt = performance.now();
  const sourceSelection = sourceCoreSelection();
  if (command === 'admin') {
    dependencies();
    if (!fs.existsSync(receiptFile)) throw Error('先执行 npm run dev:prepare，准备同仓 Client 和完整包。');
  }
  sourceSelection.requireConfigurationUnchanged();
  if (command !== 'admin') {
    const { inputs, signature } = sourceBuildInputs(sourceSelection);
    let attemptedInput = signature();
    let timer, changeObservedAt, pending = false, busy = true;
    const readSourceLockDigest = () => hash(require('./package-rental-host.cjs').readOrdinary(env.RENTAL_DEPLOYMENT_LOCK, 8 * 1024 * 1024));
    async function startSourceApi(expectedInput, timing) {
      sourceSelection.requireConfigurationUnchanged();
      const lockSha256 = readSourceLockDigest();
      // 可变源码收据不是固定运行上下文，只协商本次准备锁及同一应用的监听/关闭通道。
      const child = launch([apiEntry], { ...env, ZELO_DEV_API_LOCK_SHA256: lockSha256,
        ZELO_DEV_API_CONTEXT_SHA256: undefined, ZELO_DEV_API_CONTROL: 'graceful-v1' }, root, true);
      apiProcess = child;
      observeCandidateApi(child, lockSha256, Number(env.API_PORT));
      try {
        const listening = await waitForCandidateApi(child, lockSha256, Number(env.API_PORT), sourceStartupTimeoutMs);
        if (closing) return;
        sourceSelection.requireConfigurationUnchanged();
        if (readSourceLockDigest() !== lockSha256) throw Error('普通源码 API 启动期间准备锁已变化。');
        pending = signature() !== expectedInput;
        if (candidateApis.get(child).shutdown !== 'graceful-v1')
          throw Error('普通源码 API 未确认原生命周期关闭通道，停止启动。');
        // 监听回执只属于这一个子进程；后继源码、取消或过时进程不能成为本轮就绪证据。
        if (pending || closing || apiProcess !== child || child.exitCode !== null || child.signalCode !== null || !child.connected) return;
        changeObservedAt = undefined; // 已复核为同一输入的重复事件不遗留到下一次真实改动。
        console.log(`本次源码 API 已监听：${env.API_PROXY_TARGET}（启动等待 ${listening.elapsedMs} ms）`);
        console.log(JSON.stringify({ type: 'zelo-source-api-ready', trigger: timing.trigger, clock: 'monotonic', t0: timing.t0,
          elapsedMs: Math.round(performance.now() - timing.startedAt), startupMs: listening.elapsedMs,
          supervisorPid: process.pid, pid: child.pid, port: Number(env.API_PORT), lockSha256, buildInputSha256: expectedInput }));
      } catch (error) {
        if (!closing) {
          const cooperative = candidateApis.get(child).shutdown === 'graceful-v1';
          const stopped = await stop(child);
          if (!cooperative || !stopped) {
            console.error('普通源码 API 启动未确认：' + error.message);
            await shutdown(1);
          }
        }
        throw error;
      }
    }
    async function stopSourcePair() {
      const cooperative = !apiProcess || candidateApis.get(apiProcess)?.shutdown === 'graceful-v1';
      const stopped = await Promise.all([stop(apiProcess), stop(webProcess)]);
      if (!cooperative || stopped.some(result => !result)) {
        console.error('普通源码 API 排空或退出未确认，停止重建及重启。');
        await shutdown(1);
        return false;
      }
      apiProcess = undefined;
      webProcess = undefined;
      return true;
    }
    async function rebuild() {
      if (closing) return;
      if (busy) { pending = true; return; }
      const timing = { trigger: 'rebuild', startedAt: changeObservedAt ?? performance.now(),
        t0: changeObservedAt === undefined ? 'input-recheck' : 'watch-observed' };
      changeObservedAt = undefined;
      let input;
      try { input = signature(); }
      catch (error) { console.error('无法核定开发源码：' + error.message); return; }
      // 同一次保存可收到多批文件事件；只有输入字节变动才停服重建。
      // 失败输入也只构建一次；重复文件事件不能形成失败重建循环。
      if (input === attemptedInput) return;
      attemptedInput = input;
      busy = true;
      try {
        if (!await stopSourcePair()) return;
        if (closing) return;
        sourceSelection.requireConfigurationUnchanged();
        await build();
        // 编译过程中确有后继修改，继续构建后继，不启动混合产物。
        if (signature() !== input) { pending = true; return; }
        sourceSelection.requireConfigurationUnchanged();
        if (!closing) {
          await startSourceApi(input, timing);
          if (web && !pending && !closing) webProcess = startWeb();
        }
      }
      catch (error) { console.error('API 保持停止，修正源码后自动重试：' + error.message); }
      finally { busy = false; if (pending) { pending = false; void rebuild(); } }
    }
    for (const input of inputs) {
      const source = path.join(root, input);
      if (!fs.existsSync(source) || watchers.some(w => w.source === source)) continue;
      const watcher = fs.watch(source, { recursive: fs.statSync(source).isDirectory() }, () => {
        // T0 是本批首个监听回调的单调时刻，并非编辑器保存时间；含后续防抖、排空及完整准备。
        // 没有监听事件而由摘要发现的后继输入另标 input-recheck，不补造观察时间。
        changeObservedAt ??= performance.now();
        clearTimeout(timer); timer = setTimeout(() => void rebuild(), 500);
      });
      watcher.on('error', error => { console.error('开发源码监听失败：' + error.message); void shutdown(1); });
      watchers.push({ source, watcher });
    }
    // 首次构建前就固定输入并开始监听。否则构建期间的保存会被当成已编译版本，
    // 后置摘要也无法发现不同项目实际读取了不同时刻的源码。
    try {
      let prepared = false;
      try { await build(); prepared = true; }
      catch (error) {
        if (closing || signature() === attemptedInput) throw error;
        console.error('首次构建期间输入变化，继续核定后继源码：' + error.message);
      }
      if (closing) return;
      sourceSelection.requireConfigurationUnchanged();
      pending = signature() !== attemptedInput;
      if (!pending) {
        if (!prepared) throw Error('首次构建未完成，停止启动。');
        if (!fs.existsSync(receiptFile)) throw Error('源码准备未返回完整包收据，停止启动。');
        await startSourceApi(attemptedInput, { trigger: 'initial', t0: 'preparation-start', startedAt: preparationStartedAt });
        if (web && !pending && !closing) webProcess = startWeb();
      }
    } finally { busy = false; }
    if (pending) { pending = false; await rebuild(); }
  }
  if (command === 'admin' && !closing) webProcess = startWeb();
  console.log(`当前源码：${root}\n后台：http://127.0.0.1:${env.REACT_ADMIN_PORT}（Vite 源码 HMR）\nAPI：http://127.0.0.1:${env.API_PORT}（源码构建/监听）`);
}
const previousCoreArchiveUsage = ' [--previous-core-archive <Core-ID=绝对 TGZ> ...]';
const usage = '用法：dev-workspace.cjs prepare|start|admin|api|check|migration-status|migrate\n'
  + '普通准备恢复：dev-workspace.cjs recover-source-preparation --check | --rollback --journal-sha256 <检查所得完整 SHA256>\n'
  + `旧底座：dev-workspace.cjs check-platform-baseline [--source-commit <固定观察器提交 SHA> | --observer-tree <本地观察器源码树 SHA>] [--previous-rental-package <原 Rental TGZ>]${previousCoreArchiveUsage}\n`
  + '只读采集：dev-workspace.cjs capture-platform-baseline --name <名称> --lock-sha256 <实际 v1 锁 SHA256> '
  + `[(--source-commit <固定提交 SHA> | --observer-tree <本地观察器源码树 SHA>) [--previous-rental-package <原 Rental TGZ>]${previousCoreArchiveUsage} | `
  + `--platform-baseline <已采用候选> | --previous-lock <标准 v1 锁绝对 JSON> [--platform-archive <绝对 TGZ>]${previousCoreArchiveUsage}]\n`
  + '普通 v1 候选：dev-workspace.cjs prepare-platform-baseline --candidate <名称> --baseline <绝对 JSON> --source-commit <完整 SHA> '
  + `[--platform-baseline <已采用普通候选> | [--previous-rental-package <原 Rental TGZ>]${previousCoreArchiveUsage}]\n`
  + '普通 v1 前进 Rental：dev-workspace.cjs prepare-rental-baseline --candidate <名称> --platform-baseline <已采用普通候选> --baseline <绝对 JSON> --source-commit <完整 SHA>\n'
  + '普通 v1 候选：dev-workspace.cjs check|start|admin|api --platform-baseline <名称>\n'
  + '开发 API 冷启动：源码及固定候选的 start|api 可加 --startup-timeout-ms <45000–180000>；默认 45000，始终等待同锁同端口 IPC 回执\n'
  + '公共 AI：dev-workspace.cjs prepare --ai public --candidate <名称> --previous-lock <绝对 JSON> --baseline <绝对 JSON> '
  + `[--platform-archive <绝对 TGZ>]${previousCoreArchiveUsage} --rental-client <绝对 index.d.ts> --source-commit <完整 SHA>\n`
  + '公共 AI：dev-workspace.cjs check|admin --ai public --candidate <名称>\n'
  + '公共 AI 启动：dev-workspace.cjs start|api --ai public --candidate <名称> [--standard-conversations required]\n'
  + '启动前配置：dev-workspace.cjs check-startup --ai public --candidate <名称> [--standard-conversations required]，或 check-startup --platform-baseline <名称>\n'
  + '增量材料：dev-workspace.cjs migration-plan --ai public --candidate <名称> [--baseline <重采基线绝对 JSON>]\n'
  + '只读数据库观察：dev-workspace.cjs activation-db-status --ai public --candidate <名称> --lock-sha256 <实际 v3 锁 SHA256>';

function namedArguments(args, names, optional = [], allowCoreArchives = false) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index], value = args[index + 1];
    if (!value || value.startsWith('--')) throw Error(usage);
    if (allowCoreArchives && flag === '--previous-core-archive') {
      (parsed.previousCoreArchives ??= []).push(value);
      continue;
    }
    if (!Object.hasOwn(names, flag) || Object.hasOwn(parsed, names[flag])) throw Error(usage);
    parsed[names[flag]] = value;
  }
  if (Object.values(names).some(name => !parsed[name] && !optional.includes(name))) throw Error(usage);
  return parsed;
}

const baselineOptions = { '--candidate': 'candidate', '--baseline': 'baseline', '--source-commit': 'sourceCommit' };
function baselineArguments(args, rentalUpgrade = false) {
  const parsed = namedArguments(args, rentalUpgrade ? { ...baselineOptions, '--platform-baseline': 'installed' }
    : { ...baselineOptions, '--platform-baseline': 'installed', '--previous-rental-package': 'previousRentalPackage' },
    rentalUpgrade ? [] : ['installed', 'previousRentalPackage'], !rentalUpgrade);
  if (!path.isAbsolute(parsed.baseline) || !/\.json$/iu.test(parsed.baseline) || !/^[0-9a-f]{40}$/u.test(parsed.sourceCommit)) throw Error(usage);
  if (parsed.installed && (parsed.previousRentalPackage || parsed.previousCoreArchives?.length))
    throw Error('已采用普通候选须使用其固定的全部 Core，不能再选择旧开发归档');
  return parsed;
}

function requireStartupTimeout(parsed) {
  if (parsed.startupTimeoutMs !== undefined) {
    if (!/^[1-9][0-9]*$/u.test(parsed.startupTimeoutMs)
      || Number(parsed.startupTimeoutMs) < 45000 || Number(parsed.startupTimeoutMs) > 180000)
      throw Error('--startup-timeout-ms 须为 45000–180000 的整数毫秒数，只改变本次监听回执的等待预算');
    parsed.startupTimeoutMs = Number(parsed.startupTimeoutMs);
  }
  return parsed;
}

function activationArguments(command, args) {
  if (!args.length) return undefined;
  const startupOptions = ['start', 'api'].includes(command) ? { '--startup-timeout-ms': 'startupTimeoutMs' } : {};
  if (args[0] === '--platform-baseline' && ['check', 'check-startup', 'start', 'admin', 'api'].includes(command))
    return requireStartupTimeout({ ...namedArguments(args, { '--platform-baseline': 'candidate', ...startupOptions }, ['startupTimeoutMs']), baseline: true });
  if (args[0] !== '--ai' || args[1] !== 'public'
    || !['prepare', 'check', 'check-startup', 'start', 'admin', 'api', 'migration-plan', 'activation-db-status'].includes(command)) throw Error(usage);
  const parsed = namedArguments(args.slice(2), command === 'prepare' ? { ...baselineOptions,
    '--previous-lock': 'previousLock', '--platform-archive': 'platformArchive', '--rental-client': 'rentalClient' }
    : { '--candidate': 'candidate', ...startupOptions, ...(command === 'migration-plan' ? { '--baseline': 'baselineProof' } : {}),
      ...(command === 'activation-db-status' ? { '--lock-sha256': 'databaseLockSha256' } : {}),
      ...(['check-startup', 'start', 'api'].includes(command) ? { '--standard-conversations': 'standardConversations' } : {}) },
    ['platformArchive', 'baselineProof', 'standardConversations', 'startupTimeoutMs'], command === 'prepare');
  if (command === 'prepare' && (!/^[0-9a-f]{40}$/u.test(parsed.sourceCommit)
    || !['previousLock', 'baseline', 'rentalClient'].every(name => path.isAbsolute(parsed[name]))
    || !/\.json$/iu.test(parsed.previousLock) || !/\.json$/iu.test(parsed.baseline)
    || parsed.platformArchive && (!path.isAbsolute(parsed.platformArchive) || !/\.tgz$/iu.test(parsed.platformArchive)))) throw Error(usage);
  if (parsed.baselineProof && (!path.isAbsolute(parsed.baselineProof) || !/\.json$/iu.test(parsed.baselineProof))) throw Error(usage);
  if (command === 'activation-db-status' && !/^[a-f0-9]{64}$/u.test(parsed.databaseLockSha256)) throw Error(usage);
  if (parsed.standardConversations !== undefined && parsed.standardConversations !== 'required') throw Error(usage);
  return requireStartupTimeout(parsed);
}

async function main() {
  const command = process.argv[2] ?? 'start';
  const args = process.argv.slice(3);
  if (command === '--help' && !args.length) { console.log(usage); return; }
  if (command === 'recover-source-preparation') {
    const options = args.length === 1 && args[0] === '--check' ? {}
      : args.length === 3 && args[0] === '--rollback' && args[1] === '--journal-sha256' && /^[a-f0-9]{64}$/u.test(args[2])
        ? { rollback: true, journalSha256: args[2] } : undefined;
    if (!options) throw Error(usage);
    const result = require('./development-workspace-publication.cjs').recoverSourcePreparation(root, options);
    console.log(JSON.stringify(result));
    if (result.status === 'source-preparation-pending') process.exitCode = 1;
    return;
  }
  // 保留原构建子进程生命周期；tsc 同步编译不能阻塞父启动器处理停止与清理。
  if (command === 'compile-collaboration') { compileCollaboration(args); return; }
  if (command === 'materialize') {
    const options = namedArguments(args, { '--build-input-sha256': 'buildInputSha256', '--compiled-sha256': 'compiledSha256' },
      ['buildInputSha256', 'compiledSha256']);
    if (options.buildInputSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(options.buildInputSha256)) throw Error('编译输入摘要须为完整 SHA-256');
    if (options.compiledSha256 !== undefined && (!options.buildInputSha256 || !/^[a-f0-9]{64}$/u.test(options.compiledSha256)))
      throw Error('编译产物摘要须与源码输入摘要配对');
    preparePackages(options.buildInputSha256, options.compiledSha256);
    return;
  }
  if (command === 'check-platform-baseline') {
    const names = { '--previous-rental-package': 'previousRentalPackage', '--source-commit': 'sourceCommit', '--observer-tree': 'observerTree' };
    const options = namedArguments(args, names, Object.values(names), true);
    const result = require('./rental-platform-baseline.cjs').inspectLegacyPlatformBaseline(options);
    console.log(JSON.stringify(result));
    if (!result.next) process.exitCode = 1;
    return;
  }
  if (command === 'prepare-platform-baseline') {
    console.log(JSON.stringify(await require('./rental-platform-baseline.cjs').preparePlatformBaseline(baselineArguments(args))));
    return;
  }
  if (command === 'prepare-rental-baseline') {
    console.log(JSON.stringify(await require('./rental-platform-baseline.cjs').prepareRentalBaseline(baselineArguments(args, true))));
    return;
  }
  if (command === 'capture-platform-baseline') {
    const options = namedArguments(args, { '--name': 'name', '--lock-sha256': 'lockSha256', '--platform-baseline': 'installed',
      '--previous-lock': 'previousLock', '--platform-archive': 'platformArchive', '--source-commit': 'sourceCommit',
      '--observer-tree': 'observerTree', '--previous-rental-package': 'previousRentalPackage' },
      ['installed', 'previousLock', 'platformArchive', 'sourceCommit', 'observerTree', 'previousRentalPackage'], true);
    console.log(JSON.stringify(await require('./rental-platform-baseline.cjs').capturePlatformBaseline(options)));
    return;
  }
  const sourceStartup = ['start', 'api'].includes(command) && args[0] === '--startup-timeout-ms'
    ? requireStartupTimeout(namedArguments(args, { '--startup-timeout-ms': 'startupTimeoutMs' })) : undefined;
  const activation = sourceStartup ? undefined : activationArguments(command, args);
  if (command === 'prepare' && activation) {
    const { prepareActivation } = require('./rental-host-activation.cjs');
    console.log(JSON.stringify(await prepareActivation(activation)));
  }
  else if (command === 'prepare') await build();
  else if (activation && ['check', 'migration-plan'].includes(command)) await run(['scripts/dev-workspace-ai.cjs', activation.candidate,
    ...(activation.baseline ? ['--baseline'] : []), command === 'migration-plan' ? '--migration-plan' : '--web',
    ...(activation.baselineProof ? ['--baseline-proof', activation.baselineProof] : [])], offline);
  else if (activation && command === 'activation-db-status') await run(['scripts/dev-workspace-ai.cjs', activation.candidate,
    '--database-lock-sha256', activation.databaseLockSha256], offline);
  else if (activation && command === 'check-startup') {
    const { verifier, publicAi, directory } = developmentCandidate(activation);
    await verifyCandidateLaunch(activation, settings(verifier, true, directory, publicAi), true, true);
  }
  else if (command === 'check') {
    const selection = sourceCoreSelection();
    dependencies();
    console.log('同仓 workspace、实际依赖链接与 Core 选择通过：' + selection.coreOrder.join(', '));
  }
  else if (['start', 'admin', 'api'].includes(command)) await develop(command, activation, sourceStartup?.startupTimeoutMs);
  else if (['migration-status', 'migrate'].includes(command)) {
    const selection = sourceCoreSelection();
    if (!fs.existsSync(receiptFile)) throw Error('先执行 dev:prepare，迁移不会自动准备或重置数据库。');
    const { readSourcePreparedData } = require('./rental-platform-baseline.cjs');
    const prepared = readSourcePreparedData();
    const env = settings();
    selection.requireUnchanged();
    let executionError;
    try {
      await run(['node_modules/prisma/build/index.js', 'migrate', command === 'migrate' ? 'deploy' : 'status',
        '--schema', path.join(target, 'schema.prisma')], env);
    } catch (error) { executionError = error; }
    try {
      selection.requireUnchanged();
      const current = readSourcePreparedData();
      if (current.lockSha256 !== prepared.lockSha256 || current.receiptSha256 !== prepared.receiptSha256
        || current.files.size !== prepared.files.size || [...prepared.files].some(([file, bytes]) => !current.files.has(file) || !bytes.equals(current.files.get(file))))
        throw Error('原迁移命令执行期间准备材料已变化；须核原账与实际结构，不能据此重发迁移。');
    } catch (error) {
      if (executionError) throw new AggregateError([executionError, error],
        '原迁移命令失败且材料复核未通过；保留现场并核原账，不自动重发。', { cause: executionError });
      throw error;
    }
    if (executionError) throw executionError;
  } else throw Error(usage);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void shutdown(0));
if (require.main === module) main().catch(error => { console.error(error.message); void shutdown(1); });
module.exports = { dependencies, preparePackages };
