/** 固定发行选择与原引用的浏览器合同。只解析来源身份，不下载、解包或授予取包和部署权。 */
import { z } from "zod";
import { CORE_ARCHIVE_LIMITS } from "./archive-limits";
import { CoreArtifactHashSchema, CoreIdSchema, CoreSourceSchema } from "./manifest";
import { CoreReleaseVersionSchema } from "./version";

export const GitHubCoreRepositorySchema = z.string().regex(/^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$(?![\s\S])/)
  .refine(value => !value.endsWith(".git") && ![".", ".."].includes(value.split("/").at(-1)!), "使用https://github.com/owner/repo仓库地址，不带.git后缀");
const selectionFields = {
  repository: GitHubCoreRepositorySchema, coreId: CoreIdSchema, version: CoreReleaseVersionSchema, tag: z.string().min(1).max(160),
  visibility: z.literal("private").optional()
};
const validTag = (value: { coreId: string; version: string; tag: string }) =>
  value.tag === `v${value.version}` || value.tag === `${value.coreId}/v${value.version}`;
const tagMessage = "Tag使用v<版本>；同仓多个Core使用<Core ID>/v<版本>";
export const GitHubCoreReleaseSelectionSchema = z.object(selectionFields).strict().refine(validTag, tagMessage);
export type GitHubCoreReleaseSelection = z.infer<typeof GitHubCoreReleaseSelectionSchema>;
const remoteId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const GitHubCoreReleasePinSchema = z.object({
  ...selectionFields,
  commit: CoreSourceSchema.shape.commit,
  releaseId: remoteId,
  assetId: remoteId,
  repositoryId: remoteId.optional(),
  sha256: CoreArtifactHashSchema,
  size: z.number().int().positive().max(CORE_ARCHIVE_LIMITS.totalBytes)
}).strict().refine(value => validTag(value) && (value.visibility === "private") === (value.repositoryId !== undefined),
  `${tagMessage}；私有发行必须绑定实际仓库 ID，公开发行不带私有字段`);
export type GitHubCoreReleasePin = z.infer<typeof GitHubCoreReleasePinSchema>;
