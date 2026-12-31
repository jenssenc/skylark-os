/** 编辑原公开限制，不计算运行额度或生成模型路线；交叉政策仍由原settings裁定。 */
import dayjs, { type Dayjs } from "dayjs";
import { corePageText } from "@rental-os/core-contracts";
import type { SystemRoleRow, SystemUserRow } from "@rental-os/platform-contracts";
import { CoreAiCollaborationLimitsSchema, type CoreAiCollaborationConfiguration,
  type CoreAiCollaborationDirectoryEntry } from "@rental-os/core-contracts/ai/collaboration-configuration";
import { useLocale } from "../../app/locale";
import { DatePicker, Form, FormSection, Input, Select, Switch } from "../../components/ui";

type Limits = CoreAiCollaborationConfiguration["limits"];
export type CollaborationValues = { enabled: boolean; users: string[]; roles: string[]; expiresAt?: Dayjs; limits: Limits };
export type CollaborationTemplate = Extract<CoreAiCollaborationDirectoryEntry, { status: "available" }>;
export function collaborationValues(template: CollaborationTemplate, saved?: CoreAiCollaborationConfiguration) {
  if (saved) return { enabled: saved.enabled, users: [...saved.assignees.users], roles: [...saved.assignees.roles],
    expiresAt: dayjs(saved.expiresAt), limits: structuredClone(saved.limits) };
  // 未配置不预填额度和期限；必需节点只是模板结构，不能据此取得分配或执行权。
  return { enabled: false, users: [], roles: [], limits: { defaultMode: "single" as const, roles: Object.fromEntries(template.nodes.map(node =>
    [node.id, { enabled: node.required || node.id === template.template.coordinator, allowOptionalFailure: false }])) } };
}
export function collaborationLimits(values: Limits): Limits {
  const quantity = (value: Limits["model"]["total"]) => value?.unit === "money"
    ? { unit: value.unit, amount: value.amount, currency: value.currency, scale: 6 }
    : { unit: value?.unit, value: value && "value" in value ? value.value : undefined };
  return CoreAiCollaborationLimitsSchema.parse({ ...values, model: { ...values?.model,
    total: quantity(values?.model?.total), professionals: quantity(values?.model?.professionals) } });
}
const resourceFields = [["steps", "步骤", "Steps", 1000], ["calls", "工具调用", "Tool calls", 256],
  ["active_ms", "运行毫秒", "Active milliseconds", 86400000], ["output_bytes", "成果字节", "Output bytes", 16777216]] as const;
export function CollaborationFields({ template, users, roles, current }: { template: CollaborationTemplate; users: SystemUserRow[];
  roles: SystemRoleRow[]; current?: CoreAiCollaborationConfiguration }) {
  const { locale } = useLocale(), text = (zh: string, en: string) => locale === "en-US" ? en : zh;
  const number = (path: string[], label: string, max: number, min = 1) => <Form.Item key={path.join(".")} name={path} label={label}
    rules={[{ required: true }, { type: "integer", min, max }]} getValueFromEvent={event => event.target.value === "" ? undefined : Number(event.target.value)}>
    <Input type="number" min={min} max={max} step={1} />
  </Form.Item>;
  const resources = (path: string[]) => resourceFields.map(([key, zh, en, max]) => number([...path, key], text(zh, en), max));
  const missing = (ids: readonly string[], rows: readonly { id: string }[]) => ids.filter(id => !rows.some(row => row.id === id))
    .map(id => ({ value: id, label: text("原分配对象已不可用", "Previous assignee unavailable"), disabled: true }));
  const quantity = (name: "total" | "professionals", label: string) => <FormSection key={name} title={label}>
    <Form.Item name={["limits", "model", name, "unit"]} label={text("计量单位", "Unit")} rules={[{ required: true }]}>
      <Select options={[{ value: "tokens", label: "tokens" }, { value: "calls", label: text("调用次数", "Calls") }, { value: "money", label: text("金额", "Money") }]} />
    </Form.Item>
    <Form.Item noStyle shouldUpdate>{({ getFieldValue }) => getFieldValue(["limits", "model", name, "unit"]) === "money" ? <>
      <Form.Item name={["limits", "model", name, "amount"]} label={text("金额（六位小数）", "Amount (six decimal places)")}
        rules={[{ required: true }, { pattern: /^(0|[1-9][0-9]{0,17})[.][0-9]{6}$/ }]}><Input inputMode="decimal" /></Form.Item>
      <Form.Item name={["limits", "model", name, "currency"]} label={text("币种", "Currency")}
        rules={[{ required: true }, { pattern: /^[A-Z]{3}$/ }]}><Input maxLength={3} /></Form.Item>
    </> : number(["limits", "model", name, "value"], text("数量", "Quantity"),
      getFieldValue(["limits", "model", name, "unit"]) === "calls" ? 4294967295 : Number.MAX_SAFE_INTEGER, 0)}</Form.Item>
  </FormSection>;
  return <>
    <Form.Item name={["limits", "defaultMode"]} hidden initialValue="single"><Input /></Form.Item>
    <FormSection title={text("启用与模板分配", "Availability and template assignments")}
      description={text("完整模板须明确分配；成员还须具备各岗位技能与当前业务权限。只有单技能不代表获准协作。", "Assign this exact template. Members also need its skills and current business access. A skill alone does not grant collaboration.")}>
      <Form.Item name="enabled" label={text("启用模板", "Enable template")} valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="users" label={text("员工", "Employees")}><Select mode="multiple" showSearch={{ optionFilterProp: "label" }} options={[
        ...users.map(user => ({ value: user.id, label: user.displayName || user.account, disabled: !user.isActive || user.isSaasAdmin === true })),
        ...missing(current?.assignees.users ?? [], users)]} /></Form.Item>
      <Form.Item name="roles" label={text("岗位", "Roles")}><Select mode="multiple" showSearch={{ optionFilterProp: "label" }} options={[
        ...roles.map(role => ({ value: role.id, label: role.name + (role.isActive ? "" : text(" · 已停用", " · Disabled")), disabled: !role.isActive })),
        ...missing(current?.assignees.roles ?? [], roles)]} /></Form.Item>
      <Form.Item name="expiresAt" label={text("有效期至", "Valid until")} rules={[{ required: true }]}><DatePicker showTime format="YYYY-MM-DD HH:mm:ss" /></Form.Item>
    </FormSection>
    <FormSection title={text("并发与等待边界", "Concurrency and waiting limits")}
      description={text("期限和额度须明确填写，原服务按模板上限及企业政策复核。单助手仍是默认模式。", "Enter explicit deadlines and limits. The original service checks the template and tenant policy. Single-assistant remains the default.")}>
      {number(["limits", "maxConcurrent"], text("本次并发上限", "Run concurrency"), template.template.maxConcurrent)}
      {number(["limits", "maxTenantConcurrent"], text("企业并发上限", "Tenant concurrency"), 64)}
      {number(["limits", "supplementsPerRole"], text("每岗补充次数", "Supplements per role"), 63, 0)}
      {number(["limits", "maxQueueMs"], text("最长排队毫秒", "Maximum queue milliseconds"), 3600000)}
      {number(["limits", "maxWallMs"], text("最长总历时毫秒", "Maximum elapsed milliseconds"), 86400000)}
      {number(["limits", "maxLeaseMs"], text("最长领取毫秒", "Maximum lease milliseconds"), 30000)}
      {number(["limits", "maxReadRetries"], text("只读重试上限", "Read retry limit"), 3, 0)}
      {number(["limits", "model", "maximumReservations"], text("模型预留笔数上限", "Maximum model reservations"), 256)}
    </FormSection>
    <FormSection title={text("任务资源总限额", "Total Task resources")}>{resources(["limits", "resources", "total"])}</FormSection>
    <FormSection title={text("专业岗位合计限额", "Specialist Task resources")}>{resources(["limits", "resources", "professionals"])}</FormSection>
    {quantity("total", text("模型总预算", "Total model budget"))}{quantity("professionals", text("专业岗位模型预算", "Specialist model budget"))}
    {template.nodes.map(node => <FormSection key={node.id} title={corePageText(node.title, locale)}
      description={node.role.coreId + " · " + node.role.id + "@" + node.role.version + " · " + text(node.required ? "必需岗位" : "可选岗位", node.required ? "Required role" : "Optional role")}>
      <Form.Item name={["limits", "roles", node.id, "enabled"]} label={text("启用岗位", "Enable role")} valuePropName="checked"><Switch disabled={node.required || node.id === template.template.coordinator} /></Form.Item>
      {resources(["limits", "roles", node.id, "resources"])}
      {number(["limits", "roles", node.id, "contextBytes"], text("输入字节上限", "Input byte limit"), 1048576)}
      {number(["limits", "roles", node.id, "outputTokens"], text("输出 tokens 上限", "Output token limit"), 131072)}
      <Form.Item name={["limits", "roles", node.id, "allowOptionalFailure"]} label={text("允许保留有来源的部分成果", "Allow sourced partial results")}
        valuePropName="checked"><Switch disabled={node.required} /></Form.Item>
    </FormSection>)}
  </>;
}
