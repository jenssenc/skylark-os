/** 仅比较合成样本。失败报告不带回包、异常消息、原键或主体资料。 */
import { isDeepStrictEqual as equal } from "node:util";
import type { ComplianceCounts, ComplianceDenial, ComplianceFixtures, ComplianceGroupReport,
  ComplianceOperation, ComplianceRead, ComplianceReply } from "./testing-types";

const fields = ["commands", "reads", "writes", "receipts", "events", "consumed"] as const;
const zero: ComplianceCounts = { reads: 0, commands: 0, writes: 0, receipts: 0, events: 0, consumed: 0 };
type Check = ComplianceGroupReport["checks"][number];
export const success = (reply: ComplianceReply) => Number.isInteger(reply.status) && reply.status >= 200 && reply.status < 300;
export function evidence(value: unknown) {
  if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
  return value !== undefined && value !== null && value !== "";
}

/** 每个请求前后从独立连接取累计数。观察失败不重调命令；计数回退也不能证明零效果。 */
export class Observations {
  constructor(readonly fixtures: ComplianceFixtures, readonly report: ComplianceGroupReport) {}

  missing(path: string, required = true) {
    this.report.checks.push({ path, status: required ? "unverified" : "not_applicable" });
  }

  private async snapshot() {
    const value = await this.fixtures.counts?.();
    if (!value || fields.some(k => !Number.isSafeInteger(value[k]) || value[k] < 0)) return;
    return { ...value };
  }

  async observe<T>(path: string, work: () => Promise<T>, expected: Partial<ComplianceCounts>,
    verify: (value: T, check: Check) => boolean, http = false): Promise<T> {
    const check: Check = { path, status: "unverified" };
    this.report.checks.push(check);
    const before = await this.snapshot();
    if (!before) throw new Error("observation");
    let value: T;
    try { value = await work(); }
    finally {
      const after = await this.snapshot();
      if (!after) throw new Error("observation");
      const delta = { ...zero };
      for (const key of fields) delta[key] = after[key] - before[key];
      check.delta = delta;
      check.status = "failed";
    }
    if (http && value && typeof value === "object" && "status" in value && typeof value.status === "number"
      && Number.isInteger(value.status) && value.status >= 100 && value.status <= 599) check.code = value.status;
    const delta = check.delta;
    // 恢复可能先刷新会话再查原单；额外读取可见，但所有写请求必须逐次匹配。
    if (fields.some(k => k === "reads" ? delta.reads < (expected.reads ?? 0) : delta[k] !== (expected[k] ?? 0))
      || !verify(value, check)) throw new Error("mismatch");
    check.status = "passed";
    return value;
  }

  async read(path: string, probe: ComplianceRead) {
    const expected = structuredClone(probe.expected);
    await this.observe(path, () => probe.request(), { reads: 1 }, r => success(r) && expected !== undefined && equal(r.body, expected), true);
  }

  async expect(path: string, probe: ComplianceDenial, kind: "read" | "write", codes: readonly number[]) {
    const expected = structuredClone(probe.expected);
    await this.observe(path, () => probe.request(), kind === "write" ? { commands: 1 } : { reads: 1 },
      reply => codes.includes(reply.status) && equal(expected, reply), true);
  }

  async original(path: string, operation: ComplianceOperation, result: unknown) {
    await this.read(path, { request: () => operation.receipt(), expected: result });
  }
}
