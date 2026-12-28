/** 只在原 Tenant 锁内批量写入任务和执行关联。调用方已按不可变规则版和原触发键去重。 */
import { randomUUID } from "node:crypto";
import type { AutomationRuleDefinition, AutomationSchedule } from "@rental-os/core-contracts/automation";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { AutomationExecutionReason, AutomationExecutionState } from "@rental-os/platform-contracts/automation";
import { AUTOMATION_POLICY, type AutomationTransaction, type StoredAutomationRuleVersion } from "./store";

export interface Trigger {
  triggerKey: string;
  eventId: string | null;
  scheduledFor: Date | null;
}
export type Outcome = { reason: AutomationExecutionReason; state: AutomationExecutionState };
export type PendingJob = Trigger & {
  version: StoredAutomationRuleVersion;
  limits: AutomationRuleDefinition["limits"];
} & (Outcome | { overlap: AutomationSchedule["overlap"] });

function outcome(job: PendingJob, total: number, waiting: boolean): Outcome {
  if ("state" in job) return job;
  if (waiting || (total > 0 && job.overlap === "skip")) return { state: "skipped", reason: "overlap_skipped" };
  return { state: "queued", reason: "scheduled" };
}

export async function insertJobs(transaction: AutomationTransaction, tenantId: string, jobs: readonly PendingJob[]) {
  if (!jobs.length) return [];
  const counts = await transaction.$queryRaw<Array<{ ruleId: string; total: bigint; waiting: boolean }>>`
    SELECT e."ruleId", COUNT(*) AS "total",
      BOOL_OR(j."status" IN ('queued', 'retry_wait', 'waiting_approval', 'manual')) AS "waiting"
    FROM automation_executions e JOIN "AsyncJob" j ON j."id" = e."id" AND j."tenantId" = e."tenantId"
    WHERE e."tenantId" = ${tenantId} AND j."status" NOT IN ('success', 'failed', 'denied', 'cancelled', 'skipped')
    GROUP BY e."ruleId"`;
  const byRule = new Map(counts.map(row => [row.ruleId, { total: Number(row.total), waiting: row.waiting }]));
  let total = counts.reduce((sum, row) => sum + Number(row.total), 0);
  // 补跑按原计划时间依次裁定重叠。同批前一条排队后占用等待位，跳过的终态只留执行记录。
  const rows = jobs.map(job => {
    const { version, limits, triggerKey, eventId, scheduledFor } = job;
    const { ruleId } = version;
    const current = byRule.get(ruleId) ?? { total: 0, waiting: false };
    const { state, reason } = outcome(job, current.total, current.waiting);
    const terminal = ["success", "failed", "denied", "cancelled", "skipped"].includes(state);
    if (!terminal) {
      if (total >= AUTOMATION_POLICY.tenantBacklog || current.total >= limits.backlog) throw new Error("automation_backlog_capacity");
      total++;
      byRule.set(ruleId, { total: current.total + 1, waiting: true });
    }
    return {
      id: `auto_${randomUUID()}`, ruleId, ruleVersion: version.version, operator: version.delegateUserId,
      state, reason, maxAttempts: limits.maxAttempts, terminal, triggerKey, eventId, scheduledFor: scheduledFor?.toISOString() ?? null,
      actionKey: `automation:${requestFingerprint({ tenantId, ruleId, version: version.version, trigger: triggerKey })}`
    };
  });
  // 只传任务元数据。用 RETURNING 将原任务与执行关联一次写入，重叠计划跳过时仍记录结束时间。
  const inserted = await transaction.$executeRaw`
    WITH pending AS (
      SELECT *, (CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC') AS stamp FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS job(id text, "ruleId" text, "ruleVersion" int, "operator" text, state text, reason text,
          "maxAttempts" int, terminal boolean, "triggerKey" text, "actionKey" text, "eventId" text, "scheduledFor" timestamptz)
    ), created AS (
      INSERT INTO "AsyncJob" ("id", "tenantId", "jobType", "businessType", "status", "attempt", "maxAttempts",
        "scheduledAt", "operator", "payload", "createdAt", "updatedAt", "finishedAt")
      SELECT id, ${tenantId}, 'automation.execute', 'automation', state, 0, "maxAttempts", stamp, "operator",
        jsonb_build_object('format', 'zelo-automation-job-1', 'ruleId', "ruleId", 'ruleVersion', "ruleVersion"),
        stamp, stamp, CASE WHEN terminal THEN stamp END FROM pending RETURNING "id"
    )
    INSERT INTO automation_executions ("id", "tenantId", "ruleId", "ruleVersion", "triggerKey", "actionKey", "eventId", "scheduledFor", "fence", "reason")
    SELECT id, ${tenantId}, "ruleId", "ruleVersion", "triggerKey", "actionKey", "eventId",
      ("scheduledFor" AT TIME ZONE 'UTC'), 0, reason
    FROM pending JOIN created USING (id)`;
  if (inserted !== rows.length) throw new Error("automation_execution_insert_incomplete");
  return rows;
}
