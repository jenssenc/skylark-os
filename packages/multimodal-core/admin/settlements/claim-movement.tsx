/** 理赔费用与原凭证双向查阅。选入原引用后，保存仍交原财务服务核权。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Form, Input, QueryState, useCoreRequest, useCoreSession } from "@rental-os/platform-admin/core";
import { DataTableMoney, RecordFacts } from "@rental-os/platform-admin/ui";
import { MovementPage, SettlementId, type MoneyMovement } from "../../src/settlements/contracts";
import { columnRole, MultimodalList, RowAction, RowActions, shortAt, ShortCode } from "../list-ui";
import { claimMovementSource, isClaimMovement, type ClaimMovementSource } from "./claim-movement-source";
import { settlementPath, SettlementStatus, useSettlementNavigation } from "./shared";

/** 已登记而尚未核销的款项也须可查，不能靠核销行反推凭证集合。 */
export function ClaimMovements({ enterpriseId, source }: { enterpriseId: string; source: ClaimMovementSource }) {
  const { request, queryKey } = useCoreRequest(), session = useCoreSession(), { can, navigate } = useSettlementNavigation();
  const [{ offset, limit }, setPage] = useState({ offset: 0, limit: 20 });
  const tenantId = session.data?.tenantId, claimChargeId = source.chargeId;
  const readable = () => Boolean(tenantId) && session.isCurrent("multimodal") && can("settlements:read");
  const key = [...queryKey, "claim-movements", enterpriseId, claimChargeId, source.fields, offset, limit];
  const query = useQuery({ queryKey: key, enabled: readable(), gcTime: 0, refetchOnMount: "always", retry: false,
    queryFn: async ({ signal }) => {
      const page = MovementPage.parse(await request(settlementPath(enterpriseId, "movements"), {
        params: { claimChargeId, offset, limit }, signal, retryAuthentication: false
      }));
      signal.throwIfAborted();
      if (!readable() || page.rows.some(row => row.tenantId !== tenantId || row.enterpriseId !== enterpriseId || !isClaimMovement(source, row)))
        throw new Error("凭证与当前企业或理赔确认版本不符，请刷新原费用");
      return page;
    } });
  if (!readable()) return null;
  if (query.fetchStatus === "paused") return <Alert type="warning" title="理赔凭证读取已暂停，请恢复连接后刷新" />;
  const page = query.isSuccess && query.isFetchedAfterMount && !query.isPlaceholderData && !query.isFetching ? query.data : undefined;
  return <MultimodalList<MoneyMovement> title={source.directionLabel + "凭证"} rowKey="id" queryKey={key}
    query={{ ...query, data: page }} emptyText="本笔理赔尚无收付款凭证"
    pagination={{ offset, limit, onChange: (offset, limit) => setPage({ offset, limit }) }} columns={[
      { title: "凭证号", key: "id", ...columnRole.primary(158), render: (_, row) => <ShortCode value={row.id} /> },
      { title: "发生时间", key: "occurred", ...columnRole.dateTime(), render: (_, row) => shortAt(row.occurredAt) },
      { title: "登记金额", key: "amount", ...columnRole.money(), render: (_, row) => <DataTableMoney formatted={"CNY " + row.amount} /> },
      { title: "核实状态", key: "state", ...columnRole.status(), render: (_, row) => <SettlementStatus state={row.state} /> },
      { title: "操作", ...columnRole.actions(114), render: (_, row) => <RowActions><RowAction disabled={!page} onClick={() => {
        if (!readable() || !page?.rows.some(item => item.id === row.id && item.revision === row.revision)) throw new Error("请重新读取本笔理赔凭证");
        navigate("settlement-claim-movement", { enterpriseId, claimChargeId, movementId: row.id });
      }}>{row.state === "unknown" ? "核对原结果" : "查看原凭证"}</RowAction></RowActions> }
    ]} />;
}

interface Props { enterpriseId: string; disabled: boolean; initialChargeId?: string; onSelect(source: ClaimMovementSource): void }
export function ClaimMovementSelector(props: Props) {
  const { queryKey } = useCoreRequest();
  return <ClaimMovementPicker key={JSON.stringify([queryKey, props.enterpriseId, props.initialChargeId])} {...props} />;
}
function ClaimMovementPicker({ enterpriseId, disabled, initialChargeId, onSelect }: Props) {
  const { request, queryKey } = useCoreRequest(), session = useCoreSession(), { can } = useSettlementNavigation();
  const initial = SettlementId.safeParse(initialChargeId);
  const [chargeId, setChargeId] = useState(initial.success ? initial.data : ""), [target, setTarget] = useState<string | undefined>(initial.success ? initial.data : undefined),
    [inputError, setInputError] = useState<unknown>();
  const tenantId = session.data?.tenantId, allowed = can("settlements:read") && Boolean(tenantId) && session.isCurrent("multimodal");
  const query = useQuery({ queryKey: [...queryKey, "claim-movement-source", enterpriseId, target], enabled: allowed && Boolean(target),
    queryFn: async ({ signal }) => {
      if (!tenantId || !target) throw new Error("当前企业或原理赔费用尚未选定");
      return claimMovementSource(await request(settlementPath(enterpriseId, `charges/${target}`), { signal, retryAuthentication: false }),
        { tenantId, enterpriseId, chargeId: target });
    } });
  const ready = allowed && query.isSuccess && !query.isPlaceholderData && !query.isFetching && query.fetchStatus === "idle"
    && !query.error && target === chargeId.trim();
  const lookup = async () => {
    setInputError(undefined);
    try { const id = SettlementId.parse(chargeId.trim()); if (id === target) await query.refetch({ throwOnError: true }); else setTarget(id); }
    catch (error) { setInputError(error); throw error; }
  };
  return <>
    <Form.Item label="原已确认理赔费用编号"><Input value={chargeId} disabled={disabled || !allowed || initial.success} onChange={event => setChargeId(event.target.value)} /></Form.Item>
    <Button disabled={disabled || !allowed || query.isFetching} onClick={lookup}>读取原理赔费用</Button>
    {inputError !== undefined && <Alert type="error" title="理赔来源未读成功" description="请核对原已确认费用编号后重试，原表单输入仍保留。" />}
    {target && <QueryState loading={query.isPending || query.isFetching || query.isPlaceholderData} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {ready && query.data && <><RecordFacts items={[
        { key: "charge", label: "原费用", value: query.data.chargeId }, { key: "claim", label: "原理赔与修订", value: `${query.data.fields.claim.id} · v${query.data.fields.claim.revision}` },
        { key: "direction", label: "原债务方向", value: query.data.directionLabel }, { key: "party", label: "原往来主体", value: query.data.partyName },
        { key: "business", label: "原合同", value: query.data.fields.business.id }
      ]} /><Button disabled={disabled} onClick={() => { if (!ready || !query.data) throw new Error("请先完成当前理赔来源读取"); onSelect(query.data); }}>选入原理赔引用</Button></>}
    </QueryState>}
    {target && query.fetchStatus === "paused" && <Alert type="info" title="理赔来源读取已暂停" description="恢复连接后重新读取，当前不提供旧来源选择。" />}
  </>;
}
