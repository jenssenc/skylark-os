/** 本合同按报案分页。保单取报案所引修订，期限按服务端本次核对时刻展示。 */
import { useQuery } from "@tanstack/react-query";
import { Button, DataTableText, useCoreRequest } from "@rental-os/platform-admin/core";
import { ListFilterItem, Select } from "@rental-os/platform-admin/ui";
import { InsuranceCasePage, insuranceReplyLabels, type InsuranceCaseQuery, type InsuranceCaseRow } from "../../src/exceptions/insurance-case-contracts";
import { columnRole, MultimodalList, RowAction, shortAt, ShortCode } from "../list-ui";
import { AppliedListSearch, options, useMultimodalListState } from "../transport-resources/shared";
import { transportUnit } from "../waybills/shared";
import { useExceptionsNavigation } from "./shared";

type Filters = Omit<InsuranceCaseQuery, "orderId">;
const progressLabels = { reported: "已报案", ...insuranceReplyLabels };
const deadlineLabels = { overdue: "已过截止时间", upcoming: "未过截止时间", unstated: "原件未载明" };

function deadlineText(row: InsuranceCaseRow, evaluatedAt: string) {
  if (row.progress !== "materials_requested") return "—";
  if (!row.dueAt) return deadlineLabels.unstated;
  const overdue = Date.parse(row.dueAt) < Date.parse(evaluatedAt);
  return <DataTableText primary={shortAt(row.dueAt)} secondary={overdue ? deadlineLabels.overdue : deadlineLabels.upcoming} />;
}

export function InsuranceCaseList({ enterpriseId, orderId }: { enterpriseId: string; orderId: string }) {
  const { request, queryKey } = useCoreRequest(), { navigate } = useExceptionsNavigation();
  const scope = [...queryKey, "insurance-cases", enterpriseId, orderId];
  const [filters, setFilters] = useMultimodalListState<Filters>(scope, "cases", { offset: 0, limit: 20 });
  const { offset, limit, search, progress, deadline } = filters;
  const key = [...scope, filters];
  const query = useQuery({ queryKey: key, refetchOnMount: "always", gcTime: 0, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const page = InsuranceCasePage.parse(await request(`/enterprises/${enterpriseId}/transport-insurance/cases`,
        { params: { orderId, ...filters }, signal }));
      if (page.enterpriseId !== enterpriseId || page.orderId !== orderId) throw new Error("报案记录与当前企业或合同不符，请重新查询");
      return page;
    } });
  const page = query.isSuccess && !query.isPlaceholderData && query.isFetchedAfterMount ? query.data : undefined;
  const locked = !page || query.fetchStatus !== "idle";
  return <MultimodalList<InsuranceCaseRow> query={{ ...query, data: page }} queryKey={key} rowKey="id"
    emptyText={search || progress || deadline ? "没有符合条件的报案" : "本合同暂无报案"}
    controls={<>
      <ListFilterItem kind="search" active={!!search}>
        <AppliedListSearch value={search ?? ""} label="查询保险案件" placeholder="报案号、保单号、保险人、承保段或险种"
          onApply={value => setFilters({ ...filters, search: value || undefined, offset: 0 })} />
      </ListFilterItem>
      <ListFilterItem label="案件进度" width="select" active={!!progress}>
        <Select value={progress} placeholder="全部进度" allowClear aria-label="案件进度" options={options(progressLabels)}
          onChange={value => setFilters({ ...filters, progress: value, offset: 0,
            deadline: value && value !== "materials_requested" ? undefined : deadline })} />
      </ListFilterItem>
      <ListFilterItem label="补件截止" width="select" active={!!deadline}>
        <Select value={deadline} placeholder="全部期限" allowClear aria-label="补件截止" options={options(deadlineLabels)}
          onChange={value => setFilters({ ...filters, deadline: value, offset: 0, progress: value ? "materials_requested" : progress })} />
      </ListFilterItem>
      {(search || progress || deadline) && <Button data-list-filter-reset="" onClick={() => setFilters({ offset: 0, limit })}>清除</Button>}
    </>}
    pagination={{ offset, limit, onChange: (offset, limit) => setFilters({ ...filters, offset, limit }) }} columns={[
      { title: "报案号", key: "case", ...columnRole.primary(170), render: (_, row) =>
        <DataTableText primary={<ShortCode value={row.caseNumber} />} secondary={shortAt(row.reportedAt)} /> },
      { title: "被保险人及保险价值", key: "insured", ...columnRole.text(178), render: (_, row) => row.local
        ? <DataTableText primary={row.local.insured} secondary={row.local.insuredValue + " 元"} /> : "项目共享条款" },
      { title: "保险标的", key: "cargo", ...columnRole.text(175), render: (_, row) =>
        <DataTableText primary={row.cargo.map(line => line.title + " " + line.quantity + transportUnit(line.unit)).join("、")} secondary={row.policy.segmentTitle} /> },
      { title: "案件进度", key: "progress", ...columnRole.text(135), render: (_, row) =>
        <DataTableText primary={progressLabels[row.progress]} secondary={row.amount ? row.amount + " 元" : `已补件 ${row.supplementCount} 次`} /> },
      { title: "补件截止", key: "deadline", ...columnRole.dateTime(), render: (_, row) => page && deadlineText(row, page.evaluatedAt) },
      { title: "保单号及保险人", key: "policy", ...columnRole.text(175), render: (_, row) =>
        <DataTableText primary={<ShortCode value={row.policy.policyNumber} />} secondary={row.policy.insurer} /> },
      { title: "险种及保险期间", key: "period", ...columnRole.text(200), render: (_, row) => row.local
        ? <DataTableText primary={row.local.insuranceType} secondary={shortAt(row.local.validFrom) + " 至 " + shortAt(row.local.validUntil)} /> : "项目共享条款" },
      { title: "出险地点及损失", key: "loss", ...columnRole.text(170), render: (_, row) =>
        <DataTableText primary={row.location} secondary={row.loss} /> },
      { title: "操作", ...columnRole.actions(), render: (_, row) => <RowAction disabled={locked} onClick={() =>
        navigate("exceptions-insurance-case", { enterpriseId, orderId, recordId: row.incidentId, caseId: row.id })}>查看案件</RowAction> }
    ]} />;
}
