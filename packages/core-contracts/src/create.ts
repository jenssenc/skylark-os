/** 包内直接生成命令；只读固定公开材料并创建新 Core，stdout 返回 JSON。 */
import { readFileSync } from "node:fs";
import { CoreScaffoldError, createCoreProject, planCoreProject } from "./scaffold";

const usage = "用法：node packages/core-contracts/dist/create.js [--plan | --expect-plan <已查看计划摘要>] [--from-blueprint <蓝图.json> [--add-blueprint]] --workspace <固定底座目录> --target packages/<目录> --id <Core-ID> --package <npm包名> --platform-source <底座来源JSON>";
try {
  const args = process.argv.slice(2), options = new Map<string, string>();
  if (args.length === 1 && args[0] === "--help") process.stdout.write(`${usage}\n`);
  else {
    const required = ["--workspace", "--target", "--id", "--package", "--platform-source"];
    const allowed = new Set([...required, "--expect-plan", "--plan", "--from-blueprint", "--add-blueprint"]);
    for (let index = 0; index < args.length; index++) {
      const key = args[index];
      if (!allowed.has(key) || options.has(key)) throw new Error(usage);
      const value = key === "--plan" || key === "--add-blueprint" ? "yes" : args[++index];
      if (!value || value.startsWith("--")) throw new Error(usage);
      options.set(key, value);
    }
    const preview = options.has("--plan");
    if (required.some(key => !options.has(key)) || preview && options.has("--expect-plan")) throw new Error(usage);
    const input = { workspace: options.get("--workspace")!, target: options.get("--target")!,
      coreId: options.get("--id")!, packageName: options.get("--package")!,
      fromBlueprint: options.get("--from-blueprint"), addBlueprint: options.has("--add-blueprint") ? true as const : undefined,
      platformSource: JSON.parse(readFileSync(options.get("--platform-source")!, "utf8")) };
    const result = preview ? planCoreProject(input) : createCoreProject(input, options.get("--expect-plan"));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch (error) {
  console.error(JSON.stringify(error instanceof CoreScaffoldError ? { code: error.code, module: "core-scaffold", file: error.file,
    field: error.field, reason: error.message, repair: "按错误字段修正来源、标识或空目标目录，然后重新 --plan；不会覆盖已有文件" }
    : { code: "create_unavailable", module: "core-scaffold", file: "create", field: "arguments", reason: "无法解析命令或公开来源资料", repair: usage }));
  process.exitCode = 1;
}
