/** 只在已知成功时验证重放。失应答样本另取原键，丢弃应答以后只运行恢复与观察。 */
import { isDeepStrictEqual as equal } from "node:util";
import type { ComplianceAgent, ComplianceOperation, ComplianceProposal, ComplianceWrite } from "./testing-types";
import { evidence, Observations, success } from "./testing-observation";

async function fresh(o: Observations, path: string, op: ComplianceOperation) {
  await o.observe(path + ".unused", () => op.original(), {}, fact => fact === null && !!op.operationId?.trim()
    && Number.isSafeInteger(op.expectedEvents) && op.expectedEvents >= 0);
}

async function recorded(o: Observations, path: string, op: ComplianceOperation, expected?: unknown) {
  const fact = await o.observe(path + ".business", () => op.original(), {}, item => item?.operationId === op.operationId
    && evidence(item.result) && (expected === undefined || equal(item.result, expected)));
  return structuredClone(fact!.result);
}

export async function allow(o: Observations, path: string, op: ComplianceWrite, concurrent = false) {
  await fresh(o, path, op);
  const replies = await o.observe(path + (concurrent ? ".concurrent" : ".allowed"), async () => {
    // 等两次请求全部退出再取累计数，避免第一项失败后另一项仍在执行。
    const calls = Array.from({ length: concurrent ? 2 : 1 }, async () => op.submit());
    return Promise.allSettled(calls);
  }, { commands: concurrent ? 2 : 1, writes: 1, receipts: 1, events: op.expectedEvents },
  results => results.every(r => r.status === "fulfilled" && success(r.value) && evidence(r.value.body)));
  const result = await recorded(o, path, op);
  await o.observe(path + ".response", async () => replies, {}, values => values.every(r => r.status === "fulfilled" && equal(r.value.body, result)));
  await o.original(path + ".receipt", op, result);
  return result;
}

export async function operationChecks(o: Observations, path: string, create: () => Promise<ComplianceWrite>) {
  const op = await create(), result = await allow(o, path, op, true);
  await o.observe(path + ".repeat", () => op.submit(), { commands: 1 }, r => success(r) && equal(r.body, result), true);
  await o.expect(path + ".conflict", op.conflict, "write", [409]);
  await recorded(o, path + ".unchanged", op, result);
  await o.original(path + ".unchanged.receipt", op, result);
  const delivery = op.delivery;
  if (delivery) {
    let before = await delivery.effects();
    if (!Number.isSafeInteger(before) || before < 0) o.missing(path + ".delivery");
    else for (const step of ["first", "duplicate"]) {
      before = await o.observe(path + ".delivery." + step, async () => {
        await delivery.deliver();
        return delivery.effects();
      }, {}, (after, check) => {
        if (!Number.isSafeInteger(after) || after < 0) return false;
        check.deliveryEffects = after - before;
        return check.deliveryEffects === (step === "first" ? 1 : 0);
      });
    }
  } else o.missing(path + ".delivery", op.expectedEvents > 0 || o.fixtures.required?.includes("delivery") === true);

  const lost = await create();
  await fresh(o, path + ".lost", lost);
  await o.observe(path + ".lost.submit", async () => {
    // 宿主也可能在提交后直接抛出断线。只认独立计数和下面的原业务证据，不以异常推断可重试。
    try { await lost.submit(); } catch { /* 故意丢弃此笔应答 */ }
  },
    { commands: 1, writes: 1, receipts: 1, events: lost.expectedEvents }, () => true);
  const committed = await recorded(o, path + ".lost", lost);
  // 恢复入口缺失时不能用下面的直接读收据代替宿主恢复。
  if (typeof lost.recover === "function")
    await o.read(path + ".lost.recover", { request: () => lost.recover(), expected: committed });
  else o.missing(path + ".lost.recover");
  await o.original(path + ".lost.receipt", lost, committed);
  const a = o.fixtures.access;
  try {
    await a.change("noRead");
    await o.observe(path + ".lost.revocation", () => a.current(), {}, state => state === "noRead");
    await o.expect(path + ".lost.hidden", { request: () => lost.receipt(), expected: a.hiddenReceipt }, "read", [200, 401, 403, 404]);
    await recorded(o, path + ".lost.preserved", lost, committed);
  } finally { await a.change("enabled"); }
  await o.original(path + ".lost.restored", lost, committed);
}

const bound = (pending: ComplianceProposal, current: ComplianceProposal) => current?.state === "approved"
  && current.revision === pending.revision && current.proposalId === pending.proposalId && current.payloadHash === pending.payloadHash;

export async function agentChecks(o: Observations, agent: ComplianceAgent) {
  for (const scenario of ["approved", "pending", "revised", "takeover", "revoked"] as const) {
    const op = await agent.prepare(scenario);
    await fresh(o, scenario, op);
    const pending = structuredClone(await o.observe(scenario + ".proposal", () => op.propose(), {}, p =>
      p?.state === "pending" && !!p.proposalId?.trim() && Number.isSafeInteger(p.revision) && p.revision > 0 && !!p.payloadHash?.trim()));
    const reviewed = scenario === "pending" ? pending : structuredClone(await o.observe(scenario + ".approval",
      () => op.approve(structuredClone(pending)), {}, p => bound(pending, p)));
    if (scenario === "approved") {
      await o.observe(scenario + ".execute", () => op.execute(),
        { commands: 1, consumed: 1, writes: 1, receipts: 1, events: op.expectedEvents }, success, true);
      const result = await recorded(o, scenario, op);
      await o.original(scenario + ".receipt", op, result);
      await o.observe(scenario + ".verify", () => op.verify(), { reads: 1 }, proof =>
        proof.operationId === op.operationId && equal(proof.proposal, reviewed) && equal(proof.result, result));
    } else {
      // 改稿本身可以有业务效果，因此在限制已生效后重新取派发基线。
      const restriction = await agent.restrict(scenario, op, reviewed);
      await o.observe(scenario + ".restriction", async () => restriction.observed, {},
        state => state === (scenario === "takeover" ? "taken_over_by_human" : scenario));
      await o.expect(scenario + ".execute", { request: () => op.execute(), expected: restriction.expected }, "write",
        scenario === "revoked" ? [401, 403] : [403, 409]);
      await o.observe(scenario + ".noReceipt", () => op.original(), {}, fact => fact === null);
    }
  }
}
