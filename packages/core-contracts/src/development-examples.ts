/** 公开源码把同版参考实现放在工作区外。随包文档固定到 Git 时仍需定位原文件。 */
export const builderSkill = ".agents/skills/zelo-core-builder/SKILL.md";
export const exampleRoots = ["packages/example-tickets-core", "packages/example-records-core",
  "apps/example-tickets-api", "apps/example-tickets-admin"];

const locations = exampleRoots.map(source => ({ source, example: "examples/" + source.split("/")[1] }));

export function examplePath(path: string, to: "source" | "example"): string {
  const from = to === "source" ? "example" : "source";
  const root = locations.find(location => path === location[from] || path.startsWith(location[from] + "/"));
  return root ? root[to] + path.slice(root[from].length) : path;
}
