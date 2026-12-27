/** 逐笔展示原客户页选中的费用，按原顺序填写字符串。余额、争议上限与税额只由各自业务端口核定。 */
import { amountSource, enteredRows } from "./review";
import type { ClientActionFieldContext } from "@rental-os/platform-client-web/customer";
import { Input } from "@/registry/components/input/input";

const labels = { net: "本次未税额", tax: "本次税额", gross: "本次含税额" };
const amountPattern = String.raw`(0|[1-9][0-9]{0,23})(\.[0-9]{1,2})?`;

export function AmountFields({ context, update }: { context: ClientActionFieldContext; update(patch: Record<string, string>): void }) {
  const { action, page, request, values, disabled, setValue, field } = context;
  const source = amountSource(action.id, page, request);
  if (!source) return null;
  const { items, selection, reviewing, merged, lines } = source;
  const entries = enteredRows(values[field.name] ?? "", lines.length, reviewing);
  if (!entries) return null;
  const edit = (i: number, column: number, value: string) => {
    if (disabled || /[\r\n]/u.test(value) || (!reviewing || column !== 1) && /[|｜]/u.test(value)) return;
    const next = entries.map((row, index) => index === i ? row.map((cell, j) => j === column ? value : cell) : row);
    setValue(next.flatMap((row, index) => row.some(Boolean) ? [[index + 1, ...row].join("|")] : []).join("\n"));
  };
  return <div className="mm-form-stack">
    {items.map((item, i) => {
      const required = reviewing || (merged ? selection?.lines[i].requireAmounts !== false || entries[i].some(Boolean) : selection?.requireAmounts !== false);
      return <section key={item.id} className="mm-ws-line-card">
        <strong>{item.title}</strong>
        <span>{item.detail}</span>
        {reviewing ? <>
          <Input label="认可金额（元，保留两位小数）" inputMode="decimal" pattern={String.raw`(0|[1-9][0-9]{0,23})\.[0-9]{2}`}
            maxLength={27} required disabled={disabled} value={entries[i][0]} onChange={e => edit(i, 0, e.target.value)} />
          <Input label="本行说明" required disabled={disabled} maxLength={2000} value={entries[i][1]} onChange={e => edit(i, 1, e.target.value)} />
        </> : <>
          <span>{required ? "请明确填写本行三项金额。" : "本行留空沿用原价税余额。"}</span>
          {Object.entries(labels).map(([name, label], column) => <Input key={name} label={label + "（元）"} inputMode="decimal"
            pattern={amountPattern} maxLength={27} disabled={disabled} required={required} value={merged ? entries[i][column] : values[name] ?? ""}
            onChange={e => merged ? edit(i, column, e.target.value) : update({ [name]: e.target.value })} />)}
        </>}
      </section>;
    })}
  </div>;
}
