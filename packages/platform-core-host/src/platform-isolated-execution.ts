/** 独立 Core 池的提交接点：先取得平台短时租约，再原子保存原业务收据和本地 Outbox。
 * 不执行平台 SQL，不重做已有操作，不把本地提交显示为目标投递完成；失应答只沿原键核对。 */
import {
  CoreExecutionLeaseRequestSchema, PlatformBridgeError, type CoreExecutionLeaseRequest,
  type CoreExecutionLease, type PlatformExecutionBridge
} from '@rental-os/core-contracts/platform-bridge';
import type { CoreHostSqlTransaction } from '@rental-os/core-host/postgres';
import type { PostgresCoreOutbox, PostgresCoreOutboxInput, PostgresCoreOutboxDatabase } from '@rental-os/core-host/postgres-outbox';
import { assertCoreExecutionLease } from './platform-bridge';
import type { PlatformLocalLeaseVerifier } from './platform-local-leases';

export interface CoreLocalOperationProof<T> {
  tenantId: string; coreId: string; operationId: string; payloadHash: string; targetVersion: string;
  /** The actual Core-owned immutable operation receipt, with its authorized safe projection. */
  receiptReference: string; receipt: T;
}
type LocalExecution<Tx extends CoreHostSqlTransaction, Result, Events> = {
  coreId: string; database: PostgresCoreOutboxDatabase<Tx>; bridge: PlatformExecutionBridge; outbox: PostgresCoreOutbox<Tx>;
  local: PlatformLocalLeaseVerifier<Tx>;
  readOriginalIn(tx: Tx, request: CoreExecutionLeaseRequest): Promise<CoreLocalOperationProof<Result> | undefined>;
  /** 从原业务收据还原完整清单，不从当前映射重新枚举。 */
  outboxForOriginal(proof: CoreLocalOperationProof<Result>): Events;
  now?: () => number;
};
type Delivery = { eventId: string; delivery: 'delivered' | 'unknown' | 'rejected' | 'pending' };
type Item = Delivery & { kind: string; itemKey: string };
type Executor<Tx, Result, Projection> = {
  run(request: CoreExecutionLeaseRequest, work: (tx: Tx, lease: CoreExecutionLease) => Promise<void>):
    Promise<{ state: 'committed'; receipt: Result; duplicate: boolean } & Projection>;
};

export function createPlatformIsolatedCoreExecution<Tx extends CoreHostSqlTransaction, Result>(
  input: LocalExecution<Tx, Result, PostgresCoreOutboxInput>): Executor<Tx, Result, Delivery>;
export function createPlatformIsolatedCoreExecution<Tx extends CoreHostSqlTransaction, Result>(
  input: LocalExecution<Tx, Result, readonly PostgresCoreOutboxInput[]>): Executor<Tx, Result, { items: Item[] }>;
export function createPlatformIsolatedCoreExecution<Tx extends CoreHostSqlTransaction, Result>(
  input: LocalExecution<Tx, Result, PostgresCoreOutboxInput | readonly PostgresCoreOutboxInput[]>) {
  const now = input.now ?? Date.now;
  const alive = (lease: CoreExecutionLease) => {
    if (Date.parse(lease.issuedAt) > now() || Date.parse(lease.expiresAt) <= now())
      throw new PlatformBridgeError('lease_expired', '原执行租约已过期，不重新派发');
  };
  const original = (request: CoreExecutionLeaseRequest, proof: CoreLocalOperationProof<Result> | undefined) => {
    if (!proof || !proof.receiptReference || proof.tenantId !== request.tenantId || proof.coreId !== request.coreId
      || proof.operationId !== request.operationId || proof.payloadHash !== request.payloadHash || proof.targetVersion !== request.targetVersion)
      throw new PlatformBridgeError('operation_conflict', '原Core收据与本次批准材料不一致');
    return proof;
  };
  return { async run(request: CoreExecutionLeaseRequest, work: (tx: Tx, lease: CoreExecutionLease) => Promise<void>) {
    const parsed = CoreExecutionLeaseRequestSchema.parse(request);
    if (parsed.coreId !== input.coreId) throw new PlatformBridgeError('denied', '独立Core池与原请求不一致');
    const lease = assertCoreExecutionLease(parsed, await input.bridge.issueLease(parsed)); alive(lease);
    await input.local.prepare(lease);
    let callbackEntered = false, callbackFailed = false, callbackFailure: unknown;
    try {
      const result = await input.database.$transaction(async tx => {
        callbackEntered = true;
        try {
          alive(lease);
          await input.local.checkIn(tx, parsed, lease);
          let proof = await input.readOriginalIn(tx, parsed), duplicate = proof !== undefined;
          if (proof) original(parsed, proof);
          else { await work(tx, lease); proof = await input.readOriginalIn(tx, parsed); }
          proof = original(parsed, proof);
          const { receiptReference, receipt } = proof;
          const projection = input.outboxForOriginal(proof), batch = Array.isArray(projection);
          const events: PostgresCoreOutboxInput[] = structuredClone(Array.isArray(projection) ? projection : [projection]);
          // 来源的一笔业务使用自己的 default 租约。不得把单个项目的租约扩成整批；
          // 各目标仍须按各自的映射、项目键和当前权限另取租约。
          if (!events.length || batch && parsed.itemKey !== 'default'
            || new Set(events.map(event => event.eventId)).size !== events.length
            || new Set(events.map(event => JSON.stringify([event.kind, event.itemKey]))).size !== events.length
            || events.some(event => event.tenantId !== parsed.tenantId || event.coreId !== parsed.coreId
              || event.operationId !== parsed.operationId || (batch ? event.itemKey === 'default' : event.itemKey !== parsed.itemKey)))
            throw new PlatformBridgeError('operation_conflict', '本地Outbox项目与原Core操作不一致');
          // 同一事务中的业务审计可能已经追加部分或全部项目。旧收据则只核原账，绝不补发。
          if (!duplicate) for (const event of events) {
            const appended = await input.outbox.appendIn(tx, event);
            if (appended.event.operationReceiptReference !== receiptReference)
              throw new PlatformBridgeError('operation_conflict', '本地Outbox与原业务收据引用不一致');
          }
          const originalItems = await input.outbox.readOriginalItemsIn(tx, events, receiptReference);
          // dispatching 已越过派发确认点，可能已调用目标。与原待核队列一致，只读原收据。
          const items = originalItems.map(({ eventId, kind, itemKey, state }): Item => ({ eventId, kind, itemKey,
            delivery: state === 'dispatching' ? 'unknown' : state === 'leased' ? 'pending' : state }));
          // Core locks/transaction pool connection never wait for a platform RPC.
          await input.local.checkIn(tx, parsed, lease); alive(lease);
          return batch ? { receipt, duplicate, items }
            : { receipt, duplicate, eventId: items[0].eventId, delivery: items[0].delivery };
        } catch (error) { callbackFailed = true; callbackFailure = error; throw error; }
      }, { isolationLevel: 'Serializable', maxWait: 2500, timeout: 5000 });
      return { state: 'committed' as const, ...result };
    } catch (error) {
      if (callbackFailed) throw callbackFailure;
      throw new PlatformBridgeError(callbackEntered ? 'unknown' : 'unavailable',
        callbackEntered ? 'Core提交应答待核，只读取原操作与Outbox' : 'Core独立连接池暂不可用');
    }
  } };
}
