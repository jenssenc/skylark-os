/** 关联业务沿原事项游标逐页读取。只导航当前获权原号与修订，不保存事项或重置其他来源。 */
import { useLayoutEffect, useMemo, useState } from "react";
import type { z } from "zod";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { Button, useCorePageHost, useCoreSession } from "@rental-os/platform-admin/core";
import { CrmMatterPageSchema, type CrmCustomer, type CrmMatterQuery } from "@rental-os/crm-core/contracts";
import { Reading, useLabels, visible } from "./record-reading";

type Cursor = NonNullable<CrmMatterQuery["after"]>;
const sameCursor = (left: Cursor, right: Cursor) => left.id === right.id && left.nextAt === right.nextAt;
type Page = z.infer<typeof CrmMatterPageSchema>;

export function MatterChoices({ customer, scope }: { customer: CrmCustomer; scope: string }) {
  const host = useCorePageHost(), cores = useCoreSession();
  const allowed = ["customer-matter", "customer-fulfilment"].some(id => {
    const page = host.pages.get(corePageKey("crm", id));
    return page && host.canAccess("crm", page.definition.permissions) && cores.canAccess("crm", page.definition.permissions);
  });
  const key = JSON.stringify([host.lifetimeKey, scope, customer.tenantId, customer.id, customer.revision,
    cores.data?.subjectId, cores.data?.cores.find(entry => entry.core.id === "crm")]);
  return allowed ? <Choices key={key} customer={customer} scope={key} /> : null;
}
function Choices({ customer, scope }: { customer: CrmCustomer; scope: string }) {
  const { text } = useLabels(), cores = useCoreSession(), [cursors, setCursors] = useState<Cursor[]>([]), after = cursors.at(-1);
  return <Reading title={text("按原事项核对", "Review by original request")} scope={scope}
    path={"/customers/" + customer.id + "/matters/query"} body={{ state: "open", limit: 10, ...(after ? { after } : {}) }} schema={CrmMatterPageSchema}
    matches={data => data.parentRevision === customer.revision && !data.archived && data.rows.length <= 10
      && new Set(data.rows.map(row => row.id)).size === data.rows.length
      && data.rows.every(row => row.scope.objectType === "customer" && row.scope.objectId === customer.id && row.state === "open")
      && (!data.next || !cursors.some(cursor => sameCursor(cursor, data.next!)))}
    filters={!!cursors.length && <Button onClick={() => { if (visible() && cores.isCurrent("crm")) setCursors([]); }}>{text("回到首批事项", "First request page")}</Button>}
    unavailable={<p role="status">{text("原事项、修订或分页依据暂不可核实，可回首批重读。其他获权资料仍独立保留。",
      "The request, revision or cursor cannot be verified. Read the first page again. Other authorized sources remain independent.")}</p>}>
    {data => <ChoiceWindow data={data} customer={customer} scope={scope} pageNumber={cursors.length + 1}
      previous={cursors.length ? () => setCursors(value => value.slice(0, -1)) : undefined}
      next={data.next ? () => setCursors(value => [...value, data.next!]) : undefined} />}
  </Reading>;
}
function ChoiceWindow({ data, customer, scope, pageNumber, previous, next }: {
  data: Page; customer: CrmCustomer; scope: string; pageNumber: number; previous?: () => void; next?: () => void;
}) {
  const host = useCorePageHost(), cores = useCoreSession(), { text, time } = useLabels();
  const observation = useMemo(() => ({ active: false }), [data, scope, host, pageNumber]);
  useLayoutEffect(() => { observation.active = true; return () => { observation.active = false; }; }, [observation]);
  const current = () => observation.active && visible() && cores.isCurrent("crm");
  const link = (pageId: string, matter: Page["rows"][number], title: string) => {
    const key = corePageKey("crm", pageId), page = host.pages.get(key);
    const allowed = () => page && host.pages.get(key) === page && host.canAccess("crm", page.definition.permissions)
      && cores.canAccess("crm", page.definition.permissions);
    if (!allowed()) return null;
    return <Button onClick={() => {
      if (!current() || !allowed()) return;
      const target = resolveCorePageLocation(host.pages, { coreId: "crm", pageId,
        params: { customerId: customer.id, matterId: matter.id, revision: String(matter.revision) } });
      observation.active = false;
      host.navigate(target);
    }}>{title}</Button>;
  };
  return <>
    <p>{text("事项批次", "Request page")} {pageNumber}</p>
    {!data.rows.length && <p>{data.next ? text("本页没有可核对的开放事项，仍有后页，请沿原游标继续。",
      "This page contains no reviewable open request. Continue with the original next cursor.")
      : text("本页未读到开放事项，不能据此判断其他来源或历史事项。", "No open request was read on this page. Other sources and historical requests remain independent.")}</p>}
    {data.rows.map(row => <article className="crm-followup-item" key={row.id + ":" + row.revision}>
      <strong>{row.request}</strong><p>{text("事项修订", "Request revision")} · v{row.revision}</p>
      {row.commitment && !row.commitment.settlement && <p>{text("约定答复期限", "Reply commitment")} · {time(row.commitment.dueAt, row.commitment.timeZone)} · {row.commitment.timeZone}</p>}
      <div className="crm-uxd-row-actions">
        {link("customer-matter", row, text("打开原事项", "Open original request"))}
        {link("customer-fulfilment", row, text("核对项目与时间", "Review project and timing"))}
      </div>
    </article>)}
    <div className="crm-uxd-row-actions">
      {previous && <Button onClick={() => { if (current()) { observation.active = false; previous(); } }}>{text("上一批事项", "Previous request page")}</Button>}
      {next && <Button onClick={() => { if (current()) { observation.active = false; next(); } }}>{text("下一批事项", "Next request page")}</Button>}
    </div>
  </>;
}
