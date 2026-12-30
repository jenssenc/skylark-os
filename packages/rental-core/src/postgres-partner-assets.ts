/** 合作协议写入沿租户、空间、原件的锁序。召回只缩短新业务窗口，退回只关联已完成的实物交接。 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { requestFingerprint } from "./postgres-idempotency";
import { requireRentalIndustryEntitlement, RENTAL_INDUSTRY_FEATURES } from "./industry-entitlements";
import { PARTNER_ACCOUNT, PARTNER_PAY, PARTNER_SETTLE, PARTNER_WRITE_CODES, partnerListQuery, partnerMonth,
  type PartnerAgreement, type PartnerCommand, type PartnerList, type PartnerOperation } from "./partner-assets";
import { decodePartner, partnerActor, partnerConflict, partnerHistory, partnerNamespace, partnerOperationKey, partnerSummary, persistPartner, readPartner,
  type AgreementRow, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";
import { partnerEvidence, partnerIdentity, partnerReceipt, partnerReceive, partnerReturn, releasedQuantity,
  type PartnerSources } from "./postgres-partner-receiving";
import { partnerBases, partnerPreview, partnerSettle } from "./postgres-partner-settlement";

const uuid = z.string().uuid();
const unavailable = () => new NotFoundException("合作协议不在当前范围");

export class RentalPartnerRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly reads: PartnerSources<Tx>, private readonly accounting: () => RentalAssetAccountingRepository<Tx>) {}

  private async check(tx: Tx, actor: PartnerActor) {
    actor.current();
    if (await this.contacts.resolveWorkspaceId(tx, actor.tenantId) !== actor.workspaceId
      || this.contacts.getRequestUserId() !== actor.userId || !actor.has("rental-os:station:view")) throw unavailable();
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, actor, RENTAL_INDUSTRY_FEATURES.partnerAssets);
    actor.current();
  }
  private observe<T>(tenantId: string, work: (tx: Tx, actor: PartnerActor) => Promise<T>) {
    const actor = partnerActor(tenantId);
    return this.store.$transaction(async tx => {
      await this.check(tx, actor);
      const result = await work(tx, actor);
      actor.current();
      return result;
    }, { isolationLevel: "RepeatableRead" });
  }
  list(tenantId: string, query: unknown): Promise<PartnerList> {
    const parsed = partnerListQuery.safeParse(query);
    if (!parsed.success) throw new BadRequestException("协议查询条件无效");
    const { after, locationId, itemGroupId, operatorId, status, expiresBy } = parsed.data;
    return this.observe(tenantId, async (tx, actor) => {
      if (locationId && actor.locations && !actor.locations.includes(locationId)) throw unavailable();
      const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
        WHERE a."tenantId"=${tenantId} AND a."workspaceId"=${actor.workspaceId}
          ${actor.own ? sql`AND a."createdBy"=${actor.userId}` : sql``}
          ${actor.locations ? sql`AND a."locationId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(actor.locations)} AS JSONB)))
            AND a.body#>'{terms,returnLocationIds}' <@ CAST(${JSON.stringify(actor.locations)} AS JSONB)` : sql``}
          ${after ? sql`AND a.id>${after}` : sql``} ${operatorId ? sql`AND a."operatorId"=${operatorId}` : sql``}
          ${locationId ? sql`AND a."locationId"=${locationId}` : sql``} ${itemGroupId ? sql`AND a."itemGroupId"=${itemGroupId}` : sql``}
          ${status ? sql`AND a.status=${status}` : sql``} ${expiresBy ? sql`AND a."endsAt"<=${new Date(expiresBy)}` : sql``}
        ORDER BY a.id LIMIT 51`);
      return { rows: rows.slice(0, 50).map(row => {
        const record = decodePartner(actor, row);
        actor.visible(record.terms, record.createdBy);
        return partnerSummary(record);
      }), nextAfter: rows.length > 50 ? rows[49].id : null };
    });
  }
  detail(tenantId: string, id: string): Promise<PartnerAgreement> {
    if (!uuid.safeParse(id).success) throw new BadRequestException("合作协议引用无效");
    return this.observe(tenantId, async (tx, actor) => {
      const record = await readPartner(tx, actor, id, false);
      if (!record) throw unavailable();
      const { timeline, versions, terminatedAt } = await partnerHistory(tx, actor, record);
      const { conflicts, handovers } = await partnerEvidence(tx, this.reads, actor, record);
      if (actor.seeSettlement && record.settlements.length) await partnerBases(tx, this.accounting(), actor, record, new Date());
      const history = timeline.flatMap(event => {
        const code = PARTNER_WRITE_CODES[event.action];
        if (code === PARTNER_ACCOUNT && !actor.seeAccount || code === PARTNER_SETTLE && !actor.seeSettlement
          || code === PARTNER_PAY && (!actor.seeSettlement || !actor.seeAccount)) return [];
        return [{ revision: event.revision, recordedAt: event.recordedAt, recordedBy: event.recordedBy, action: event.action,
          reason: event.reason, evidenceReference: event.evidenceReference }];
      });
      const settlements = actor.seeSettlement ? record.settlements.map(row => ({ ...row,
        payments: actor.seeAccount ? row.payments : [] })) : null;
      return { ...partnerSummary(record), terms: { ...record.terms, fee: actor.seeTerms ? record.terms.fee : null },
        activatedAt: record.activatedAt, terminatedAt, versions, handovers,
        termsRevision: record.termsRevision, history, conflicts, receipts: record.receipts, settlements,
        accounts: actor.seeAccount ? record.accounts : null };
    });
  }
  preview(tenantId: string, id: string, month: string) {
    if (!uuid.safeParse(id).success || !partnerMonth.safeParse(month).success) throw new BadRequestException("协议或结算月份无效");
    return this.observe(tenantId, async (tx, actor) => {
      if (!actor.seeSettlement) throw new ForbiddenException("缺少合作对账授权");
      const record = await readPartner(tx, actor, id, false);
      if (!record) throw unavailable();
      await partnerHistory(tx, actor, record);
      const { conflicts, handovers } = await partnerEvidence(tx, this.reads, actor, record);
      if (conflicts.some(row => row.code === "source_changed")) throw partnerConflict();
      return partnerPreview(tx, this.accounting(), actor, record, month, new Date(), handovers);
    });
  }
  async verify(tenantId: string, receipt: Exclude<PartnerOperation, { status: "unknown" }> & { rejectionFingerprint?: string }) {
    const actor = partnerActor(tenantId, receipt.action);
    return this.observe(tenantId, async tx => {
      const record = await readPartner(tx, actor, receipt.id, false);
      if (!record) return false;
      const { timeline } = await partnerHistory(tx, actor, record);
      await partnerEvidence(tx, this.reads, actor, record);
      if ([PARTNER_PAY, PARTNER_SETTLE].includes(PARTNER_WRITE_CODES[receipt.action]))
        await partnerBases(tx, this.accounting(), actor, record, new Date());
      actor.current();
      if (receipt.status === "rejected") {
        const { rejectionFingerprint, ...rejected } = receipt;
        const key = partnerOperationKey(actor, receipt.operationId);
        const rows = await tx.$queryRaw<Array<{ requestHash: string }>>(sql`SELECT i."requestHash" FROM rental_order_idempotency_records i
          WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${actor.workspaceId} AND i.action=${partnerNamespace}
            AND i."idempotencyKey"=${key} AND i.status='succeeded' AND i."orderId" IS NULL AND i.response=CAST(${JSON.stringify(receipt)} AS JSONB)
            AND NOT EXISTS (SELECT 1 FROM rental_partner_events e WHERE e."tenantId"=i."tenantId"
              AND e."workspaceId"=i."workspaceId" AND e."operationKey"=i."idempotencyKey")`);
        return rows.length === 1 && rejectionFingerprint === requestFingerprint({ key, rejected, requestHash: rows[0].requestHash });
      }
      const event = timeline[receipt.revision - 1];
      return event?.eventId === receipt.eventId && event.operationId === receipt.operationId && event.action === receipt.action
        && event.recordedAt === receipt.recordedAt && event.recordedBy === actor.userId;
    });
  }

  async command(tx: Tx, tenantId: string, id: string, input: PartnerCommand) {
    const actor = partnerActor(tenantId, input.action);
    await lockRentalBusinessTenant(tx, tenantId);
    await this.check(tx, actor);
    const { workspaceId } = actor;
    const [space] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM business_workspaces
      WHERE "tenantId"=${tenantId} AND id=${workspaceId} AND status='active' FOR UPDATE`);
    if (!space || !uuid.safeParse(id).success) throw unavailable();
    const prior = await readPartner(tx, actor, id, true);
    if (!prior && input.action !== "draft") throw unavailable();
    if ((prior?.revision ?? 0) !== input.expectedRevision) throw partnerConflict();
    const { conflicts, handovers } = prior ? await partnerEvidence(tx, this.reads, actor, prior) : { conflicts: [], handovers: [] };
    if (prior) await partnerHistory(tx, actor, prior);
    const now = new Date(), eventId = randomUUID();
    let record: PartnerRecord;
    if (input.action === "draft") {
      const { terms } = input;
      if (prior && prior.status !== "draft" || Date.parse(terms.endAt) <= now.getTime()) throw partnerConflict();
      const partnerName = await partnerIdentity(tx, actor, terms);
      record = { id, createdBy: prior?.createdBy ?? actor.userId, revision: input.expectedRevision + 1, status: "draft",
        agreementNo: terms.agreementNo, operatorId: terms.operatorId, partnerName, ownerName: terms.ownerName,
        locationId: terms.locationId, itemGroupId: terms.itemGroupId, startAt: terms.startAt, endAt: terms.endAt,
        plannedQuantity: terms.plannedQuantity, receivedQuantity: 0, returnedQuantity: 0, recalledAt: null, activatedAt: null,
        terms, termsRevision: input.expectedRevision + 1, receipts: [], accounts: [], settlements: [] };
    } else {
      if (!prior) throw unavailable();
      record = prior;
      record.revision++;
      if (input.action === "activate") {
        if (record.status !== "draft" || Date.parse(record.endAt) <= now.getTime()
          || await partnerIdentity(tx, actor, record.terms) !== record.partnerName) throw partnerConflict();
        record.status = "active";
        record.activatedAt = now.toISOString();
        record.termsRevision = record.revision;
      } else if (input.action === "extend") {
        if (record.status !== "active" || record.recalledAt || conflicts.some(row => row.code === "source_changed")
          || Date.parse(input.endAt) <= Math.max(Date.parse(record.endAt), now.getTime())
          || Date.parse(input.qualifiedUntil) < Date.parse(input.endAt)
          || await partnerIdentity(tx, actor, record.terms) !== record.partnerName) throw partnerConflict();
        record.endAt = input.endAt;
        record.terms = { ...record.terms, endAt: input.endAt, qualification: input.qualification, qualifiedUntil: input.qualifiedUntil };
        record.termsRevision = record.revision;
      } else if (input.action === "receive" || input.action === "inspect") {
        await partnerReceive(tx, this.reads, actor, record, input, eventId, now, handovers);
      } else if (input.action === "return") {
        partnerReturn(record, input, handovers);
      } else if (input.action === "recall") {
        const subject = input.receiptId ? partnerReceipt(record, input.receiptId) : record;
        if (record.status !== "active" || Date.parse(input.notifiedAt) > now.getTime()
          || Date.parse(input.effectiveAt) < Date.parse(input.notifiedAt) || Date.parse(input.effectiveAt) >= Date.parse(record.endAt)
          || subject.recalledAt && Date.parse(input.effectiveAt) >= Date.parse(subject.recalledAt)) throw partnerConflict();
        subject.recalledAt = new Date(input.effectiveAt).toISOString();
      } else if (input.action === "terminate") {
        if (record.status === "terminated" || Date.parse(input.effectiveAt) > now.getTime()
          || record.activatedAt && Date.parse(input.effectiveAt) < Date.parse(record.activatedAt)
          || releasedQuantity(handovers) !== record.receivedQuantity
          || handovers.some(item => Date.parse(item.handedOverAt) > Date.parse(input.effectiveAt)))
          throw new ConflictException("须先完成并核对全部实物交回");
        record.status = "terminated";
      } else if (input.action === "account") {
        const previous = record.accounts.at(-1);
        if (!record.activatedAt || Date.parse(input.verifiedAt) > now.getTime()
          || previous && Date.parse(input.verifiedAt) <= Date.parse(previous.verifiedAt)) throw partnerConflict();
        record.accounts.push({ revision: record.revision, beneficiary: input.beneficiary, accountReference: input.accountReference,
          accountLastFour: input.accountLastFour, verifiedAt: input.verifiedAt, evidenceReference: input.evidenceReference });
      } else {
        if (conflicts.some(row => row.code === "source_changed")) throw partnerConflict();
        await partnerSettle(tx, this.accounting(), actor, record, input, eventId, now, handovers);
      }
    }
    actor.current();
    return persistPartner(tx, actor, record, input, eventId, now);
  }
}
