/** 只复看本页填写的内容，不生成数量、签收或交付结果。原命令保留用户输入的十进制文本。 */
import { z } from "zod";
import type { ClientItem, ClientPageData, ClientPageRequest } from "@rental-os/platform-client-contracts";
import { deliveryActualInputBasis, deliveryActualInputRows, type DeliveryActualInputBasis } from "./delivery-actual-input";
import { deliverySource } from "./delivery-source";

type Values = Readonly<Record<string, string>>;
const units: Readonly<Record<string, string>> = { tonne: "吨", kg: "千克", m3: "立方米", piece: "件", vehicle: "辆", container: "箱" };
export const cargoUnit = (unit: string) => units[unit] ?? unit;

// 原数量格式最多 12 位整数、6 位小数。在同一精度核对用户输入，避免浮点舍入。
export function quantity(input: string) {
  if (!/^(0|[1-9][0-9]{0,11})([.][0-9]{1,6})?$/u.test(input)) return;
  const [units, fraction = ""] = input.split(".");
  return BigInt(units + fraction.padEnd(6, "0"));
}
const absent = (value: string) => value === "-" || value === "—";
const provided = (value: string) => value.length > 0 && value.length <= 2000;

export function cargoReview(line: DeliveryActualInputBasis["lines"][number], cells: readonly string[], weightUnit?: string) {
  const [received, refused, short, damaged, net, volume, evidence] = cells.map(v => v.trim());
  const [actual, rejected, missing, broken] = [received, refused, short, damaged].map(quantity);
  if (actual === undefined || rejected === undefined || missing === undefined || broken === undefined)
    return "实收、拒收、短少与破损都要填，零也须填写。数量最多 12 位整数、6 位小数。";
  if (["piece", "container", "vehicle"].includes(line.unit) && [actual, rejected, missing, broken].some(n => n % 1000000n !== 0n))
    return "件、箱、车的数量须为整数。";
  if (actual + rejected + missing !== quantity(line.quantity)) return "实收、拒收、短少合计应为本批 " + line.quantity + cargoUnit(line.unit) + "。";
  if (broken > actual) return "实收中破损的数量不能超过实收。";
  if ([net, volume].some(value => !absent(value) && quantity(value) === undefined)) return "请填写实测净重和体积，未测的辅助项请选择未测。";
  if (actual && line.unit === "m3" && quantity(volume) !== actual) return "实测体积须与实收立方米数一致。";
  if (actual && (line.unit === "kg" || line.unit === "tonne")) {
    const measured = quantity(net);
    if (measured === undefined) return "按重量签收须填写实测净重。";
    if (weightUnit && measured * (weightUnit === "tonne" ? 1000n : 1n) !== actual * (line.unit === "tonne" ? 1000n : 1n))
      return "请核对净重、计量单位与实收重量。";
  }
  if (!provided(evidence)) return rejected || missing || broken ? "请填写拒收原因或差异情况及依据。" : "请填写本行货况依据。";
}

export function boxReview(sent: { seal: string | null }, cells: readonly string[]) {
  const [present, seal, condition, evidence] = cells.map(v => v.trim());
  if (!["present", "none"].includes(present) || (present === "present") !== Boolean(seal)) return "请核对现场是否有封志并填写实见封志。";
  if ((seal || null) !== sent.seal) return "现场封志与交出记录不符，请先联系责任企业登记差异。";
  if (condition !== "intact") return "请核对箱体外观，发现破损或异议应先登记异常。";
  if (!provided(evidence)) return "请填写本箱现场核对依据。";
}

export function needsMeasurement(rows: readonly (readonly string[])[]) {
  return rows.some(row => (quantity(row[0].trim()) ?? 0n) > 0n || row.slice(4, 6).some(v => v.trim() && !absent(v.trim())));
}

const id = z.string().uuid();
const orderBasis = z.object({ kind: z.literal("order"), id, orderId: id, lineIds: z.array(id).min(1).max(100) });
const proxyBasis = z.object({ kind: z.literal("delivery"), id, proxyAuthorities: z.array(z.object({ id })) });
export function authorityChoices(page: ClientPageData, request: ClientPageRequest, proxy: boolean): ClientItem[] {
  let value: unknown;
  try { value = JSON.parse(page.actionBasis ?? "null"); } catch { return []; }
  const basis = (proxy ? proxyBasis : orderBasis).safeParse(value);
  if (!basis.success || basis.data.id !== request.params.id) return [];
  const source = basis.data;
  if (source.kind === "order" && source.orderId !== source.id) return [];
  const ids = source.kind === "order" ? source.lineIds : source.proxyAuthorities.map(row => "authority-" + row.id);
  const items = new Map(page.items.map(item => [item.id, item]));
  if (new Set(ids).size !== ids.length || ids.some(key => !items.has(key) || items.get(key)?.destination)
    || page.items.filter(item => ids.includes(item.id)).length !== ids.length) return [];
  return ids.map(key => items.get(key)!);
}

export interface Review { problem?: string; lines?: string[]; confirm: string }
export function deliveryReview(actionId: string, page: ClientPageData, request: ClientPageRequest, values: Values): Review | undefined {
  const source = deliverySource(page);
  if (actionId === "grant-receipt-authority") {
    const choices = authorityChoices(page, request, false), selected = new Set((values.lineNumbers ?? "").split(",").filter(Boolean));
    const lines = choices.filter((_, index) => selected.has(String(index + 1)));
    const signed = Date.parse(values.customerSignedAt), from = Date.parse(values.validFrom), until = Date.parse(values.validUntil);
    const pickup = page.items.some(item => item.id === "pickup");
    const problem = !lines.length || lines.length !== selected.size || selected.size !== values.lineNumbers.split(",").length ? "请选择原授权覆盖的合同货物。"
      : !values.signerMode || !values.basis ? "请明确签收入口和授权依据。"
      : values.basis === "合同收货人" && values.signerName?.trim() !== page.items.find(item => item.id === "receiver")?.detail
        ? "请核对合同收货人姓名。委托他人时请核对客户代签依据。"
      : pickup && (!values.pickupCredentialType || !/^[A-Za-z0-9]{4}$/u.test(values.pickupCredentialSuffix?.trim() ?? "") || !values.pickupVehiclePlate?.trim())
        ? "请核对自提证件类型、证件末四位和提货车辆。"
      : !(signed <= from && from < until) ? "实际签署不能晚于授权开始，授权截止须晚于开始。" : undefined;
    const partial = source?.lines.some(line => !lines.some(choice => choice.id === line.lineId));
    return { problem, lines: [values.signerName && "收货人 " + values.signerName + " · " + (values.signerMode ?? "") + " · " + (values.basis ?? ""),
      ...lines.map(row => row.title), ...(Number.isFinite(from) && Number.isFinite(until) ? ["授权时段（本机时间）" + new Date(from).toLocaleString("zh-CN") + " 至 " + new Date(until).toLocaleString("zh-CN")] : [])].filter(Boolean), confirm: (partial ? "已知本次选择未覆盖本批全部货物。" : "")
      + (values.signerMode === "线下" ? "已核对线下收货人及范围，纸签后仍需登记原件并由他人核验。" : "已核对本人授权范围，授权后仍需另行签收。") };
  }
  if (actionId === "verify-transport-delivery-proxy" || actionId === "dispute-transport-delivery-proxy") {
    const verify = actionId === "verify-transport-delivery-proxy";
    const selected = verify && authorityChoices(page, request, true)[Number(values.authorityNumber) - 1];
    return { problem: verify && !selected ? "请选择签署时覆盖本批的原授权。" : undefined,
      lines: page.items.filter(row => row.id === "proxy-signature" || row.id.startsWith("line-") || selected && row.id === selected.id)
        .map(row => [row.title, row.detail].join(" · ")),
      confirm: verify ? "我已独立查看原件，核对签署人、授权、时间与逐行货况，确认本次实收。" : "我对本批纸签有异议，要求原录入方补证，暂不确认实收。" };
  }
  if (actionId === "revoke-receipt-authority") return { confirm: "已核对收货人和授权范围，确认撤销。已发生的签收记录保留。",
    lines: page.items.filter(row => row.id === "authority" || row.id === "basis").map(row => [row.title, row.detail].join(" · ")) };
  if (actionId !== "confirm-transport-delivery") return;
  const basis = deliveryActualInputBasis(request, page), boxes = basis?.wholeBoxTransfer?.boxes;
  const authority = source?.authorities.find(row => row.id === basis?.authorityId && row.revision === basis.authorityRevision);
  const confirm = boxes ? "已逐箱核实原箱、封志和外观，按箱内原清单量签收。" : "已核对本批实收与差异。实收中破损不重复扣减，拒收部分仍待处置。";
  if (!basis || !source || !authority || basis.id !== source.delivery.id || basis.revision !== source.delivery.revision
    || source.delivery.orderId !== basis.orderId || source.delivery.state !== "offered") return { confirm, problem: "当前批次或收货授权无法核对，请重新读取。" };
  const rows = deliveryActualInputRows(values.actualLines ?? "", boxes?.length ?? basis.lines.length, boxes ? 4 : 7);
  if (!rows) return { confirm, problem: "请按本批的原始行逐项核对。" };
  const lines: string[] = [];
  for (const [index, row] of rows.entries()) {
    const box = boxes?.[index], line = basis.lines[index];
    const problem = box ? boxReview(box.sent, row) : cargoReview(line, row, values.weightUnit);
    if (problem) return { confirm, problem: "第 " + (index + 1) + (box ? " 箱" : " 行") + " · " + problem };
    const measures = !box && [!absent(row[4].trim()) && "净重 " + row[4] + cargoUnit(values.weightUnit ?? ""),
      !absent(row[5].trim()) && "体积 " + row[5] + " 立方米"].filter(Boolean).join("，");
    lines.push(box ? [box.sent.identifier, row[1] || "无封志", "外观完好", row[3]].join(" · ")
      : line.title + "（" + cargoUnit(line.unit) + "）应收 " + line.quantity + "，实收 " + row[0] + "，拒收 " + row[1]
        + "，短少 " + row[2] + "，其中实收破损 " + row[3] + "。" + (measures ? measures + "。" : "") + row[6]);
  }
  const time = Date.parse(values.signedAt), { delivery } = source;
  if (!boxes && needsMeasurement(rows)) {
    if (!["kg", "tonne"].includes(values.weightUnit) || ![values.measurementSource, values.measurementReference, values.measurementEvidence].every(value => value?.trim()))
      return { confirm, lines, problem: "有实收或计量时，请明确重量单位、计量来源、原凭证号及凭证。" };
    const measured = Date.parse(values.measuredAt);
    if (!Number.isFinite(measured)) return { confirm, lines, problem: "请填写实际计量时间。" };
    if (rows.some(row => (quantity(row[0].trim()) ?? 0n) > 0n) && measured > time)
      return { confirm, lines, problem: "实收计量不能晚于实际签收。" };
    lines.push("计量来源 " + values.measurementSource + " · 凭证 " + values.measurementReference + " · " + new Date(measured).toLocaleString("zh-CN") + "（本机时间）");
  } else if (!boxes && [values.weightUnit, values.measuredAt, values.measurementSource, values.measurementReference, values.measurementEvidence].some(v => v?.trim())) {
    return { confirm, lines, problem: "本批无实收，且各行净重和体积均选了未测。请清空不会随本批提交的计量资料，或核对实测数量。" };
  }
  const earliest = Math.max(Date.parse(authority.validFrom), Date.parse(delivery.occurredAt),
    Date.parse(delivery.release?.issuedAt ?? delivery.occurredAt), Date.parse(delivery.pickupCheck?.checkedAt ?? delivery.occurredAt));
  const problem = !(time >= earliest && time <= Date.parse(authority.validUntil))
    ? "签收时间须在授权期内，且不得早于发起交付、放货和现场人车核验。" : undefined;
  return { confirm, lines, problem };
}
