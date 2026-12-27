'use strict';
/** 把 dev:prepare 的同一个 Rental 归档交给独立宿主，重新核包和迁移。不剪裁三 Core 锁，不授权发行。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCoreArchive } = require('@rental-os/core-contracts/archive');
const { createPublicPlatformDataPlan } = require('@rental-os/platform-api/data-plan');
const { createRentalDeploymentFiles } = require('../../apps/rental-api/dist/prepare-deployment.js');
const { readSourceDevelopmentReceipt } = require('../../scripts/rental-platform-baseline.cjs');

function workspaceInputs() {
  const { previous: { platform: release, cores }, coreArchives } = readSourceDevelopmentReceipt();
  const pin = cores.find(entry => entry.manifest.id === 'rental');
  assert.ok(pin && coreArchives.has('rental'));
  const { files: coreFiles } = readCoreArchive(fs.readFileSync(coreArchives.get('rental')), pin.sha256);
  const { migrationNames, data } = createPublicPlatformDataPlan();
  const root = path.resolve(__dirname, '../../apps/platform-api');
  return { release, pin, coreFiles,
    publicSchema: fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8'),
    publicMigrations: migrationNames.map((name, i) => ({ name, sql: fs.readFileSync(path.join(root, data.migrations[i].file)) })) };
}

module.exports = function rentalWorkspaceDeployment() {
  const input = workspaceInputs();
  const { pin, coreFiles } = input;
  const { files, lock } = createRentalDeploymentFiles(input);
  assert.deepEqual(lock.cores, [pin]);
  return { files, lock, coreFiles };
};

// 常规 dev:prepare 已为 CRM 生成公共 AI 数据包和独占 Client，未构建选装 Rental AI 宿主。
// 只编译同版新装数据入口到演练目录，复用原部署工厂，不加载运行时或启动模型。
module.exports.freshAi = function freshAi(directory) {
  const input = workspaceInputs(), source = input.release.source;
  const api = path.resolve(__dirname, '../../apps/rental-api');
  const client = path.join(api, 'generated/client-ai');
  const config = path.join(directory, 'tsconfig.json');
  fs.mkdirSync(directory);
  fs.writeFileSync(config, JSON.stringify({ extends: path.join(api, 'tsconfig.json'), include: [], exclude: [],
    files: [path.join(api, 'src/ai-fresh-deployment.ts')], compilerOptions: { outDir: directory, declaration: false,
      noEmitOnError: true, paths: { '@prisma/client': [path.join(client, 'index.d.ts')] } } }), { flag: 'wx' });
  require('node:child_process').execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', config],
    { stdio: 'inherit', timeout: 120000, env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory } });
  const { createFreshRentalAiDeployment } = require(path.join(directory, 'ai-fresh-deployment.js'));
  const { RENTAL_AI_EXTENSION_FILES, createFreshRentalAiDataObservation } = require(path.join(directory, 'ai-data-extension.js'));
  const { PUBLIC_AI_DATA_FILES } = require('@rental-os/ai-native-data/public-data');
  const { createPublicAiDataRelease } = require('@rental-os/ai-native-data/public-data-package');
  const read = (base, names) => new Map(names.map(name => [name, fs.readFileSync(path.join(base, name))]));
  const dataRoot = path.resolve(__dirname, '../../packages/ai-native-data');
  const publicAi = createPublicAiDataRelease({ source, files: read(dataRoot, ['LICENSE', 'README.public.md',
    ...PUBLIC_AI_DATA_FILES.map(item => item.file), ...['public-data', 'public-data-package', 'public-postgres-data']
      .flatMap(name => ['dist/' + name + '.js', 'dist/' + name + '.d.ts'])]) });
  const extension = { source, files: read(api, RENTAL_AI_EXTENSION_FILES.map(item => item.file)) };
  const { lock, files } = createFreshRentalAiDeployment({ ...input, publicAi, extension });
  const schema = files.get('schema.prisma').toString().replace('"../generated/client"', '"../../generated/client-ai"');
  const { samePrismaSchema } = require('../../scripts/build-selected-prisma.cjs');
  assert.ok(samePrismaSchema(fs.readFileSync(path.join(client, 'schema.prisma'), 'utf8'), schema), '选装 Client 与新装锁不一致');
  const rental = require('@rental-os/rental-core/postgres-data').createRentalPostgresDataPlan();
  const platform = createPublicPlatformDataPlan(rental.publicForeignKeys);
  const observe = createFreshRentalAiDataObservation({ lock, platform, rental, publicAiFiles: publicAi.files, extension });
  const migrations = new Map();
  for (const [file, bytes] of files) {
    const entry = /^migrations\/([^/]+)\/migration\.sql$/u.exec(file);
    if (entry) migrations.set(entry[1], bytes);
  }
  return { migrations, observe };
};
