/** 从本次受权页面和当前输入生成提交前复看。业务可办条件、责任和资金结果仍由原服务裁定。 */
import type { ClientPageData, ClientPageRequest } from "@rental-os/platform-client-contracts";
import { aftercare, aftercareAction } from "./aftercare-result";
import { cargoOptions, indices, returning, returnLines, sparseRows } from "./aftercare-input";
import { deliveryActualInputRows } from "./delivery-actual-input";
import { authorityChoices, cargoReview, cargoUnit, quantity, type Review } from "./delivery-review";

const confirmations = {
  "save-transport-incident-draft": "仅保存本人准备材料，稍后再确认是否正式报告。",
  "edit-transport-incident-draft": "按修改内容更新准备材料，留空的字段保留原值。",
  "submit-transport-incident-draft": "确认按以上材料正式报告异常，责任待调查。",
  "withdraw-transport-incident-draft": "确认撤回本份尚未提交的准备材料。",
  "report-transport-incident": "确认向本合同责任企业报告异常，责任待调查。",
  "save-transport-change": "先保存申请草稿，核对影响后另行提交。",
  "submit-transport-change": "确认正式提交这份变更申请，原合同变更仍待核定。",
  "refresh-transport-change": "重新读取变更影响，保留草稿。",
  "withdraw-transport-change": "确认撤回这份变更申请。原合同和费用请另行核对。",
  "accept-transport-change-agreement": "已核对本版方案、货物和费用，确认同意。合同实施与退款另行办理。",
  "reject-transport-change-agreement": "拒绝本版变更方案，交回企业处理。",
  "save-transport-insurance": "按原件登记保单，等待企业核验。承保结果以保险人确认为准。",
  "withdraw-transport-insurance": "撤回这份尚未核验的登记，实际保险合同不变。",
  "supplement-transport-insurance": "已核对原异常、报案号和覆盖段，确认向合同企业补件。保险人受理、核准和付款需分别核实。",
  "submit-transport-claim": "按原异常和实际受损货物申请索赔，责任和赔付金额待核定。",
  "accept-transport-claim": "同意本版本的赔付金额及责任方案，实际到账另行核实。",
  "reject-transport-claim": "确认拒绝本版本的赔付方案。",
  "withdraw-transport-claim": "确认撤回这份未确认的索赔申请。",
  "confirm-transport-emergency": "只确认所列应急保全事实，改约、费用和数量处置另行办理。",
  "dispute-transport-emergency": "对所列保全事实提出争议，待企业核实。",
  "accept-transport-disposition": "同意按本方案处置所列货物，实际执行另行核实。",
  "reject-transport-disposition": "确认拒绝本版本的数量处置方案。",
  "confirm-origin-return": "我已在起点实际收回本批货物，核对过逐行计量。合同及退款另行办理。",
  "confirm-reverse-return": "已核实指定接收人实际收回本批货物及逐行计量。合同及费用另行办理。"
} satisfies Record<keyof typeof aftercare, string>;
type Values = Readonly<Record<string, string>>;
const money = (value: string) => /^(0|[1-9][0-9]{0,23})\.[0-9]{2}$/u.test(value) && value !== "0.00";
const time = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });
const mismatch = "本次资料和原业务无法对应，请返回原记录重新核对。";

function cargoDetails(action: string, page: ClientPageData, request: ClientPageRequest, values: Values, lines: string[]) {
  const options = cargoOptions(action, page, request);
  if (!options) return mismatch;
  const rows = sparseRows(values.cargoLines ?? "", options.cargo.length, 1);
  if (!rows?.some(([value]) => value)) return "请逐项填写本次涉及的货物数量，不涉及的留空。";
  for (const [index, row] of options.cargo.entries()) {
    const text = rows[index][0];
    if (!text) continue;
    const entered = quantity(text), maximum = row.limit;
    if (!row.eligible || !maximum) return row.title + "不在本次异常范围内，请核对原记录。";
    const limit = quantity(maximum);
    if (!entered || !limit || entered > limit) return row.title + "的数量须大于零，且不能超过 " + maximum + cargoUnit(row.unit) + "。";
    if (["piece", "container", "vehicle"].includes(row.unit) && entered % 1000000n !== 0n) return "件、箱、车的数量须为整数。";
    lines.push(row.title + " · " + row.info + " · 本次 " + text + cargoUnit(row.unit));
  }
  if (options.kind === "claim") {
    if (!money(values.requestedAmount)) return "索赔金额须大于零并保留两位小数。";
    if (values.deadlineAt && !(Date.parse(values.deadlineAt) >= Date.parse(options.occurredAt))) return "索赔截止不能早于原异常发生时间。";
    const selected = indices(values.policyNumber, options.policies.length);
    if (!selected || selected.length > 1) return mismatch;
    const policy = options.policies[selected[0]];
    lines.push("申请 " + values.requestedAmount + " 元 · " + (values.reason ?? ""), "申请人依据 · " + (values.originEvidence ?? ""),
      "索赔材料 · " + (values.evidence ?? ""), policy ? "关联保单 " + policy.policyNumber + " · 修订 " + policy.revision : "本次未关联保单",
      "索赔截止 · " + (values.deadlineAt ? time(values.deadlineAt) : "未核定") + " · " + (values.deadlineEvidence ?? ""));
    return;
  }
  const plans = indices(values.planNumber, options.plans.length);
  if (plans?.length !== 1) return "请选择本保单覆盖的原计划。";
  const plan = options.plans[plans[0]], segments = indices(values.segmentNumbers, plan.segments.length);
  if (!segments?.length) return "请选择该计划下实际覆盖的运输段。";
  if (options.project ? values.shareCoverage !== "同意" : Boolean(values.shareCoverage)) return "请核对保单范围及项目共享选择。";
  if (!money(values.insuredValue)) return "保险价值须大于零并保留两位小数。";
  if (!(Date.parse(values.validFrom) < Date.parse(values.validUntil)) || !(Date.parse(values.issuedAt) <= Date.now()))
    return "保险截止须晚于开始，原件签发时间不能在未来。";
  lines.push((options.project ? "项目统一保单，共享最小覆盖摘要" : "仅本合同") + " · 计划版本 " + plan.version + " · 修订 " + plan.revision,
    ...segments.map(index => "覆盖段 " + (index + 1) + " · " + plan.segments[index].title),
    [values.insurer, values.policyNumber, values.insuranceType, values.insuredValue + " 元"].join(" · "),
    "投保人 " + (values.policyholder ?? "") + " · 被保险人 " + (values.insured ?? ""), time(values.validFrom) + " 至 " + time(values.validUntil));
}

function changeDetails(page: ClientPageData, request: ClientPageRequest, values: Values, lines: string[]) {
  const cargo = authorityChoices(page, request, false), selected = indices(values.lineNumbers, cargo.length);
  if (!values.kind || !selected?.length) return "请选择变更类型和本次涉及的合同货物。";
  if (values.kind === "调整交付时间") {
    if (!(Date.parse(values.requestedArrivalAt) > Date.now())) return "请填写晚于当前时间的拟交付时间。";
    lines.push("拟交付时间 · " + time(values.requestedArrivalAt));
  } else if (values.requestedArrivalAt) return mismatch;
  const rows = sparseRows(values.cargoChanges ?? "", cargo.length, 2);
  if (!rows || rows.some((row, index) => row.some(Boolean) && !selected.includes(index))) return mismatch;
  if (values.kind === "变更货物" ? !values.cargoChanges : Boolean(values.cargoChanges)) return "请逐项填写拟改合同量和具体变更内容。";
  for (const index of selected) {
    const [amount, reason] = rows[index], row = cargo[index];
    if ((amount || reason) && (quantity(amount) === undefined || !reason.trim())) return row.title + "请同时填写有效的拟改合同量及变更内容。";
    lines.push([row.title, row.detail, ...(amount ? ["拟改合同量 " + amount, reason] : [])].join(" · "));
  }
  lines.push(values.kind + " · " + (values.description ?? ""));
}

function returnDetails(action: string, page: ClientPageData, request: ClientPageRequest, values: Values, lines: string[]) {
  const source = returnLines(action, page, request);
  if (!source) return mismatch;
  const rows = deliveryActualInputRows(values.returnLines ?? "", source.length, 4);
  if (!rows) return mismatch;
  for (const [index, line] of source.entries()) {
    const [actual, net, volume, evidence] = rows[index].map(cell => cell.trim());
    if (!quantity(actual) || quantity(actual) !== quantity(line.quantity)) return line.title + "须按实际收回量填写。与原方案不符时请先联系责任企业。";
    if ([net, volume].some(value => value !== "-" && quantity(value) === undefined)) return line.title + "请填写计量，未测的辅助项请选择未测。";
    const problem = cargoReview(line, [actual, "0", "0", "0", net, volume, evidence], values.weightUnit);
    if (problem) return line.title + " · " + problem;
    lines.push([line.title + " · 实际收回 " + actual + cargoUnit(line.unit), net === "-" ? "净重未测" : "净重 " + net + cargoUnit(values.weightUnit ?? ""),
      volume === "-" ? "体积未测" : "体积 " + volume + " 立方米", evidence].join(" · "));
  }
  if (!["kg", "tonne"].includes(values.weightUnit)) return "请选择本批原计量重量单位。";
  if (!(Date.parse(values.measuredAt) <= Date.parse(values.occurredAt) && Date.parse(values.occurredAt) <= Date.now()))
    return "实际计量不能晚于收回，收回时间不能在未来。";
  lines.push("计量凭证 " + (values.measurementReference ?? "") + " · " + time(values.measuredAt),
    "实际接收人 " + (values.receivedBy ?? "") + " · " + time(values.occurredAt));
}

export function aftercareReview(action: string, page: ClientPageData, request: ClientPageRequest, values: Values): Review | undefined {
  if (!aftercareAction(action)) return;
  const confirm = confirmations[action];
  const orderForm = action === "save-transport-change" || action === "save-transport-insurance" || action === "submit-transport-claim";
  const lines = page.items.filter(row => action === "submit-transport-claim" && ["claim-incident", "claim-order"].includes(row.id)
    || action === "supplement-transport-insurance" && ["insurance-incident", "insurance-order"].includes(row.id)
    || !row.destination && row.id !== "contract" && (!orderForm || ["state", "category", "resolution"].includes(row.id)))
    .map(row => [row.title, row.status, row.detail].filter(Boolean).join(" · "));
  let problem: string | undefined;
  if (!page.actionBasis) problem = mismatch;
  else if (action === "save-transport-insurance" || action === "submit-transport-claim") problem = cargoDetails(action, page, request, values, lines);
  else if (action === "save-transport-change") problem = changeDetails(page, request, values, lines);
  else if (action === "supplement-transport-insurance") {
    if (!values.material?.trim() || !values.evidence?.trim()) problem = "请填写补件内容及材料、提交依据。";
    lines.push("本次补件 · " + (values.material ?? ""));
  }
  else if (returning(action)) problem = returnDetails(action, page, request, values, lines);
  else if (values.category || values.occurredAt || values.description) {
    if (values.occurredAt && !(Date.parse(values.occurredAt) <= Date.now())) problem = "异常发生时间不能在未来。";
    lines.push([values.category, values.occurredAt && time(values.occurredAt), values.description].filter(Boolean).join(" · "));
  }
  return { confirm, lines, problem };
}
