/** 真实保险办理沿原主体、订单锁、权益和原号。外部派发意图先提交，失应答后仅查询同一申请。 */
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assertRentalBusinessOrderAccessAfterLock, hasRentalBusinessTenantFence, lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, type RentalIndustryEntitlement } from "./industry-entitlements";
import { INSURANCE_APPLY, INSURANCE_CHANGE, INSURANCE_VIEW, insuranceBinding, insuranceObservation, insuranceOffer, insuranceOperationId,
  insurancePrepare, insuranceProduct, insuranceSubmit, type InsuranceAvailability, type InsuranceCatalog,
  type InsuranceOperationReceipt, type InsurancePlan, type InsurancePrepare, type InsuranceOffer, type InsuranceRelated,
  type RentalInsuranceView, type RentalInsuranceList } from "./rental-insurance";
import type { InsuranceDispatch, InsuranceOrderSource, InsuranceProviderResult, InsuranceScope, RentalInsuranceProvider } from "./rental-insurance-ports";
import { assertInsuranceOffer, insuranceSubjects } from "./rental-insurance-policy";
import { insuranceScope, readInsuranceOrderSource } from "./postgres-rental-insurance-source";
import { appendInsuranceEvent, assertInsuranceObservation, insuranceAction, insuranceInconsistent, insuranceKey,
  readRentalInsurance, type InsuranceRecord } from "./postgres-rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";

type Tx = Prisma.TransactionClient;
type Services = Pick<RentalApplication, "database" | "foundation"> & { entitlement: RentalIndustryEntitlement<Tx> };
type Actor = InsuranceScope & { userId: string };
type Stored = { receipt: Exclude<InsuranceOperationReceipt, { status: "unknown" }>; fingerprint: string; eventFingerprint: string | null };
const absent = () => new NotFoundException("原保险申请不在当前订单可读范围");
const uuid = z.string().uuid();
const pending = (record: InsuranceRecord | null) => record?.requests.find(request => request.status !== "observed" || request.observation?.outcome === "pending");
const permission = (plan: InsurancePlan) => plan.action === "apply" ? INSURANCE_APPLY : INSURANCE_CHANGE;
const quoteAction = "rental.insurance.quote";
type QuoteInput = Pick<InsuranceDispatch, "binding" | "source" | "related" | "priorPolicy">;
type QuoteStage = { receipt: InsuranceOperationReceipt } | { basis: QuoteInput; requestHash: string };

export class RentalInsuranceApplication {
  constructor(private readonly services: Services, private readonly provider?: RentalInsuranceProvider) {}

  private async run<T>(orderId: string, mode: "read" | "write" | "original", required: string | undefined,
    consume: (tx: Tx, actor: Actor) => Promise<T>): Promise<T> {
    if (!assetProfileId.safeParse(orderId).success) throw new BadRequestException("请核对原保险订单");
    const identity = structuredClone(getRentalHumanRequestIdentity());
    const has = (code: string) => identity?.permissions?.some(value => value === code || value === "*");
    if (!hasRentalBusinessTenantFence() || !identity?.userId || !identity.tenantId || !identity.workspaceId || identity.isSaasAdmin
      || !["operator", "staff"].includes(identity.audience ?? "")
      || !has(INSURANCE_VIEW) || !has("rental-os:order:view") || required && !has(required))
      throw new ForbiddenException("缺少当前保险、原单或办理权限");
    const actor = { tenantId: identity.tenantId, workspaceId: identity.workspaceId, orderId, userId: identity.userId };
    return this.services.database.$transaction(async (tx: Tx) => {
      await lockRentalBusinessTenant(tx, actor.tenantId);
      if (mode !== "original") await this.services.entitlement(tx, actor, RENTAL_INDUSTRY_FEATURES.claims);
      const workspace = await tx.businessWorkspace.findFirst({ where: { tenantId: actor.tenantId, id: actor.workspaceId, status: "ACTIVE" }, select: { id: true } });
      if (!workspace) throw absent();
      if (mode === "write") {
        const locked = await tx.$queryRaw<unknown[]>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${actor.tenantId}
          AND "workspaceId"=${actor.workspaceId} AND id=${orderId} FOR UPDATE`);
        if (locked.length !== 1) throw absent();
        await assertRentalBusinessOrderAccessAfterLock(tx, actor.tenantId, actor.workspaceId, orderId);
      }
      await this.services.foundation.coreFacts.assertFileOrderReadAccess(actor.tenantId, orderId, undefined, tx);
      const result = await consume(tx, actor);
      await lockRentalBusinessTenant(tx, actor.tenantId);
      if (!isDeepStrictEqual(identity, getRentalHumanRequestIdentity())) throw new ForbiddenException("保险办理期间当前授权已变化");
      return result;
    }, { isolationLevel: mode === "write" ? "Serializable" : "RepeatableRead", timeout: 15000 });
  }

  private async available(tx: Tx, scope: InsuranceScope, original?: InsuranceDispatch["binding"]): Promise<InsuranceAvailability> {
    if (!this.provider) return { status: "unavailable", code: "adapter_missing", reason: "宿主尚未装配真实保险参加者" };
    const result = await this.provider.availability(tx, insuranceScope(scope), original);
    if (result.status === "available") {
      const binding = insuranceBinding.parse(result.binding);
      if (original && hash(binding) !== hash(original)) throw new ConflictException("原保险商户或配置身份已变化，请核对原申请");
      return { status: "available", binding };
    }
    return result;
  }

  async catalog(orderId: string): Promise<InsuranceCatalog> {
    const { source, availability, userId } = await this.run(orderId, "read", undefined, async (tx, actor) => ({
      source: await readInsuranceOrderSource(tx, actor), availability: await this.available(tx, actor), userId: actor.userId
    }));
    if (availability.status !== "available") return { availability, sourceVersion: source.sourceVersion, products: [] };
    const response = await this.provider!.catalog(structuredClone(availability.binding), structuredClone(source), AbortSignal.timeout(8000));
    const products = z.array(insuranceProduct).max(200).safeParse(response).data;
    if (!products || new Set(products.map(p => JSON.stringify([p.productId, p.productVersion]))).size !== products.length)
      throw insuranceInconsistent();
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const current = await this.available(tx, actor, availability.binding);
      if (current.status !== "available" || actor.userId !== userId
        || (await readInsuranceOrderSource(tx, actor)).sourceVersion !== source.sourceVersion) throw insuranceInconsistent();
      return { availability: current, sourceVersion: source.sourceVersion, products };
    });
  }

  detail(orderId: string, insuranceId: string): Promise<RentalInsuranceView> {
    if (!uuid.safeParse(insuranceId).success) throw absent();
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      if (!record) throw absent();
      return this.view(record, await this.currentVersion(tx, actor));
    });
  }

  list(orderId: string, after?: string): Promise<RentalInsuranceList> {
    if (after !== undefined && !uuid.safeParse(after).success) throw new BadRequestException("请核对保单分页原位置");
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_insurance_records WHERE
        "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "orderId"=${orderId}
        ${after ? sql`AND id>${after}::uuid` : sql``} ORDER BY id LIMIT 51`);
      const version = await this.currentVersion(tx, actor), records: RentalInsuranceView[] = [];
      for (const row of rows.slice(0, 50)) {
        const record = await readRentalInsurance(tx, actor, row.id);
        if (!record) throw insuranceInconsistent();
        records.push(this.view(record, version));
      }
      return { orderId, records, nextAfter: rows.length > 50 ? rows[49].id : null };
    });
  }

  private async currentVersion(tx: Tx, actor: Actor) {
    try { return (await readInsuranceOrderSource(tx, actor)).sourceVersion; }
    catch (error) {
      if (!(error instanceof ConflictException) && !(error instanceof z.ZodError)) throw error;
      return null;
    }
  }

  private view(record: InsuranceRecord, sourceVersion: string | null): RentalInsuranceView {
    return { orderId: record.orderId, insuranceId: record.id, revision: record.revision, sourceVersion,
      state: record.state === "insured" && record.policy && Date.parse(record.policy.coverageTo) <= Date.now() ? "expired" : record.state,
      policy: record.policy, draft: record.draft && { plan: record.draft.plan, offer: record.draft.offer, version: record.draft.version },
      requests: record.requests.map(({ dispatch: _dispatch, ...request }) => request),
      sourceChanged: sourceVersion === null || record.sourceVersion !== sourceVersion };
  }

  private async related(tx: Tx, actor: Actor, insuranceId: string, plan: InsurancePlan, source: InsuranceOrderSource): Promise<InsuranceRelated[]> {
    const ids = plan.coordination.precedingInsuranceIds;
    if (new Set(ids).size !== ids.length || ids.includes(insuranceId)) throw new ConflictException("请核对多保障适用次序的原申请");
    const rows = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_insurance_records
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "orderId"=${actor.orderId}
      AND id<>${insuranceId}::uuid ORDER BY id LIMIT 101`);
    if (rows.length > 100 || ids.some(id => !rows.some(row => row.id === id)))
      throw new ConflictException("关联保障不属于同一获权原单或超过核验范围");
    const selected = insuranceSubjects(source, plan), related: InsuranceRelated[] = [];
    for (const row of rows) {
      const record = await readRentalInsurance(tx, actor, row.id);
      if (!record) throw insuranceInconsistent();
      const request = pending(record), coverage = request?.offer ?? record.policy;
      const overlapping = coverage && record.state !== "cancelled"
        && Date.parse(plan.coverageFrom) < Date.parse(coverage.coverageTo) && Date.parse(coverage.coverageFrom) < Date.parse(plan.coverageTo)
        && coverage.subjects.some(existing => selected.some(subject => existing.orderLineId === subject.orderLineId
          && (existing.kind === "order_line" || subject.kind === "order_line" || existing.allocationId === subject.allocationId)));
      if (!overlapping && !ids.includes(row.id)) continue;
      const accepted = record.requests.filter(entry => entry.observation?.outcome === "accepted").at(-1);
      const basis = request?.dispatch.plan.coordination ?? accepted?.dispatch.plan.coordination;
      if (!basis || !ids.includes(row.id) || basis.priority === plan.coordination.priority)
        throw new ConflictException("同一标的已有保障申请，请明确原保障、适用次序与分担依据");
      related.push({ insuranceId: row.id, revision: record.revision, state: record.state,
        policy: record.policy, pendingOffer: request?.offer ?? null, coordination: basis });
    }
    return related;
  }

  private recover(record: InsuranceRecord | null, actor: Actor, insuranceId: string, operationId: string,
    value: unknown, requestHash: string): Stored {
    const stored = value as Stored;
    const receipt = stored?.receipt;
    if (!receipt || hash([receipt, stored.eventFingerprint]) !== stored.fingerprint || receipt.orderId !== actor.orderId || receipt.insuranceId !== insuranceId
      || receipt.operationId !== operationId || !["prepare", "submit"].includes(receipt.action)) throw insuranceInconsistent();
    if (receipt.status === "committed") {
      const event = record?.events.find(row => row.recordedBy === actor.userId && row.operationId === operationId);
      if (!event || event.revision !== receipt.revision || event.kind !== receipt.action || event.requestHash !== requestHash
        || event.fingerprint !== stored.eventFingerprint || event.recordedAt.toISOString() !== receipt.recordedAt) throw insuranceInconsistent();
    } else if (receipt.status !== "rejected") throw insuranceInconsistent();
    return stored;
  }

  original(orderId: string, insuranceId: string, operationId: string): Promise<InsuranceOperationReceipt> {
    if (!uuid.safeParse(insuranceId).success || !insuranceOperationId.safeParse(operationId).success) throw absent();
    return this.run(orderId, "original", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      const hit = await this.services.foundation.receipts.find(actor.tenantId, insuranceAction, insuranceKey(actor.userId, operationId), tx);
      if (hit?.status !== "succeeded" || hit.orderId !== orderId) return { status: "unknown" };
      return this.recover(record, actor, insuranceId, operationId, hit.response, hit.requestHash).receipt;
    });
  }

  private async quoteInput(tx: Tx, actor: Actor, insuranceId: string, record: InsuranceRecord | null,
    command: InsurancePrepare): Promise<QuoteInput | string> {
    if (command.expectedRevision !== (record?.revision ?? 0) || pending(record)) return "原申请修订已变化或仍待保险人核验，请查原号";
    const source = await readInsuranceOrderSource(tx, actor);
    if (source.sourceVersion !== command.sourceVersion) return "原订单、标的或事故资料已变化，请重新核对";
    if (command.plan.action === "apply" && record?.requests.length) return "本申请已有投保原号，后续沿原保单办理";
    if (command.plan.action !== "apply" && (!record?.policy || record.state !== "insured")) return "原保单尚无可办理批改或退保的承保证据";
    const available = await this.available(tx, actor, record?.requests[0]?.binding);
    if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
    const related = await this.related(tx, actor, insuranceId, command.plan, source);
    return { binding: available.binding, source, related, priorPolicy: record?.policy ?? null };
  }

  async prepare(orderId: string, insuranceId: string, input: unknown, header: string | undefined): Promise<InsuranceOperationReceipt> {
    const command = insurancePrepare.safeParse(input).data;
    if (!uuid.safeParse(insuranceId).success || !command || header !== command.operationId) throw new BadRequestException("请核对保险准备原号、修订及确认");
    const stage = (answer?: { offer: InsuranceOffer; requestHash: string }) => this.run<QuoteStage>(orderId, "write", permission(command.plan), async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      const request = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId, insuranceId,
        action: "prepare", command, userId: actor.userId };
      const key = insuranceKey(actor.userId, command.operationId), requestHash = hash(request);
      if (answer && answer.requestHash !== requestHash) throw insuranceInconsistent();
      const original = await this.services.foundation.receipts.find(actor.tenantId, insuranceAction, key, tx);
      if (original) {
        if (original.orderId !== orderId || original.requestHash !== requestHash || original.status !== "succeeded") throw insuranceInconsistent();
        return { receipt: this.recover(record, actor, insuranceId, command.operationId, original.response, requestHash).receipt };
      }
      // 先在原幂等仓登记本次询价。只有首次事务提交者可离开订单锁去取报价，同键并发、失联均只核原结果。
      const issued = await this.services.foundation.receipts.find(actor.tenantId, quoteAction, key, tx);
      if (issued && (issued.orderId !== orderId || issued.requestHash !== requestHash || issued.status !== "succeeded")) throw insuranceInconsistent();
      if (issued && !answer) return { receipt: { status: "unknown" } };
      if (!issued && answer) throw insuranceInconsistent();
      const basis = await this.quoteInput(tx, actor, insuranceId, record, command);
      if (!answer && typeof basis !== "string") {
        const { replayed } = await this.services.foundation.idempotent.executeInTransaction({ tenantId: actor.tenantId, orderId,
          action: quoteAction, key, fallbackKey: key, request, run: async () => ({ basisHash: hash(basis) }), replay: async () => undefined }, tx);
        return replayed ? { receipt: { status: "unknown" } } : { basis, requestHash };
      }
      const { result } = await this.services.foundation.idempotent.executeInTransaction<Stored>({ tenantId: actor.tenantId, orderId,
        action: insuranceAction, key, fallbackKey: key, request,
        replay: async value => this.recover(record, actor, insuranceId, command.operationId, value, hash(request)),
        run: async () => {
          const reference = { orderId, insuranceId, operationId: command.operationId, action: "prepare" as const };
          const reject = (message: string): Stored => {
            const receipt = { ...reference, status: "rejected" as const, expectedRevision: command.expectedRevision, message };
            return { receipt, eventFingerprint: null, fingerprint: hash([receipt, null]) };
          };
          if (typeof basis === "string") return reject(basis);
          if (!answer || !issued || !isDeepStrictEqual(issued.response, { basisHash: hash(basis) }))
            return reject("询价期间原保单、保险配置或关联保障已变化，原报价不可采用");
          const { source, binding, related, priorPolicy } = basis, { offer } = answer;
          assertInsuranceOffer(offer, source, command.plan, priorPolicy, new Date());
          const draft = { binding, plan: command.plan, offer, source, related,
            version: hash([binding, command.plan, offer, source, related]) };
          const { eventFingerprint, ...appended } = await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record,
            { kind: "prepare", draft, command }, hash(request));
          const receipt = { ...reference, status: "committed" as const, ...appended, requestId: null };
          return { receipt, eventFingerprint, fingerprint: hash([receipt, eventFingerprint]) };
        }
      }, tx);
      return { receipt: result.receipt };
    });
    const prepared = await stage();
    if ("receipt" in prepared) return prepared.receipt;
    const { binding, source, related, priorPolicy } = structuredClone(prepared.basis);
    let offer: InsuranceOffer;
    try {
      offer = insuranceOffer.parse(await this.provider!.quote(binding, source, structuredClone(command.plan), priorPolicy,
        AbortSignal.timeout(8000), related, { insuranceId, operationId: command.operationId, requestHash: prepared.requestHash }));
    } catch { return { status: "unknown" }; }
    const frozen = await stage({ offer, requestHash: prepared.requestHash });
    if (!("receipt" in frozen)) throw insuranceInconsistent();
    return frozen.receipt;
  }

  async submit(orderId: string, insuranceId: string, input: unknown, header: string | undefined): Promise<InsuranceOperationReceipt> {
    const command = insuranceSubmit.safeParse(input).data;
    if (!uuid.safeParse(insuranceId).success || !command || header !== command.operationId) throw new BadRequestException("请核对原投保申请和确认报价");
    let dispatch: InsuranceDispatch | undefined;
    const receipt = await this.run(orderId, "write", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId);
      if (!record) throw absent();
      const request = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId, insuranceId,
        action: "submit", command, userId: actor.userId }, key = insuranceKey(actor.userId, command.operationId);
      if (await this.services.foundation.receipts.find(actor.tenantId, quoteAction, key, tx))
        throw new ConflictException("此原号已用于询价，不能用作投保提交");
      const { result, replayed } = await this.services.foundation.idempotent.executeInTransaction<Stored>({ tenantId: actor.tenantId,
        orderId, action: insuranceAction, key, fallbackKey: key, request,
        replay: async value => this.recover(record, actor, insuranceId, command.operationId, value, hash(request)),
        run: async () => {
          const draft = record.draft;
          if (!draft) throw new ConflictException("原冻结报价不存在，请核对原申请");
          const identity = getRentalHumanRequestIdentity();
          if (!identity?.permissions?.some(code => code === "*" || code === permission(draft.plan))) throw new ForbiddenException("缺少本次保险办理权");
          if (record.revision !== command.expectedRevision || pending(record) || draft.version !== command.offerVersion)
            throw new ConflictException("原申请或冻结报价已变化，请查询原操作");
          const source = await readInsuranceOrderSource(tx, actor);
          if (source.sourceVersion !== command.sourceVersion || draft.source.sourceVersion !== source.sourceVersion)
            throw new ConflictException("确认后原订单或标的已变化，请重新准备");
          if (hash(await this.related(tx, actor, insuranceId, draft.plan, source)) !== hash(draft.related))
            throw new ConflictException("确认后原关联保障已变化，请重新准备");
          assertInsuranceOffer(draft.offer, source, draft.plan, record.policy, new Date());
          const available = await this.available(tx, actor, draft.binding);
          if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
          const requestId = randomUUID();
          const { eventFingerprint, ...appended } = await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record,
            { kind: "submit", requestId, command }, hash(request));
          const result: Stored["receipt"] = { orderId, insuranceId, operationId: command.operationId, action: "submit",
            status: "committed", ...appended, requestId };
          dispatch = { tenantId: actor.tenantId, workspaceId: actor.workspaceId, orderId, insuranceId, requestId,
            operationId: command.operationId, binding: draft.binding, action: draft.plan.action, plan: draft.plan,
            offer: draft.offer, source: draft.source, priorPolicy: record.policy, related: draft.related, requestHash: "" };
          dispatch.requestHash = hash({ ...dispatch, requestHash: undefined });
          return { receipt: result, eventFingerprint, fingerprint: hash([result, eventFingerprint]) };
        }
      }, tx);
      if (replayed) dispatch = undefined;
      return result.receipt;
    });
    if (dispatch) {
      // 此确认只存在于首次已提交意图的调用栈。同键回放永远不会重新派发。
      await this.dispatch(orderId, insuranceId, dispatch);
    }
    return receipt;
  }

  private async dispatch(orderId: string, insuranceId: string, request: InsuranceDispatch) {
    await this.run(orderId, "write", permission(request.plan), async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), original = record?.requests.find(entry => entry.id === request.requestId);
      if (!original || original.status !== "dispatching" || hash(original.dispatch) !== hash(request)) throw insuranceInconsistent();
      const source = await readInsuranceOrderSource(tx, actor), available = await this.available(tx, actor, request.binding);
      if (source.sourceVersion !== request.source.sourceVersion || available.status !== "available")
        throw new ConflictException("派发前原投保对象或配置已变化，请核对原申请");
      if (hash(await this.related(tx, actor, insuranceId, request.plan, source)) !== hash(request.related))
        throw new ConflictException("派发前原关联保障已变化，请核对原申请");
    });
    // 原申请意图已经落账。网络调用不占订单锁，超时、断线或登记失败都只能查这个申请。
    let result: InsuranceProviderResult;
    try { result = await this.provider!.submit(structuredClone(request), AbortSignal.timeout(8000)); }
    catch { result = { status: "unknown" }; }
    await this.observe(orderId, insuranceId, request.requestId, result);
  }

  reconcile(orderId: string, insuranceId: string, requestId: string) {
    if (!uuid.safeParse(insuranceId).success || !uuid.safeParse(requestId).success) throw absent();
    return this.run(orderId, "read", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), request = record?.requests.find(entry => entry.id === requestId);
      if (!request) throw absent();
      return structuredClone(request);
    }).then(async request => {
      if (request.status === "observed" && request.observation?.outcome !== "pending") return this.detail(orderId, insuranceId);
      const available = await this.run(orderId, "read", undefined, (tx, actor) => this.available(tx, actor, request.binding));
      if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
      let result: InsuranceProviderResult;
      try { result = await this.provider!.query(request.dispatch, AbortSignal.timeout(8000)); }
      catch { result = { status: "unknown" }; }
      await this.observe(orderId, insuranceId, requestId, result);
      return this.detail(orderId, insuranceId);
    });
  }

  private observe(orderId: string, insuranceId: string, requestId: string, result: InsuranceProviderResult) {
    return this.run(orderId, "write", undefined, async (tx, actor) => {
      const record = await readRentalInsurance(tx, actor, insuranceId), request = record?.requests.find(entry => entry.id === requestId);
      if (!record || !request) throw absent();
      if (result.status === "unknown") {
        if (request.status === "dispatching") await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record, { kind: "unknown", requestId });
        return;
      }
      const available = await this.available(tx, actor, request.binding);
      if (available.status !== "available") throw new ServiceUnavailableException(available.reason);
      const observation = insuranceObservation.parse(result.observation), previous = request.observation;
      if (observation.requestId !== request.id || observation.requestHash !== request.requestHash
        || hash(observation.binding) !== hash(request.binding)
        || previous && previous.externalApplicationId !== observation.externalApplicationId) throw insuranceInconsistent();
      if (previous && observation.sequence <= previous.sequence) {
        if (observation.sequence < previous.sequence) return;
        if (hash({ ...observation, observedAt: undefined }) === hash({ ...previous, observedAt: undefined })) return;
        throw insuranceInconsistent();
      }
      assertInsuranceObservation(request, observation);
      await appendInsuranceEvent(tx, actor, insuranceId, actor.userId, record, { kind: "observation", requestId, observation });
    });
  }
}
