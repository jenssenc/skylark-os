/** 安全资料选择保留原版本；数值和样本只准备输入，检查结论由原服务计算。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, DataTableText, Form, Input, QueryState, Select, Table, useCoreRequest, useCoreSession } from "@rental-os/platform-admin/core";
import { FormSection } from "@rental-os/platform-admin/ui";
import { EnterpriseMembers } from "@rental-os/multimodal-core/contracts";
import { InspectionObservation, SafetyPage, type InspectionStandard, type SafetyKind, type SafetyRecord, type SafetyTarget } from "../../src/resource-safety/contracts";
import type { TransportReference } from "../../src/transport-resources/contracts";
import { columnRole, InlineControls, RepeaterAddButton, RepeaterFooter, RepeaterRemoveButton, RowAction, RowActions } from "../list-ui";
import { ReferenceSelect, noteField, numericField, textField } from "../transport-resources/fields";
import { at, options, useSafetyNavigation } from "./shared";

export function SafetyReferenceSelect({ value, onChange, enterpriseId, kind, state = "active", inspection, standardPurpose, planTarget, disabled, onSelected }: {
  value?: TransportReference | null; onChange?: (value: TransportReference | null) => void; enterpriseId: string | null;
  kind: SafetyKind; state?: "active" | "recorded"; disabled?: boolean; onSelected?: (record: SafetyRecord | null) => void;
  standardPurpose?: InspectionStandard["purpose"]; planTarget?: SafetyTarget;
  inspection?: { target: SafetyTarget; outcome: "failed" | "passed"; performedFrom?: string };
}) {
  const { request, queryKey } = useCoreRequest(), [search, setSearch] = useState(""), [offset, setOffset] = useState(0);
  const target = inspection?.target ?? planTarget;
  const params = { enterpriseId: enterpriseId ?? undefined, kind, state, search, offset, limit: 20,
    versionScope: state === "active" ? "active" : undefined, standardPurpose,
    targetId: target?.reference.id, targetKind: target?.kind,
    inspectionOutcome: inspection?.outcome, performedFrom: inspection?.performedFrom };
  const query = useQuery({ meta: { liveRefresh: false }, queryKey: [...queryKey, "safety-reference", params],
    queryFn: async ({ signal }) => SafetyPage.parse(await request("/resource-safety-pages", { params, signal })) });
  const choices = (query.error ? [] : query.data?.rows ?? []).map(row => {
    const detail = row.data.kind === "inspection" ? at(row.data.performedAt)
      : row.data.kind === "plan" ? row.data.target.reference.id.slice(0, 8) : null;
    return { value: `${row.id}:${row.revision}`, label: [row.title, detail, `版本 ${row.revision}`].filter(Boolean).join(" · ") };
  });
  const selected = value ? `${value.id}:${value.version}` : undefined;
  if (selected && !choices.some(choice => choice.value === selected)) choices.push({ value: selected, label: `已保存引用 · ${selected}` });
  return <><InlineControls><Input value={search} aria-label="搜索安全资料" placeholder="按名称搜索" disabled={disabled} onChange={event => { setSearch(event.target.value); setOffset(0); }} />
    <Select value={selected} disabled={disabled || query.isFetching || Boolean(query.error)} options={choices} allowClear onChange={(next: string | undefined) => {
      const record = query.data?.rows.find(row => `${row.id}:${row.revision}` === next);
      if (next && !record) return;
      onChange?.(record ? { id: record.id, version: record.revision } : null);
      onSelected?.(record ?? null);
    }} />
    <Button disabled={disabled || !offset || query.isFetching} onClick={() => setOffset(offset - 20)}>上一页</Button><Button disabled={disabled || query.isFetching || offset + 20 >= (query.data?.total ?? 0)} onClick={() => setOffset(offset + 20)}>下一页</Button></InlineControls>
    <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState></>;
}
export function SafetyTargetSelect({ value, onChange, enterpriseId, disabled }: { value?: SafetyTarget | null; onChange?: (value: unknown) => void; enterpriseId: string | null; disabled?: boolean }) {
  const kind = value?.kind ?? "transport";
  return <InlineControls><Select aria-label="安全对象类别" value={kind} disabled={disabled} options={options({ transport: enterpriseId ? "运输资源" : "公共场站", equipment: "场站设备" })}
    onChange={next => onChange?.({ kind: next, reference: null })} />
    {kind === "transport" ? <ReferenceSelect value={value?.reference} kind={enterpriseId ? "resource" : "node"} enterpriseId={enterpriseId ?? undefined} label="安全对象" disabled={disabled}
      onChange={reference => onChange?.({ kind, reference })} /> : <SafetyReferenceSelect value={value?.reference} kind="equipment" enterpriseId={enterpriseId} disabled={disabled}
      onChange={reference => onChange?.({ kind, reference })} />}</InlineControls>;
}
export function AssigneeSelect({ value, onChange, enterpriseId, disabled }: { value?: string; onChange?: (value: string) => void; enterpriseId: string | null; disabled?: boolean }) {
  const { request, queryKey } = useCoreRequest(), { can } = useSafetyNavigation(), session = useCoreSession();
  const query = useQuery({ meta: { liveRefresh: false }, queryKey: [...queryKey, "safety-assignees", enterpriseId], enabled: Boolean(enterpriseId && can("members:read")),
    queryFn: async ({ signal }) => EnterpriseMembers.parse(await request(`/enterprises/${enterpriseId}/members`, { signal })) });
  const choices = (query.error ? [] : query.data ?? []).filter(row => row.active).map(row => ({ value: row.userId, label: `${row.userId} · ${row.role}` }));
  const currentUserId = session.data?.subjectId;
  if (currentUserId && !choices.some(choice => choice.value === currentUserId)) choices.unshift({ value: currentUserId, label: "当前办理人" });
  if (value && !choices.some(choice => choice.value === value)) choices.push({ value, label: `原负责人 · ${value}` });
  return <><Select value={value} disabled={disabled || Boolean(query.error)} options={choices} onChange={onChange} />
    {query.error && <QueryState loading={false} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState>}</>;
}
const signed = (name: (string | number)[], label: string, disabled: boolean) => <Form.Item key={name.join(".")} name={name} label={label}
  normalize={value => value === "" || value === undefined ? null : value} rules={[{ pattern: /^-?(0|[1-9]\d{0,11})(\.\d{1,6})?$/, message: "填写最多六位小数；无此界限留空" }]}><Input disabled={disabled} inputMode="decimal" /></Form.Item>;
export function CriteriaFields({ disabled }: { disabled: boolean }) {
  return <FormSection title="检验项目与阈值"><Form.List name={["data", "criteria"]}>{(fields, { add, remove }) => <>{fields.map(field => <FormSection key={field.key} title={`项目 ${field.name + 1}`}>
    {textField([field.name, "code"], "项目编码", 64, disabled)}{textField([field.name, "title"], "项目名称", 160, disabled)}
    <Form.Item name={[field.name, "valueType"]} label="值类型" rules={[{ required: true }]}><Select disabled={disabled} options={options({ decimal: "数值测量", pass_fail: "人工通过／不通过" })} /></Form.Item>
    {textField([field.name, "unit"], "测量单位或判定单位", 40, disabled)}{signed([field.name, "minimum"], "最低合格值", disabled)}{signed([field.name, "maximum"], "最高合格值", disabled)}
    <Form.Item name={[field.name, "required"]} label="必检项目" rules={[{ required: true }]}><Select disabled={disabled} options={[{ value: true, label: "是" }, { value: false, label: "选检，缺样不标通过" }]} /></Form.Item>
    {numericField([field.name, "samplesRequired"], "最少有效样本数", disabled)}{textField([field.name, "method"], "检查方法及条件", 1000, disabled)}
    <RepeaterFooter><RepeaterRemoveButton disabled={disabled} onClick={() => remove(field.name)}>移除本项目</RepeaterRemoveButton></RepeaterFooter>
  </FormSection>)}<RepeaterAddButton disabled={disabled || fields.length >= 100} onClick={() => add({ code: "", title: "", valueType: "decimal", unit: "", minimum: null, maximum: null, required: true, samplesRequired: 1, method: "" })}>添加检验项目</RepeaterAddButton></>}</Form.List></FormSection>;
}
type Sample = string | null;
function SampleValues({ id, value, disabled, onChange }: { id?: string; value?: Sample[]; disabled: boolean; onChange?: (values: Sample[]) => void }) {
  // 输入时保留行尾换行和未完成的数值，提交仍用原样本数组。空行与明确缺样分开。
  const [editing, setEditing] = useState<string>();
  const display = value?.map(item => item === "pass" ? "通过" : item === "fail" ? "不通过" : item ?? "?").join("\n");
  return <Input.TextArea id={id} disabled={disabled} value={editing ?? display ?? ""} onBlur={() => setEditing(undefined)} onChange={event => {
    const text = event.target.value;
    setEditing(text);
    onChange?.(text.split("\n").map(item => item.trim()).filter(Boolean).map(item =>
      item === "?" ? null : item === "通过" ? "pass" : item === "不通过" ? "fail" : item));
  }} />;
}

/** 资源按生效计划取它当时引用的标准，货物按当前生效的货检标准。模板只提供项目和单位。 */
export function ObservationFields({ disabled, enterpriseId, source }: {
  disabled: boolean; enterpriseId: string | null; source: "plan" | "standard";
}) {
  const form = Form.useFormInstance(), { request, queryKey } = useCoreRequest(), { can } = useSafetyNavigation();
  const resource = source === "plan";
  const reference = Form.useWatch(resource ? ["data", "plan"] : ["standard"], form) as TransportReference | null | undefined;
  const name = resource ? ["data", "observations"] : ["observations"];
  const values = Form.useWatch(name, form) as { code: string }[] | undefined;
  const allowed = can("resource-safety:read");
  const template = useQuery({ queryKey: [...queryKey, "inspection-template", enterpriseId, source, reference],
    enabled: allowed && Boolean(reference), retry: false, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      const read = async (ref: TransportReference, active: boolean) => {
        const params = { revision: ref.version, versionScope: active ? "active" : undefined };
        const page = SafetyPage.parse(await request(`/resource-safety/${ref.id}/versions`, { params, signal }));
        const row = page.rows[0];
        if (page.total !== 1 || !row || row.id !== ref.id || row.revision !== ref.version || row.state !== "active"
          || row.enterpriseId !== enterpriseId && (resource || row.enterpriseId !== null))
          throw new Error("所选版本已失效或归属不符，请重新核对检验依据");
        return row;
      };
      const original = await read(reference!, true);
      if (resource && original.data.kind !== "plan") throw new Error("请选择原检查计划");
      const standard = original.data.kind === "plan" && resource ? await read(original.data.standard, false) : original;
      if (standard.data.kind !== "standard" || standard.data.purpose !== (resource ? "resource_safety" : "cargo_quality"))
        throw new Error("原标准用途与本次检验不符");
      return { title: standard.title, version: standard.revision, data: standard.data, owner: standard.enterpriseId ? "本企业" : "公共" };
    } });
  const basis = allowed && reference && !template.error && !template.isFetching ? template.data : undefined;
  const criteria = basis?.data.criteria ?? [];
  return <FormSection title={resource ? "实际检查样本" : "实际检验样本"}
    description={basis ? `${basis.owner} · ${basis.title} · 版本 ${basis.version} · ${basis.data.samplingMethod}` : undefined}>
    {allowed && !reference && <Alert type="info" title={resource ? "选择检查计划后可录入样本" : "选择货物检验标准后可录入样本"} />}
    {allowed && reference && <QueryState loading={template.isPending || template.isFetching} error={template.error}
      onRetry={() => template.refetch({ throwOnError: true })}>{null}</QueryState>}
    <Form.List name={name}>{(fields, { add, remove }) => <>
      {basis && <Table rowKey="code" dataSource={criteria} pagination={false} columns={[
        { title: "项目", key: "criterion", ...columnRole.primary(164), render: (_, row) => <DataTableText primary={row.title} secondary={row.code} /> },
        { title: "单位", dataIndex: "unit", ...columnRole.compact(84) },
        { title: "合格标准", key: "range", ...columnRole.text(150), render: (_, row) => row.valueType === "pass_fail" ? "通过 / 不通过" : `${row.minimum ?? "无下限"} 至 ${row.maximum ?? "无上限"}` },
        { title: "采样要求", key: "sampling", ...columnRole.text(138), render: (_, row) => `${row.required ? "必检" : "选检"} · 至少 ${row.samplesRequired} 个` },
        { title: "方法", dataIndex: "method", ...columnRole.text(160) },
        { title: "操作", ...columnRole.actions(104), render: (_, row) => values?.some(value => value.code === row.code) ? "已添加" :
          <RowActions><RowAction disabled={disabled || fields.length >= 100} onClick={() => add({ code: row.code, unit: row.unit, values: [], evidence: "" })}>录入样本</RowAction></RowActions> }
      ]} />}
      {fields.map(field => {
        const criterion = criteria.find(item => item.code === values?.[field.name]?.code);
        const format = criterion?.valueType === "pass_fail" ? "通过或不通过" : "实测数值";
        return <FormSection key={field.key} title={criterion?.title ?? `原样本组 ${field.name + 1}`}>
          {basis && !criterion && <Alert type="warning" title="该项目不在所选标准内，请核对原样本" />}
          {textField([field.name, "code"], "项目编码", 64, true)}
          {textField([field.name, "unit"], "实际测量单位", 40, disabled)}
          <Form.Item name={[field.name, "values"]} label="逐个样本值" extra={`每行填写一个${format}，未取得的样本填 ?`}
            rules={[{ validator: async (_, samples) => {
              if (!InspectionObservation.shape.values.safeParse(samples).success) throw new Error("请核对样本，每行填数值、通过、不通过或 ?");
            } }]}>
            <SampleValues disabled={disabled || !criterion} />
          </Form.Item>
          {noteField([field.name, "evidence"], "采样与检验凭证", disabled)}
          <RepeaterFooter><RepeaterRemoveButton disabled={disabled} onClick={() => remove(field.name)}>移除本样本组</RepeaterRemoveButton></RepeaterFooter>
        </FormSection>;
      })}
    </>}</Form.List>
  </FormSection>;
}
