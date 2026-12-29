/** 经营期间一律重读原范围与来源。按空间串行核对版本，成本实付和月结只追加至同一业务事务。 */
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ASSET_ACCOUNTING_VIEW, ASSET_ACCOUNTING_EXPORT, ASSET_DEPRECIATION_VIEW, ASSET_PERIOD_WRITES, ASSET_PERIOD_ACTIONS,
  assetPeriodCommand, assetPeriodTarget, periodMonth, type AssetPeriodAction, type AssetPeriodCommand, type AssetPeriodTarget,
  type AssetPeriodReceipt } from "./asset-accounting-period";
import { accountingSources, type AccountingSources, type AccountingScope } from "./postgres-asset-accounting-sources";
import { parseReport, reportResult, reportRow, reportTargets } from "./postgres-asset-report";
import type { AssetReportRow } from "./asset-accounting-report";
import { recordPeriod, statement, type PeriodAccess, type PeriodEvent } from "./asset-accounting-statement";
import { ACQUISITION_COST_VIEW } from "./acquisition-cost-basis";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import { RENTAL_REVENUE_VIEW } from "./order-rent-basis";
import { RENT_CASH_FINANCE_READ } from "./confirmed-rent-cash";
import { ASSET_EXIT_READ_CODES, ASSET_EXIT_CASH } from "./asset-exit";
import { assertAssetPaymentReferenceAvailable } from "./postgres-asset-exit-storage";
import { ASSET_PROFILE_READ_CODES } from "./asset-operating-profile";
import { LOT_READ_CODES } from "./operating-lots";
import { isValidTimeZone } from "./business-day";
import { requestFingerprint } from "./postgres-idempotency";
import { lockRentalBusinessTenant } from "./postgres-business-fence";
import { RENTAL_INDUSTRY_FEATURES, requireRentalIndustryEntitlement } from "./industry-entitlements";
import type { RentalCoreFactContacts, RentalCoreFactStorage, RentalCoreFactTransaction } from "./core-fact-storage";

const forbidden = () => new ForbiddenException("缺少资产、成本、原交易或经营期间的当前权限");
const invalid = () => new ServiceUnavailableException("经营期间版本与原办理记录不一致");
export function periodAuthority(identity: Partial<RequestIdentity> | undefined, tenantId: string, workspaceId: string,
  target: Pick<AssetPeriodTarget,"kind">, action?: AssetPeriodAction) {
  const any = (codes: readonly string[]) => !!identity?.permissions?.some(code => code === "*" || codes.includes(code));
  if (!workspaceId || !identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
    || !["operator","staff"].includes(identity.audience ?? "") || !Array.isArray(identity.permissions)
    || !any([ASSET_ACCOUNTING_VIEW]) || !any([ACQUISITION_COST_VIEW]) || !any(ACQUISITION_READ_CODES)
    || !any(["rental-core:asset:view","rental-core:asset:manage"]) || !any(RENT_CASH_FINANCE_READ)
    || !any([ASSET_EXIT_READ_CODES[0], ASSET_EXIT_CASH]) || !any(target.kind === "asset" ? ASSET_PROFILE_READ_CODES : LOT_READ_CODES)
    || target.kind === "asset" && (![RENTAL_REVENUE_VIEW,"rental-os:order:view","rental-core:maintenance:view"].every(code => any([code])))) throw forbidden();
  const depreciation = any([ASSET_DEPRECIATION_VIEW]);
  const actions = ASSET_PERIOD_ACTIONS.filter(value => identity.audience === "operator" && any([ASSET_PERIOD_WRITES[value]])
    && (depreciation || !["close","adjust","depreciation"].includes(value)));
  if (action && !actions.includes(action)) throw forbidden();
  const access: PeriodAccess = { actions, depreciation, exportable: any([ASSET_ACCOUNTING_EXPORT]) };
  return { actor: identity.userId, access };
}
type EventRow = Pick<PeriodEvent,"id"|"revision"|"recordedBy"> & { recordedAt: Date; operationId: string; action: string;
  month: string; closedMonth: string | null; adjustmentMonth: string | null; paymentLine: string | null; body: unknown };
const lineOf = (input: AssetPeriodCommand) => "reference" in input ? input.reference : null;
async function history(tx: RentalCoreFactTransaction, scope: AccountingScope): Promise<PeriodEvent[]> {
  const { tenantId, workspaceId, target } = scope;
  const rows = await tx.$queryRaw<EventRow[]>(sql`SELECT * FROM rental_asset_accounting_events WHERE "tenantId"=${tenantId}
    AND "workspaceId"=${workspaceId} AND kind=${target.kind} AND "targetId"=${target.id} ORDER BY revision`);
  return rows.map((row,index) => {
    const { event, fingerprint } = row.body as { event?: PeriodEvent; fingerprint?: string } ?? {};
    if (!event || !assetPeriodCommand.safeParse(event.input).success || fingerprint !== requestFingerprint({ tenantId, workspaceId, target, event })
      || row.revision !== index + 1 || row.revision !== event.revision || row.id !== event.id || row.recordedBy !== event.recordedBy
      || row.recordedAt.toISOString() !== event.recordedAt || row.action !== event.input.action || row.operationId !== event.input.operationId
      || row.month !== event.input.month || row.closedMonth !== (row.action === "close" ? row.month : null)
      || row.paymentLine !== lineOf(event.input) || row.adjustmentMonth !== (event.input.action === "adjust" ? event.input.adjustmentMonth : null)
      || !!event.snapshot !== (row.action === "close" || row.action === "adjust") || !!event.policy !== (row.action === "depreciation")
      || !!event.differences !== (row.action === "adjust")) throw invalid();
    return event;
  });
}
export class RentalAssetAccountingRepository<Tx extends RentalCoreFactTransaction> {
  constructor(private readonly store: RentalCoreFactStorage<Tx>, private readonly contacts: RentalCoreFactContacts<Tx>,
    private readonly dependencies: AccountingSources<Tx>) {}
  private async context(tx: Tx, tenantId: string, target: Pick<AssetPeriodTarget,"kind">, action?: AssetPeriodAction) {
    const identity = structuredClone(this.contacts.getRequestIdentity()) as Partial<RequestIdentity> | undefined;
    const workspaceId = this.contacts.getRequestWorkspaceId() ?? "", locations = structuredClone(this.contacts.getRequestLocationIds());
    const dataScope = this.contacts.getRequestDataScope(), { actor, access } = periodAuthority(identity,tenantId,workspaceId,target,action);
    const current = async () => {
      if (await this.contacts.resolveWorkspaceId(tx,tenantId) !== workspaceId || !isDeepStrictEqual(identity,this.contacts.getRequestIdentity())
        || this.contacts.getRequestUserId() !== actor || this.contacts.getRequestWorkspaceId() !== workspaceId
        || !isDeepStrictEqual(locations,this.contacts.getRequestLocationIds()) || this.contacts.getRequestDataScope() !== dataScope) throw forbidden();
    };
    await current();
    await requireRentalIndustryEntitlement(this.contacts.industryEntitlement, tx, { tenantId,workspaceId }, RENTAL_INDUSTRY_FEATURES.assetLifecycle);
    return { workspaceId, actor, access, locations, dataScope, current };
  }
  private async preview(tx: Tx, tenantId: string, target: AssetPeriodTarget, month: string, action?: AssetPeriodAction, exporting = false) {
    if (!assetPeriodTarget.safeParse(target).success) throw new BadRequestException("经营对象无效");
    if (!periodMonth.safeParse(month).success) throw new BadRequestException("经营月份格式为 YYYY-MM");
    if (action) await lockRentalBusinessTenant(tx,tenantId);
    const { workspaceId,actor,access,locations,dataScope,current } = await this.context(tx,tenantId,target,action);
    if (exporting && !access.exportable) throw forbidden();
    if (action) {
      const locked = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM business_workspaces WHERE "tenantId"=${tenantId} AND id=${workspaceId} FOR UPDATE`);
      if (locked.length !== 1) throw forbidden();
    }
    const zone = await this.timeZone(tx,tenantId,workspaceId,!!action);
    const scope: AccountingScope = { tenantId, workspaceId, actor, locations, own: dataScope === "own", target, zone };
    const observedAt = new Date().toISOString();
    const { events, facts } = await this.inputs(tx,scope,!!action,observedAt);
    const view = statement(scope, facts, events, month, observedAt, access);
    await current();
    return { scope, current, facts, events, view };
  }
  private async timeZone(tx: Tx, tenantId: string, workspaceId: string, lock: boolean) {
    const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
      FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} ${lock ? sql`FOR SHARE` : sql``}`);
    const zone = settings[0]?.zone;
    if (settings.length !== 1 || !zone || !isValidTimeZone(zone)) throw new ConflictException("经营核算需要明确有效的营业时区");
    return zone;
  }
  private async inputs(tx: Tx, scope: AccountingScope, lock: boolean, observedAt: string) {
    const events = await history(tx,scope);
    const facts = await accountingSources(tx,scope,this.dependencies,lock,observedAt);
    if (events.some(row => row.currency !== facts.currency || row.zone !== scope.zone))
      throw new ConflictException("原经营币种或时区已变化，须先核对既有期间");
    return { events, facts };
  }
  report(tenantId: string, value: unknown, exporting: boolean) {
    const input = parseReport(value,exporting);
    return this.store.$transaction(async tx => {
      const { workspaceId,actor,access,locations,dataScope,current } = await this.context(tx,tenantId,input.filter);
      if (exporting && !access.exportable) throw forbidden();
      const zone = await this.timeZone(tx,tenantId,workspaceId,false), observedAt = new Date().toISOString();
      const scope = { tenantId,workspaceId,actor,locations,own: dataScope === "own",zone };
      const targets = await reportTargets(tx,scope,input.filter);
      if (targets.length * input.months.length > 1200) throw new ConflictException("一次最多核对一千二百个对象月，请缩小范围");
      const rows: AssetReportRow[] = [], versions: string[] = [];
      for (const target of targets) {
        const subject = { ...scope,target };
        // 同一对象只读取一次原交易，各月共享同一版来源。授权或原件不完整时不能继续拼总额。
        const { events,facts } = await this.inputs(tx,subject,false,observedAt);
        for (const month of input.months) {
          const view = statement(subject,facts,events,month,observedAt,access);
          rows.push(reportRow(view,input.filter.basis));
          versions.push(view.previewToken);
        }
      }
      await current();
      return reportResult(scope,input,rows,versions,access.exportable,observedAt);
    }, { isolationLevel: "RepeatableRead" });
  }
  read(tenantId: string, target: AssetPeriodTarget, month: string, exporting: boolean, token?: string) {
    return this.store.$transaction(async tx => {
      const { view } = await this.preview(tx,tenantId,target,month,undefined,exporting);
      if (exporting && (!token || token !== view.previewToken)) throw new ConflictException("导出范围或原件版本已变化，请重新核对");
      return view;
    }, { isolationLevel: "RepeatableRead" });
  }
  verifyReceipt(tenantId: string, receipt: Exclude<AssetPeriodReceipt,{ status: "unknown" }>) {
    return this.store.$transaction(async tx => {
      const { target,action,operationId } = receipt;
      if (!assetPeriodTarget.safeParse(target).success) throw new BadRequestException("经营对象无效");
      const { workspaceId,actor,current } = await this.context(tx,tenantId,target,action);
      if (target.kind === "asset") await this.dependencies.profiles.accountingSource(tx,tenantId,target.id,false);
      else await this.dependencies.lots.exitSource(tx,tenantId,target.id,false);
      const rows = await tx.$queryRaw<{ id: string; revision: number; action: string; targetId: string; kind: string }[]>(sql`
        SELECT id,revision,action,"targetId",kind FROM rental_asset_accounting_events WHERE "tenantId"=${tenantId}
        AND "workspaceId"=${workspaceId} AND "recordedBy"=${actor} AND "operationId"=${operationId}`);
      await current();
      return receipt.status === "rejected" ? rows.length === 0 : rows.length === 1 && rows[0].id === receipt.eventId
        && rows[0].revision === receipt.revision && rows[0].action === action && rows[0].targetId === target.id && rows[0].kind === target.kind;
    }, { isolationLevel: "RepeatableRead" });
  }
  async command(tx: Tx, tenantId: string, target: AssetPeriodTarget, input: AssetPeriodCommand) {
    const parsed = assetPeriodCommand.safeParse(input);
    if (!parsed.success || !isDeepStrictEqual(parsed.data,input)) throw new BadRequestException("请核对经营操作和原件");
    const { scope, current, facts, events, view } = await this.preview(tx,tenantId,target,input.month,input.action);
    const { workspaceId, actor } = scope;
    const event = recordPeriod(scope,facts,events,view,input,randomUUID());
    // 期间与处置分表记录。持有同一空间锁时核查两边，避免一张资金凭证行重复入账。
    if ("reference" in input) await assertAssetPaymentReferenceAvailable(tx, tenantId, workspaceId, input.reference);
    const { id,revision,recordedAt } = event, { action,operationId,month } = input;
    const body = { event, fingerprint: requestFingerprint({ tenantId,workspaceId,target,event }) };
    const count = await tx.$executeRaw(sql`INSERT INTO rental_asset_accounting_events
      (id,"tenantId","workspaceId",kind,"targetId",revision,action,month,"closedMonth","adjustmentMonth","operationId","recordedBy","recordedAt","paymentLine",body)
      VALUES (${id},${tenantId},${workspaceId},${target.kind},${target.id},${revision},${action},${month},${action === "close" ? month : null},
        ${action === "adjust" ? input.adjustmentMonth : null},${operationId},${actor},${new Date(recordedAt)},${lineOf(input)},${JSON.stringify(body)}::jsonb)
      ON CONFLICT DO NOTHING`);
    if (count !== 1) throw new ConflictException("经营版本已更新、原支付凭证行已使用或该期间已结，请先核对原操作");
    await current();
    return { revision, eventId: id };
  }
}
