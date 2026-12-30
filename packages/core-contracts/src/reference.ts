/** 跨模块对象定位；引用不是权限凭证，也不替换原业务的幂等键和历史指纹。 */
import { z } from "zod";
import { CoreIdSchema } from "./manifest";

/** 租约、原操作读取和 Outbox 共用的原值。禁止截断、折叠大小写或把孤立代理项转成替换字符。
 * 仅限执行链；已登记的对象、绑定和各 Core 业务编号仍用各自的合同。 */
export const CoreExecutionIdentifierSchema = z.string().min(1).max(191).regex(/^[^\u0000-\u001f\u007f\ud800-\udfff]+$(?![\s\S])/u);

const id = z.string().min(1).max(200);
export const CoreObjectReferenceSchema = z.object({
  coreId: CoreIdSchema,
  tenantId: id,
  container: z.object({ type: id, id }).strict().optional(),
  objectType: id,
  objectId: id,
  revision: id.optional()
}).strict();
export type CoreObjectReference = z.infer<typeof CoreObjectReferenceSchema>;

/** 元组编码保留字段边界，避免租户/Core/容器含分隔符时发生键碰撞。 */
export function coreObjectKey(input: CoreObjectReference): string {
  const ref = CoreObjectReferenceSchema.parse(input);
  return JSON.stringify([ref.coreId, ref.tenantId, ref.container?.type ?? null,
    ref.container?.id ?? null, ref.objectType, ref.objectId]);
}
