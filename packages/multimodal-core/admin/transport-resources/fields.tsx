/** 版本引用、主体和计费选择沿原受控查询；选择值携带版本，不以当前配置替代已保存快照。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Form, Input, QueryState, Select, useCoreRequest } from "@rental-os/platform-admin/core";
import { Alert, DatePicker, Drawer, FormSection, ListSection, RecordDetailStack, RecordFacts } from "@rental-os/platform-admin/ui";
import dayjs, { type Dayjs } from "dayjs";
import { PartyPage } from "@rental-os/multimodal-core/contracts";
import { PricingRulePage } from "../../src/billing/contracts";
import { TransportPage, type ResourceType, type TransportKind, type TransportRecord, type TransportReference } from "../../src/transport-resources/contracts";
import type { Booking } from "../../src/waybills/booking-contracts";
import { InlineControls, RepeaterAddButton, RepeaterFooter, RepeaterRemoveButton } from "../list-ui";
import { at, capacityLabels, confirmationLabels, modeLabels, options, unitLabels, useTransportNavigation } from "./shared";

type ScheduleRequest = Pick<Booking, "requestedSchedule" | "requested">;

function publicSchedules(rows: TransportRecord[], enterpriseId: string | undefined, request: ScheduleRequest) {
  return rows.flatMap(row => {
    const data = row.data;
    if (!enterpriseId || row.enterpriseId !== enterpriseId || row.state !== "published" || row.publishedVersion !== row.revision
      || row.kind !== "schedule" || data.kind !== "schedule" || data.visibility !== "public" || data.mode !== request.requestedSchedule?.mode) return [];
    // 只提示原版本已明确的限制，实际余量、合同和截单时间由原提议命令核对。
    let reason: string | undefined;
    if (data.movementState === "cancelled") reason = "班期已取消";
    else if (data.capacityBasis === "reported" || row.source.confirmation !== "confirmed" || !row.source.confirmedAt) reason = "企业份额尚未确认";
    else if (request.requested.some(line => !data.capacities.some(capacity => capacity.unit === line.unit))) reason = "缺少原申请的容量单位";
    else if (data.capacities.some(line => line.confirmed === null)) reason = "确认容量待核";
    return [{ row, data, reason }];
  }).sort((a, b) => {
    if (!a.data.cutoffAt || !b.data.cutoffAt) return Number(!a.data.cutoffAt) - Number(!b.data.cutoffAt);
    return Date.parse(a.data.cutoffAt) - Date.parse(b.data.cutoffAt);
  });
}

export function ReferenceSelect({ value, onChange, kind, enterpriseId, disabled, label, resourceType, multiple = false, compareFor }: {
  value?: TransportReference | TransportReference[] | null; onChange?: (value: TransportReference | TransportReference[] | null) => void;
  kind: TransportKind; resourceType?: ResourceType; enterpriseId?: string; disabled?: boolean; label: string; multiple?: boolean;
  compareFor?: ScheduleRequest;
}) {
  const { request, queryKey } = useCoreRequest(), [search, setSearch] = useState(""), [offset, setOffset] = useState(0);
  const [comparing, setComparing] = useState(false);
  const original = compareFor?.requestedSchedule;
  const mode = original?.mode;
  const query = useQuery({ meta: { liveRefresh: false }, queryKey: [...queryKey, "transport-reference", kind, enterpriseId, search, offset, ...(mode ? [mode] : [])], queryFn: async ({ signal }) =>
    TransportPage.parse(await request("/transport-resource-pages", { params: { kind, enterpriseId, search, offset, limit: 20, state: "published", sort: "title_asc", ...(mode && { mode }) }, signal })) });
  const selected = value ? Array.isArray(value) ? value : [value] : [];
  const rows = query.error ? [] : query.data?.rows ?? [];
  const schedules = compareFor && publicSchedules(rows, enterpriseId, compareFor);
  const choices: { value: string; label: string; disabled?: boolean }[] = schedules ? schedules.map(({ row, data, reason }) => ({
    value: `${row.id}:${row.revision}`, disabled: Boolean(reason),
    label: `${data.code} · ${row.title} · ${at(data.departureAt)} 出发 · 版本 ${row.revision}${reason ? ` · ${reason}` : ""}`
  })) : rows
    .filter(row => !resourceType || (row.data.kind === "resource" && row.data.resourceType === resourceType))
    .map(row => ({ value: `${row.id}:${row.revision}`, label: `${row.title} · 版本 ${row.revision}` }));
  for (const ref of selected) if (!choices.some(choice => choice.value === `${ref.id}:${ref.version}`)) choices.push({ value: `${ref.id}:${ref.version}`, label: `已保存引用 · ${ref.id} · 版本 ${ref.version}` });
  const decode = (key: string): TransportReference => { const [id, version] = key.split(":"); return { id, version: Number(version) }; };
  const searchField = <Input value={search} disabled={disabled} placeholder={`搜索${label}`} aria-label={`搜索${label}`} allowClear
    onChange={event => { setSearch(event.target.value); setOffset(0); }} />;
  const pages = <><Button disabled={disabled || !offset || query.isFetching} onClick={() => setOffset(offset - 20)}>上一页</Button>
    <Button disabled={disabled || query.isFetching || offset + 20 >= (query.data?.total ?? 0)} onClick={() => setOffset(offset + 20)}>下一页</Button></>;
  return <><InlineControls>{searchField}
    <Select placeholder={resourceType && !choices.length && !query.isFetching ? `本页无可选${label}` : `选择${label}`} aria-label={label} disabled={disabled || Boolean(query.error) || Boolean(compareFor && query.isFetching)} allowClear mode={multiple ? "multiple" : undefined} showSearch={false}
      value={multiple ? selected.map(ref => `${ref.id}:${ref.version}`) : selected[0] ? `${selected[0].id}:${selected[0].version}` : undefined} options={choices}
      onChange={(next: string | string[] | undefined) => onChange?.(multiple ? (Array.isArray(next) ? next : []).map(decode) : typeof next === "string" ? decode(next) : null)} />
    {pages}
    {original && <Button disabled={disabled} onClick={() => setComparing(true)}>比较班期</Button>}
  </InlineControls>
    {!comparing && <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState>}
    {original && compareFor && schedules && <Drawer title="比较公开班期" size="large" open={comparing} destroyOnHidden onClose={() => setComparing(false)}
      headerDescription={`${modeLabels[original.mode]} · ${compareFor.requested.map(line => `${line.quantity} ${unitLabels[line.unit]}`).join("、")} · 上海时间`}
      footer={<Button onClick={() => setComparing(false)}>返回提议</Button>}>
      <RecordDetailStack>
        <RecordFacts items={[
          { key: "code", label: "原申请班期", value: `${original.code} · ${original.title} · v${original.reference.version}` },
          { key: "cutoff", label: "原班期截止", value: original.cutoffAt ? at(original.cutoffAt) : "待核实" },
          { key: "times", label: "原发到时间", value: `${at(original.departureAt)} → ${at(original.arrivalAt)}`, wide: true }
        ]} />
        <InlineControls>{searchField}{pages}</InlineControls>
        <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
          {!query.error && !schedules.length && <Alert type="info" title="本页没有同一运输方式的公开班期" />}
          {schedules.map(({ row, data, reason }) => {
            const active = selected[0]?.id === row.id && selected[0].version === row.revision;
            const requested = original.reference.id === row.id && original.reference.version === row.revision;
            return <ListSection key={row.id} title={`${data.code} · ${row.title} · v${row.revision}${requested ? " · 原班期" : ""}`}
              extra={<Button disabled={disabled || query.isFetching || Boolean(reason)} type={active ? "primary" : "default"}
                onClick={() => { if (!active) onChange?.({ id: row.id, version: row.revision }); setComparing(false); }}>
                {active ? "当前选择" : "选此班期"}</Button>}>
              <RecordFacts items={[
                { key: "cutoff", label: "班期截止", value: data.cutoffAt ? at(data.cutoffAt) : "待核实" },
                { key: "departure", label: "计划出发", value: at(data.departureAt) }, { key: "arrival", label: "计划到达", value: at(data.arrivalAt) },
                { key: "declared", label: "登记容量", value: data.capacities.map(line => `${line.declared ?? "待核"} ${unitLabels[line.unit]}`).join("、") },
                { key: "confirmed", label: "已确认容量", value: data.capacities.map(line => `${line.confirmed ?? "待核"} ${unitLabels[line.unit]}`).join("、") },
                { key: "basis", label: "容量依据", value: capacityLabels[data.capacityBasis] },
                { key: "source", label: "资料取得时间", value: `${at(row.source.observedAt)} · ${confirmationLabels[row.source.confirmation]}` }
              ]} />
              {data.movementState === "delayed" && <Alert type="warning" title="班期已知晚点" />}
              {reason && <Alert type="warning" title={reason} />}
            </ListSection>;
          })}
        </QueryState>
      </RecordDetailStack>
    </Drawer>}
  </>;
}
export function DirectorySelect({ value, onChange, enterpriseId, kind, disabled }: {
  value?: string | TransportReference | null; onChange?: (value: string | TransportReference | null) => void;
  enterpriseId: string; kind: "carrier" | "pricing"; disabled?: boolean;
}) {
  const { request, queryKey } = useCoreRequest(), { can } = useTransportNavigation(), [search, setSearch] = useState(""), [offset, setOffset] = useState(0);
  const allowed = can(kind === "carrier" ? "parties:read" : "billing:read");
  const query = useQuery({ meta: { liveRefresh: false }, queryKey: [...queryKey, "transport-directory", enterpriseId, kind, search, offset], enabled: allowed,
    queryFn: async ({ signal }) => {
      const input = await request(kind === "carrier" ? `/enterprises/${enterpriseId}/party-pages` : `/enterprises/${enterpriseId}/billing/rules`,
        { params: kind === "carrier" ? { kind: "carrier", state: "active", search, offset, limit: 20 } : { state: "published", direction: "sales", search, offset, limit: 20 }, signal });
      return kind === "carrier" ? PartyPage.parse(input) : PricingRulePage.parse(input);
    } });
  const key = typeof value === "string" ? value : value ? `${value.id}:${value.version}` : undefined;
  const choices = (query.error ? [] : query.data?.rows ?? []).map(row => ({ value: "version" in row ? `${row.id}:${row.version}` : row.id,
    label: "legalName" in row ? row.legalName : `${row.name} · 版本 ${row.version}` }));
  if (key && !choices.some(choice => choice.value === key)) choices.push({ value: key, label: `已保存关联 · ${key}` });
  return <><InlineControls><Input aria-label={kind === "carrier" ? "搜索承运商" : "搜索销售规则"} placeholder={allowed ? "按名称搜索" : "当前账号没有目录读取权限"}
    value={search} disabled={disabled || !allowed} onChange={event => { setSearch(event.target.value); setOffset(0); }} />
    <Select value={key} options={choices} allowClear disabled={disabled || !allowed || Boolean(query.error)} onChange={(next: string | undefined) => {
      if (!next) onChange?.(null); else if (kind === "carrier") onChange?.(next); else { const [id, version] = next.split(":"); onChange?.({ id, version: Number(version) }); }
    }} />
    <Button disabled={disabled || !offset || query.isFetching} onClick={() => setOffset(offset - 20)}>上一页</Button>
    <Button disabled={disabled || query.isFetching || offset + 20 >= (query.data?.total ?? 0)} onClick={() => setOffset(offset + 20)}>下一页</Button></InlineControls>
    {allowed && <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState>}</>;
}

type Name = (string | number)[];
export const textField = (name: Name, label: string, max: number, disabled: boolean, required = true) => <Form.Item key={name.join(".")} name={name} label={label}
  rules={[{ required }, { max }]}><Input disabled={disabled} maxLength={max} /></Form.Item>;
export const noteField = (name: Name, label: string, disabled: boolean, required = true) => <Form.Item key={name.join(".")} name={name} label={label}
  rules={[{ required }, { max: 2000 }]}><Input.TextArea disabled={disabled} maxLength={2000} /></Form.Item>;
export const numericField = (name: Name, label: string, disabled: boolean, integer = true) => <Form.Item key={name.join(".")} name={name} label={label}
  normalize={value => value === "" || value === null || value === undefined ? null : Number(value)} rules={integer ? [{ type: "integer", min: 0 }] : [{ type: "number" }]}>
  <Input disabled={disabled} type="number" step={integer ? 1 : "any"} /></Form.Item>;
export const quantityField = (name: Name, label: string, disabled: boolean) => <Form.Item key={name.join(".")} name={name} label={label}
  normalize={value => value === "" || value === undefined ? null : value} rules={[{ pattern: /^(0|[1-9]\d{0,11})(\.\d{1,6})?$/, message: "填写非负数量，最多六位小数；未知留空" }]}>
  <Input disabled={disabled} inputMode="decimal" placeholder="未知留空" /></Form.Item>;
export const dateField = (name: Name, label: string, disabled: boolean, required = true) => <Form.Item key={name.join(".")} name={name} label={label} rules={[{ required }]}
  getValueProps={value => ({ value: value ? dayjs(value as string) : null })} getValueFromEvent={(value: Dayjs | null) => value?.toISOString() ?? null}>
  <DatePicker disabled={disabled} showTime format="YYYY-MM-DD HH:mm" /></Form.Item>;
export const linesField = (name: Name, label: string, disabled: boolean) => <Form.Item key={name.join(".")} name={name} label={label}
  getValueProps={value => ({ value: Array.isArray(value) ? value.join("\n") : "" })}
  getValueFromEvent={event => String(event.target.value).split("\n").map(value => value.trim()).filter(Boolean)}>
  <Input.TextArea disabled={disabled} placeholder="每行一项" /></Form.Item>;

export function LimitsFields({ disabled }: { disabled: boolean }) {
  return <FormSection title="货物条件与作业限制">
    {textField(["data", "limits", "cargoDescription"], "适用货物", 1000, disabled)}
    {quantityField(["data", "limits", "maximumWeightTonnes"], "最大重量（吨）", disabled)}
    {quantityField(["data", "limits", "maximumVolumeM3"], "最大体积（立方米）", disabled)}
    {linesField(["data", "limits", "containerTypes"], "可用箱型", disabled)}
    <Form.Item name={["data", "limits", "dangerousGoods"]} label="特殊货物能力" rules={[{ required: true }]}><Select disabled={disabled}
      options={options({ not_supported: "不承接危险品", subject_to_verification: "须核实专项资格", supported: "有相应支持凭证" })} /></Form.Item>
    {textField(["data", "limits", "temperatureRequirements"], "温控要求", 500, disabled, false)}
    {noteField(["data", "limits", "evidence"], "货物条件依据", disabled)}
  </FormSection>;
}
export function CapacityFields({ disabled }: { disabled: boolean }) {
  return <FormSection title="容量" description="各单位分别核算。申报容量与已确认容量分开，未知留空。">
    <Form.List name={["data", "capacities"]}>{(fields, { add, remove }) => <>{fields.map(field => <FormSection key={field.key} title={`容量 ${field.name + 1}`}>
      <Form.Item name={[field.name, "unit"]} label="单位" rules={[{ required: true }]}><Select disabled={disabled} options={options(unitLabels)} /></Form.Item>
      {quantityField([field.name, "declared"], "登记总量或份额", disabled)}{quantityField([field.name, "confirmed"], "已确认容量", disabled)}
      <RepeaterFooter><RepeaterRemoveButton disabled={disabled} onClick={() => remove(field.name)}>移除本项容量</RepeaterRemoveButton></RepeaterFooter>
    </FormSection>)}<RepeaterAddButton disabled={disabled || fields.length >= 7} onClick={() => add({ unit: undefined, declared: null, confirmed: null })}>添加容量单位</RepeaterAddButton></>}</Form.List>
  </FormSection>;
}
export function RouteFields({ disabled }: { disabled: boolean }) {
  return <FormSection title="运输段顺序" description="选择已发布节点版本；中转作业单独记录时间。引用参考线路且不添加运输段时，保存将采用该参考版本。">
    <Form.List name={["data", "legs"]}>{(fields, { add, remove, move }) => <>{fields.map(field => <FormSection key={field.key} title={`第 ${field.name + 1} 段`}>
      <Form.Item name={[field.name, "from"]} label="起点" rules={[{ required: true }]}><ReferenceSelect kind="node" label="起点" disabled={disabled} /></Form.Item>
      <Form.Item name={[field.name, "to"]} label="终点" rules={[{ required: true }]}><ReferenceSelect kind="node" label="终点" disabled={disabled} /></Form.Item>
      <Form.Item name={[field.name, "mode"]} label="运输方式" rules={[{ required: true }]}><Select disabled={disabled} options={options(modeLabels)} /></Form.Item>
      {numericField([field.name, "travelMinutes"], "预计运输时长（分钟）", disabled)}{numericField([field.name, "handlingMinutes"], "作业及衔接时长（分钟）", disabled)}
      {quantityField([field.name, "distanceKm"], "距离（千米）", disabled)}
      <RepeaterFooter>
        <Button size="small" disabled={disabled || field.name === 0} onClick={() => move(field.name, field.name - 1)}>向前移动</Button>
        <RepeaterRemoveButton disabled={disabled} onClick={() => remove(field.name)}>移除运输段</RepeaterRemoveButton>
      </RepeaterFooter>
    </FormSection>)}<RepeaterAddButton disabled={disabled || fields.length >= 30} onClick={() => add({ from: null, to: null, mode: undefined, travelMinutes: null, handlingMinutes: null, distanceKm: null })}>添加运输段</RepeaterAddButton></>}</Form.List>
  </FormSection>;
}
