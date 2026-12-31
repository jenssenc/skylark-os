/** 面向原宿主的可见范围、撤权和停新核验，不读取客户端保存的授权。 */
import { isDeepStrictEqual as equal } from "node:util";
import type { ComplianceWrite } from "./testing-types";
import { evidence, Observations } from "./testing-observation";

export async function scopes(o: Observations, container: boolean) {
  const f = o.fixtures;
  for (const scope of ["owner", "member", "tenant", "container", "location", "customer", "supplier", "relationship"] as const) {
    const view = f.views[scope];
    if (!view) {
      o.missing(scope, scope === "owner" || scope === "member" || scope === "tenant"
        || (scope === "container" ? container : f.required?.includes(scope) === true));
      continue;
    }
    await o.observe(scope + ".sample", async () => view, {}, sample => evidence(sample.list.expected)
      && evidence(sample.detail.expected) && (scope === "owner" || !equal(sample.detail.expected, f.views.owner.detail.expected)));
    for (const field of ["list", "detail", "page", "search", "counts", "summary", "export", "attachment"] as const) {
      const probe = view[field], path = scope + "." + field;
      if (probe) await o.read(path, probe);
      else o.missing(path, field === "list" || field === "detail" || f.required?.includes(field) === true);
    }
    const denied = view.forbidden;
    await o.expect(scope + ".foreign.detail", denied.detail, "read", [401, 403, 404]);
    await o.expect(scope + ".foreign.receipt", denied.receipt, "read", [200, 401, 403, 404]);
    await o.expect(scope + ".foreign.write", denied.write, "write", [401, 403, 404]);
  }
}

export async function accessChecks(o: Observations, op: ComplianceWrite, result: unknown, initialization: boolean) {
  const f = o.fixtures, a = f.access;
  const state = async (path: string, mode: Awaited<ReturnType<typeof a.current>>) =>
    o.observe(path, () => a.current(), {}, value => value === mode);
  for (const mode of ["noGrant", "noAssignment", "noAction", "revoked", "roleDisabled"] as const) {
    await state(mode + ".before", "enabled");
    await o.read(mode + ".allowed", a.read);
    try {
      await a.change(mode);
      await state(mode + ".current", mode);
      const r = a.refused[mode];
      await o.expect(mode + ".write", r.write, "write", [401, 403]);
      await o.expect(mode + ".read", r.read, "read", [200, 401, 403, 404]);
      if (r.receipt) await o.expect(mode + ".receipt", { request: op.receipt, expected: r.receipt }, "read", [200, 401, 403, 404]);
      else await o.original(mode + ".receipt", op, result);
    } finally { await a.change("enabled"); }
    await state(mode + ".restored", "enabled");
  }
  if (f.configuration) {
    await o.read("configuration.administrator", f.configuration.administrator);
    await o.expect("configuration.member", f.configuration.member, "write", [401, 403]);
    await o.expect("configuration.notReady", f.configuration.notReady, "write", [403, 409, 503]);
    await o.expect("configuration.alreadyBound", f.configuration.alreadyBound, "write", [409]);
  } else o.missing("configuration", initialization || f.required?.includes("configuration") === true);

  for (const target of ["member", "core", "space", "object", "revision"] as const) {
    const client = f.client?.[target];
    if (!client) { o.missing("client." + target, f.required?.includes("client") === true); continue; }
    for (const step of ["current", "switched", "lateResponse", "back", "offline", "restored", "denied"] as const)
      await o.read("client." + target + "." + step, client[step]);
  }
}

export async function lifecycle(o: Observations, op: ComplianceWrite, result: unknown, other: boolean) {
  const life = o.fixtures.lifecycle;
  await o.observe("accepting", () => life.current(), {}, s => s === "accepting");
  await o.read("history", life.history);
  await o.original("receipt", op, result);
  try {
    await life.change("stopped");
    await o.observe("stopped", () => life.current(), {}, s => s === "stopped");
    await o.expect("stopped.write", life.stoppedWrite, "write", [403, 409, 503]);
    if (life.stoppedHistory) await o.expect("stopped.history", { request: life.history.request,
      expected: life.stoppedHistory }, "read", [200, 403, 404, 503]);
    else await o.read("stopped.history", life.history);
    if (life.stoppedReceipt) await o.expect("stopped.receipt", { request: op.receipt,
      expected: life.stoppedReceipt }, "read", [200, 403, 404, 503]);
    else await o.original("stopped.receipt", op, result);
    await o.read("stopped.login", life.login);
    await o.read("stopped.settings", life.settings);
    if (life.otherCore) await o.read("stopped.otherCore", life.otherCore);
    else o.missing("stopped.otherCore", other);
  } finally { await life.change("accepting"); }
  await o.observe("reopened", () => life.current(), {}, s => s === "accepting");
  await o.read("reopened.history", life.history);
  await o.original("reopened.receipt", op, result);
}
