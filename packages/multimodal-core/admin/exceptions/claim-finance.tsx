/** 从已确认理赔核对一笔费用。预检与准备共用原财务服务，核销和收付回原费用办理。 */
import { useLayoutEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, DataTableText, ListSection, QueryState, useCoreRequest, useCoreSession } from "@rental-os/platform-admin/core";
import { ActionButton, ConfirmAction, RecordFacts } from "@rental-os/platform-admin/ui";
import { ReceiptLookup } from "@rental-os/multimodal-core/contracts";
import { ClaimFinanceStatusSchema, IncidentClaimsPage, type IncidentClaim, type TransportClaim } from "../../src/exceptions/claim-contracts";
import type { Incident } from "../../src/exceptions/contracts";
import type { InsuranceCase } from "../../src/exceptions/insurance-case-contracts";
import { ChargeImportPreview } from "../../src/settlements/charge-import/contracts";
import { SettlementReceiptSchema } from "../../src/settlements/receipt-contracts";
import { useFinanceObserver } from "../directory-shared";
import { columnRole, MultimodalList, RowAction, RowActions, shortAt } from "../list-ui";
import { directionLabels, settlementPath, stateLabels } from "../settlements/shared";
import { transportOperationFailure, useMultimodalOriginalOperation } from "../transport-resources/operation";
import { useExceptionsNavigation } from "./shared";

const progressLabels = { submitted: "已提交", offered: "待对方确认", confirmed: "双方已确认", rejected: "已拒绝", withdrawn: "已撤回" };

function policyRelation(row: IncidentClaim, policy?: InsuranceCase["policy"]) {
  if (!row.policy) return "未关联保单";
  if (!policy) return "所引保单修订 " + row.policy.revision;
  if (row.policy.id !== policy.id) return "引用其他保单";
  return row.policy.revision === policy.revision ? "与本案同版保单" : "同保单，引用修订 " + row.policy.revision;
}

/** 案件和合同索赔分别登记。只展示原账核销依据，不将保险人定损或双方确认作为收付结果。 */
export function IncidentClaims({ incident, policy, blocked }: { incident: Incident; policy?: InsuranceCase["policy"]; blocked: boolean }) {
  const { id, revision, orderId, enterpriseId } = incident;
  const { request, queryKey } = useCoreRequest(), session = useCoreSession(), { can, navigate } = useExceptionsNavigation();
  const observer = useFinanceObserver();
  const readable = !observer && session.isCurrent("multimodal") && session.data?.tenantId === incident.tenantId && can("exceptions:read");
  const [{ offset, limit }, setPage] = useState({ offset: 0, limit: 20 });
  const key = [...queryKey, "incident-claims", enterpriseId, orderId, id, revision, offset, limit];
  const query = useQuery({ queryKey: key, enabled: readable, refetchOnMount: "always", gcTime: 0, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const result = IncidentClaimsPage.parse(await request(`/enterprises/${enterpriseId}/transport-incidents/${id}/claims`, {
        signal, params: { orderId, expectedRevision: revision, offset, limit }
      }));
      if (result.enterpriseId !== enterpriseId || result.orderId !== orderId || result.incidentId !== id || result.incidentRevision !== revision
        || result.rows.some(row => row.finance && (row.finance.claimId !== row.id || row.finance.claimRevision !== row.revision)))
        throw new Error("理赔记录与当前合同、异常或申请版本不符，请刷新原记录");
      return result;
    } });
  if (!readable) return null;
  if (query.fetchStatus === "paused") return <Alert type="warning" title="赔付与追偿读取已暂停，请恢复连接后刷新" />;
  const page = query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData && !query.isFetching ? query.data : undefined;
  return <MultimodalList<IncidentClaim> title="本次异常的客户赔付与供应商追偿" rowKey="id" queryKey={key}
    query={{ ...query, data: page }} emptyText="本次异常暂无合同赔付或追偿申请"
    pagination={{ offset, limit, onChange: (offset, limit) => setPage({ offset, limit }) }} columns={[
      { title: "事项及对方", key: "counterparty", ...columnRole.primary(165), render: (_, row) =>
        <DataTableText primary={row.direction === "customer_compensation" ? "客户赔付" : "供应商追偿"} secondary={row.counterparty} /> },
      { title: "责任及保单", key: "status", ...columnRole.text(146), render: (_, row) =>
        <DataTableText primary={progressLabels[row.state]} secondary={policyRelation(row, policy)} /> },
      { title: "申请金额", key: "request", ...columnRole.money(), render: (_, row) => row.requestedAmount + " 元" },
      { title: "方案及期限", key: "offer", ...columnRole.text(155), render: (_, row) => row.offerAmount === null ? "未提出方案" :
        <DataTableText primary={row.offerAmount + " 元"} secondary={shortAt(row.dueAt)} /> },
      { title: "原账收付进度", key: "payment", ...columnRole.text(240), render: (_, row) => row.finance?.evidence ?? "未形成确认债务" },
      { title: "操作", ...columnRole.actions(154), render: (_, row) => <RowActions>
        <RowAction disabled={blocked} onClick={() => navigate("exceptions-detail", { enterpriseId, kind: "claim", recordId: row.id })}>查看申请</RowAction>
        {can("settlements:read") && row.finance?.charges.map(charge => <RowAction key={charge.id} disabled={blocked}
          onClick={() => navigate("settlement-detail", { enterpriseId, kind: "charges", recordId: charge.id })}>查核销</RowAction>)}
      </RowActions> }
    ]} />;
}

function readChargeReceipt(input: unknown, claim: TransportClaim) {
  const { operationId, enterprise, settlement } = SettlementReceiptSchema.parse(input);
  if (enterprise.id !== claim.enterpriseId || enterprise.tenantId !== claim.tenantId || settlement.kind !== "charge" || settlement.adjustment)
    throw new Error("请核对本企业原理赔费用收据");
  const charge = settlement.value;
  if (charge.tenantId !== claim.tenantId || charge.enterpriseId !== claim.enterpriseId || charge.source.kind !== "claim"
    || charge.source.id !== claim.id || charge.source.lineId !== "claim" || charge.claim?.claimId !== claim.id
    || charge.claim.claimRevision !== claim.revision || charge.claim.direction !== claim.direction || charge.claim.settlementDirection !== charge.direction
    || charge.business.kind !== "transport"
    || charge.business.id !== claim.orderId || charge.amounts.gross !== claim.offer?.amount || charge.counterpartyId !== claim.counterparty.directoryPartyId)
    throw new Error("返回的费用与本次理赔不符，请核对原操作");
  return { operationId, enterprise, settlement };
}

export function ClaimFinancePanel({ claim, blocked, onActivity }: {
  claim: TransportClaim; blocked: boolean; onActivity: (activity: { busy: boolean; dirty: boolean }) => void;
}) {
  const { request, queryKey } = useCoreRequest(), session = useCoreSession(), { can, navigate } = useExceptionsNavigation();
  const { enterpriseId, id, revision } = claim, observer = useFinanceObserver();
  const readable = session.isCurrent("multimodal") && session.data?.tenantId === claim.tenantId && can("exceptions:read");
  const finance = readable && can("settlements:read"), preparable = finance && !observer && can("settlements:prepare");
  const operation = useMultimodalOriginalOperation({
    module: "claim-charge", receipt: input => readChargeReceipt(input, claim),
    lookup: input => {
      const result = ReceiptLookup.parse(input);
      return result.status === "recorded" ? { status: "recorded", receipt: readChargeReceipt(result.receipt, claim) } : result;
    },
    identity: ({ settlement: { value } }) => ({ id: value.source.id, tenantId: value.tenantId, enterpriseId: value.enterpriseId })
  }, id, enterpriseId);
  useLayoutEffect(() => {
    onActivity({ busy: operation.busy, dirty: operation.unknown });
    return () => onActivity({ busy: false, dirty: false });
  }, [onActivity, operation.busy, operation.unknown]);
  const receipt = finance ? operation.receipt : undefined;
  const query = useQuery({ queryKey: [...queryKey, "exception-claim-finance", enterpriseId, id, revision, receipt?.operationId],
    enabled: readable, refetchOnMount: "always", gcTime: 0, queryFn: async ({ signal }) => {
      const data = ClaimFinanceStatusSchema.parse(await request(`/enterprises/${enterpriseId}/transport-claims/${id}/finance`, { signal }));
      if (data.claimId !== id || data.claimRevision !== revision) throw new Error("索赔版本已变化，请重读原详情");
      if (receipt && !data.charges.some(row => row.id === receipt.settlement.value.id && row.revision >= receipt.settlement.value.revision))
        throw new Error("尚未读到本次准备的原费用，请刷新费用状态");
      return data;
    } });
  const data = readable && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const direction = claim.direction === "customer_compensation" ? "payable" : "receivable";
  const evidence = claim.decision?.evidence, source = { kind: "claim", id, lineId: "claim" } as const;
  const path = settlementPath(enterpriseId, "charge-import");
  const ready = preparable && data?.status === "available" && !data.charges.length && !receipt && operation.ready
    && !operation.unknown && claim.state === "confirmed" && claim.decision?.decision === "accept" && Boolean(evidence);
  // 刷新费用状态后须重新预检，旧页面的试算结果不能用来准备新的费用。
  const preview = useQuery({ queryKey: [...queryKey, "claim-fee-preview", enterpriseId, id, revision, query.dataUpdatedAt, ready],
    enabled: false, retry: false, gcTime: 0, meta: { liveRefresh: false }, queryFn: async ({ signal }) => {
      if (!ready || blocked || operation.busy) throw new Error("请先核对当前理赔与费用状态");
      const result = ChargeImportPreview.parse(await request(path + "/preview", { signal, method: "post", retryAuthentication: false,
        data: { rows: [{ source, evidence }] } }));
      const [row] = result.rows;
      if (result.enterpriseId !== enterpriseId || result.rows.length !== 1 || row.row !== 1) throw new Error("费用预检与本企业原申请不符");
      const value = row.value;
      if (!value || row.state === "invalid" || row.state === "conflict") throw new Error(row.messages.join("。") || "理赔费用依据尚未核定");
      if (value.source.kind !== source.kind || value.source.id !== id || value.source.lineId !== source.lineId
        || value.business.kind !== "transport" || value.business.id !== claim.orderId || value.direction !== direction
        || value.counterpartyId !== claim.counterparty.directoryPartyId || value.amounts.gross !== claim.offer?.amount
        || (row.state === "existing") !== Boolean(value.existing)) throw new Error("预检结果与原合同、对方或双方确认金额不符");
      return value;
    } });
  const reviewed = ready && preview.isSuccess && !preview.isPlaceholderData && preview.fetchStatus === "idle" ? preview.data : undefined;
  const busy = blocked || operation.busy || preview.isFetching;
  const detail = (recordId: string) => <Button disabled={busy || operation.unknown}
    onClick={() => navigate("settlement-detail", { enterpriseId, kind: "charges", recordId })}>查看费用与核销</Button>;
  if (!readable) return null;
  return <ListSection title="理赔费用">
    {operation.unknown && <Alert type="warning" title="费用准备结果待核" description={`原操作号 ${operation.operationId}`} />}
    {finance && operation.unknown && <ActionButton label="核对原费用收据" intent="review" disabled={busy || !operation.ready} onAction={operation.reconcile} />}
    {finance && Boolean(operation.failure) && <Alert type="error" title="费用准备尚未核实" description={transportOperationFailure(operation.failure)} />}
    <QueryState loading={query.isFetching || query.isPlaceholderData} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {query.fetchStatus === "paused" && <Alert type="warning" title="费用状态读取已暂停，请恢复连接后刷新" />}
      {data && <>
        <Alert type="info" title={data.status === "not_ready" ? "金额尚未双方确认" : data.status === "not_connected" ? "费用服务尚未接通"
          : data.charges.length ? directionLabels[direction] + "费用" : "尚未准备费用"} description={data.evidence} />
        {data.charges.map(row => <RecordFacts key={row.id} items={[
          { key: "state", label: "费用状态", value: stateLabels[row.state] ?? "待核实" },
          { key: "amount", label: "当前金额", value: `${row.amount} 元` },
          { key: "charge", label: "原费用", value: `${row.id} · 修订 ${row.revision}` },
          ...(finance ? [{ key: "link", label: "账务明细", value: detail(row.id) }] : [])
        ]} />)}
        {ready && <ActionButton label={`核对${directionLabels[direction]}费用`} intent="review" disabled={busy}
          onAction={() => preview.refetch({ throwOnError: true })} />}
        {ready && preview.error && <Alert type="warning" title="请核对理赔科目与价税" description={preview.error.message} />}
        {reviewed && <RecordFacts items={[
          { key: "item", label: "赔付科目", value: reviewed.chargeName }, { key: "party", label: "往来方", value: claim.counterparty.legalName },
          { key: "net", label: "未税金额", value: reviewed.amounts.net + " 元" }, { key: "tax", label: "税额", value: reviewed.amounts.tax + " 元" },
          { key: "gross", label: directionLabels[direction] + "总额", value: reviewed.amounts.gross + " 元" }
        ]} />}
        {reviewed && (reviewed.existing ? detail(reviewed.existing.id) : <ConfirmAction key={reviewed.sourceFingerprint} tone="neutral"
          label="准备费用草稿" prompt={`按本次核对结果准备${directionLabels[direction]} ${reviewed.amounts.gross} 元的费用草稿？`}
          doneLabel="已取得费用记录" disabled={busy} onConfirm={async () => {
            try {
              await operation.execute(path, { source: reviewed.source, evidence, sourceFingerprint: reviewed.sourceFingerprint });
            } catch (error) {
              // 发生冲突时重读原账，使经办人重新核价。结果未知时仍须按原操作号查收据。
              void query.refetch();
              throw error;
            }
          }} />)}
      </>}
    </QueryState>
    <ActionButton label="刷新费用状态" intent="refresh" disabled={busy || query.isFetching} onAction={() => query.refetch({ throwOnError: true })} />
  </ListSection>;
}
