/** 纯配置校验：不读环境文件、连接数据库、登记准入或执行迁移。 */
import { CORE_CONTRACT_VERSION, CoreDeploymentLockSchema, type CoreDeploymentLock } from "@rental-os/core-contracts";

export type CrmDeploymentMode = "crm" | "crm-multimodal";

export function crmDeploymentMode(args: readonly string[]): CrmDeploymentMode {
  if (!args.length) return "crm";
  if (args.length === 1 && args[0] === "--multimodal") return "crm-multimodal";
  throw new Error("仅支持单 CRM 或显式 --multimodal 组合");
}

export function selectCrmDeployment(input: CoreDeploymentLock, mode: CrmDeploymentMode = "crm") {
  const lock = CoreDeploymentLockSchema.parse(input);
  const crm = lock.cores.find(pin => pin.manifest.id === "crm");
  const combined = mode === "crm-multimodal";
  if (!crm || lock.cores.length !== (combined ? 2 : 1) || lock.dataCapabilities?.length
    || combined && !lock.cores.some(pin => pin.manifest.id === "multimodal")
    || lock.cores.some(pin => pin.manifest.scope.kind !== "tenant"))
    throw new Error(combined ? "组合宿主须选择同版租户范围的 CRM 和多式联运，不能混入其他 Core 或 AI 数据能力"
      : "此宿主须且仅选择租户范围的 CRM Core；其他 Core 或 AI 数据能力需独立受控组合");
  return crm;
}

export function requireCrmRuntime(lock: CoreDeploymentLock, nodeVersion = process.versions.node, mode: CrmDeploymentMode = "crm"): void {
  selectCrmDeployment(lock, mode);
  if (lock.platform.versions.node !== nodeVersion || lock.platform.versions.contract !== CORE_CONTRACT_VERSION)
    throw new Error("CRM 部署锁与当前 Node 或 Core 合同版本不一致");
}

export function crmListenOptions(environment: Readonly<Record<string, string | undefined>>) {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const raw = environment[key];
    if (raw !== undefined && !/^\d+$/.test(raw)) throw new Error(`${key} 须为十进制非负整数`);
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${key} 超出允许范围`);
    return value;
  };
  return { port: integer("API_PORT", 3000, 1, 65535),
    trustProxyHops: integer("TRUST_PROXY_HOPS", 0, 0, Number.MAX_SAFE_INTEGER) };
}
