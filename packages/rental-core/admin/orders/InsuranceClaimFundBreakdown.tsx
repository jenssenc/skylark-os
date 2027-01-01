/** 同版原款与逐损失净额沿受权投影，原款关联由案件页按核款和财务权限办理。 */
import type { ReactNode } from "react";
import { Alert, DataTableText, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { claimFundReference } from "@rental-os/rental-core";
import type { InsuranceClaimDetail } from "@rental-os/rental-core/clients/staff";
import { InsuranceClaimAmount, insuranceCaseTime } from "./InsuranceClaimCaseFacts";
import { insuranceCaseBeneficiaries, insuranceClaimFundReasons, useInsuranceClaimCaseText } from "./insurance-claim-case-messages";

type FundSources = NonNullable<NonNullable<InsuranceClaimDetail["reconciliation"]>["sources"]>;
type FundLine = NonNullable<FundSources["allocations"]>[number];
type LossFunds = NonNullable<FundSources["losses"]>[number];
type FundReference = FundLine["reference"];
const instruments: Record<FundLine["instrument"], string> = {
  insurance: "保险赔款", rental: "租金与费用", deposit: "押金", preauthorization: "预授权"
};
const directions: Record<FundLine["direction"], string> = {
  payment: "赔付", recovery: "追回", receipt: "实收", refund: "实退", capture: "抵扣"
};
const bases: Record<FundLine["allocations"][number]["basis"], string> = {
  single_loss_request: "原申请唯一损失", original_transaction: "对应原交易分款", recorded_reference: "已登记原分款依据"
};
const purposes = { same_loss: "同一损失赔偿", independent_cost: "独立费用" };
const beneficiaries = ["tenant", "order_customer", "repairer"] as const;
const lossKey = (source: LossFunds["source"]) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const lossLabel = (source: LossFunds["source"]) => source.inspectionId + " / " + source.exceptionIndex;
const referenceId = (reference: FundReference) => reference.kind === "insurance_transaction" ? reference.transactionId : reference.eventId;
const referenceKey = (reference: FundReference) => JSON.stringify(reference.kind === "insurance_transaction"
  ? [reference.kind, reference.insuranceId, reference.transactionId] : [reference.kind, reference.eventId]);

export type FundLineAction = (line: FundLine) => ReactNode;
function OriginalFundLines({ rows, action }: { rows: FundLine[]; action?: FundLineAction }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  const details = (line: FundLine) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "reference", label: t("逐笔原款编号"), value: referenceId(line.reference), wide: true },
      { key: "kind", label: t("原款来源类型"), value: t(line.reference.kind === "insurance_transaction" ? "原保险交易" : "原订单资金事件") },
      { key: "version", label: t("原款来源版本"), value: line.reference.version, wide: true },
      { key: "insurance", label: t("原保险编号"), value: line.reference.kind === "insurance_transaction" ? line.reference.insuranceId : "—", wide: true },
      { key: "instrument", label: t("账户"), value: t(instruments[line.instrument]) },
      { key: "direction", label: t("类型"), value: t(directions[line.direction]) },
      { key: "amount", label: t("原款金额"), value: <InsuranceClaimAmount value={line.amount} currency={line.currency} /> },
      { key: "beneficiary", label: t("原受益方"), value: t(insuranceCaseBeneficiaries[line.beneficiary]) },
      { key: "at", label: t("实际发生时间（UTC）"), value: insuranceCaseTime(line.occurredAt) ?? t("待核实") },
      { key: "original", label: t("对应原款编号"), value: line.original ? referenceId(line.original) : "—", wide: true },
      { key: "originalVersion", label: t("对应原款版本"), value: line.original?.version ?? "—", wide: true },
      { key: "unrelated", label: t("已明确不归本案金额"), value: <InsuranceClaimAmount value={line.unrelatedAmount} currency={line.currency} /> },
      { key: "unassigned", label: t("逐损失未归属金额"), value: <InsuranceClaimAmount value={line.unassignedAmount} currency={line.currency} /> },
      { key: "verified", label: t("原交易核实状态"), value: t(line.verified ? "原交易已逐笔核实" : "待逐笔核实") },
      { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, line.gaps), wide: true }
    ]} />
    {line.allocations.map(allocation => <RecordDisclosure
      key={JSON.stringify([lossKey(allocation.source), allocation.purpose])} title={lossLabel(allocation.source)}>
      <RecordFacts items={[
        { key: "revision", label: t("原检查修订"), value: allocation.inspectionRevision },
        { key: "amount", label: t("本损失关联金额"), value: <InsuranceClaimAmount value={allocation.amount} currency={line.currency} /> },
        { key: "basis", label: t("分款依据"), value: t(bases[allocation.basis]) },
        { key: "purpose", label: t("原合同用途"), value: allocation.purpose ? t(purposes[allocation.purpose]) : t("待核实") },
        { key: "contract", label: t("原合同依据"), value: allocation.contractReference ?? t("待核实"), wide: true },
        { key: "linkRevision", label: t("原分款修订"), value: allocation.linkRevision ?? t("待核实") }
      ]} />
    </RecordDisclosure>)}
    {!line.allocations.length && <span>{t("本笔原款尚未提供逐损失分款。")}</span>}
    {compact && action?.(line)}
  </RecordDetailStack>;
  return <RecordDisclosure title={t("逐笔原款与损失分款")}><RecordDetailStack>
    {toggle}<Table dataSource={rows} rowKey={row => referenceKey(row.reference)} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? details : undefined} expandable={compact ? undefined : { expandedRowRender: details }} columns={[
        { title: t("逐笔原款编号"), render: (_, row) => <DataTableText primary={referenceId(row.reference)}
          secondary={t(instruments[row.instrument]) + " · " + t(directions[row.direction])} /> },
        { title: t("原款金额"), render: (_, row) => <InsuranceClaimAmount value={row.amount} currency={row.currency} /> },
        { title: t("逐损失未归属金额"), render: (_, row) => <InsuranceClaimAmount value={row.unassignedAmount} currency={row.currency} /> },
        { title: t("原交易核实状态"), render: (_, row) => t(row.verified ? "原交易已逐笔核实" : "待逐笔核实") },
        { title: t("待核依据"), render: (_, row) => insuranceClaimFundReasons(t, row.gaps) },
        ...(action ? [{ title: t("操作"), render: (_: unknown, row: FundLine) => action(row) }] : [])
      ]} />
    {!rows.length && <span>{t("本次未列可核的逐笔款项。")}</span>}
  </RecordDetailStack></RecordDisclosure>;
}

function IndividualLossFunds({ rows }: { rows: LossFunds[] }) {
  const { t } = useInsuranceClaimCaseText(), { compact, toggle } = useCompactList();
  const details = (loss: LossFunds) => {
    const money = (amount?: number | null) => <InsuranceClaimAmount value={amount} currency={loss.currency} />;
    return <RecordDetailStack>
      <RecordFacts items={[
        { key: "inspection", label: t("原损失"), value: lossLabel(loss.source), wide: true },
        { key: "revision", label: t("原检查修订"), value: loss.inspectionRevision },
        { key: "currency", label: t("原来源币种"), value: loss.currency },
        { key: "assessed", label: t("原始核损"), value: money(loss.assessed) },
        { key: "charge", label: t("原客户应收"), value: money(loss.customerCharge) },
        { key: "waiver", label: t("原免赔减免"), value: money(loss.waiverReduction) },
        { key: "received", label: t("本损失客户实收"), value: money(loss.customer?.received) },
        { key: "refunded", label: t("本损失客户实退"), value: money(loss.customer?.refunded) },
        { key: "captured", label: t("本损失客户抵扣"), value: money(loss.customer?.captured) },
        { key: "net", label: t("本损失客户已核净额"), value: money(loss.customer?.net) },
        { key: "partner", label: t("本损失合作责任金额"), value: money(loss.partner?.responsibility) },
        { key: "compensation", label: t("本损失租赁商已核实得"), value: money(loss.tenantCompensation) },
        { key: "excess", label: t("本损失超核损额"), value: money(loss.compensationExcess) },
        { key: "gaps", label: t("待核依据"), value: insuranceClaimFundReasons(t, loss.gaps), wide: true }
      ]} />
      <Table dataSource={beneficiaries.map(beneficiary => ({ beneficiary, value: loss.insurance[beneficiary] }))}
        rowKey="beneficiary" pagination={false} scroll={{ x: "max-content" }} columns={[
          { title: t("原受益方"), render: (_, row) => t(insuranceCaseBeneficiaries[row.beneficiary]) },
          { title: t("本损失保险已核赔付"), render: (_, row) => money(row.value?.paid) },
          { title: t("本损失保险已核追回"), render: (_, row) => money(row.value?.recovered) },
          { title: t("本损失保险已核净额"), render: (_, row) => money(row.value?.net) }
        ]} />
      {loss.partner?.references.map(reference => <RecordFacts key={JSON.stringify([reference.lineKey, reference.revision])} items={[
        { key: "line", label: t("结算行号"), value: reference.lineKey, wide: true },
        { key: "revision", label: t("原结算修订"), value: reference.revision },
        { key: "amount", label: t("本损失关联金额"), value: money(reference.amount) }
      ]} />)}
    </RecordDetailStack>;
  };
  return <RecordDisclosure title={t("逐损失收退与赔偿核对")}><RecordDetailStack>
    <Alert type="info" title={t("客户净额含本损失已核抵扣，实际收退分列。保险金额按原受益方分别核对。")} />
    {toggle}<Table dataSource={rows} rowKey={row => lossKey(row.source)} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? details : undefined} expandable={compact ? undefined : { expandedRowRender: details }} columns={[
        { title: t("原损失"), render: (_, row) => <DataTableText primary={lossLabel(row.source)}
          secondary={t("原检查修订") + " " + row.inspectionRevision} /> },
        { title: t("原始核损"), render: (_, row) => <InsuranceClaimAmount value={row.assessed} currency={row.currency} /> },
        { title: t("本损失租赁商已核实得"), render: (_, row) => <InsuranceClaimAmount value={row.tenantCompensation} currency={row.currency} /> },
        { title: t("本损失超核损额"), render: (_, row) => <InsuranceClaimAmount value={row.compensationExcess} currency={row.currency} /> },
        { title: t("待核依据"), render: (_, row) => insuranceClaimFundReasons(t, row.gaps) }
      ]} />
    {!rows.length && <span>{t("本次未列可核的逐损失收退。")}</span>}
  </RecordDetailStack></RecordDisclosure>;
}

export function InsuranceClaimFundBreakdown({ value, action }: { value: InsuranceClaimDetail; action?: FundLineAction }) {
  const { t } = useInsuranceClaimCaseText();
  const sources = value.reconciliation?.sources;
  if (!sources) return null;
  const lines = sources.allocations, losses = sources.losses;
  if (!lines && !losses) return <Alert type="info" title={t("当前原件未提供逐损失分款与净额，请核对读取权限与接口版本。")} />;
  const valid = (!lines || new Set(lines.map(line => referenceKey(line.reference))).size === lines.length
    && lines.every(line => {
      const reference = line.reference;
      return claimFundReference.safeParse(reference).success
        && (reference.kind === "insurance_transaction"
          ? reference.insuranceId === value.insuranceId && value.payments.some(payment =>
            payment.transactionId === reference.transactionId && payment.transactionVersion === reference.version)
          : sources.customerFunds?.events.some(event => event.id === reference.eventId))
        && new Set(line.allocations.map(allocation => JSON.stringify([lossKey(allocation.source), allocation.purpose]))).size === line.allocations.length
        && (!losses || line.allocations.every(allocation => losses.some(loss => lossKey(loss.source) === lossKey(allocation.source)
          && loss.inspectionRevision === allocation.inspectionRevision)));
    }))
    && (!losses || new Set(losses.map(loss => lossKey(loss.source))).size === losses.length);
  if (!valid) return <Alert type="warning" title={t("逐损失账源与原案件版本不一致，请重新读取原理赔。")} />;
  return <RecordDetailStack>
    <Alert type="info" title={t("逐损失金额沿本次受权来源版本读取。客户收退、保险赔付与追回分别列示，合作付款沿原结算凭据核对。")} />
    <RecordFacts items={[{ key: "revision", label: t("原分款修订"), value: sources.linkRevision ?? t("待核实") }]} />
    {sources.correctionRequired && <Alert type="warning" title={t("同源分款超占，逐损失实得暂不列示")}
      description={t("只能更正原分款并减少超占。请核原款与对应退款或追回，不能增加其他损失的净占用。")} />}
    {lines ? <OriginalFundLines rows={lines} action={action} /> : <Alert type="info" title={t("当前原件未提供逐笔分款，请核对读取权限与接口版本。")} />}
    {losses ? <IndividualLossFunds rows={losses} /> : <Alert type="info" title={t("当前原件未提供逐损失净额，请核对读取权限与接口版本。")} />}
  </RecordDetailStack>;
}
