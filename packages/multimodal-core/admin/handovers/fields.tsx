/** 输入保留原字符串数量和真实计量凭证；差异、余量、检验结论及累计量均由Core决定。 */
import { useState, type ReactNode } from "react";
import { Alert, Button, Form, Input, Select } from "@rental-os/platform-admin/core";
import { FormSection } from "@rental-os/platform-admin/ui";
import type { TransportReference } from "../../src/transport-resources/contracts";
import { WholeBoxObservations, type WholeBoxObservation } from "../../src/handovers/whole-box-contracts";
import { AssigneeSelect, SafetyReferenceSelect } from "../resource-safety/fields";
import { dateField, noteField, numericField, quantityField, textField } from "../transport-resources/fields";
import { cargoUnitOptions, conditions, differences, options, processes, useHandoverNavigation } from "./shared";
export { ObservationFields } from "../resource-safety/fields";
export { dateField, noteField, numericField, quantityField, textField, ReferenceSelect } from "../transport-resources/fields";
type Name = (string | number)[];
/** 重新读取不会静默升级草稿依赖；由表单onChange记录显式采用并保留dirty保护。 */
export function SourceRevisionChoice({ value, onChange, currentRevision, disabled }: { value?: number; onChange?: (value: number) => void; currentRevision?: number; disabled: boolean }) {
  return <><p>已采用版本：{value ?? "尚未核对"}；当前读到版本：{currentRevision ?? "尚未取得"}</p>
    <Button disabled={disabled || currentRevision === undefined} onClick={() => currentRevision !== undefined && onChange?.(currentRevision)}>核对并采用当前版本</Button>
    {value !== undefined && currentRevision !== undefined && value !== currentRevision && <Alert type="warning" title="原来源版本已变化" description="输入仍保留，请核对后明确采用当前版本。" />}</>;
}
export const blankMeasurement = () => ({ gross: null, tare: null, net: null, volumeM3: null, weightUnit: "kg", source: "", externalReference: "", evidence: "" });
export function MeasurementFields({ name, disabled }: { name: Name; disabled: boolean }) {
  return <><Form.Item name={[...name, "weightUnit"]} label="实测重量单位" rules={[{ required: true }]}><Select disabled={disabled} options={options({ kg: "千克", tonne: "吨" })} /></Form.Item>
    {quantityField([...name, "gross"], "毛重", disabled)}{quantityField([...name, "tare"], "皮重", disabled)}{quantityField([...name, "net"], "净重", disabled)}{quantityField([...name, "volumeM3"], "体积（立方米）", disabled)}
    {dateField([...name, "measuredAt"], "实际计量时间", disabled)}{textField([...name, "source"], "计量来源", 160, disabled)}{textField([...name, "externalReference"], "原计量凭证号", 160, disabled)}{noteField([...name, "evidence"], "计量依据", disabled)}</>;
}
export function wholeBoxObservationFields(value: WholeBoxObservation) {
  return { ...value, sealPresence: value.seal === null ? "none" : "present", measurementChoice: value.measurement ? "measured" : "none" };
}
export function wholeBoxObservationsInput(input: unknown) {
  return WholeBoxObservations.parse(Array.isArray(input) ? input.map(({ sealPresence, measurementChoice, ...row }) => {
    if (sealPresence !== "present" && sealPresence !== "none") throw new Error("请逐箱明确核对所见封志");
    return { ...row, registry: typeof row.registry === "string" ? row.registry.trim().toUpperCase() : row.registry,
      identifier: typeof row.identifier === "string" ? row.identifier.trim().toUpperCase() : row.identifier,
      seal: sealPresence === "present" ? row.seal : null, measurement: measurementChoice === "measured" ? row.measurement : null };
  }) : input);
}
export function WholeBoxFields({ disabled, expected }: { disabled: boolean; expected?: readonly WholeBoxObservation[] }) {
  return <FormSection title={expected ? "独立核对整箱实收" : "现场整箱交出"} description="只核封志、外观和原装箱清单。需要计入吨位或体积时，填写本箱的真实整箱计量。">
    <Form.List name="sealedBoxes">{(items, { add, remove }) => <>{items.map(item => <FormSection key={item.key} title={`实箱 ${item.name + 1}`}>
      {textField([item.name, "registry"], "箱号登记体系", 40, disabled || Boolean(expected))}
      {textField([item.name, "identifier"], "现场箱号", 40, disabled || Boolean(expected))}
      {expected?.[item.name] && <p>交出方所见封志：{expected[item.name].seal ?? "无封志"}。请独立核对当前所见。</p>}
      <Form.Item name={[item.name, "sealPresence"]} label="本次所见封志" rules={[{ required: true }]}><Select disabled={disabled}
        options={options({ present: "有封志", none: "确认无封志" })} /></Form.Item>
      <Form.Item noStyle shouldUpdate>{({ getFieldValue }) => getFieldValue(["sealedBoxes", item.name, "sealPresence"]) === "present"
        ? textField([item.name, "seal"], "实际所见封志", 160, disabled) : null}</Form.Item>
      <Form.Item name={[item.name, "exterior"]} label="实际箱体外观" rules={[{ required: true }]}><Select disabled={disabled} options={options(conditions)} /></Form.Item>
      <Form.Item name={[item.name, "measurementChoice"]} label="整箱计量"><Select disabled={disabled}
        options={options({ measured: "记录本次实测整箱重量或体积", none: "本次未测量" })} /></Form.Item>
      <Form.Item noStyle shouldUpdate>{({ getFieldValue }) => getFieldValue(["sealedBoxes", item.name, "measurementChoice"]) === "measured"
        ? <><p>场站吨位取含箱总重；原箱型负责 TEU。</p><MeasurementFields name={[item.name, "measurement"]} disabled={disabled} /></> : null}</Form.Item>
      {noteField([item.name, "evidence"], "本箱现场核对依据", disabled)}
      {!expected && <Button disabled={disabled} onClick={() => remove(item.name)}>移除本箱</Button>}
    </FormSection>)}{!expected && <Button disabled={disabled || items.length >= 100} onClick={() => add({ measurementChoice: "none" })}>添加现场实箱</Button>}</>}</Form.List>
  </FormSection>;
}
export type CargoPositionChoice = { id: string; revision: number; batchId?: string; available?: string; quantity?: string; unit?: string; title?: string };
export const exhaustedPosition = ({ available }: CargoPositionChoice) => available !== undefined && /^0(?:\.0+)?$/.test(available);
const shortNumber = (id: string) => id.slice(0, 8) + "…" + id.slice(-4);
function positionOption(position: CargoPositionChoice, accepted: boolean) {
  const { id, revision, batchId, title, unit, available, quantity } = position;
  const unitLabel = cargoUnitOptions.find(row => row.value === unit)?.label ?? unit;
  const amount = available !== undefined ? "可交 " + available : (accepted ? "交出 " : "实存 ") + (quantity ?? "待核");
  const label = [title, batchId && "实物批次 " + shortNumber(batchId), "位置 " + shortNumber(id), "版本 " + revision,
    [amount, unitLabel].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
  return { value: id, label, disabled: exhaustedPosition(position) };
}
export function CargoFields({ disabled, measured = false, accepted = false, manifest = false, positions, positionLabel = "本运单当前可交位置", onPosition, extra }: { disabled: boolean; measured?: boolean; accepted?: boolean; manifest?: boolean;
  positions?: readonly CargoPositionChoice[]; positionLabel?: string; onPosition?: (index: number, revision: number) => void; extra?: (index: number) => ReactNode }) {
  return <FormSection title={accepted ? "本次实际接收" : "本次货物"} description={manifest ? "按完整原清单接收，箱内未逐件核验。外观损坏或可疑时选对应差异。"
    : accepted ? "逐来源填写本次实收和差异；未收量与破损隔离由原服务处理。" : "引用原货物位置及版本；数量按原计量单位填写。"}>
    <Form.List name="lines">{(fields, { add, remove }) => <>{fields.map(item => <FormSection key={item.key} title={`货物 ${item.name + 1}`}>
      {positions ? <Form.Item name={[item.name, "positionId"]} label={positionLabel} rules={[{ required: true }]}><Select disabled={disabled || accepted}
        options={positions.map(value => positionOption(value, accepted))}
        onChange={id => { const value = positions.find(row => row.id === id); if (value) onPosition?.(item.name, value.revision); }} /></Form.Item>
        : textField([item.name, "positionId"], "原货物位置", 36, disabled || accepted)}
      {!accepted && numericField([item.name, "expectedRevision"], "原位置版本", disabled || Boolean(positions))}
      {!accepted && positions && <Form.Item noStyle shouldUpdate>{({ getFieldValue }) => {
        const current = positions.find(row => row.id === getFieldValue(["lines", item.name, "positionId"]));
        return <>{current && current.revision !== getFieldValue(["lines", item.name, "expectedRevision"]) && <Alert type="warning" title="原位置版本待重新核对" description="保留本行数量和凭证，核对后再采用当前位置版本。" />}
          <Button disabled={disabled || !current || !onPosition} onClick={() => current && onPosition?.(item.name, current.revision)}>采用原位置当前版本</Button></>;
      }}</Form.Item>}
      <Form.Item noStyle shouldUpdate>{({ getFieldValue }) => {
        const current = positions?.find(row => row.id === getFieldValue(["lines", item.name, "positionId"]));
        const unit = cargoUnitOptions.find(row => row.value === current?.unit)?.label;
        const label = manifest ? "原清单全量" : accepted ? "本次实收量" : "本次交出或作业量";
        return quantityField([item.name, accepted ? "acceptedQuantity" : "quantity"], unit ? label + "（" + unit + "）" : label, disabled || manifest);
      }}</Form.Item>
      {measured && <><Form.Item name={[item.name, accepted ? "difference" : "condition"]} label={accepted ? "差异类型" : "交出货况"} rules={[{ required: true }]}><Select disabled={disabled}
        options={options(manifest ? { none: "无外观差异", damage: "箱体受损", needs_review: "外观待核" } : accepted ? differences : conditions)} /></Form.Item>
        {!manifest && <MeasurementFields name={[item.name, "measurement"]} disabled={disabled} />}{noteField([item.name, "evidence"], "本行实际依据", disabled)}</>}
      {extra?.(item.name)}
      {!accepted && <Button disabled={disabled} onClick={() => remove(item.name)}>移除本行</Button>}
    </FormSection>)}{!accepted && <Button disabled={disabled || fields.length >= 100} onClick={() => add(measured ? { containerMarks: [], measurement: blankMeasurement(), condition: "needs_review" } : {})}>添加货物行</Button>}</>}</Form.List>
  </FormSection>;
}
export function CapacityFields({ name, disabled }: { name: Name; disabled: boolean }) {
  return <Form.List name={name}>{(fields, { add, remove }) => <>{fields.map(item => <FormSection key={item.key} title={`容量维度 ${item.name + 1}`}>
    <Form.Item name={[item.name, "unit"]} label="存储单位" rules={[{ required: true }]}><Select disabled={disabled} options={options({ tonne: "吨", m3: "立方米", teu: "标准箱位" })} /></Form.Item>
    {quantityField([item.name, "quantity"], "数量", disabled)}<Button disabled={disabled} onClick={() => remove(item.name)}>移除容量</Button>
  </FormSection>)}<Button disabled={disabled || fields.length >= 3} onClick={() => add({})}>添加存储维度</Button></>}</Form.List>;
}
export function StationFields({ disabled }: { disabled: boolean }) {
  return <><FormSection title="经营时间窗口"><Form.List name="windows">{(fields, { add, remove }) => <>{fields.map(item => <FormSection key={item.key} title={`经营窗口 ${item.name + 1}`}>
    {dateField([item.name, "from"], "开始", disabled)}{dateField([item.name, "until"], "结束", disabled)}<Button disabled={disabled} onClick={() => remove(item.name)}>移除窗口</Button></FormSection>)}
    <Button disabled={disabled || fields.length >= 366} onClick={() => add({})}>添加经营窗口</Button></>}</Form.List></FormSection>
    <FormSection title="存储能力"><CapacityFields name={["storage"]} disabled={disabled} /></FormSection>
    <FormSection title="小时处理能力"><Form.List name="handling">{(fields, { add, remove }) => <>{fields.map(item => <FormSection key={item.key} title={`工序能力 ${item.name + 1}`}>
      <Form.Item name={[item.name, "process"]} label="工序" rules={[{ required: true }]}><Select disabled={disabled} options={options(processes)} /></Form.Item><Form.Item name={[item.name, "unit"]} label="原货物单位" rules={[{ required: true }]}><Select disabled={disabled} options={cargoUnitOptions} /></Form.Item>
      {quantityField([item.name, "perHour"], "每小时可处理量", disabled)}<Button disabled={disabled} onClick={() => remove(item.name)}>移除能力</Button></FormSection>)}
      <Button disabled={disabled || fields.length >= 40} onClick={() => add({})}>添加工序能力</Button></>}</Form.List></FormSection></>;
}
export function StaffingFields({ enterpriseId, disabled }: { enterpriseId: string; disabled: boolean }) {
  return <><FormSection title="实际作业人员"><Form.List name="assignedUserIds">{(fields, { add, remove }) => <>{fields.map(item => <FormSection key={item.key} title={`人员 ${item.name + 1}`}><Form.Item name={item.name} label="指派成员" rules={[{ required: true }]}><AssigneeSelect enterpriseId={enterpriseId} disabled={disabled} /></Form.Item><Button disabled={disabled} onClick={() => remove(item.name)}>移除此人</Button></FormSection>)}<Button disabled={disabled || fields.length >= 50} onClick={() => add(undefined)}>添加作业人</Button></>}</Form.List></FormSection>
    {(["equipment", "training"] as const).map(name => <FormSection key={name} title={name === "equipment" ? "场站设备" : "安全培训"}><Form.List name={name}>{(fields, { add, remove }) => <>{fields.map(item => <FormSection key={item.key} title={`原版本 ${item.name + 1}`}><Form.Item name={item.name} label={name === "equipment" ? "设备" : "已记录培训"} rules={[{ required: true }]}><SafetyReferenceSelect enterpriseId={enterpriseId} kind={name} state={name === "training" ? "recorded" : "active"} disabled={disabled} /></Form.Item><Button disabled={disabled} onClick={() => remove(item.name)}>移除引用</Button></FormSection>)}<Button disabled={disabled || fields.length >= (name === "training" ? 100 : 50)} onClick={() => add(null)}>添加原版本</Button></>}</Form.List></FormSection>)}</>;
}
/** 原项目和普通货检共用当前获权目录，选定样本后须先移除再改标准，防止套用旧实测值。 */
export function QualityStandardSelect({ enterpriseId, disabled, value, onChange }: {
  enterpriseId: string; disabled: boolean; value?: TransportReference | null; onChange?: (value: TransportReference | null) => void;
}) {
  const { can } = useHandoverNavigation();
  const [scope, setScope] = useState<"public" | "enterprise">("enterprise");
  const observations = Form.useWatch("observations", Form.useFormInstance());
  const locked = Boolean(observations?.length);
  if (!can("resource-safety:read")) return <Alert type="info" title="缺少检验标准读取权限" />;
  return <>
    <Select aria-label="检验标准目录" value={scope} disabled={disabled || locked}
      options={[{ value: "enterprise", label: "本企业检验标准" }, { value: "public", label: "公共检验标准" }]}
      onChange={next => { setScope(next); onChange?.(null); }} />
    <SafetyReferenceSelect key={scope} enterpriseId={scope === "public" ? null : enterpriseId} kind="standard" standardPurpose="cargo_quality"
      value={value} onChange={onChange} disabled={disabled || locked} />
    {locked && <Alert type="info" title="更换标准前请先移除本次样本组" />}
  </>;
}
