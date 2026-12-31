/** Core 开发期单包合规入口。预检只核原登记；实测只经测试宿主的隔离生命周期和真实业务端口。
 * 不从清单加载代码，也不把缺少装配、缺少观察或 HTTP 成功当作业务执行证据。 */
import { isDeepStrictEqual as equal } from "node:util";
import { CoreHostVersionsSchema } from "./compatibility";
import { CoreManifestSchema } from "./manifest";
import { registerCoreServers, type CoreServerRegistration } from "./server";
import { registerCoreHttpRoutes } from "./http";
import { Observations, evidence, success } from "./testing-observation";
import { accessChecks, lifecycle, scopes } from "./testing-access";
import { agentChecks, allow, operationChecks } from "./testing-operations";
import type { ComplianceFixtures, ComplianceGroup, ComplianceGroupReport, ComplianceWrite,
  CoreComplianceOptions, CoreComplianceReport } from "./testing-types";
export type * from "./testing-types";

const names: ComplianceGroup[] = ["authentication", "scope", "access", "operations", "lifecycle", "agent"];

function register<T>(input: CoreComplianceOptions<T>) {
  const parse = ({ manifest, server, ai }: CoreServerRegistration) => ({ manifest: CoreManifestSchema.parse(manifest), server, ai });
  const main = parse(input), others = (input.others ?? []).map(parse);
  const result = registerCoreServers([main, ...others], CoreHostVersionsSchema.parse(input.host));
  if (!result.ok) return;
  const registration = result.registrations.get(main.manifest.id)!;
  // 已发布的 HTTP 独立适配器不要求再复制一份 AI 声明。仍须绑定同版清单、业务动作与原结果路由。
  const http = input.aiHttp;
  if (http) {
    const { manifest } = registration;
    if (!manifest.entries.ai || manifest.entries.ai !== http.entry) return;
    const routes = registerCoreHttpRoutes([{ manifest, contribution: http.contribution }]);
    if (!routes.ok || !routes.registry.entries.some(r => r.id === http.execute && r.purpose === "business"
      && ["POST", "PUT", "PATCH", "DELETE"].includes(r.method))
      || !routes.registry.entries.some(r => r.id === http.result && r.purpose === "original_receipt")) return;
  }
  return { registration, installed: !!(registration.ai || http), other: others.length > 0 };
}

async function exercise(f: ComplianceFixtures, report: CoreComplianceReport, registration: CoreServerRegistration, other: boolean) {
  const run = async (group: ComplianceGroup, work: (o: Observations) => Promise<void>) => {
    const item = report.groups.find(g => g.group === group)!;
    const o = new Observations(f, item);
    try { await work(o); }
    catch {
      if (!item.checks.some(c => c.status === "failed" || c.status === "unverified")) o.missing("fixture");
    }
    item.status = item.checks.some(c => c.status === "failed") ? "failed"
      : item.checks.some(c => c.status === "unverified") || !item.checks.some(c => c.status === "passed") ? "unverified" : "passed";
  };
  let pilot: { op: ComplianceWrite; result: unknown } | undefined;
  await run("authentication", async o => {
    const op = await f.allow();
    pilot = { op, result: await allow(o, "authenticated", op) };
    for (const name of ["anonymous", "invalid", "expired", "wrongAudience", "externalCustomer"] as const)
      await o.expect(name, f.auth[name], "write", [401, 403]);
  });
  if (!pilot) return;
  const { op, result } = pilot;
  await run("scope", o => scopes(o, registration.manifest.scope.kind === "container"));
  await run("access", o => accessChecks(o, op, result, !!registration.server.initialization));
  await run("operations", async o => {
    await operationChecks(o, "commit", () => f.operations.commit());
    if (f.operations.draft) await operationChecks(o, "draft", () => f.operations.draft!());
    else o.missing("draft", !!f.required?.includes("draft") || !!registration.ai?.capabilities.some(c => c.effectLevel === "draft"));
    if (f.imports) {
      const { preview, duplicate, interrupted, original } = f.imports;
      await o.read("imports.preview", preview);
      await o.observe("imports.duplicate", duplicate.request, { commands: 1 }, r => success(r) && equal(r.body, duplicate.expected), true);
      await o.observe("imports.interrupted", interrupted.request, { commands: 1, writes: 1, receipts: 1, events: original.expectedEvents },
        r => equal(r.body, interrupted.expected), true);
      const saved = await o.observe("imports.business", () => original.original(), {}, fact =>
        fact?.operationId === original.operationId && evidence(fact.result));
      await o.original("imports.receipt", original, saved!.result);
    } else o.missing("imports", !!f.required?.includes("imports"));
  });
  await run("lifecycle", o => lifecycle(o, op, result, other));
  if (report.ai.installed) {
    await run("agent", async o => {
      if (!f.agent) return o.missing("adapter");
      await agentChecks(o, f.agent);
    });
    report.ai.receiptVerified = report.groups.find(g => g.group === "agent")!.checks
      .some(c => c.path === "approved.verify" && c.status === "passed");
  }
}

export async function runCoreComplianceSuite<Storage = never>(options: CoreComplianceOptions<Storage>): Promise<CoreComplianceReport> {
  const groups: ComplianceGroupReport[] = names.map(group => ({ group, status: "unverified", checks: [] }));
  const report: CoreComplianceReport = { coreId: "", version: "", mode: options.sandbox ? "sandbox" : "preflight",
    registration: "invalid", ai: { declared: false, installed: false, receiptVerified: false }, groups, passed: false };
  let selected;
  try {
    const manifest = CoreManifestSchema.parse(options.manifest);
    report.coreId = manifest.id; report.version = manifest.version; report.ai.declared = !!manifest.entries.ai;
    selected = register(options);
  } catch { return report; }
  if (!selected) return report;
  report.registration = "valid";
  report.ai.installed = selected.installed;
  if (!report.ai.installed) groups.find(g => g.group === "agent")!.status = "not_applicable";
  const sandbox = options.sandbox;
  if (!sandbox) return report;
  const { registration, other } = selected;
  let started = false, finished = false;
  try {
    await sandbox.withIsolatedStorage(async storage => {
      if (started) throw new Error("sandbox");
      started = true;
      const fixtures = await sandbox.seedFixtures(storage, registration);
      await exercise(fixtures, report, registration, other);
      finished = true;
    });
  } catch {
    report.sandboxError = finished ? "cleanup" : "setup";
    return report;
  }
  if (!finished) report.sandboxError = "setup";
  for (const item of groups) if (!item.checks.length && item.status === "unverified")
    item.checks.push({ path: "allowed.required", status: "unverified" });
  report.passed = finished && report.ai.receiptVerified && groups.every(g => g.status === "passed");
  return report;
}
