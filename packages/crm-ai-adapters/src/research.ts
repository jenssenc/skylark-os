/** 把本人确认的计划交给原公共 Task。只驱动本次刚创建的首个 Run，重复提交和断线核对只观察原结果。 */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { createPublicTenantTaskAuthority } from '@rental-os/ai-native-server/public-tenant-task-authority';
import { createAiBodyStorageDatabase } from '@rental-os/ai-native-server/task-persistence';
import type { SecretBox } from '@rental-os/platform-server/secret-box';
import { createAiTaskTransactionBoundary } from '@rental-os/ai-native-server/task-transactions';
import { AiTaskRepositoryError } from '@rental-os/ai-native-server/task-errors';
import { createCrmAgentResearchTaskSource } from '@rental-os/crm-core/ai';
import { CrmError, CrmResearchReceiptSchema, CrmAgentResearchRunLimitsSchema } from '@rental-os/crm-core/contracts';
import type { CrmHttpApplication } from '@rental-os/crm-core/nest';

type TaskSource = Parameters<typeof createCrmAgentResearchTaskSource>[0];
type Authority = Parameters<typeof createPublicTenantTaskAuthority>[0];
type Research = NonNullable<CrmHttpApplication['researchTasks']>;
type Options = Pick<Authority, 'auth' | 'assertDataAvailable'> & Pick<TaskSource, 'audit' | 'goals'> & {
  db: PrismaClient; cipher: SecretBox;
  principals: Authority['principals'] & NonNullable<TaskSource['runPreparation']>['principals'];
  research: NonNullable<TaskSource['runPreparation']>['research'];
  limits: unknown;
};

export function createCrmReadOnlyResearch(options: Options): Research {
  const parsed = CrmAgentResearchRunLimitsSchema.safeParse(options.limits);
  // 限额缺失只关闭新工作。前台只接受首个租约内能执行的限额，留出原准备和结算时间。
  const limits = parsed.success && parsed.data.maxTotalMs <= 100000 ? parsed.data : undefined;
  const { principals, research, goals, audit, auth, assertDataAvailable } = options;
  // 任务权威、计量、工具和步骤共用原 Client 的同一个密文视图，禁止明文旁路。
  const db = createAiBodyStorageDatabase(options.db, options.cipher);
  const source = createCrmAgentResearchTaskSource({ db, goals, audit,
    transactions: createAiTaskTransactionBoundary<Prisma.TransactionClient>(),
    runPreparation: limits && { db, principals, research, limits, executeResearch: true } });

  return async (request, principal, action, key) => {
    const denied = () => new CrmError('denied', '当前研究目标、身份或读取范围已变化');
    if (principal.audience !== 'operator') throw denied();
    const authority = createPublicTenantTaskAuthority({ db, auth, principals, assertDataAvailable,
      assertReference: source.assertReference, assertTaskAction: source.assertTaskAction,
      creationPermission: 'crm:agent:run',
      entryPermission: operation => ['read_metadata', 'read_step_terminal'].includes(operation) ? 'crm:agent:read'
        : action === 'start' && ['claim_run', 'transition_task', 'release_run'].includes(operation) ? 'crm:agent:run' : undefined });
    let bound: Awaited<ReturnType<typeof authority.bind>> | undefined;
    try {
      bound = await authority.bind(request);
      const current = async () => {
        const identity = await bound!.identities.resolve();
        if (identity.actor.userId !== principal.subjectId || identity.scope.tenantId !== principal.tenantId) throw denied();
        bound!.assertCurrent();
      };
      await current();
      const original = source.bind(bound);
      if (action === 'findings') {
        const findings = await original.findings(key);
        await current(); return findings;
      }
      if (action === 'start') {
        const runner = original.runPreparation?.execution;
        if (!runner) return { state: 'unavailable' };
        const { task, link } = await original.create(key);
        if (!task.replayed && task.status === 'queued' && task.revision === 1) {
          // 创建事务已经核实原 Run 的首修订、空租约与围栏。并发请求不得再次 claim。
          await runner.runResearch({ taskId: link.taskId, runId: link.runId, holderId: randomUUID(),
            expectedTaskRevision: task.revision, expectedRunRevision: 1, expectedFencingToken: '0', leaseMs: 120000 });
        }
      }
      const receipt = await original.readOriginal(key);
      await current();
      if (receipt.state !== 'observed') return { state: receipt.state === 'not_observed' && !limits ? 'unavailable' : receipt.state };
      const { taskId, runId, status, revision } = receipt.task;
      await db.$transaction(async tx => {
        await bound!.readActionOn(tx, taskId, 'read_metadata');
        const task = await tx.aiTask.findFirst({ where: { id: taskId, revision, archivedAt: null,
          runs: { some: { id: runId, sequence: 1 } } }, select: { status: true } });
        if (task?.status.toLowerCase() !== status) throw new Error('CRM research state changed');
        await bound!.readActionOn(tx, taskId, 'read_metadata');
      }, { isolationLevel: 'ReadCommitted', maxWait: 2500, timeout: 5000 });
      bound.assertCurrent();
      return CrmResearchReceiptSchema.parse({ state: 'observed', original: key, taskId, runId, status, revision });
    } catch (error) {
      if (error instanceof AiTaskRepositoryError && error.code === 'AI_ACCESS_DENIED') throw denied();
      if (error instanceof CrmError) throw error;
      // 写入或计量是否完成须由原任务核定，不能按本次 HTTP 异常推断失败。
      return { state: 'unknown' };
    } finally { bound?.close(); }
  };
}
