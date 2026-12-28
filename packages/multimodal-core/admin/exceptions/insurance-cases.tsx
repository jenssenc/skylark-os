/** 合同企业在原异常登记保险原件。所有选择都绑定当次读取的异常、保单和运输段。 */
import { Alert, Form, Input, ListSection, Select } from "@rental-os/platform-admin/core";
import { RecordFacts } from "@rental-os/platform-admin/ui";
import { compare, decimal } from "../../src/billing/decimal";
import type { Incident } from "../../src/exceptions/contracts";
import { insuranceCasePending, insuranceReplyLabels, insuranceReplyOptions, RecordInsuranceReply, ReportInsuranceCase,
  SupplementInsuranceCase, type InsuranceCase, type InsuranceCasePreparation, type InsuranceReply } from "../../src/exceptions/insurance-case-contracts";
import { TransportQuantity } from "../../src/transport-resources/contracts";
import { transportUnit } from "../waybills/shared";
import { ReferencedPolicy } from "./insurance";
import { at, dateField, exceptionMoney, exceptionMoneyField, noteField, textField } from "./shared";

type Values = Record<string, unknown>;
type Option = InsuranceCasePreparation["options"][number];
type FormInstance = ReturnType<typeof Form.useForm<Values>>[0];
const optionKey = (option: Option) => [option.id, option.revision, option.segmentId].join("/");

export function InsuranceHistory({ incident, item, blocked, focused }: { incident: Incident; item: InsuranceCase; blocked: boolean; focused?: boolean }) {
  const { policy, report } = item;
  return <ListSection title={policy.insurer + " · 报案号 " + report.caseNumber}>
    <RecordFacts items={[
      { key: "policy", label: "保单", value: policy.policyNumber + " · 修订 " + policy.revision },
      { key: "segment", label: "运输段", value: policy.segmentTitle },
      { key: "location", label: "出险地点", value: report.location },
      { key: "time", label: "实际报案", value: at(report.reportedAt) },
      { key: "cargo", label: "报案标的", value: item.cargo.map(row => row.title + " " + row.quantity + transportUnit(row.unit)).join("、"), wide: true },
      { key: "loss", label: "损失情况", value: report.loss, wide: true },
      { key: "proof", label: "报案凭证", value: report.evidence, wide: true }
    ]} />
    <ReferencedPolicy source={incident} item={item} blocked={blocked} initiallyExpanded={focused} />
    {[...item.supplements, ...item.replies].sort((a, b) => a.revision - b.revision).map(step => {
      if ("material" in step) return <RecordFacts key={step.revision} items={[
        { key: "at", label: step.source === "customer" ? "货主补件" : "企业补件", value: at(step.at) },
        { key: "material", label: "补件内容", value: step.material, wide: true },
        { key: "evidence", label: "材料依据", value: step.evidence, wide: true }
      ]} />;
      const reply = step.reply;
      return <RecordFacts key={step.revision} items={[
        { key: "time", label: insuranceReplyLabels[reply.kind], value: at(reply.respondedAt) },
        { key: "document", label: "原凭证号", value: step.documentReference },
        { key: "summary", label: "对客回复", value: reply.summary, wide: true },
        ...("amount" in reply ? [{ key: "amount", label: reply.kind === "assessed" ? "定损金额" : "核准金额", value: reply.amount + " 元" }] : []),
        ...(reply.kind === "materials_requested" ? [{ key: "due", label: "补件截止", value: reply.dueAt ? at(reply.dueAt) : "原件未载明" }] : []),
        ...(reply.kind === "assessed" ? [{ key: "inspection", label: "查勘与定损", value: reply.inspection, wide: true }] : []),
        ...(reply.kind === "approved" ? [{ key: "agreement", label: "赔付协议", value: reply.agreement, wide: true },
          { key: "liability", label: "责任分摊", value: reply.liability, wide: true }] : []),
        { key: "evidence", label: "原件依据", value: step.evidence, wide: true }
      ]} />;
    })}
    <Alert type="info" title={insuranceCasePending(item) ? "本案待保险人最终结论" : item.replies.at(-1)?.reply.kind === "declined"
      ? "保险人拒赔，合同责任另行核对" : "保险人已核准，到账请查原账收款凭证"} />
  </ListSection>;
}

function PolicyDetails({ option, disabled }: { option: Option; disabled: boolean }) {
  const { local } = option;
  return <>
    <RecordFacts items={[
      ...(local ? [{ key: "insured", label: "被保险人", value: local.insured }, { key: "type", label: "险种", value: local.insuranceType },
        { key: "value", label: "保险价值", value: local.insuredValue + " 元" },
        { key: "period", label: "保障期", value: at(local.validFrom) + " 至 " + at(local.validUntil) },
        { key: "claims", label: "资料和时限", value: local.claimInstructions, wide: true }]
        : [{ key: "shared", label: "登记范围", value: "项目共享覆盖，原件由投保合同方保管" }]),
      { key: "deductible", label: "免赔", value: option.deductible },
      { key: "exclusions", label: "除外", value: option.exclusions, wide: true }
    ]} />
    {option.cargo.map(line => <Form.Item key={line.lineId} name={["affectedCargo", line.lineId]} preserve={false}
      label={line.title + "（本段最多 " + line.quantity + transportUnit(line.unit) + "）"}
      rules={[{ validator: async (_, raw) => {
        if (!raw) return;
        if (!TransportQuantity.safeParse(raw).success || compare(decimal(raw), decimal("0")) <= 0 || compare(decimal(raw), decimal(line.quantity)) > 0)
          throw new Error("请按本段实际受影响数量填写，最多六位小数");
        if (["container", "vehicle", "piece"].includes(line.unit) && decimal(raw).numerator % decimal(raw).denominator !== 0n)
          throw new Error("件、车、箱须填整数");
      } }]}><Input disabled={disabled} inputMode="decimal" placeholder="填本次报案量，无涉留空" /></Form.Item>)}
    {textField(["caseNumber"], "保险人报案号", 160, disabled)}
    {dateField(["reportedAt"], "实际报案时间", disabled)}
    {textField(["location"], "出险地点", 160, disabled)}
    {noteField(["loss"], "货损和现场情况", disabled)}
  </>;
}

export function InsuranceFields({ form, action, data, incident, disabled, fixedCaseId }: {
  form: FormInstance; action: string; data?: InsuranceCasePreparation; incident: Incident; disabled: boolean; fixedCaseId?: string;
}) {
  const selected = Form.useWatch("policySegment", form), caseId = Form.useWatch("caseId", form);
  const kind = Form.useWatch("replyKind", form) as InsuranceReply["kind"] | undefined;
  const cases = incident.insuranceCases?.filter(insuranceCasePending) ?? [];
  const item = cases.find(row => row.id === (fixedCaseId ?? caseId));
  if (action === "insuranceReport") {
    if (!data) return null;
    if (!data.options.length) return <Alert type="info" title="没有可新增报案的已核保单"
      description="请核对本次异常已有报案、出险时点和保单覆盖段。合同索赔可从本页另行办理。" />;
    const option = data.options.find(row => optionKey(row) === selected);
    return <>
      <Alert type="info" title="按已取得的保险人报案凭据登记" description="保险人接口尚未连接。请先向保险人报案，再登记实际结果。" />
      <Form.Item name="policySegment" label="原保单与承保段" rules={[{ required: true }]}>
        <Select disabled={disabled} placeholder="选择本次出险对应的保单与运输段" options={data.options.map(row => ({ value: optionKey(row),
          label: [row.insurer, row.policyNumber, "修订 " + row.revision, row.segmentTitle].join(" · ") }))} />
      </Form.Item>
      {option && <PolicyDetails key={optionKey(option)} option={option} disabled={disabled} />}
    </>;
  }
  return <>
    {!fixedCaseId && <Form.Item name="caseId" label="原保险案件" rules={[{ required: true }]}>
      <Select disabled={disabled} placeholder="选择报案号" options={cases.map(row => ({ value: row.id,
        label: [row.policy.insurer, row.report.caseNumber, row.policy.segmentTitle].join(" · ") }))}
        onChange={() => form.resetFields(["replyKind", "material", "summary", "amount", "agreement", "liability", "inspection", "dueAt", "respondedAt", "documentReference", "evidence"])} />
    </Form.Item>}
    {item && action === "insuranceSupplement" && noteField(["material"], "企业补件内容", disabled)}
    {item && action === "insuranceReply" && <>
      <Form.Item name="replyKind" label="保险人回复" rules={[{ required: true }]}>
        <Select disabled={disabled} options={insuranceReplyOptions(item).map(value => ({ value, label: insuranceReplyLabels[value] }))}
          onChange={() => form.resetFields(["amount", "agreement", "liability", "inspection", "dueAt"])} />
      </Form.Item>
      {dateField(["respondedAt"], "保险人实际回复时间", disabled)}
      {textField(["documentReference"], "保险人原凭证号", 160, disabled)}
      {noteField(["summary"], "保险人回复摘要（货主可见）", disabled)}
      {kind === "materials_requested" && dateField(["dueAt"], "补件截止（原件未载明时留空）", disabled, false)}
      {kind === "assessed" && <>{exceptionMoneyField("amount", "实际定损金额", disabled)}{noteField(["inspection"], "查勘和定损依据", disabled)}</>}
      {kind === "approved" && <>{exceptionMoneyField("amount", "原核准金额", disabled)}{noteField(["agreement"], "赔付协议", disabled)}
        {noteField(["liability"], "责任分摊依据", disabled)}</>}
    </>}
  </>;
}

export function insuranceCommand(action: string, incident: Incident, base: Values, values: Values, data?: InsuranceCasePreparation) {
  const path = "/enterprises/" + incident.enterpriseId + "/transport-incidents/" + incident.id + "/insurance-cases";
  if (action === "insuranceReport") {
    const option = data?.options.find(row => optionKey(row) === values.policySegment);
    if (!option || data?.incidentRevision !== incident.revision) throw new Error("请重新核对出险时的原保单及运输段");
    const quantities = values.affectedCargo as Record<string, string> | undefined;
    const cargo = option.cargo.flatMap(({ lineId, unit }) => quantities?.[lineId] ? [{ lineId, unit, quantity: quantities[lineId] }] : []);
    if (!cargo.length) throw new Error("请填写本次报案涉及的实际货量");
    return { path, body: ReportInsuranceCase.parse({ ...base, policyId: option.id, policyRevision: option.revision, segmentId: option.segmentId,
      caseNumber: values.caseNumber, location: values.location, reportedAt: values.reportedAt, loss: values.loss, cargo }) };
  }
  const item = incident.insuranceCases?.find(row => row.id === values.caseId && insuranceCasePending(row));
  if (!item) throw new Error("请重新核对待办保险案件");
  if (action === "insuranceSupplement") return { path: path + "/supplement", body: SupplementInsuranceCase.parse({ ...base, caseId: item.id, material: values.material }) };
  const kind = values.replyKind;
  const reply = { kind, summary: values.summary, respondedAt: values.respondedAt,
    ...(kind === "materials_requested" ? { dueAt: values.dueAt ?? null } : {}),
    ...(kind === "assessed" ? { amount: exceptionMoney(values.amount), inspection: values.inspection } : {}),
    ...(kind === "approved" ? { amount: exceptionMoney(values.amount), agreement: values.agreement, liability: values.liability } : {}) };
  return { path: path + "/reply", body: RecordInsuranceReply.parse({ ...base, caseId: item.id, documentReference: values.documentReference, reply }) };
}
