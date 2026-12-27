/** 按当前客户页的原值展示并编辑，仅将变化字段翻译成 client-profile 的保留和清除语义。 */
import { z } from "zod";
import { Alert } from "@/registry/components/alert/alert";
import { Button } from "@/registry/components/button/button";
import { Input } from "@/registry/components/input/input";
import type { ClientAction, ClientPageData } from "@rental-os/platform-client-contracts";
import type { ShipperStructuredFieldsProps } from "../portal/shipper-forms";
import { profileSource } from "./pages";

const order = ["label", "contactName", "contactPhone", "postalCode", "province", "city", "district", "street", "notes"];
const labels: Record<string, string> = { label: "地址简称", contactPhone: "联系电话", street: "街道、门牌或场站", notes: "装卸点与进场说明" };
const hints: Record<string, string> = { label: "仓库或常用地点名称", street: "填写可投递的详细地址", notes: "可填写装卸区域、限高或预约要求" };
const profileActions = new Set(["save-address", "save-contact", "save-account"]);
const phone = /^\+?[0-9](?:[ ()-]*[0-9]){4,}$/u;
const email = z.string().email();
export function profileChanges(action: ClientAction, page: ClientPageData, draft: Readonly<Record<string, string>>) {
  if (!profileActions.has(action.id)) return;
  const source = profileSource(page);
  const fields = (action.fields ?? []).filter(f => !source?.editable || source.editable.includes(f.name));
  if (action.id === "save-address") fields.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  const values: Record<string, string> = {}, errors: Record<string, string> = {};
  const cleared: string[] = [];
  if (source) for (const { name, label } of fields) {
    const original = source.original[name] ?? "", value = (draft[name] ?? original).trim();
    const clearable = source.clearable.includes(name);
    const marker = action.id === "save-contact" ? "清除" : "清空";
    if (!value && source.required.includes(name)) errors[name] = "请填写" + (labels[name] ?? label["zh-CN"]);
    if (value === original) continue;
    if (!value && clearable) {
      values[name] = marker;
      cleared.push(labels[name] ?? label["zh-CN"]);
      continue;
    }
    if (!value) errors[name] = "此项不能清除，请填写新值或恢复原值。";
    else if (value === marker && (clearable || name === "postalCode")) errors[name] = "这是保留字，清除资料请使用清除按钮。";
    else if (/[\u0000-\u001f\u007f]/u.test(value)) errors[name] = "请勿填写换行或控制字符。";
    else if (name === "businessPhone" && !phone.test(value) || name === "contactPhone" && (!/^\+?[\d ()-]+$/u.test(value) || value.replace(/\D/gu, "").length < 5)) errors[name] = "请填写可联络的电话，至少包含 5 位数字。";
    else if (["businessEmail", "email"].includes(name) && !email.safeParse(value).success) errors[name] = "请核对邮箱格式。";
    else if (["street", "mailingAddress"].includes(name) && value.length < 2) errors[name] = "请填写至少两个字符的详细地址。";
    else if (name === "postalCode" && source.postalCodeRule === "cn_six_digits" && !/^\d{6}$/u.test(value)) errors[name] = "邮编须为 6 位数字。";
    values[name] = value;
  }
  return { source, fields, values, cleared, errors, valid: !!source && !!Object.keys(values).length && !Object.keys(errors).length };
}

export function ProfileFields({ context, action, disabled, onUpdate, draft, locale }: Pick<ShipperStructuredFieldsProps, "context" | "action" | "disabled" | "onUpdate" | "draft" | "locale">) {
  const changes = profileChanges(action, context.page, draft);
  if (!changes?.source) return <Alert tone="warning" title="无法核对原资料">请返回原页面重新读取后办理。</Alert>;
  const { fields, errors, source, cleared, values } = changes;
  const address = action.id === "save-address";
  return <div className="mm-form-stack">
    <div className="mm-grid-2">
      {fields.map(({ name, label, maxLength }) => {
        const original = source.original[name] ?? "", value = draft[name] ?? original;
        const required = source.required.includes(name);
        const phoneField = ["contactPhone", "businessPhone", "phone"].includes(name);
        const title = labels[name] ?? label[locale];
        return <div key={name} style={{ minWidth: 0, gridColumn: ["notes", "street", "mailingAddress"].includes(name) ? "1 / -1" : undefined }}>
          <Input label={title + (required ? "（必填）" : "")} type={phoneField ? "tel" : "text"} autoComplete="off"
            inputMode={name === "postalCode" && source.postalCodeRule === "cn_six_digits" ? "numeric" : undefined}
            required={required} maxLength={maxLength} value={value} placeholder={hints[name]} disabled={disabled}
            description={name === "postalCode" && source.postalCodeRule === "cn_six_digits" ? "中国大陆邮编为 6 位数字" : undefined}
            error={draft[name] !== undefined || value ? errors[name] : undefined} onChange={event => onUpdate({ [name]: event.target.value })} />
          {original && (value !== original || source.clearable.includes(name)) && <Button type="button" size="sm" variant="secondary" disabled={disabled}
            aria-label={(value === original ? "清除" : "恢复") + title} onClick={() => onUpdate({ [name]: value === original ? "" : original })}>
            {value === original ? "清除" : "恢复原值"}
          </Button>}
        </div>;
      })}
    </div>
    {!!cleared.length && <label key={cleared.join(",")}><input type="checkbox" required disabled={disabled} /> 确认清除{cleared.join("、")}</label>}
    {!Object.keys(values).length && <p className="mm-ws-section-note">{address && !source.original.countryCode ? "请填写所有必填项后保存。" : "请修改需要更新的资料，未修改的项将保留原值。"}</p>}
  </div>;
}

export function AddressReview({ page, deleting, disabled }: { page: ClientPageData; deleting: boolean; disabled: boolean }) {
  const usage = page.items.find(item => item.id === "purpose");
  const current = z.object({ isDefault: z.boolean() }).parse(JSON.parse(page.actionBasis ?? "null"));
  const instruction = deleting ? "停用后不可再选用" + (current.isDefault ? "，并将清除本用途默认地址" : "")
    : current.isDefault ? "清除本用途的默认设置" : "将该地址设为本用途默认地址，替换原默认设置";
  return <section className="mm-ws-line-card">
    <strong>{page.title} · {usage?.title}</strong>
    <p style={{ overflowWrap: "anywhere" }}>{page.description}</p>
    <p>{page.items.find(item => item.id === "street")?.detail}</p>
    <p>{instruction}。不影响历史单据。</p>
    <label><input type="checkbox" required disabled={disabled} /> 已核对所属地址簿、用途和地址，确认办理</label>
  </section>;
}
