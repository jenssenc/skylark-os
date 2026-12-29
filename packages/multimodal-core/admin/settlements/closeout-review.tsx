/** 保存前呈现Core原结单事实；不从银行余额推可退额，不在浏览器判财务结清或重算金额。 */
import { BusinessReference, CloseoutSchema, CloseoutViewSchema, FeeSourceReference,
  type Closeout, type CloseoutAdditionalFee, type CloseoutContractFees, type CloseoutFinancialReview as FinancialReview } from "../../src/settlements/contracts";
import { Alert, Button, Table } from "@rental-os/platform-admin/core";
import { DataTableMoney, FormSection, RecordFacts } from "@rental-os/platform-admin/ui";
import { columnRole, ShortCode } from "../list-ui";
import { closeoutDesks, workDesks, SettlementStatus, useSettlementNavigation } from "./shared";
import { useFinanceObserver } from "../directory-shared";
import type { CloseoutLineSummary, CloseoutPrepaidReview } from "../../src/settlements/contracts";

export function MeasuredPrepaidReview({ review, history }: { review?: CloseoutPrepaidReview; history: Closeout[] }) {
  if (!review) return null;
  const { scope, confirmedVersion } = review;
  const previous = history.find(row => row.prepaidFinalization);
  if (!scope) return <Alert type="warning" title="实测结算待核" description={review.reason} />;
  const status = confirmedVersion !== null ? `第 ${confirmedVersion} 版已核定`
    : previous ? `原第 ${previous.version} 版依据已变化，须重新核定` : "待财务核定";
  return <FormSection title="实测结算与客户预收">
    <RecordFacts items={[
      { key: "customer", label: "客户档案", value: <ShortCode value={scope.customerId} /> },
      { key: "version", label: "运输合同", value: `第 ${scope.orderRevision} 版` },
      { key: "gross", label: "调整后对客含税额", value: <DataTableMoney formatted={`CNY ${scope.finalGross}`} /> },
      { key: "charges", label: "原收费记录", value: `${scope.chargeIds.length} 项` },
      { key: "receipts", label: "合同收款记录", value: `${scope.movementIds.length} 笔` },
      { key: "status", label: "费用核定", value: status }
    ]} />
  </FormSection>;
}

export function TransportCostReview({ report }: { report: Closeout }) {
  const scope = report.transportScope;
  if (!scope) return null;
  return <FormSection title="本合同实际执行与成本范围">
    <RecordFacts items={[
      { key: "revision", label: "合同版本", value: `第 ${scope.orderRevision} 版` },
      { key: "own", label: "自营完成运单", value: `${scope.selfWaybills} 张` },
      { key: "commission", label: "委托完成运单", value: `${scope.commissionedWaybills} 张` },
      { key: "additional", label: "附加及迟来费用", value: `已核准 ${scope.additionalCount} 行` },
      { key: "costs", label: "有效成本分摊", value: `已列 ${scope.costs.length} 笔` },
      { key: "amount", label: "本合同已列直接成本", value: scope.directCost === null ? "未列分摊" : <DataTableMoney formatted={`CNY ${scope.directCost}`} /> }
    ]} />
    {!!scope.costs.length && <Table rowKey="id" dataSource={scope.costs} pagination={{ pageSize: 10 }} columns={[
      { title: "原成本", key: "id", ...columnRole.primary(150), render: (_, row) => <ShortCode value={row.id} /> },
      { title: "类别", key: "category", render: (_, row) => ({ labour: "人工", fuel: "燃油", toll: "通行费", handling: "装卸", other: "其他" })[row.category] },
      { title: "本合同分摊金额", key: "amount", ...columnRole.money(145), render: (_, row) => <DataTableMoney formatted={`CNY ${row.amount}`} /> },
      { title: "税务口径", key: "tax", render: (_, row) => row.taxStatus === "estimated" ? "暂估" : "已核实" },
      { title: "更正前成本", key: "original", render: (_, row) => row.replacesId ? <ShortCode value={row.replacesId} /> : "—" }
    ]} />}
  </FormSection>;
}

const sideNames = { sales: "销售应收", procurement: "采购应付", compensation: "赔付", recovery: "追偿" };
export function CloseoutLines({ rows }: { rows?: CloseoutLineSummary[] }) {
  if (!rows?.length) return null;
  const money = (value: string | null) => value === null ? "待确认" : <DataTableMoney formatted={`CNY ${value}`} />;
  return <FormSection title="已列费用分向核对"><Table rowKey="kind" dataSource={rows} pagination={false} columns={[
    { title: "账务方向", key: "kind", render: (_, r) => sideNames[r.kind] },
    { title: "确认 / 草稿", key: "count", render: (_, r) => `${r.confirmed} / ${r.draft}` },
    { title: "确认含税额", dataIndex: "gross", render: money }, { title: "已核销", dataIndex: "settled", render: money },
    { title: "待收付", dataIndex: "outstanding", render: money }, { title: "超收付", dataIndex: "excess", render: money },
    { title: "票据义务（笔）", key: "invoices", render: (_, { invoices: v, kind }) => [
      v.redRequired && `须红冲 ${v.redRequired}`, v.outstanding && `${kind === "sales" || kind === "recovery" ? "待开" : "待收"} ${v.outstanding}`,
      v.pending && `${kind === "compensation" || kind === "recovery" ? "须另核理赔票据" : "处理中"} ${v.pending}`, v.unknown && `待核 ${v.unknown}`, v.balanced && `已核平 ${v.balanced}`,
      v.notApplicable && `已核不适用 ${v.notApplicable}`
    ].filter(Boolean).join(" · ") || "待费用确认" }
  ]} /></FormSection>;
}

type CheckRow = { name: string; desk: string; expected: string; actual: string; next: string;
  state: "待核" | "待处理" | "已核" | "不适用" };

/** 仅说明本合同实际读到的证据；表内计数不能授予结清或项目归档。 */
function reportChecks(report: Closeout, review?: FinancialReview): CheckRow[] {
  const fees = report.contractFees, details = report.details, service = report.business.kind === "service";
  const blockers = review?.blockers ?? [];
  const count = (area: keyof typeof closeoutDesks) => blockers.filter(item => item.area === area).length;
  const state = (done: boolean | null): CheckRow["state"] => done === null ? "待核" : done ? "已核" : "待处理";
  const rows: CheckRow[] = [
    { name: service ? "服务验收" : "实物交付", desk: service ? "服务经办" : "运输调度", expected: service ? "各服务行客户验收" : "各货物行的交付或合法处置",
      actual: details ? `${details.quantities.length} 行，${details.quantities.filter(row => row.remaining !== null && /[1-9]/.test(row.remaining)).length} 行有剩余，${details.quantities.filter(row => row.remaining === null).length} 行待核` : "未取得数量明细",
      state: state(report.fulfillmentComplete), next: service ? "核对服务回执和客户异议" : "核对交接、净交付与逆向去向" },
    { name: "单证", desk: "单证经办", expected: service ? "合同应备材料与服务回执" : "应备单证、回单及适用还箱依据",
      actual: details ? `已列 ${details.documents.length} 份，${details.documents.filter(row => (row.kind === "delivery" || row.kind === "service_delivery") && ["offered", "proxy_pending_verify", "proxy_disputed", "submitted", "disputed"].includes(row.state)).length} 份回单待确认或有异议` : "未取得单证明细",
      state: state(report.documentsComplete), next: "核实应备范围并补齐原件" }
  ];
  if (!service) {
    const operations = details?.operations?.items ?? [];
    const issues = operations.filter(item => item.status === "pending" || item.status === "review");
    rows.push({ name: "作业材料", desk: issues.length ? [...new Set(issues.map(item => workDesks[item.role]))].join("、") : "运输调度",
      expected: "交接、磅单、验封、检验、场站作业和库位释放",
      actual: operations.length ? `已列 ${operations.length} 项，${issues.length} 项待办` : "未列获权作业记录",
      state: !operations.length ? "待核" : issues.length ? "待处理" : "已核",
      next: issues[0]?.next ?? "按原合同逐项核对应备范围" });
  }
  for (const side of ["sales", "procurement"] as const) {
    const sales = side === "sales", notApplicable = !sales && service && fees?.procurementRead === "not_applicable";
    const known = sales ? fees?.salesRead : fees?.procurementRead === "read";
    const lines = fees?.rows.filter(row => row.direction === (sales ? "receivable" : "payable")) ?? [];
    const unsettled = lines.filter(row => !["confirmed", "no_receivable", "reference_only", "commission_cancelled"].includes(row.state)).length;
    rows.push({ name: sales ? "原成交行" : "委托收费行", desk: closeoutDesks[side], expected: sales ? "客户已接受的报价" : "本合同逐项委托及接受版本",
      actual: notApplicable ? "独立服务无运输段委托" : !known ? "未取得完整原件" : `已列 ${lines.length} 行，${unsettled} 行未处理，${count(side)} 项阻断`,
      state: notApplicable ? "不适用" : unsettled || count(side) ? "待处理" : !known || !lines.length || !review ? "待核" : "已核",
      next: sales ? "逐行准备、核价或确认费用" : "核对委托接受、撤销和应付" });
  }
  const additional = report.additionalFees, open = additional?.filter(fee => fee.charge?.state !== "confirmed").length;
  const verifiedService = service && fees?.procurementRead === "not_applicable" && !!review && !!report.financialFingerprint && !count("scope");
  const verifiedTransport = !!report.transportScope && review?.state === "settled" && !count("scope");
  rows.push({ name: "附加与迟来费用", desk: closeoutDesks.additional, expected: "本方核准版本与实际入账",
    actual: additional ? `核准 ${additional.length} 行，${open} 行未确认` : verifiedService || verifiedTransport ? "已核对，本合同当前无核准行" : "未列核准行",
    state: open || count("additional") ? "待处理" : verifiedService || verifiedTransport ? "已核" : "待核",
    next: "核对发生期间、承担方与核准记录" });
  const obligations = details?.invoiceObligations ?? [];
  for (const direction of ["outgoing", "incoming"] as const) {
    const outgoing = direction === "outgoing", lines = obligations.filter(row => row.direction === direction);
    const noSupplier = !outgoing && !lines.length && (verifiedService || verifiedTransport && report.transportScope?.commissionedWaybills === 0) && !count("invoice")
      && !additional?.some(row => row.direction === "payable");
    const pending = lines.filter(row => row.state !== "balanced"), red = pending.filter(row => row.state === "red_required").length;
    const knownGap = pending.some(row => ["red_required", "outstanding", "request_pending", "delivery_pending", "dispute_pending", "difference_pending"].includes(row.state));
    rows.push({ name: outgoing ? "销项开票" : "供应商来票", desk: closeoutDesks.invoice, expected: outgoing ? "销售方原票、红冲与交付" : "供应商原票及匹配结果",
      actual: lines.length ? `${lines.length} 行，${pending.length} 行未齐，${red} 行待红冲` : noSupplier ? "本次核对无供应商应付费用" : "未列票据义务",
      state: noSupplier ? "不适用" : knownGap ? "待处理" : pending.length || !lines.length || report.invoicesComplete !== true ? "待核" : "已核",
      next: red ? "优先核对超额原票与红冲" : outgoing ? "核对未开金额和交付结果" : "核对未收票及匹配差异" });
  }
  for (const [area, name, expected, next] of [
    ["cost", "自营成本", "原核准版本与实际分摊", "核实漏记、未入账及更正依据"],
    ["payment", "收付与余款", "原收付、净核销与本合同余款去向", "按原凭证核对到账、退回与双签结转"],
    ["refund", "退款与退回", "原申请、处理结果与反向核销", "结果未明时只核对原操作及凭据"]
  ] as const) {
    const pending = count(area);
    rows.push({ name, desk: closeoutDesks[area], expected, next,
      actual: !review ? "未取得核对结果" : pending ? `${pending} 项待处理` : "当前已查范围未见阻断",
      state: pending ? "待处理" : review && !count("scope") && (area !== "cost" || service || verifiedTransport) ? "已核" : "待核" });
  }
  rows.push({ name: "财务结清", desk: closeoutDesks.scope, expected: "本方债权债务、差异及余款处置",
    state: !review ? "待核" : review.state === "settled" ? "已核" : "待处理",
    actual: !review ? "未取得财务核对结果" : review.state === "settled" ? (review.lastConfirmed ? `已按第 ${review.lastConfirmed.version} 版结清` : "已结清") : blockers.length ? `${blockers.length} 项待处理` : "待正式确认",
    next: blockers.length ? "按下方待办核对原账" : "核对报告后由本企业财务确认" });
  return rows;
}
const checkFilters = (values: string[]) => [...new Set(values)].map(value => ({ text: value, value }));
export function CloseoutChecklist({ report, review }: { report: Closeout; review?: FinancialReview }) {
  const rows = reportChecks(report, review);
  const notes = report.reasons.filter(reason => !review?.blockers.some(item => item.reason === reason));
  return <FormSection title="合同核对清单">
    <Table key={`${report.business.kind}/${report.business.id}`} rowKey="name" pagination={false} dataSource={rows} columns={[
      { title: "核对项", dataIndex: "name", ...columnRole.primary(146) },
      { title: "状态", dataIndex: "state", ...columnRole.status(), filters: checkFilters(rows.map(row => row.state)), onFilter: (key, row) => row.state === key },
      { title: "责任岗", dataIndex: "desk", ...columnRole.compact(126), filters: checkFilters(rows.map(row => row.desk)), onFilter: (key, row) => row.desk === key },
      { title: "应核依据", dataIndex: "expected", ...columnRole.text(175) },
      { title: "原账与缺口", dataIndex: "actual", ...columnRole.text(222) },
      { title: "下一步", key: "next", ...columnRole.text(190), render: (_, row) => row.state === "已核" || row.state === "不适用" ? "—" : row.next }
    ]} />
    {notes.length > 0 && <Alert type="info" title="原件与核算范围" description={<ul>{notes.map((note, i) => <li key={i}>{note}</li>)}</ul>} />}
  </FormSection>;
}
const closeoutScope = (enterpriseId: string, business: Closeout["business"]) => ({ enterpriseId, businessKind: business.kind, businessId: business.id });
const recordLabels = { charges: "查看原费用", movements: "查看原款项", additional: "查看原核准",
  "payment-items": "查看本方子单", "payment-allocations": "核对原分配", "allocation-reversals": "核对原回退" };
export function CloseoutSettlementReview({ review, enterpriseId, business, disabled }: { review?: FinancialReview; enterpriseId: string; business: Closeout["business"]; disabled?: boolean }) {
  const { can, navigate } = useSettlementNavigation();
  if (!review) return <Alert type="info" title="当前未取得财务结清核对结果" />;
  return <FormSection title="财务结清核对">
    {review.state === "reopened" && <Alert type="warning" title="原财务结清需要重新处理"
      description={review.lastConfirmed ? `上次正式结清为报告第 ${review.lastConfirmed.version} 版，仍可在原报告中查阅。` : undefined} />}
    {review.state === "settled" && review.lastConfirmed && <Alert type="success" title={`财务已按报告第 ${review.lastConfirmed.version} 版结清`} />}
    {review.blockers.length > 0 && <Table rowKey={row => JSON.stringify([row.area, row.reason, row.source])} pagination={{ pageSize: 10 }} dataSource={review.blockers} columns={[
      { title: "办理分工", key: "desk", width: 125, render: (_, row) => closeoutDesks[row.area ?? "scope"],
        filters: checkFilters(review.blockers.map(row => closeoutDesks[row.area ?? "scope"])), onFilter: (key, row) => closeoutDesks[row.area ?? "scope"] === key },
      { title: "结清前须处理", dataIndex: "reason", render: (_, row) => row.source?.kind === "additional"
        ? <>{row.reason} · 第 {row.source.version} 版 · <ShortCode value={row.source.id} /></> : row.reason },
      { title: "原记录", key: "source", render: (_, row) => row.source ? <Button disabled={disabled || !can("settlements:read")} onClick={() => {
        if (!row.source || !can("settlements:read")) return;
        const scope = closeoutScope(enterpriseId, business);
        if (row.source.kind === "additional") navigate("settlement-closeout-additional", { ...scope, basisId: row.source.id, approvalId: row.source.approvalId });
        else if (row.source.kind === "movements") navigate("settlement-closeout-movement", { ...scope, movementId: row.source.id });
        else if (row.source.kind === "charges") navigate("settlement-closeout-charge", { ...scope, recordId: row.source.id });
        else navigate("settlement-closeout-payment", { ...scope, kind: row.source.kind, recordId: row.source.id,
          paymentTargetId: row.source.kind === "payment-allocations" && row.source.itemId || row.source.id });
      }}>{recordLabels[row.source.kind]}</Button> : "—" }
    ]} />}
    {!review.blockers.length && review.state !== "settled" && <Alert type="info" title="当前账务可提交正式结清确认" />}
  </FormSection>;
}

const contractFeeStates = { not_posted: "未入账", draft: "费用待确认", confirmed: "费用已确认", void: "原费用已作废",
  no_receivable: "已核定无应收", reference_only: "仅供参考", commission_cancelled: "委托已取消", review: "原依据待核" };
export function closeoutFeeLocator(params: Record<string, string>) {
  const business = BusinessReference.safeParse({ kind: params.businessKind, id: params.businessId });
  const source = FeeSourceReference.safeParse({ kind: params.sourceKind, id: params.sourceId, lineId: params.sourceLineId });
  const fingerprint = CloseoutSchema.shape.sourceFingerprint.safeParse(params.closeoutFingerprint);
  if (!business.success || !source.success || !fingerprint.success) return undefined;
  if (source.data.kind === "commission" ? business.data.kind !== "transport"
    : source.data.id !== business.data.id || source.data.kind !== (business.data.kind === "transport" ? "order" : "service")) return undefined;
  return { business: business.data, source: source.data, fingerprint: fingerprint.data };
}
export function sameCloseoutFeeSource(a: FeeSourceReference, b: FeeSourceReference) {
  return a.kind === b.kind && a.id === b.id && a.lineId === b.lineId;
}
export function closeoutFeeSelection(input: unknown, locator: NonNullable<ReturnType<typeof closeoutFeeLocator>>, tenantId: string, enterpriseId: string) {
  const { current } = CloseoutViewSchema.parse(input), fees = current.contractFees, { business, source, fingerprint } = locator;
  if (!fees || current.tenantId !== tenantId || current.enterpriseId !== enterpriseId || current.business.kind !== business.kind || current.business.id !== business.id
    || fees.tenantId !== tenantId || fees.enterpriseId !== enterpriseId || fees.business.kind !== business.kind || fees.business.id !== business.id)
    throw new Error("当前未取得本企业、同一原合同的收费核对");
  const rows = fees.rows.filter(row => sameCloseoutFeeSource(row.source, source)), row = rows[0];
  if (rows.length !== 1 || (source.kind === "commission" ? row.direction !== "payable" || row.contract.kind !== "commission" || row.contract.id !== source.id
    : row.direction !== "receivable" || row.contract.kind !== "quote" || !fees.salesRead)) throw new Error("当前结单找不到准确的原收费行");
  return { row, changed: current.sourceFingerprint !== fingerprint,
    canPrepare: current.sourceFingerprint === fingerprint && row.state === "not_posted" && row.charge === null };
}
export function CloseoutContractFeeReview({ value, fingerprint, disabled }: { value: CloseoutContractFees; fingerprint: string; disabled?: boolean }) {
  const { can, navigate } = useSettlementNavigation(), { enterpriseId } = value;
  const observer = useFinanceObserver();
  return <FormSection title="原合同收费核对">
    {!value.salesRead && <Alert type="warning" title="原销售接受报价待核" />}
    {value.procurementRead === "unavailable" && <Alert type="warning" title="采购委托范围或历史未齐" />}
    <Table rowKey={row => JSON.stringify([row.source.kind, row.source.id, row.source.lineId])} pagination={{ pageSize: 10 }} dataSource={value.rows} columns={[
      { title: "原收费行", key: "fee", render: (_, row) => `${row.name} · ${row.source.lineId}` },
      { title: "方向", dataIndex: "direction", render: value => value === "receivable" ? "销售应收" : "采购应付" },
      { title: "接受依据", key: "contract", render: (_, row) => `${row.contract.kind === "quote" ? "报价" : "委托"} ${row.contract.id} · 第 ${row.contract.version} 版` },
      { title: "本方入账", dataIndex: "state", render: state => contractFeeStates[state as keyof typeof contractFeeStates] },
      { title: "说明", dataIndex: "note" },
      { title: "操作", key: "open", render: (_, row) => row.charge ? <Button disabled={disabled || !can("settlements:read")} onClick={() => {
        if (row.charge && can("settlements:read")) navigate("settlement-closeout-charge", { enterpriseId, businessKind: value.business.kind, businessId: value.business.id, recordId: row.charge.id });
      }}>查看原费用</Button> : !observer && !row.charge && row.state === "not_posted" && can("settlements:prepare") && can(row.source.kind === "commission" ? "plans:read" : "orders:read")
        ? <Button disabled={disabled || !can("settlements:read")} onClick={() => {
          if (!can("settlements:prepare") || !can("settlements:read")) return;
          navigate("settlement-closeout-charge-prepare", { enterpriseId, businessKind: value.business.kind, businessId: value.business.id,
            sourceKind: row.source.kind, sourceId: row.source.id, sourceLineId: row.source.lineId, closeoutFingerprint: fingerprint });
        }}>准备本行费用</Button> : "—" }
    ]} />
  </FormSection>;
}

export function CloseoutAdditionalFeeReview({ rows, enterpriseId, business, disabled }: { rows: readonly CloseoutAdditionalFee[]; enterpriseId: string; business: Closeout["business"]; disabled?: boolean }) {
  const { can, navigate } = useSettlementNavigation();
  const scope = closeoutScope(enterpriseId, business);
  return <FormSection title="已核准附加与迟来费用"><Table rowKey="basisId" pagination={{ pageSize: 10 }} dataSource={[...rows]} columns={[
    { title: "原费用事项", dataIndex: "name" },
    { title: "核准依据", key: "approval", render: (_, row) => <>第 {row.version} 版 · <ShortCode value={row.basisId} /></> },
    { title: "方向", dataIndex: "direction", render: value => value === "receivable" ? "销售应收" : "采购应付" },
    { title: "核准含税额", key: "gross", render: (_, row) => <DataTableMoney formatted={`CNY ${row.amounts.gross}`} /> },
    { title: "本方入账", key: "state", render: (_, row) => row.charge ? contractFeeStates[row.charge.state] : "尚未准备费用" },
    { title: "原记录", key: "open", render: (_, row) => <Button disabled={disabled || !can("settlements:read")} onClick={() => {
      if (!can("settlements:read")) return;
      if (row.charge) navigate("settlement-closeout-charge", { ...scope, recordId: row.charge.id });
      else navigate("settlement-closeout-additional", { ...scope, basisId: row.basisId, approvalId: row.approvalId });
    }}>{row.charge ? "查看原费用" : "查看核准并办理"}</Button> }
  ]} /></FormSection>;
}

export function CloseoutReview({ value, disabled }: { value: Closeout; disabled?: boolean }) {
  return <FormSection title="本次报告依据"><RecordFacts items={[
    { key: "business", label: "原业务", value: value.business.id },
    { key: "financial", label: "当前财务", value: <SettlementStatus state={value.financialState} /> },
    { key: "fulfillment", label: "履约", value: value.fulfillmentComplete === null ? "待核" : value.fulfillmentComplete ? "已完成" : "尚未完成" },
    { key: "documents", label: "单证", value: value.documentsComplete === null ? "待核" : value.documentsComplete ? "已齐备" : "尚待齐备" },
    { key: "invoices", label: "票据", value: value.invoicesComplete === null ? "待核" : value.invoicesComplete ? "已齐备" : "尚有后续义务" }
  ]} />
    {value.reasons.length > 0 && <Alert type="info" title="当前尚待核对或处理的事项" description={<ul>{value.reasons.map((reason, index) => <li key={`${index}:${reason}`}>{reason}</li>)}</ul>} />}
    {value.contractFees && <CloseoutContractFeeReview value={value.contractFees} fingerprint={value.sourceFingerprint} disabled={disabled} />}
    {value.additionalFees && <CloseoutAdditionalFeeReview rows={value.additionalFees} enterpriseId={value.enterpriseId} business={value.business} disabled={disabled} />}
    <Table rowKey="chargeId" pagination={{ pageSize: 10 }} dataSource={value.balances} columns={[
      { title: "原费用", dataIndex: "chargeId" },
      { title: "含税额", key: "gross", render: (_, row) => <DataTableMoney formatted={`CNY ${row.amounts.gross}`} /> },
      { title: "净收付", key: "settled", render: (_, row) => <DataTableMoney formatted={`CNY ${row.settledGross}`} /> },
      { title: "待收付／应退", key: "outstanding", render: (_, row) => <DataTableMoney formatted={`CNY ${row.outstandingGross}`} /> }
    ]} />
  </FormSection>;
}
