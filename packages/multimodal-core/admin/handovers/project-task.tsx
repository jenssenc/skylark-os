/** 场站作业只选原保管位置。卸货读上段实存，站内工序读本方实收；可作业量仍由Core核定。 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Form, QueryState, Select, useCoreRequest } from "@rental-os/platform-admin/core";
import { FormSection } from "@rental-os/platform-admin/ui";
import { StationTaskPositions } from "../../src/project-handover-contracts";
import type { StationStay, StationTask } from "../../src/handovers/station-contracts";
import { WaybillsPage } from "../../src/waybills/contracts";
import { executionKey, type CoreRequest } from "./project-selection";
import { CargoFields, quantityField, SourceRevisionChoice } from "./fields";
import { compare, decimal } from "../../src/billing/decimal";
import { TransportQuantity } from "../../src/transport-resources/contracts";
import { ProjectTransferFacts } from "./project-facts";
import { unitLabels, useHandoverNavigation } from "./shared";
export async function readProjectTaskPositions(request: CoreRequest, enterpriseId: string, stay: StationStay, process: StationTask["process"], offset = 0, signal?: AbortSignal) {
  const transfer = stay.projectTransfer;
  if (!transfer || stay.operatorEnterpriseId !== enterpriseId || transfer.receiverEnterpriseId !== enterpriseId) throw new Error("原存储不是当前企业的项目接收关系");
  const page = StationTaskPositions.parse(await request(`/enterprises/${enterpriseId}/station-task-positions/${stay.id}`, {
    signal, params: { expectedStayRevision: stay.revision, process, offset, limit: 20 } }));
  if (page.stayId !== stay.id || page.stayRevision !== stay.revision || page.process !== process || page.offset !== offset || page.limit !== 20
    || page.node.id !== stay.node.id || page.node.version !== stay.node.version || !page.projectTransfer
    || page.projectTransfer.sourceEnterpriseId !== transfer.sourceEnterpriseId || page.projectTransfer.receiverEnterpriseId !== enterpriseId
    || executionKey(page.projectTransfer.source) !== executionKey(transfer.source) || executionKey(page.projectTransfer.receiver) !== executionKey(transfer.receiver))
    throw new Error("原存储作业来源已变化，请重新读取后选择");
  if (process === "rework" && page.positions.some(row => !row.rework || !stay.positionIds.includes(row.id)))
    throw new Error("返工缺少本次存储对应的原检验隔离，请重新核对");
  return { positions: page.positions, total: page.total, found: true, arrived: page.arrived };
}
type TaskPosition = Awaited<ReturnType<typeof readProjectTaskPositions>>["positions"][number];

function ProjectReworkFields({ rows, disabled }: { rows: TaskPosition[]; disabled: boolean }) {
  const form = Form.useFormInstance();
  const qualityId = Form.useWatch("qualityId", form);
  const selected = rows.find(row => row.rework?.qualityId === qualityId);
  const choices = rows.flatMap(row => row.rework ? [{ value: row.rework.qualityId,
    label: [row.title, "批次 " + row.rework.batchId.slice(0, 8), "检验 " + row.rework.qualityId.slice(0, 8),
      "隔离 " + row.rework.isolated, "可安排 " + row.rework.remaining + " " + unitLabels[row.unit]].join(" · ") }] : []);
  return <FormSection title="原检验隔离" description="返工完成后仍须复检。可安排量已扣除这次检验下的其他作业和已完成量。">
    <Form.Item name="qualityId" label="本次存储未通过的检验" rules={[{ required: true }, { validator: async (_, value) => {
      const position = rows.find(row => row.rework?.qualityId === value);
      const line = form.getFieldValue(["lines", 0]);
      if (!position?.rework || line?.positionId !== position.id || line.expectedRevision !== position.revision || form.getFieldValue("unit") !== position.unit)
        throw new Error("请定位该检验并核对当前货位版本");
      if (!TransportQuantity.safeParse(line.quantity).success || compare(decimal(line.quantity), decimal("0")) <= 0
        || compare(decimal(line.quantity), decimal(position.rework.remaining)) > 0)
        throw new Error("请填写本次可安排量以内的返工量");
    }, validateTrigger: "onSubmit" }]}>
      <Select disabled={disabled} options={choices} onChange={identity => {
        const row = rows.find(value => value.rework?.qualityId === identity);
        if (row?.rework) form.setFieldsValue({ unit: row.unit, lines: [{ positionId: row.id, expectedRevision: row.revision, quantity: row.rework.remaining }] });
      }} />
    </Form.Item>
    {qualityId && !selected && <Alert type="warning" title="当前页没有这笔可安排的检验隔离" description="请核对来源页、原隔离和已排作业。" />}
    <Form.Item name={["lines", 0, "positionId"]} label="实收位置" rules={[{ required: true }]}>
      <Select disabled options={selected ? [{ value: selected.id, label: selected.id }] : []} />
    </Form.Item>
    <Form.Item name={["lines", 0, "expectedRevision"]} label="已采用位置版本" rules={[{ required: true }]}>
      <SourceRevisionChoice currentRevision={selected?.revision} disabled={disabled} />
    </Form.Item>
    {quantityField(["lines", 0, "quantity"], "本次返工量", disabled || !selected)}
  </FormSection>;
}

export function ProjectTaskCargoFields({ enterpriseId, stay, process, disabled, onPosition }: {
  enterpriseId: string; stay: StationStay; process?: StationTask["process"]; disabled: boolean; onPosition: (index: number, revision: number) => void;
}) {
  const { request, queryKey } = useCoreRequest(), { can } = useHandoverNavigation(), [offset, setOffset] = useState(0);
  const [manual, setManual] = useState(false), allowed = can("handovers:read"), currentScope = JSON.stringify(queryKey);
  useEffect(() => { setOffset(0); setManual(false); }, [enterpriseId, stay.id, stay.revision, process, currentScope]);
  const query = useQuery({ queryKey: [...queryKey, "project-task-positions", enterpriseId, stay.id, stay.revision, process, offset],
    enabled: Boolean(process && allowed && !manual), meta: { liveRefresh: false }, queryFn: ({ signal }) => readProjectTaskPositions(request, enterpriseId, stay, process!, offset, signal) });
  const positions = !allowed || query.isFetching || query.error ? [] : query.data?.positions ?? [];
  return <><ProjectTransferFacts value={stay.projectTransfer!} />
      <FormSection title="原作业位置来源" description="仅采用原位置与版本。实存量并非可作业余量，数量、领用预留、隔离和累计工序量由保存及排程服务复核。">
        {!allowed && <Alert type="info" title="缺少当前原位置目录读取权" />}
        {allowed && process && !manual && <Button disabled={disabled || query.isFetching} onClick={() => query.refetch()}>重新读取原位置</Button>}
        {process && allowed && !manual && <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
          {query.data && !query.error && !query.isFetching && (!query.data.arrived ? <Alert type="info" title="原运单尚未实际到达" /> : !query.data.positions.length ? <Alert type="info" title="当前没有该存储关系下的原作业位置" /> : null)}
        </QueryState>}
        {process && !manual && <><Button disabled={disabled || !offset || query.isFetching} onClick={() => setOffset(offset - 20)}>上一页来源</Button>
          <Button disabled={disabled || query.isFetching || offset + 20 >= (query.data?.total ?? 0)} onClick={() => setOffset(offset + 20)}>下一页来源</Button></>}
        {process !== "rework" && <Button disabled={disabled} onClick={() => setManual(!manual)}>{manual ? "读取原位置目录" : "填写已取得的准确原引用"}</Button>}
        {manual && <Alert type="info" title="沿原记录填写位置与版本" description="目录未接或无权读取时，只能使用已获权取得的真实原引用；保存仍由原服务重新核验。受托企业不会改用委托方身份读账。" />}
      </FormSection>
      {process === "rework" ? <ProjectReworkFields rows={positions} disabled={disabled || !allowed || query.isFetching || Boolean(query.error)} />
        : <CargoFields disabled={disabled} positions={manual ? undefined : positions}
          positionLabel={process === "unload" ? "上段已到达原保管位置" : "本次已实收原位置"} onPosition={onPosition} />}
  </>;
}
/** 装车候选沿本企业原列表，只取本接收合同/货物流；准确节点、计划延续与领用预留由原服务复核。 */
export function ProjectOutboundChoice({ enterpriseId, stay, disabled, value, onChange }: { enterpriseId: string; stay: StationStay; disabled: boolean; value?: string | null; onChange?: (value: string | null) => void }) {
  const { request, queryKey } = useCoreRequest(), { can } = useHandoverNavigation(), [offset, setOffset] = useState(0), ref = stay.projectTransfer!.receiver;
  const query = useQuery({ queryKey: [...queryKey, "project-task-outbound", enterpriseId, ref, offset], enabled: can("waybills:read"), meta: { liveRefresh: false }, queryFn: async ({ signal }) =>
    WaybillsPage.parse(await request(`/enterprises/${enterpriseId}/transport-execution`, { signal, params: { kind: "waybill", orderId: ref.orderId, state: "planned", offset, limit: 20 } })) });
  const rows = query.error || query.isFetching ? [] : (query.data?.rows ?? []).flatMap(row => row.kind === "waybill" && row.value.operatorEnterpriseId === enterpriseId
    && row.value.projectExecution?.projectId === ref.projectId && row.value.projectExecution.orderId === ref.orderId && row.value.projectExecution.flowId === ref.flowId ? [row.value] : []);
  return <>{!can("waybills:read") ? <Alert type="info" title="缺少原运单读取权限" /> : <>
    <Select aria-label="本接收合同下一段已分派运单" value={value ?? undefined} disabled={disabled || query.isFetching || Boolean(query.error)}
      options={rows.map(row => ({ value: row.id, label: `${row.number} · 版本 ${row.revision} · ${row.cargo.map(line => `${line.quantity} ${unitLabels[line.unit]}`).join("；")}` }))} onChange={next => onChange?.(next ?? null)} />
    <Button disabled={disabled || !offset || query.isFetching} onClick={() => setOffset(offset - 20)}>上一页运单</Button>
    <Button disabled={disabled || query.isFetching || offset + 20 >= (query.data?.total ?? 0)} onClick={() => setOffset(offset + 20)}>下一页运单</Button>
    <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>{null}</QueryState>
    {value && <p>原装车运单：{value}</p>}
  </>}</>;
}
