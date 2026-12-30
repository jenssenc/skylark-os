/** 受信 Core 的岗位协作声明。只描述角色、成果交接和模板上限，不注册执行器，
 * 不替代原技能、工具、审批、授权、原收据或计量。浏览器和服务器共用同一结构。 */
import { z } from "zod";
import { CoreArtifactHashSchema, CoreIdSchema } from "./manifest";
import { CoreReleaseVersionSchema } from "./version";
import { CorePageDescriptorSchema, CorePageTextSchema } from "./admin";

export const CORE_AI_COLLABORATION_VERSION = 1;
const localId = CorePageDescriptorSchema.shape.id;
const identity = { id: localId, version: CoreReleaseVersionSchema };
const audience = z.enum(["operator", "staff", "client"]);
const pin = { ...identity, digest: CoreArtifactHashSchema };
export const CoreAiCollaborationReferenceSchema = z.object({ coreId: CoreIdSchema, ...pin }).strict();
export type CoreAiCollaborationReference = z.infer<typeof CoreAiCollaborationReferenceSchema>;

const node = z.object({
  id: localId,
  role: CoreAiCollaborationReferenceSchema,
  required: z.boolean(),
  dependsOn: z.array(localId).max(63),
}).strict();

const key = (value: { id: string; version: string }) => JSON.stringify([value.id, value.version]);
const reference = (value: CoreAiCollaborationReference) => JSON.stringify([value.coreId, value.id, value.version]);
function duplicates<T>(items: T[], by: (value: T) => string) {
  return new Set(items.map(by)).size !== items.length;
}
const distinct = <T extends z.ZodType<string>>(schema: T, max: number, min = 0) =>
  z.array(schema).min(min).max(max).refine(values => new Set(values).size === values.length, "声明不能重复");

export const CoreAiCollaborationTemplateSchema = z.object({
  ...identity,
  title: CorePageTextSchema,
  audience,
  purpose: localId,
  coordinator: localId,
  nodes: z.array(node).min(1).max(64),
  maxConcurrent: z.number().int().min(1).max(64),
  supplementsPerRole: z.number().int().min(0).max(63),
}).strict().superRefine((template, context) => {
  const { nodes, coordinator } = template;
  const issue = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
  if (nodes.length > 64) return;
  const byId = new Map(nodes.map((entry, index) => [entry.id, { entry, index }]));
  if (byId.size !== nodes.length || duplicates(nodes, item => reference(item.role)))
    issue(["nodes"], "模板内节点或同一提供方的角色版本重复");
  if (!byId.get(coordinator)?.entry.required) issue(["coordinator"], "须指定一个必需的负责人节点");
  if (template.maxConcurrent > nodes.length) issue(["maxConcurrent"], "并发上限不能超过节点数");
  // 所有分支都要回到负责人；沿成果依赖检查，不把专业角色视作下一级委派人。
  const visiting = new Set<string>(), done = new Set<string>();
  function visit(id: string) {
    const item = byId.get(id);
    if (!item || done.has(id)) return;
    const { entry, index } = item;
    visiting.add(id);
    const used = new Set<string>();
    entry.dependsOn.forEach((parent, at) => {
      const path = ["nodes", index, "dependsOn", at];
      if (used.has(parent) || !byId.has(parent)) issue(path, "依赖节点重复或未声明");
      // 负责人可以汇总部分成果；必需专业节点不能把可省略的成果作为前置。
      else if (entry.id !== coordinator && entry.required && !byId.get(parent)!.entry.required)
        issue(path, "必需专业节点不能依赖可选节点");
      else if (visiting.has(parent)) issue(path, "角色依赖成环");
      else visit(parent);
      used.add(parent);
    });
    visiting.delete(id);
    done.add(id);
  }
  visit(coordinator);
  if (done.size !== nodes.length) issue(["nodes"], "每个专业节点都须向负责人直接或间接交付");
});
export type CoreAiCollaborationTemplate = z.infer<typeof CoreAiCollaborationTemplateSchema>;

/** 由原 AI 贡献入口传入四个正式 schema，避免回引入口或复制能力、工具和技能结构。
 * 读能力即允许的原数据来源。试算、草稿和提交逐项显式声明；审批及核回沿原能力。 */
export function createCoreAiCollaborationSchema<C extends z.ZodType<{ id: string; version: string }>,
  T extends z.ZodTypeAny, P extends z.ZodTypeAny, S extends z.ZodTypeAny>(
  capability: C, tool: T, preset: P, originalSchema: S
) {
  const binding = z.object({
    capability, tool, digest: CoreArtifactHashSchema,
    effectLevel: z.enum(["read", "simulate", "draft", "commit"]),
  }).strict();
  const role = z.object({
    ...identity,
    assistantId: localId, preset,
    audiences: distinct(audience, 3, 1),
    purpose: localId,
    scopeKind: z.enum(["tenant", "container"]),
    /** 本 Core 可用；只明确开放给列出的其他 Core。 */
    consumers: distinct(CoreIdSchema, 100),
    capabilities: z.array(binding).min(1).max(128),
    /** 输入只接收列明的成果版本。输出由提供方的原 schema 校验，不接收路径或脚本。 */
    accepts: z.array(CoreAiCollaborationReferenceSchema).max(64),
    output: z.object({ ...pin, schema: originalSchema }).strict(),
  }).strict();
  return z.object({
    version: z.literal(CORE_AI_COLLABORATION_VERSION),
    roles: z.array(role).max(64),
    templates: z.array(CoreAiCollaborationTemplateSchema).max(64),
  }).strict().superRefine(({ roles, templates }, context) => {
    const issue = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
    if (!roles.length && !templates.length) issue([], "未提供角色或模板时请省略协作声明");
    if (duplicates(roles, key)) issue(["roles"], "同一提供方不能重复声明同名同版角色");
    if (duplicates(templates, key)) issue(["templates"], "同一提供方不能重复声明同名同版模板");
    const outputs = new Map<string, string>();
    roles.forEach((item, index) => {
      const selected = new Set<string>();
      item.capabilities.forEach(({ capability }, at) => {
        if (!capability || selected.has(key(capability)))
          issue(["roles", index, "capabilities", at], "角色须引用明确且不重复的能力版本");
        else selected.add(key(capability));
      });
      if (duplicates(item.accepts, reference)) issue(["roles", index, "accepts"], "接收的成果版本重复或摘要冲突");
      if (!item.output) return issue(["roles", index, "output"], "须声明成果版本");
      const id = key(item.output);
      if (outputs.has(id) && outputs.get(id) !== item.output.digest)
        issue(["roles", index, "output", "digest"], "同一成果版本的摘要不一致");
      outputs.set(id, item.output.digest);
    });
  });
}
