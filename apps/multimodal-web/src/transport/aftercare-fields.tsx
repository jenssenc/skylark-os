/** 售后表单只编辑原动作字段。原货物和计划段的序号属于当前版本，换计划时不沿用旧序号。 */
import { useId, useState } from "react";
import type { ClientActionFieldContext } from "@rental-os/platform-client-web/customer";
import { Input } from "@/registry/components/input/input";
import { authorityChoices, cargoUnit } from "./delivery-review";
import { cargoOptions, indices, returnLines, serializeRows, sparseRows } from "./aftercare-input";
import { changeDeliveryActualInput, deliveryActualInputRows, validDeliveryActualCell } from "./delivery-actual-input";

type Props = { context: ClientActionFieldContext; update(values: Record<string, string>): void };
const unavailable = <p role="alert">原业务资料无法对应，请关闭表单后重新读取。</p>;
const toggle = (items: number[], index: number) => [...(items.includes(index) ? items.filter(i => i !== index) : [...items, index])]
  .sort((a, b) => a - b).map(i => i + 1).join(",");

export function AftercareFields({ context, update }: Props) {
  const { action, field, values, page, request, disabled, setValue } = context;
  const [problem, setProblem] = useState("");
  const prefix = useId();
  const valid = (value: string) => {
    if (validDeliveryActualCell(value)) { setProblem(""); return true; }
    setValue(values[field.name] ?? "");
    setProblem("请在一行内填写，内容中不能带竖线或换行。");
    return false;
  };
  const value = values[field.name] ?? "";
  if (field.name === "returnLines") {
    const lines = returnLines(action.id, page, request);
    if (!lines) return unavailable;
    const rows = deliveryActualInputRows(value, lines.length, 4);
    if (!rows) return unavailable;
    return <div>
      <strong>按实际收回情况逐行填写</strong>
      <p>原方案量只用于核对。实收有差异时请先联系责任企业。未测的辅助项请选择未测。</p>
      <ol className="mm-receipt-rows">{lines.map((line, i) => <li key={line.positionId}>
        <strong>{i + 1}. {line.title} · 方案量 {line.quantity} {cargoUnit(line.unit)}</strong>
        <div className="mm-receipt-amounts">
          {[["实际收回量", cargoUnit(line.unit)], ["实测净重", cargoUnit(values.weightUnit ?? "")], ["实测体积", "立方米"], ["本行货况依据", ""]].map(([label, unit], column) => {
            const id = prefix + "-" + i + "-" + column, cell = rows[i][column];
            const auxiliary = column === 1 && !["kg", "tonne"].includes(line.unit) || column === 2 && line.unit !== "m3";
            const unmeasured = auxiliary && cell === "-";
            const edit = (text: string) => { if (valid(text)) setValue(changeDeliveryActualInput(rows, i, column, text, 4)); };
            return <div key={id}>
              <label htmlFor={id}>{label}{unit && "（" + unit + "）"}</label>
              <input id={id} value={unmeasured ? "" : cell} placeholder={unmeasured ? "未测" : undefined} disabled={disabled || unmeasured}
                inputMode={column === 3 ? "text" : "decimal"} maxLength={column === 3 ? 2000 : 19} required onChange={event => edit(event.currentTarget.value)} />
              {auxiliary && <button type="button" aria-pressed={unmeasured} disabled={disabled || !unmeasured && Boolean(cell)}
                onClick={() => edit(unmeasured ? "" : "-")}>{unmeasured ? "改为填写" : "未测"}</button>}
            </div>;
          })}
        </div>
      </li>)}</ol>
      {problem && <p role="status">{problem}</p>}
    </div>;
  }
  if (action.id === "save-transport-change") {
    const lines = authorityChoices(page, request, false), selected = indices(values.lineNumbers, lines.length);
    const changes = sparseRows(values.cargoChanges ?? "", lines.length, 2);
    if (!lines.length || !selected || !changes) return unavailable;
    if (field.name === "lineNumbers") return <fieldset className="mm-ws-line-card mm-receipt-choices" disabled={disabled}>
      <legend>选择本次涉及的合同货物</legend>
      {lines.map((line, i) => <label key={line.id}>
        <input type="checkbox" checked={selected.includes(i)} disabled={changes[i].some(Boolean)} onChange={() => setValue(toggle(selected, i))} />
        <span>{line.title}<span>{line.detail}</span>{changes[i].some(Boolean) && <span>清空本行变更内容后可取消选择</span>}</span>
      </label>)}
    </fieldset>;
    if (values.kind !== "变更货物" || !selected.length) return null;
    return <div className="mm-form-stack">
      {selected.map(i => {
        const row = changes[i];
        const change = (col: number, text: string) => {
          if (valid(text)) setValue(serializeRows(changes.map((cells, index) => i === index ? cells.map((cell, k) => k === col ? text : cell) : cells)));
        };
        return <section key={lines[i].id} className="mm-ws-line-card">
          <strong>{lines[i].title}</strong>
          <div>{lines[i].detail}</div>
          <Input label="拟改合同量（沿原单位）" disabled={disabled} inputMode="decimal" required={Boolean(row[1])} maxLength={19}
            value={row[0]} onChange={event => change(0, event.currentTarget.value)} />
          <Input label="具体变更内容" disabled={disabled} required={Boolean(row[0])} maxLength={2000}
            value={row[1]} onChange={event => change(1, event.currentTarget.value)} />
        </section>;
      })}
      {problem && <p role="status">{problem}</p>}
    </div>;
  }
  const options = cargoOptions(action.id, page, request);
  if (!options) return unavailable;
  if (field.name === "cargoLines") {
    const entries = sparseRows(value, options.cargo.length, 1);
    if (!entries) return unavailable;
    return <div className="mm-form-stack">
      <strong>{options.kind === "claim" ? "索赔货物" : "保险覆盖货物"} · 不涉及的留空</strong>
      {options.cargo.map((line, index) => <section key={line.lineId} className="mm-ws-line-card">
        <strong>{index + 1}. {line.title}</strong><div>{line.info}</div>
        {line.eligible && <Input label={(options.kind === "claim" ? "索赔量" : "覆盖量") + "（" + cargoUnit(line.unit) + "）"}
          disabled={disabled} inputMode="decimal" maxLength={19} value={entries[index][0]} onChange={event => {
            const text = event.currentTarget.value;
            if (valid(text)) setValue(serializeRows(entries.map((entry, i) => index === i ? [text] : entry)));
          }} />}
      </section>)}
      {problem && <p role="status">{problem}</p>}
    </div>;
  }
  if (options.kind === "claim") return <fieldset className="mm-ws-line-card mm-receipt-choices" disabled={disabled}>
    <legend>关联原保单（选填）</legend>
    {options.policies.length > 0 && <p>保单仅用于定位原登记版本，保险责任待核实。</p>}
    {options.policies.length ? options.policies.map((policy, i) => <label key={policy.id}>
      <input type="radio" name={prefix} checked={value === String(i + 1)} onChange={() => setValue(String(i + 1))} />
      <span>{policy.policyNumber}<span>原登记修订 {policy.revision}</span></span>
    </label>) : <p>当前没有可关联的已核验保单。</p>}
    {options.policies.length > 0 && <label><input type="radio" name={prefix} checked={!value} onChange={() => setValue("")} />本次不关联保单</label>}
  </fieldset>;
  if (field.name === "shareCoverage") return options.project ? <div className="mm-receipt-choices">
    <label><input type="checkbox" required checked={value === "同意"} disabled={disabled}
      onChange={e => setValue(e.currentTarget.checked ? "同意" : "")} />同意向本项目各合同方共享最小保险覆盖摘要。</label>
  </div> : null;
  if (field.name === "planNumber") return <fieldset className="mm-ws-line-card mm-receipt-choices" disabled={disabled}>
    <legend>{options.project ? "项目统一保单" : "本合同保单"} · 选择已确认计划</legend>
    {!options.plans.length && <p role="status">当前没有可选的已确认计划。</p>}
    {options.plans.map((plan, i) => <label key={plan.id}>
      <input type="radio" name={prefix} required checked={value === String(i + 1)}
        onChange={() => update({ planNumber: String(i + 1), segmentNumbers: "", shareCoverage: "" })} />
      <span>计划 {i + 1} · 版本 {plan.version} · 修订 {plan.revision}<span>{plan.segments.map(row => row.title).join(" → ")}</span></span>
    </label>)}
  </fieldset>;
  const plan = options.plans[Number(values.planNumber) - 1];
  if (!plan) return null;
  const selected = indices(value, plan.segments.length);
  if (!selected) return unavailable;
  return <fieldset className="mm-ws-line-card mm-receipt-choices" disabled={disabled}>
    <legend>选择保单覆盖的运输段</legend>
    {plan.segments.map((segment, i) => <label key={segment.id}>
      <input type="checkbox" checked={selected.includes(i)} onChange={() => setValue(toggle(selected, i))} />
      <span>{segment.title}<span>{segment.departureFrom} → {segment.arrivalUntil}</span></span>
    </label>)}
  </fieldset>;
}
