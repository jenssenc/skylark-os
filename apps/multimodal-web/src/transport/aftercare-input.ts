/** 货物序号只指向该次客户读口的原顺序。保单及受影响量是选择依据，不填入实际索赔量或退回量。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import { createExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { cargoUnit } from "./delivery-review";
import { affectedPositions, claimCargo } from "./claim-quantity";
import { claimRoutes, claimSubmitAction } from "./claim-continuation";
import { incidentClaims } from "./claim-history";

const id = z.string().uuid(), revision = z.number().int().positive();
const line = z.object({ lineId: id, quantity: z.string(), unit: z.string() });
const cargo = z.array(line.extend({ title: z.string() })).min(1).max(100);
const basis = z.object({ id, orderId: id, revision });
const incidentRecord = z.object({ kind: z.literal("incident"), value: basis.extend({ tenantId: z.string(), customerUserId: z.string(),
  enterpriseId: id, projectId: id.optional(), occurredAt: z.string().datetime(), affected: affectedPositions }) });
const claim = basis.extend({ kind: z.literal("incident"), claimPreparation: z.object({ incidentId: id, incidentRevision: revision,
  orderId: id, cargo, policies: z.array(z.object({ id, policyNumber: z.string(), revision })) }) });
const coverage = z.enum(["contract", "project"]);
const insurance = basis.extend({ kind: z.literal("order"), insuranceScope: coverage, insurance: z.object({ orderId: id, orderRevision: revision,
  projectId: id.nullable(), scopes: z.array(coverage), cargo, plans: z.array(z.object({ id, version: revision, revision,
    segments: z.array(z.object({ id, title: z.string(), departureFrom: z.string(), arrivalUntil: z.string() })).min(1).max(100) })) }) });
const returned = basis.extend({ kind: z.literal("disposition"), state: z.literal("accepted"), originReturn: z.literal(true).optional(),
  reverseReturn: z.literal(true).optional(), lines: z.array(line.extend({ title: z.string(), positionId: id })).min(1).max(100) });
const source = Symbol("claim-source");
type Affected = Pick<z.infer<typeof incidentRecord>["value"], "affected" | "occurredAt" | "orderId" | "id" | "revision">;
const unique = (ids: string[]) => new Set(ids).size === ids.length;

// 不同版本的准备口可能已按异常筛选。保留当次端口的货物序号和合同分配量，另核原异常涉及量。
export function claimSubmission(http: OrdersClientRequest): ClientRoute["load"] {
  return async (request, scope, life) => {
    let observed: unknown;
    const page = await createExceptionsClientPort({ async request(path, input, live) {
      if (live !== life || input.method !== "get") throw new ClientError("denied");
      const value = await http.request(path, input, live);
      live.assertCurrent();
      if (path === "/my/transport/exceptions/incident/" + request.params.id) observed = value;
      return value;
    } }).claimSubmit(request, scope, life);
    life.assertCurrent();
    const { value } = incidentRecord.parse(observed);
    const { id, orderId, revision, occurredAt, affected } = value;
    if (scope.principal.audience !== "client" || value.customerUserId !== scope.principal.subjectId
      || value.tenantId !== scope.principal.tenantId || id !== request.params.id) throw new ClientError("unavailable");
    const result = { ...page, [source]: { id, orderId, revision, occurredAt, affected } };
    const previous = await incidentClaims(http, createExceptionsClientPort, value, scope, life);
    life.assertCurrent();
    const links: ClientItem[] = [
      { id: "claim-incident", title: "核对原异常和处理记录", detail: "异常号 " + id + " · 修订 " + revision,
        destination: { routeId: claimRoutes.record, params: { kind: "incident", id, orderId } } },
      { id: "claim-order", title: "查看本次责任合同", detail: "合同号 " + orderId, destination: { routeId: "transport-order", params: { id: orderId } } },
      { id: "claim-history", title: "本合同全部客户赔付", destination: { routeId: claimRoutes.workspace, params: { id: orderId, kind: "claim" } } }
    ];
    if (previous.active) return { title: "核对原索赔", description: "本异常已有处理中的申请或已确认的方案。请打开原索赔查看进度和费用。若上次提交结果待核，请继续查询原操作号。",
      emptyText: "", availableActionIds: [], items: [...previous.items, ...links] };
    const input = cargoOptions(claimSubmitAction, result, request);
    if (!input || input.kind !== "claim") throw new ClientError("unavailable");
    const items = page.items.map(item => {
      const line = input.cargo.find(row => row.lineId === item.id);
      return line ? { ...item, detail: line.info } : item;
    });
    return { ...result, items: [...items, ...previous.items, ...links] };
  };
}

export function insuranceRegistration(load: ClientRoute["load"]): ClientRoute["load"] {
  return async (request, scope, life) => {
    life.assertCurrent();
    if (scope.principal.audience !== "client") throw new ClientError("denied");
    const page = await load(request, scope, life);
    life.assertCurrent();
    const options = cargoOptions("save-transport-insurance", page, request);
    if (options?.kind !== "insurance") throw new ClientError("unavailable");
    const id = request.params.id;
    const items: ClientItem[] = [...page.items, { id: "insurance-order", title: "返回本次运输合同", destination: { routeId: "transport-order", params: { id } } }];
    if (options.project) items.push({ id: "insurance-contract", title: "改为只登记本合同保单",
      destination: { routeId: "transport-insurance-draft", params: { id, scope: "contract" } } });
    if (!options.plans.length) return { ...page, actionBasis: undefined, availableActionIds: [], items,
      description: "当前范围没有已确认的运输计划。请先核对合同和计划，再按保单原件登记。" };
    return { ...page, items };
  };
}

function read(page: ClientPageData): unknown {
  try { return JSON.parse(page.actionBasis ?? "null"); } catch { return; }
}
export function cargoOptions(action: string, page: ClientPageData, { params }: ClientPageRequest) {
  const raw = read(page);
  const shown = (ids: string[]) => {
    const expected = new Set(ids), displayed = page.items.filter(item => expected.has(item.id));
    return expected.size === ids.length && displayed.length === ids.length && displayed.every(item => !item.destination)
      && unique(displayed.map(item => item.id));
  };
  if (action === claimSubmitAction) {
    const basis = claim.safeParse(raw).data;
    const original = (page as ClientPageData & { [source]?: Affected })[source];
    if (!basis || basis.id !== params.id || !original || original.id !== basis.id || original.orderId !== basis.orderId || original.revision !== basis.revision) return;
    const { claimPreparation: data } = basis;
    if (data.incidentId !== basis.id || data.orderId !== basis.orderId || data.incidentRevision !== basis.revision
      || !shown([...data.cargo.map(row => row.lineId), ...data.policies.map(row => row.id)])) return;
    const cargo = claimCargo(data.cargo, original.affected);
    if (!cargo?.some(row => row.eligible)) return;
    return { kind: "claim" as const, policies: data.policies, occurredAt: original.occurredAt, cargo };
  }
  if (action !== "save-transport-insurance") return;
  const basis = insurance.safeParse(raw).data;
  if (!basis || basis.id !== params.id || basis.id !== basis.orderId || basis.insuranceScope !== (params.scope ?? "contract")) return;
  const { insurance: data, insuranceScope } = basis;
  if (data.orderId !== basis.orderId || data.orderRevision !== basis.revision || !data.scopes.includes(insuranceScope)
    || insuranceScope === "project" && !data.projectId || !shown([...data.cargo.map(row => row.lineId), ...data.plans.map(row => row.id),
      ...data.plans.flatMap(plan => plan.segments.map(segment => plan.id + "-" + segment.id))])) return;
  const project = insuranceScope === "project";
  return { kind: "insurance" as const, plans: data.plans, project, cargo: data.cargo.map(row => ({ ...row, eligible: true, limit: row.quantity,
    info: (project ? "项目约定 " : "合同分配 ") + row.quantity + cargoUnit(row.unit) })) };
}
export function returnLines(action: string, page: ClientPageData, { params }: ClientPageRequest) {
  const value = returned.safeParse(read(page)).data;
  if (!returning(action) || !value || value.id !== params.id || Boolean(value.originReturn) !== (action === "confirm-origin-return")
    || Boolean(value.reverseReturn) !== (action === "confirm-reverse-return") || !unique(value.lines.map(row => row.positionId))) return;
  return value.lines;
}
export const returning = (action: string) => action === "confirm-origin-return" || action === "confirm-reverse-return";
export function indices(text: string | undefined, count: number) {
  const parts = text ? text.split(",") : [];
  if (!unique(parts) || parts.some(value => !/^[1-9]\d*$/u.test(value) || Number(value) > count)) return;
  return parts.map(value => Number(value) - 1);
}

// 可只投保或索赔部分行。保留未填列，避免把未填的量当成零。
export function sparseRows(value: string, count: number, width: 1 | 2) {
  const rows = Array.from({ length: count }, () => Array<string>(width).fill(""));
  const seen = new Set<number>();
  for (const row of value.split("\n")) {
    if (!row) continue;
    const [number, ...cells] = row.split(/[|｜]/u), index = Number(number) - 1;
    if (!/^[1-9]\d*$/u.test(number) || index >= count || seen.has(index) || cells.length !== width || !cells.some(Boolean)) return;
    rows[index] = cells;
    seen.add(index);
  }
  return rows;
}
export const serializeRows = (rows: readonly (readonly string[])[]) => rows.flatMap((row, index) => row.some(Boolean)
  ? [[index + 1, ...row].join("|")] : []).join("\n");
