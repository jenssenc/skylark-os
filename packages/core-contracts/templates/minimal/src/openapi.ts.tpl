/** 包内发布原片段；独立文档供同版合同检查器与实际模块逐路由对照。 */
import { coreResourceOpenApi } from "@rental-os/core-contracts/resource";
import { CORE_ID, CORE_VERSION } from "./contracts";
import { items } from "./http";

export function createOpenApi() { return coreResourceOpenApi(items); }
export function createCoreApiDocument() {
  const { paths, schemas } = createOpenApi();
  return { openapi: "3.0.3", info: { title: CORE_ID, version: CORE_VERSION }, paths,
    components: { schemas, securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } } };
}
