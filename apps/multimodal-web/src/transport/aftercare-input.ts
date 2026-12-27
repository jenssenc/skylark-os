/** 货物序号只指向该次客户读口的原顺序。保单及受影响量是选择依据，不填入实际索赔量或退回量。 */
import { z } from "zod";
import { ClientError, type ClientItem, type ClientPageData, type ClientPageRequest, type ClientRoute } from "@rental-os/platform-client-contracts";
import { createExceptionsClientPort } from "@rental-os/multimodal-core/client-exceptions";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { cargoUnit } from "./delivery-review";

const id = z.string().uuid(), revision = z.number().int().positive();
const line = z.object({ lineId: id, quantity: z.string(), unit: z.string() });
const cargo = z.array(line.extend({ title: z.string() })).min(1).max(100);
const basis = z.object({ id, orderId: id, revision });
const incidentRecord = z.object({ kind: z.literal("incident"), value: basis.extend({ tenantId: z.string(), customerUserId: z.string(),
  occurredAt: z.string().datetime(), affected: z.array(line).max(100) }) });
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

// 索赔准备列出本合同全部货物。沿原端口的同次异常读取限制可选范围，不能在筛选后重新编号。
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
    const input = cargoOptions("submit-transport-claim", result, request);
    if (!input || input.kind !== "claim") throw new ClientError("unavailable");
    const items = page.items.map(item => {
      const line = input.cargo.find(row => row.lineId === item.id);
      return line ? { ...item, detail: line.info } : item;
    });
    return { ...result, items: [...items,
      { id: "claim-incident", title: "核对原异常和处理记录", destination: { routeId: "transport-exception", params: { kind: "incident", id } } },
      { id: "claim-order", title: "查看本次责任合同", destination: { routeId: "transport-order", params: { id: orderId } } }] };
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
  if (action === "submit-transport-claim") {
    const basis = claim.safeParse(raw).data;
    const original = (page as ClientPageData & { [source]?: Affected })[source];
    if (!basis || basis.id !== params.id || !original || original.id !== basis.id || original.orderId !== basis.orderId || original.revision !== basis.revision) return;
    const { claimPreparation: data } = basis;
    if (data.incidentId !== basis.id || data.orderId !== basis.orderId || data.incidentRevision !== basis.revision
      || !shown([...data.cargo.map(row => row.lineId), ...data.policies.map(row => row.id)])
      || original.affected.some(row => !data.cargo.some(line => line.lineId === row.lineId && line.unit === row.unit))) return;
    return { kind: "claim" as const, policies: data.policies, occurredAt: original.occurredAt, cargo: data.cargo.map(row => {
      const quantities = original.affected.filter(value => value.lineId === row.lineId).map(value => value.quantity + cargoUnit(row.unit));
      const eligible = !original.affected.length || quantities.length > 0;
      const info = "合同分配 " + row.quantity + cargoUnit(row.unit) + " · " + (!eligible ? "不在本次异常范围"
        : quantities.length ? "原异常涉及 " + quantities.join("、") : "原异常未逐行登记数量");
      return { ...row, eligible, info };
    }) };
  }
  if (action !== "save-transport-insurance") return;
  const basis = insurance.safeParse(raw).data;
  if (!basis || basis.id !== params.id || basis.id !== basis.orderId || basis.insuranceScope !== (params.scope ?? "contract")) return;
  const { insurance: data, insuranceScope } = basis;
  if (data.orderId !== basis.orderId || data.orderRevision !== basis.revision || !data.scopes.includes(insuranceScope)
    || insuranceScope === "project" && !data.projectId || !shown([...data.cargo.map(row => row.lineId), ...data.plans.map(row => row.id),
      ...data.plans.flatMap(plan => plan.segments.map(segment => plan.id + "-" + segment.id))])) return;
  const project = insuranceScope === "project";
  return { kind: "insurance" as const, plans: data.plans, project, cargo: data.cargo.map(row => ({ ...row, eligible: true,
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
