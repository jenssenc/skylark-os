/** 定时计划与事件共用原AsyncJob执行链。计划游标、稳定触发键和实例在同一事务提交；停用不回滚旧事实。 */
import { AutomationRuleDefinitionSchema, type AutomationRuleDefinition, type AutomationSchedule } from "@rental-os/core-contracts/automation";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import type { AutomationQueue } from "./queue";
import { insertJobs } from "./pending-jobs";
import { dueAutomationSchedule } from "./schedule";
import { AUTOMATION_TRANSACTION_OPTIONS, AutomationTenantUnavailableError, lockAutomationTenant, parseAutomationJson,
  type AutomationTransaction, type StoredAutomationRuleVersion } from "./store";

type ScheduledVersion = StoredAutomationRuleVersion & { scheduleCursor: Date | null; now: Date };

async function enqueueDue(transaction: AutomationTransaction, version: ScheduledVersion, schedule: AutomationSchedule,
  limits: AutomationRuleDefinition["limits"]) {
  const cursor = version.scheduleCursor ?? version.publishedAt;
  const { occurrences } = dueAutomationSchedule(schedule, cursor.toISOString(), version.now.toISOString());
  if (!occurrences.length) return 0;
  const jobs = occurrences.map(({ at }) => ({
    version, limits, overlap: schedule.overlap, scheduledFor: new Date(at), eventId: null,
    triggerKey: requestFingerprint({ schedule: at, request: "original" })
  }));
  const existing = await transaction.$queryRaw<Array<{ triggerKey: string }>>`
    SELECT "triggerKey" FROM automation_executions
    WHERE "tenantId" = ${version.tenantId} AND "ruleId" = ${version.ruleId} AND "ruleVersion" = ${version.version}
      AND "triggerKey" = ANY(${jobs.map(job => job.triggerKey)}::char(64)[])`;
  const registered = new Set(existing.map(row => row.triggerKey));
  const inserted = await insertJobs(transaction, version.tenantId, jobs.filter(job => !registered.has(job.triggerKey)));
  return inserted.length;
}

export class AutomationScheduler<Tx extends AutomationTransaction = AutomationTransaction> {
  constructor(private readonly queue: AutomationQueue<Tx>, private readonly collectPlatform?:
    (transaction: Tx, tenantId: string, definition: AutomationRuleDefinition) => Promise<number>) {}
  async runOnce(tenantId: string | null = null): Promise<{ examined: number; created: number; collected: number }> {
    const candidates = await this.queue.database.$transaction(async transaction => await transaction.$queryRaw<Array<{ tenantId: string; id: string }>>`
      SELECT r."tenantId", r."id" FROM automation_rules r JOIN automation_tenants t ON t."tenantId" = r."tenantId"
      JOIN "Tenant" tenant ON tenant."id" = r."tenantId" AND tenant."status"::text = 'active'
      JOIN automation_rule_versions v ON v."tenantId" = r."tenantId" AND v."ruleId" = r."id" AND v."version" = r."publishedVersion"
      WHERE r."enabled" = TRUE AND t."paused" = FALSE AND (CAST(${tenantId} AS TEXT) IS NULL OR r."tenantId" = ${tenantId})
        AND (v."definition"->'trigger'->>'kind' = 'schedule'
          OR (${!!this.collectPlatform} AND v."definition"->'trigger'->>'kind' = 'platform_event'))
        AND (r."scheduleCursor" IS NULL OR r."scheduleCursor" < ((CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC') - INTERVAL '5 seconds'))
      ORDER BY r."scheduleCursor", r."tenantId", r."id" LIMIT 20`, AUTOMATION_TRANSACTION_OPTIONS);
    let created = 0, collected = 0, unavailable = false;
    for (const candidate of candidates) {
      try {
        const result = await this.queue.database.$transaction(async transaction => {
          await lockAutomationTenant(transaction, candidate.tenantId);
          const controls = await transaction.$queryRaw<Array<{ paused: boolean | number }>>`
            SELECT "paused" FROM automation_tenants WHERE "tenantId" = ${candidate.tenantId} FOR UPDATE`;
          if (controls.length !== 1) throw new Error("automation_tenant_controls_missing");
          if (controls[0].paused) return { created: 0, collected: 0 };
          // 候选选出后可能已被另一轮推进。锁内再核原间隔，早开始、晚得锁的事务不能回拨游标。
          const [version] = await transaction.$queryRaw<ScheduledVersion[]>`
            SELECT v.*, r."scheduleCursor", (CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC') AS "now"
            FROM automation_rules r LEFT JOIN automation_rule_versions v
              ON v."tenantId" = r."tenantId" AND v."ruleId" = r."id" AND v."version" = r."publishedVersion"
            WHERE r."tenantId" = ${candidate.tenantId} AND r."id" = ${candidate.id} AND r."enabled" AND r."publishedVersion" IS NOT NULL
              AND (r."scheduleCursor" IS NULL OR r."scheduleCursor" < ((CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC') - INTERVAL '5 seconds'))
            FOR UPDATE OF r`;
          if (!version) return { created: 0, collected: 0 };
          if (version.version == null) throw new Error("automation_rule_version_missing");
          const definition = AutomationRuleDefinitionSchema.parse(parseAutomationJson(version.definition));
          if (requestFingerprint(definition) !== version.definitionHash) throw new Error("automation_rule_integrity_invalid");
          const result = { created: 0, collected: 0 };
          if (definition.trigger.kind === "platform_event" && this.collectPlatform) {
            result.collected = await this.collectPlatform(transaction, version.tenantId, definition);
          } else if (definition.trigger.kind === "schedule") {
            result.created = await enqueueDue(transaction, version, definition.trigger.schedule, definition.limits);
          } else return result;
          // 游标与计划查询使用同一事务时间，始终以 UTC 写入无时区列。
          await transaction.$executeRaw`UPDATE automation_rules SET "scheduleCursor" = (CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC')
            WHERE "tenantId" = ${version.tenantId} AND "id" = ${version.ruleId}`;
          return result;
        }, AUTOMATION_TRANSACTION_OPTIONS);
        created += result.created; collected += result.collected;
      } catch (error) {
        // 已选中后冻结/失权只结束本候选事务；不推进失败游标，也不影响本批其他租户。
        if (!(error instanceof AutomationTenantUnavailableError || error instanceof ForbiddenException || error instanceof UnauthorizedException))
          unavailable = true;
      }
    }
    // 未知读库/结构/提交错误保留失败结果。固定20项处理完后只报告一个脱敏错误，不重试或假报全部成功。
    if (unavailable) throw new Error("automation_scheduler_unavailable");
    return { examined: candidates.length, created, collected };
  }
}
