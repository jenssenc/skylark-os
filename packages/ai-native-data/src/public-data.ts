/** Public AI persistence for a fresh installation without a business Core.
 * The mixed 0.1.0 history retains its original receipts and entry points.
 * Reading these assets neither upgrades that history nor grants runtime access. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CoreDataContractSchema, type CoreDataContract } from "@rental-os/core-contracts";
import { composeCorePrismaSchema } from "@rental-os/core-contracts/prisma";

export const BASELINE_PG_PUBLIC_AI_DATA_VERSION = "0.3.0";
export const PUBLIC_AI_DATA_VERSION = "0.3.2";
export const PUBLIC_AI_DATA_OWNER = { kind: "platform-capability", id: "ai-native" } as const;
export const BASELINE_PG_PUBLIC_AI_DATA_FILES = [
  { file: "prisma-public/schema.prisma", sha256: "6576f1c843fdef4068fad22adcdb3c59b1b06cad677dc2d5d6274e913c872072" },
  { file: "prisma-public/20261219000000-pg-initial.sql", sha256: "163ec517537ec038858f1d44f260380010728e097644f14fc9e0cf341572d29c" },
  { file: "prisma-public/provenance.json", sha256: "d2fde4e4f27ab739b90d2a255fe4dfdce413831af6e081ec3fe3d11b49f5b588" }
] as const;
export const PUBLIC_AI_DATA_FILES = [
  ...BASELINE_PG_PUBLIC_AI_DATA_FILES,
  { file: "prisma-public/20261220000000-pg-collaboration.sql", sha256: "5beb98ae42e2586e90a07fcaa1f8a07aef8e05c1c11ab15d9e1a5d79f5c8a156" },
  { file: "prisma-public/collaboration.prisma", sha256: "97f00842e65f9ca5cd4ae49197e14db61f0bb0676af46b81ff60b64f230de5ec" }
] as const;
/** PostgreSQL 17 fresh baseline keeps its exact material list and data version. */
export function publicAiDataFiles(version = PUBLIC_AI_DATA_VERSION) {
  if (version === BASELINE_PG_PUBLIC_AI_DATA_VERSION) return BASELINE_PG_PUBLIC_AI_DATA_FILES;
  if (version !== PUBLIC_AI_DATA_VERSION) throw new Error("不支持的公共 AI 数据版本");
  return PUBLIC_AI_DATA_FILES;
}
export const PUBLIC_AI_DATA_PREREQUISITES = {
  platform: { minInclusive: "0.2.0", maxExclusive: "0.3.0" }, cores: []
} as const;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const initialMigration = {
  id: "ai-native.20261219000000-pg-initial", ...PUBLIC_AI_DATA_FILES[1],
  name: "platform-capability.ai-native.20261219000000-pg-initial"
} as const;
const collaborationMigration = {
  id: "ai-native.20261220000000-pg-collaboration", ...PUBLIC_AI_DATA_FILES[3],
  name: "platform-capability.ai-native.20261220000000-pg-collaboration"
} as const;
const migrations = (version: string) => version === BASELINE_PG_PUBLIC_AI_DATA_VERSION
  ? [initialMigration] : [initialMigration, collaborationMigration];
const contract = (version: string) => CoreDataContractSchema.parse({
  version, readable: { minInclusive: version, maxExclusive: "0.4.0" },
  migrations: migrations(version).map(({ id, file, sha256 }) => ({ id, file, sha256 }))
});

export interface PublicAiDataContribution {
  readonly owner: typeof PUBLIC_AI_DATA_OWNER;
  readonly installation: "fresh-public";
  readonly sha256: string;
  readonly data: CoreDataContract;
  readonly schema: string;
  readonly collaborationSchema?: string;
  readonly migrations: readonly { id: string; file: string; sha256: string; name: string; sql: string }[];
}

export function createPublicAiDataContribution(files: ReadonlyMap<string, Uint8Array>, version = PUBLIC_AI_DATA_VERSION): PublicAiDataContribution {
  const assets = publicAiDataFiles(version);
  const content = new Map<string, string>();
  for (const asset of assets) {
    const bytes = files.get(asset.file);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > 32 * 1024 * 1024 || hash(bytes) !== asset.sha256)
      throw new Error(`公共 AI 固定材料缺失或变化：${asset.file}`);
    content.set(asset.file, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }
  for (const file of files.keys()) if (file.startsWith("prisma-public/") && !content.has(file))
    throw new Error(`公共 AI 目录包含未登记材料：${file}`);
  return Object.freeze({ owner: PUBLIC_AI_DATA_OWNER, installation: "fresh-public", sha256: hash(JSON.stringify(assets)),
    data: contract(version), schema: content.get(assets[0].file)!,
    ...(version === PUBLIC_AI_DATA_VERSION ? { collaborationSchema: content.get(PUBLIC_AI_DATA_FILES[4].file)! } : {}),
    migrations: Object.freeze(migrations(version).map(migration => Object.freeze({ ...migration, sql: content.get(migration.file)! }))) });
}

export function assertPublicAiDataContribution(value: PublicAiDataContribution): void {
  const version = value.data.version, assets = publicAiDataFiles(version), expected = migrations(version);
  if (value.installation !== "fresh-public" || value.sha256 !== hash(JSON.stringify(assets))
    || !isDeepStrictEqual(value.owner, PUBLIC_AI_DATA_OWNER)
    || !isDeepStrictEqual(CoreDataContractSchema.parse(value.data), contract(version))
    || hash(value.schema) !== assets[0].sha256 || value.migrations.length !== expected.length
    || (version === PUBLIC_AI_DATA_VERSION ? !value.collaborationSchema || hash(value.collaborationSchema) !== PUBLIC_AI_DATA_FILES[4].sha256
      : value.collaborationSchema !== undefined))
    throw new Error("公共 AI 数据贡献不是本版固定材料");
  value.migrations.forEach(({ sql, ...metadata }, index) => {
    if (!isDeepStrictEqual(metadata, expected[index]) || hash(sql) !== expected[index].sha256)
      throw new Error("公共 AI 迁移身份或正文变化");
  });
}

/** 受支持的 PG 基线已经包含客户账号、会话绑定和任务读取关系。保留各宿主的独立核验入口。 */
export function assertPublicAiClientAccountData(value: PublicAiDataContribution): void {
  assertPublicAiDataContribution(value);
}

export function assertPublicAiConversationVersionData(value: PublicAiDataContribution): void {
  assertPublicAiDataContribution(value);
}

export function assertPublicAiTaskReadRelationData(value: PublicAiDataContribution): void {
  assertPublicAiDataContribution(value);
}

/** The host contributes its own generator, public models and existing Tenant key. */
export function composePublicAiPrismaSchema(base: string, contribution: PublicAiDataContribution): string {
  assertPublicAiDataContribution(contribution);
  const schema = composeCorePrismaSchema(base, [{ id: "ai-native", schema: contribution.schema, publicRelations: {
    Tenant: ["aiModelConfiguration AiTenantModelConfiguration?", "aiCreditAllowance AiTenantAiAllowance[]",
      "aiCreditRequests AiTenantAiCreditRequest[]", "aiScopes AiScope[]"]
  } }]);
  if (!contribution.collaborationSchema) return schema;
  // 仅在追加包中扩展原模型的反向关系，旧版 schema 与 75 表基线共用原始字节。
  return composeCorePrismaSchema(schema, [{ id: "ai-native", schema: contribution.collaborationSchema, publicRelations: {
    AiScope: ["collaborations AiCollaboration[]", "collaborationPolicies AiCollaborationPolicy[]"],
    AiTask: ['rootCollaborations AiCollaboration[] @relation("CollaborationRoot")',
      'collaborationDispatches AiCollaborationDispatch[] @relation("CollaborationDispatch")']
  } }]);
}

/** Returns pending material only. The host must validate the actual database,
 * full package, deployment lock and migration receipts before applying it. */
export function createPublicAiDataPreparation(baseSchema: string, contribution: PublicAiDataContribution) {
  const schema = composePublicAiPrismaSchema(baseSchema, contribution);
  const files = new Map<string, Uint8Array>([["schema.prisma", Buffer.from(schema)]]);
  for (const item of contribution.migrations) files.set(`migrations/${item.name}/migration.sql`, Buffer.from(item.sql));
  return { status: "prepared" as const, deployment: "pending" as const, installation: contribution.installation,
    data: structuredClone(contribution.data), materialSha256: contribution.sha256,
    prerequisites: structuredClone(PUBLIC_AI_DATA_PREREQUISITES), schema, files };
}
