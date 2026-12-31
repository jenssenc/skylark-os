/** 同一案件、事故时点保单和原操作收据。受信外部调用仅在本地意图提交后进行，恢复不派第二次。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { RentalApplication } from "./application";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { assetProfileId } from "./asset-operating-profile";
import { claimOperationId } from "./inspection-claims";
import { type ClaimScope, type inspectionClaimBook } from "./postgres-inspection-claims";
import { INSURANCE_VIEW, insuranceBinding, type InsuranceBinding } from "./rental-insurance";
import { insuranceScope, readInsuranceOrderSource } from "./postgres-rental-insurance-source";
import { readRentalInsurance } from "./postgres-rental-insurance";
import { CLAIM_SUBMIT, CLAIM_VERIFY, claimPaymentCheck, claimRequest, claimSubmission,
  type ClaimPaymentCheck, type ClaimSubmission, type InsuranceClaimDetail, type InsuranceClaimOriginal } from "./insurance-claim";
import type { InsuranceClaimRequest, InsuranceClaimResult } from "./insurance-claim-ports";
import type { InsuranceCallbackRequest, RentalInsuranceProvider } from "./rental-insurance-ports";
import type { RentalIndustryEntitlement } from "./industry-entitlements";
import { receiveInsuranceClaimCallback } from "./insurance-claim-callback";
import { claimCoverage } from "./insurance-claim-source";
import { claimMismatch, netClaimPayments } from "./insurance-claim-evidence";
import { appendClaim, claimAction, claimKey, claimRequestDigest, claimTransactionDigest, commandInput, readClaimLedger,
  recordClaimObservation, type ClaimIdentity, type ClaimStored } from "./postgres-insurance-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";

type Tx = Prisma.TransactionClient;
type Book = Awaited<ReturnType<typeof inspectionClaimBook>>;
type Run = <T>(orderId: string, mode: "write" | "original" | "read", work: (tx: Tx, actor: ClaimScope, book: Book) => Promise<T>) => Promise<T>;
type Services = Pick<RentalApplication, "foundation" | "claimMaterials"> & { entitlement: RentalIndustryEntitlement<Tx> };
type Intent = { request: InsuranceClaimRequest; originVersion: string; userId: string };
type Params = Pick<ClaimIdentity, "orderId" | "insuranceId" | "caseId">;
const uuid = z.string().uuid();
const scopeOf = (actor: ClaimScope, p: Params): ClaimIdentity => ({ tenantId: actor.tenantId, workspaceId: actor.workspaceId,
  orderId: p.orderId, insuranceId: p.insuranceId, caseId: p.caseId });
const known = (values: (number | null)[]) => !values.length || values.some(value => value === null) ? null : sumMoney(values as number[]);
const absent = () => new NotFoundException("当前原单范围未找到对应案件和保单");
const denied = () => new ForbiddenException("当前缺少理赔、原件或对外材料许可");
const has = (code: string) => !!getRentalHumanRequestIdentity()?.permissions?.some(p => p === code || p === "*");
const same = (a: unknown, b: unknown) => hash(a) === hash(b);

export class InsuranceClaimApplication {
  constructor(private readonly services: Services, private readonly provider: RentalInsuranceProvider | undefined, private readonly run: Run) {}

  /** 宿主只可从验签回调入口调用，普通经营 API 不接收保险人结论。 */
  callback(input: InsuranceCallbackRequest) {
    return receiveInsuranceClaimCallback(this.services.entitlement, this.provider, input);
  }

  private async within<T>(p: Params, mode: "read" | "write" | "original", permission: string | undefined,
    work: (tx: Tx, scope: ClaimIdentity, actor: ClaimScope, book: Book) => Promise<T>) {
    if (!uuid.safeParse(p.insuranceId).success || !assetProfileId.safeParse(p.caseId).success) throw absent();
    return this.run(p.orderId, mode, async (tx, actor, book) => {
      if (!has(INSURANCE_VIEW) || permission && !has(permission)) throw denied();
      if (!book.groups.has(p.caseId)) throw absent();
      await this.services.foundation.coreFacts.assertFileOrderReadAccess(actor.tenantId, p.orderId, undefined, tx);
      return work(tx, scopeOf(actor, p), actor, book);
    });
  }

  private async configured(tx: Tx, scope: ClaimIdentity, binding: InsuranceBinding) {
    if (!this.provider?.claims) return false;
    const result = await this.provider.availability(tx, insuranceScope(scope), structuredClone(binding));
    return result.status === "available" && same(binding, insuranceBinding.parse(result.binding));
  }

  private async load(tx: Tx, scope: ClaimIdentity, book: Book) {
    const { orderId, insuranceId, caseId } = scope;
    const group = book.groups.get(caseId), insurance = await readRentalInsurance(tx, scope, insuranceId);
    if (!group || !insurance) throw absent();
    const order = await readInsuranceOrderSource(tx, scope);
    const coverage = claimCoverage(insurance, order, group.target, group.items);
    const { ledger, elsewhere, sameLoss } = await readClaimLedger(tx, scope, coverage.limitKey);
    const { latest, decision, pending } = ledger, { policy, binding, losses, incidentAt } = coverage;
    const gaps = [...coverage.gaps];
    if (latest && (!same(latest.policy, policy ?? null) || !same(latest.request.binding, binding ?? null)
      || latest.request.incidentAt !== incidentAt || ledger.limitKey !== coverage.limitKey))
      gaps.push("事故时段原保单已变化，须核对首次申请");
    if (sameLoss.some(other => other.pending || !coverage.coordination?.precedingInsuranceIds.includes(other.latest!.request.insuranceId)))
      gaps.push("同一损失的其他保障、适用次序或分担待核");
    // 财务核验不授予材料读权。没有对外提交权时不返回材料引用或第三方许可。
    const canSubmit = has(CLAIM_SUBMIT), canVerify = has(CLAIM_VERIFY);
    const identity = getRentalHumanRequestIdentity();
    const canReadFiles = identity?.audience === "staff" ? group.items.every(item => has("rental-os:order:" + item.stage))
      : has("system:integration:manage");
    const materialView = canSubmit && canReadFiles ? await this.services.claimMaterials.forInsurance(tx, orderId, caseId) : undefined;
    const materials = materialView?.materials.flatMap(m => m.available && m.contentHash
      && losses.some(loss => same(loss.source, m.source)) ? [{ materialId: m.materialId, contentHash: m.contentHash, source: m.source }] : []) ?? [];
    if (canSubmit && !materials.length) gaps.push("尚无可核的报案材料");
    const configured = binding ? await this.configured(tx, scope, binding) : false;
    if (!configured) gaps.push("未取得原保险人的理赔接入许可");
    const remainingLimit = policy && (!ledger.limitKey || ledger.limitKey === coverage.limitKey)
      ? sumMoney([policy.sumInsured, -ledger.committedAmount, -elsewhere]) : null;
    if (remainingLimit !== null && remainingLimit < 0) gaps.push("累计赔付与原保额待核");
    const allowed: InsuranceClaimDetail["allowed"] = [];
    if (canSubmit && !gaps.length && !pending) {
      if (!latest && remainingLimit !== null && remainingLimit > 0) allowed.push("report");
      if (decision?.state === "materials_requested") allowed.push("supplement");
      if (decision?.state === "denied" || decision?.state === "closed") allowed.push("reopen");
    }
    const originVersion = hash([scope, order.sourceVersion, insurance.fingerprint, book.view.sourceVersion,
      group.target.revision, materialView?.sourceVersion ?? null, elsewhere,
      sameLoss.map(value => value.fingerprint), policy ?? null, losses, configured]);
    const sourceVersion = hash([originVersion, ledger.fingerprint]);
    const payments: InsuranceClaimDetail["payments"] = canVerify && decision ? decision.payments.map(payment => ({ ...payment,
      requestId: decision.requestId, transactionVersion: claimTransactionDigest(decision, payment),
      verifiedAt: ledger.verified.get(payment.transactionId) ?? null })) : [];
    const verified = payments.filter(row => row.verifiedAt !== null);
    const total = (party: "tenant" | "order_customer" | "repairer") => {
      const items = verified.filter(row => row.beneficiary === party);
      return items.length ? netClaimPayments(items) : null;
    };
    const totals = verified.length ? { tenant: total("tenant"), order_customer: total("order_customer"), repairer: total("repairer") } : null;
    const assessed = known(group.items.map(item => item.assessed)), customerCharge = known(group.items.map(item => item.chargeNet));
    const reasons: string[] = [];
    if (assessed === null || customerCharge === null) reasons.push("原核损或客户费用仍待核");
    if (decision?.decisions.some(row => {
      const item = losses.find(loss => same(loss.source, row.source));
      return item?.assessed != null && row.amount > item.assessed;
    })) reasons.push("保险人逐项核定高于原核损，请核对保障范围及独立费用");
    if (payments.length !== verified.length) reasons.push("尚有未核实的赔付或追回交易");
    if (totals?.tenant != null && totals.tenant > 0) {
      reasons.push("须按合同核对原债权、客户实收、押金抵扣及退款");
      if (assessed !== null && customerCharge !== null && sumMoney([customerCharge, totals.tenant]) > assessed)
        reasons.push("租赁商已核赔款和客户应收合计超过核损，请复核同一损失的重复承担");
    }
    if (sameLoss.length) reasons.push("须与同一事件的其他保障逐项勾稽");
    if (decision?.approved != null && netClaimPayments(decision.payments) !== decision.approved)
      reasons.push("最新核定与保险人交易净额不符，须核后续支付或追回");
    const detail: InsuranceClaimDetail = { orderId, insuranceId, caseId, sourceVersion, revision: ledger.revision,
      caseRevision: group.target.revision, insuranceRevision: insurance.revision, incidentAt, losses,
      policy: policy ? { policyNo: policy.policyNo, policyVersion: policy.policyVersion, sumInsured: policy.sumInsured,
        deductible: policy.deductible, currency: policy.currency } : null,
      recipient: policy && configured ? policy.product.insurer : null, materials, allowed, gaps,
      latestRequestId: latest?.request.requestId ?? null, pending, canVerify: canVerify && !!decision,
      canQuery: !!latest && (canSubmit || canVerify) && await this.configured(tx, scope, latest.request.binding),
      history: ledger.history.filter(event => canVerify || event.action !== "verify_payment"),
      decision: decision ? { externalClaimId: decision.externalClaimId, state: decision.state, requirementId: decision.requirementId,
        approved: decision.approved, reason: decision.reason, observedAt: decision.observedAt, decisions: decision.decisions } : null,
      remainingLimit: remainingLimit === null ? null : Math.max(0, remainingLimit), payments, verified: totals,
      reconciliation: canVerify ? { assessed, customerCharge, verifiedTenantPayment: totals?.tenant ?? null,
        reviewRequired: reasons.length > 0, reasons } : null };
    return { ledger, detail, coverage, originVersion };
  }

  detail(p: Params) {
    return this.within(p, "read", undefined, async (tx, scope, _actor, book) => (await this.load(tx, scope, book)).detail);
  }

  async original(p: Params, operationId: string): Promise<InsuranceClaimOriginal> {
    if (!claimOperationId.safeParse(operationId).success) throw new BadRequestException("请核对原报案操作号");
    return this.within<InsuranceClaimOriginal>(p, "original", undefined, async (tx, scope, actor) => {
      const key = claimKey(actor.userId, operationId);
      const saved = await this.services.foundation.receipts.find(scope.tenantId, claimAction, key, tx);
      if (saved?.status !== "succeeded" || saved.orderId !== scope.orderId) return { status: "unknown", retryable: false };
      const { ledger } = await readClaimLedger(tx, scope);
      const original = ledger.originals.get(key);
      if (!original) return { status: "unknown", retryable: false };
      if (!same(saved.response, original)) throw claimMismatch();
      return original.receipt;
    });
  }

  submit(p: Params, input: unknown, header: string | undefined) {
    const command = claimSubmission.safeParse(input).data;
    if (!command || command.operationId !== header) throw new BadRequestException("请核对原报案号、材料授权及确认内容");
    return this.commit(p, command);
  }

  verifyPayment(p: Params, input: unknown, header: string | undefined) {
    const command = claimPaymentCheck.safeParse(input).data;
    if (!command || command.operationId !== header) throw new BadRequestException("请核对原赔款交易及核验操作号");
    return this.commit(p, command);
  }

  private async permit(tx: Tx, scope: ClaimIdentity, actor: ClaimScope, request: InsuranceClaimRequest, purpose: "send" | "query") {
    if (!this.provider?.claims || !await this.configured(tx, scope, request.binding)
      || !await this.provider.claims.permits(tx, insuranceScope(scope), actor.userId, structuredClone(request), purpose)) throw denied();
  }

  private async commit(p: Params, command: ClaimSubmission | ClaimPaymentCheck): Promise<InsuranceClaimOriginal> {
    const required = "action" in command ? CLAIM_SUBMIT : CLAIM_VERIFY;
    const outcome = await this.within(p, "write", required, async (tx, scope, actor, book) => {
      const key = claimKey(actor.userId, command.operationId);
      let intent: Intent | undefined;
      const { result, replayed } = await this.services.foundation.idempotent.executeInTransaction<ClaimStored>({
        tenantId: actor.tenantId, orderId: scope.orderId, action: claimAction, key, fallbackKey: key,
        request: commandInput(scope, actor.userId, command), replay: async value => {
          const original = (await readClaimLedger(tx, scope)).ledger.originals.get(key);
          if (!original || !same(value, original)) throw claimMismatch();
          return original;
        }, run: async () => {
          const { ledger, detail, coverage, originVersion } = await this.load(tx, scope, book);
          if (ledger.revision !== command.expectedRevision || command.sourceVersion !== detail.sourceVersion)
            throw new ConflictException("案件、原保单、核损或材料已变化，请核对当前修订");
          if (!("action" in command)) {
            const payment = detail.payments.find(item => item.requestId === command.requestId && item.transactionId === command.transactionId);
            if (!detail.canVerify || !payment || payment.verifiedAt || !ledger.limitKey
              || payment.transactionVersion !== command.transactionVersion) throw claimMismatch();
            if (payment.originalTransactionId && !ledger.verified.has(payment.originalTransactionId))
              throw new ConflictException("请先核验原到账交易，再单独核对该笔追回");
            // 交易只按受信原件核实。既不冲销客户应收，也不产生新收款或押金退款。
            const result = await appendClaim(tx, scope, ledger, actor.userId, detail.caseRevision, payment.requestId,
              ledger.limitKey, { kind: "verify_payment", command });
            if (!result) throw claimMismatch();
            return result;
          }
          const { binding, policy, losses, incidentAt, limitKey } = coverage;
          if (!binding || !policy || !incidentAt || !limitKey || !detail.allowed.includes(command.action)
            || command.recipient !== detail.recipient?.id || command.materials.some(material => !detail.materials.some(row =>
              row.materialId === material.materialId && row.contentHash === material.contentHash)))
            throw new ConflictException("请核对报案状态、实际事故时段、原保险人和每份授权材料");
          if (command.requirementId !== (command.action === "supplement" ? detail.decision?.requirementId : null)) throw claimMismatch();
          const request: InsuranceClaimRequest = { orderId: scope.orderId, caseId: scope.caseId, insuranceId: scope.insuranceId,
            policyVersion: policy.policyVersion, policyNo: policy.policyNo, limitId: policy.limitId, currency: policy.currency,
            incidentAt, losses, requestId: randomUUID(), requestHash: "", binding, externalClaimId: detail.decision?.externalClaimId ?? null,
            action: command.action, requirementId: command.requirementId, materials: command.materials, recipient: command.recipient,
            permissionReference: command.permissionReference, operationId: command.operationId };
          request.requestHash = claimRequestDigest(request);
          claimRequest.parse(request);
          await this.permit(tx, scope, actor, request, "send");
          const stored = await appendClaim(tx, scope, ledger, actor.userId, detail.caseRevision, request.requestId, limitKey,
            { kind: "submit", request, command, policy });
          if (!stored) throw claimMismatch();
          intent = { request, originVersion, userId: actor.userId };
          return stored;
        }
      }, tx);
      return { receipt: result.receipt, intent: replayed ? undefined : intent };
    });
    // 派发权只存在于首次提交成功的调用栈；并发回放及原号查询只返回首次本地收据。
    if (outcome.intent) await this.dispatch(p, outcome.intent);
    return outcome.receipt;
  }

  private async revalidateSubmission(p: Params, intent: Intent) {
    const { request } = intent;
    await this.within(p, "write", CLAIM_SUBMIT, async (tx, scope, actor, book) => {
      const { ledger, originVersion } = await this.load(tx, scope, book);
      if (actor.userId !== intent.userId || originVersion !== intent.originVersion || ledger.pending?.status !== "dispatching"
        || !same(ledger.latest?.request, request)) throw claimMismatch();
      await this.permit(tx, scope, actor, request, "send");
    });
  }

  private async *attachments(p: Params, intent: Intent, signal: AbortSignal) {
    // 只持有正在发送的一件原图。每次读回后重核原订单、文件和对外许可，禁止延迟读取已撤权材料。
    for (const item of intent.request.materials) {
      signal.throwIfAborted();
      const file = await this.services.claimMaterials.read(p.orderId, p.caseId, item.materialId);
      if (createHash("sha256").update(file.bytes).digest("hex") !== item.contentHash) throw claimMismatch();
      await this.revalidateSubmission(p, intent);
      signal.throwIfAborted();
      yield { materialId: item.materialId, mediaType: file.mediaType, bytes: file.bytes };
    }
  }

  private async dispatch(p: Params, intent: Intent) {
    const { request } = intent;
    const operation = new AbortController();
    // 每件沿原图读取时限另给时间，不能因材料较多重置外部提交次数。
    const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(8000 + 10000 * request.materials.length)]);
    let result: InsuranceClaimResult;
    try {
      await this.revalidateSubmission(p, intent);
      signal.throwIfAborted();
      result = await this.provider!.claims!.submit(structuredClone(request), this.attachments(p, intent, signal), signal);
    }
    catch { result = { status: "unknown" }; }
    finally { operation.abort(); }
    await this.accept(p, request, result);
  }

  async query(p: Params, requestId: string) {
    if (!uuid.safeParse(requestId).success) throw absent();
    const request = await this.within(p, "read", undefined, async (tx, scope, actor) => {
      if (!has(CLAIM_SUBMIT) && !has(CLAIM_VERIFY)) throw denied();
      const { ledger } = await readClaimLedger(tx, scope);
      const request = ledger.applications.get(requestId)?.request;
      if (!request) throw absent();
      await this.permit(tx, scope, actor, request, "query");
      return request;
    });
    let result: InsuranceClaimResult;
    try { result = await this.provider!.claims!.query(structuredClone(request), AbortSignal.timeout(8000)); }
    catch { result = { status: "unknown" }; }
    await this.accept(p, request, result);
    return this.detail(p);
  }

  private accept(p: Params, request: InsuranceClaimRequest, result: InsuranceClaimResult) {
    return this.within(p, "write", undefined, async (tx, scope, actor) => {
      if (!has(CLAIM_SUBMIT) && !has(CLAIM_VERIFY)) throw denied();
      const { ledger } = await readClaimLedger(tx, scope);
      const original = ledger.applications.get(request.requestId);
      if (!original || !ledger.limitKey || !same(original.request, request)) throw claimMismatch();
      if (!await this.configured(tx, scope, request.binding)) throw new ServiceUnavailableException("原保险商户或配置已变化");
      if (result.status === "unknown") {
        if (ledger.pending?.requestId === request.requestId && ledger.pending.status === "dispatching")
          await appendClaim(tx, scope, ledger, actor.userId, original.caseRevision, request.requestId, ledger.limitKey, { kind: "unknown" });
        return;
      }
      await recordClaimObservation(tx, scope, actor.userId, ledger, request.requestId, result.observation);
    });
  }
}
