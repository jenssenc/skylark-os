/** 单包静态诊断的唯一结果模型。只收平台规则文案和相对位置；不转发待查值、异常或代码。 */
import { CORE_CONTRACT_VERSION, CorePackagePathSchema } from "./manifest";
import { isPrivatePackagePath } from "./package-directory";

export const RULES = {
  "DOC-MANIFEST": "manifest.ts", "DOC-SQL": "blueprint.ts", "DOC-AUTH": "http.ts",
  "DOC-IDEMPOTENCY": "server-sdk.ts", "DOC-OPENAPI": "resource.ts", "DOC-UI-TOKEN": "admin.ts", "DOC-AI-SAFETY": "ai.ts"
} as const;
export type Rule = keyof typeof RULES;
export type Scope = "all" | "server" | "gui" | "ai";
export type At = { file: string; line?: number; column?: number; field?: string };
export type Finding = At & { code: Rule; ruleSummary: string; fixHint: string; referencePath: string;
  severity: "error" | "warning"; trace: string[]; affected: string[] };
export type Gap = At & { code: Rule; reason: string; required: boolean; kind: "missing_evidence" | "parse_failed" | "runtime" | "unresolved" };
export const rulesVersion = "zelo-core-doctor-1";
export function publicPath(file: string) {
  return CorePackagePathSchema.safeParse(file).success && !isPrivatePackagePath(file)
    && !/(?:^|\/)(?:docs|output|\.\w+)(?:\/|$)/i.test(file) && /^[\p{L}\p{N}._@/ -]+$/u.test(file) ? file : "[file]";
}
export function location(file: string, text: string, offset: number): At {
  const before = text.slice(0, offset);
  return { file, line: before.split("\n").length, column: offset - before.lastIndexOf("\n") };
}
export function label(at: At) {
  return publicPath(at.file) + (at.line ? ":" + at.line + ":" + at.column : "") + (at.field ? "#" + at.field : "");
}
const codeList = Object.keys(RULES) as Rule[];
export class Diagnostics {
  private readonly found = new Map<string, Finding>();
  private readonly gaps = new Map<string, Gap>();
  private readonly skipped = new Map<Rule, string>();
  readonly selected: Set<Rule>;
  constructor(readonly scope: Scope) {
    this.selected = new Set<Rule>(scope === "all" ? codeList : scope === "gui" ? ["DOC-UI-TOKEN"]
      : scope === "ai" ? ["DOC-MANIFEST", "DOC-AI-SAFETY", "DOC-AUTH", "DOC-IDEMPOTENCY"]
      : codeList.filter(code => code !== "DOC-UI-TOKEN" && code !== "DOC-AI-SAFETY"));
  }
  skip(code: Rule, reason: string) { this.skipped.set(code, reason); }
  issue(code: Rule, at: At, ruleSummary: string, fixHint: string, severity: Finding["severity"] = "error",
    trace: At[] = [], affected: At[] = [], referencePath = "packages/core-contracts/src/" + RULES[code]) {
    if (!this.selected.has(code)) return;
    const key = JSON.stringify([code, label(at), ruleSummary]);
    const item: Finding = this.found.get(key) ?? { code, ...at, file: publicPath(at.file), severity, ruleSummary, fixHint,
      referencePath, trace: [...trace, at].map(label), affected: [] };
    item.affected = [...new Set([...item.affected, ...affected.map(label)])].sort();
    this.found.set(key, item);
  }
  gap(code: Rule, at: At, reason: string, kind: Gap["kind"] = "missing_evidence", required = kind !== "runtime") {
    if (!this.selected.has(code)) return;
    this.gaps.set(JSON.stringify([code, label(at), reason]), { code, ...at, file: publicPath(at.file), kind, required, reason });
  }
  report(inputs: { files: string[]; digest: string; version?: string; root: string; source?: string; host?: string }) {
    const issues = Array.from(this.found.values()), gaps = Array.from(this.gaps.values());
    const coverage = codeList.map(code => {
      const reason = this.skipped.get(code);
      const status = !this.selected.has(code) ? "not_selected" : issues.some(i => i.code === code && i.severity === "error")
        ? "error" : gaps.some(g => g.code === code && g.kind === "parse_failed") ? "parse_failed"
        : gaps.some(g => g.code === code && g.required) ? "missing_evidence" : reason ? "not_applicable" : "checked";
      return { code, status, ...(status === "not_applicable" && { reason }) };
    });
    const ok = !issues.some(i => i.severity === "error") && !gaps.some(i => i.required);
    return { format: rulesVersion, contractVersion: CORE_CONTRACT_VERSION, scope: this.scope, ok,
      complete: ok && this.scope === "all", inputs, coverage, issues, gaps };
  }
}
export type DoctorReport = ReturnType<Diagnostics["report"]>;

/** 文本、CI 和 JSON 都消费已投影结果，不再读取原输入。 */
export function renderDoctorReport(r: DoctorReport) {
  const { root, version, files, digest, source, host } = r.inputs;
  return [r.format + " · 合同 " + r.contractVersion + " · " + r.scope + (r.ok ? " 所选静态检查通过" : " 所选静态检查未通过"),
    root + " · 包版本 " + (version ?? "未核") + " · " + files.length + " 份材料 · " + digest,
    ...(source ? ["来源 " + source] : []), ...(host ? ["宿主 " + host] : []),
    ...r.coverage.map(c => c.code + " " + c.status + (c.reason ? "：" + c.reason : "")),
    ...r.issues.flatMap(i => [label(i) + " [" + i.severity + " " + i.code + "] " + i.ruleSummary,
      "  " + i.fixHint + " · " + i.referencePath, "  " + i.trace.join(" → "),
      ...(i.affected.length ? ["  影响：" + i.affected.join("、")] : [])]),
    ...r.gaps.map(g => label(g) + " [" + g.code + " " + g.kind + (g.required ? " 必需" : " 待核") + "] " + g.reason),
    "已读取：" + files.join("、")].join("\n");
}
