/** 销售助手沿公共只读委托管理和原操作账处理控制。客户、订单和结算事件均由原映射复核。 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { createCrmAgentGoalAuthority } from '@rental-os/crm-core/collaboration';
import { createReadMandates, type ReadWatchLifecycle } from '@rental-os/ai-native-server/delegation';
import { CRM_CORE_ID, CRM_FOLLOWUP_PRESET, CRM_RENEWAL_PRESET, CRM_RENEWAL_READ, CRM_RENEWAL_WATCH_TRIGGERS,
  CrmError, CrmRenewalMandatePageSchema } from '@rental-os/crm-core/contracts';
import type { CrmHttpApplication } from '@rental-os/crm-core/nest';

import { renewalWatchHost, type RenewalWatchHost } from './renewal-watch';
import type { AiTaskTransactionBoundary } from '@rental-os/ai-native-server/task-transactions';
import { readWatchPolicyOn } from './renewal-watch-policy';

type Tx = Prisma.TransactionClient;
type Reader = NonNullable<CrmHttpApplication['renewalTasks']>;
type MandatesService = Pick<Reader, 'listMandates' | 'createMandate' | 'mandateCreation' | 'transitionMandate' | 'mandateOperation' | 'listWakeups' | 'wakeupReceipt'>;
type Principal = Parameters<Reader['listMandates']>[1];
const managedPreset = (id: string) => id === CRM_RENEWAL_PRESET.presetId || id === CRM_FOLLOWUP_PRESET.presetId;

export function createRenewalMandates(input: {
  db: PrismaClient;
  watch?: RenewalWatchHost;
  transactions: AiTaskTransactionBoundary<Tx>;
  clock(): Date;
  crm: Parameters<typeof createCrmAgentGoalAuthority<Tx>>[0];
  assertDataAvailable(tx: Tx): Promise<void>;
  entitlementOn(tx: Tx, tenantId: string): Promise<number>;
  withMember<T>(request: Parameters<Reader['listMandates']>[0], principal: Principal, work: () => Promise<T>): Promise<T>;
}): MandatesService & { watch?: ReadWatchLifecycle } {
  const { crm, watch } = input;
  const service = createReadMandates({
    db: input.db, transactions: input.transactions, clock: input.clock,
    withMember: input.withMember, assertDataAvailable: input.assertDataAvailable, entitlementOn: input.entitlementOn,
    principals: crm.principals, managedPreset, watch: watch && renewalWatchHost(watch),
    definition: { coreId: CRM_CORE_ID, objectType: 'customer', preset: CRM_RENEWAL_PRESET,
      scene: { code: 'crm.renewal.watch', version: '1' }, capability: CRM_RENEWAL_READ,
      permissions: ['crm:agent:run', 'crm:agent:read'], triggers: CRM_RENEWAL_WATCH_TRIGGERS },
    conflict: () => new CrmError('state_conflict', '持续委托分页锚点或状态已变化，请刷新后重试'),
    authorize(tx, principals, actor, action) {
      const members = createCrmAgentGoalAuthority({ principals, access: crm.access });
      return members.human(tx, actor, action, action === 'run' ? 'business' : 'original_receipt');
    },
    async policy(tx, tenantId) {
      const { revision, limits: { schedule, settlement, periodCalls } } = await readWatchPolicyOn(tx, tenantId);
      return { revision, limits: { schedule, domainEvent: settlement, periodCalls } };
    },
  });
  return { ...service, async listMandates(request, principal, query) {
    const { watchPolicy, ...page } = await service.listMandates(request, principal, query);
    const limits = watchPolicy?.limits;
    return CrmRenewalMandatePageSchema.parse({ ...page, ...(watchPolicy && limits && { watchPolicy: {
      revision: watchPolicy.revision, limits: { schedule: limits.schedule, settlement: limits.domainEvent, periodCalls: limits.periodCalls },
    } }) });
  } };
}
