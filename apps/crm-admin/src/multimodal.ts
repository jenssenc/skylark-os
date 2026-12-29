/** 由固定包选择器按需加载。单 CRM 的类型检查和运行时均不引用物流包。 */
import type { CoreManifest } from "@rental-os/core-contracts";
import { createMultimodalAdmin } from "@rental-os/multimodal-core/admin";

export function multimodalPages(manifest: CoreManifest, freight: boolean): NonNullable<typeof import("virtual:crm-core-manifest").multimodal> {
  if (manifest.id !== "multimodal" || !manifest.entries.admin || freight && !manifest.entries.ai)
    throw new Error("所选多式联运包未提供对应的后台入口");
  return { manifest, contribution: createMultimodalAdmin({ freight }) };
}
