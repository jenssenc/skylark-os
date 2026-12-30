/** 只读蓝图审阅；默认 Markdown，--json 返回同一结论。0 声明通过，1 冲突或无效，2 参数错误。 */
import { resolve } from "node:path";
import { BlueprintError, readBlueprint, renderBlueprintReview, reviewBlueprint } from "./blueprint-review";
import { CorePackagePathSchema } from "./manifest";
import { ordinaryPackageDirectory } from "./package-directory";

const usage = "用法：blueprint:check <蓝图.json> [--workspace <工作区>] [--before <原蓝图.json>] [--project <存量包目录>] [--json]";
const args = process.argv.slice(2);
const structured = args.includes("--json");
try {
  if (args.length === 1 && args[0] === "--help") process.stdout.write(usage + "\n");
  else {
    const values = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
      const key = args[i].startsWith("--") ? args[i] : "file";
      const value = key === "file" ? args[i] : key === "--json" ? "yes" : args[++i];
      if (!["file", "--workspace", "--before", "--project", "--json"].includes(key) || !value || value.startsWith("--") || values.has(key)) throw Error(usage);
      values.set(key, value);
    }
    const file = values.get("file"), before = values.get("--before"), project = values.get("--project");
    if (!file || project && project !== "." && (!CorePackagePathSchema.safeParse(project).success
        || /(?:^|\/)(?:\.[^/]+|node_modules|docs|output)(?:\/|$)/i.test(project))) throw Error(usage);
    const workspace = ordinaryPackageDirectory(values.get("--workspace") ?? ".");
    const blueprint = readBlueprint(workspace, file);
    const review = reviewBlueprint(blueprint, before ? readBlueprint(workspace, before) : undefined,
      project ? resolve(workspace, project) : undefined);
    process.stdout.write(structured ? JSON.stringify(review) + "\n" : renderBlueprintReview(blueprint, review));
    if (review.status === "conflict") process.exitCode = 1;
  }
} catch (error) {
  const invalid = error instanceof Error && error.message === usage;
  const issues = error instanceof BlueprintError ? error.issues : [{ file: "blueprint", field: invalid ? "arguments" : "project",
    reason: invalid ? usage : "无法核定本地工作区或存量包，请检查目录和链接" }];
  process.stdout.write(structured ? JSON.stringify({ status: "invalid", issues }) + "\n"
    : issues.map(i => i.file + ":" + i.field + "：" + i.reason).join("\n") + "\n");
  process.exitCode = invalid ? 2 : 1;
}
