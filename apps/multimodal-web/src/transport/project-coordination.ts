/** 本人协调授权页复用原项目的当前状态及导航；不推断企业已接受，不创建协调或撤销动作。 */
import { z } from "zod";
import { ClientError, type ClientLifetime, type ClientOperationReference, type ClientPageData, type ClientPageRequest, type ClientScope } from "@rental-os/platform-client-contracts";
import type { createOrdersClientPort, OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import type { Review } from "./delivery-review";
import { coordinationAction, withCoordinationResults } from "./project-coordination-result";

type OrdersFactory = typeof createOrdersClientPort;
const Id = z.string().uuid(), Revision = z.number().int().positive();
// 完整项目与订单仍由原客户端解码，只保留当前页往返所需的身份、原关系和版本。
const ProjectLocation = z.object({ status: z.literal("configured"), project: z.object({ id: Id, revision: Revision,
  tenantId: z.string(), requesterUserId: z.string(), sourceShareId: Id, mode: z.literal("MULTI_DIRECT"),
  number: z.string(), contractIds: z.array(Id).max(1000), coordinator: z.object({ enterpriseId: Id,
    scope: z.literal("plan_and_progress"), authorizedAt: z.string().datetime(),
    response: z.object({ respondedAt: z.string().datetime() }).nullish() }).nullable() }) });
const OrderLocation = z.object({ kind: z.literal("order"), value: z.object({ id: Id, tenantId: z.string(),
  enterpriseId: Id, customerUserId: z.string(), projectScope: z.object({ projectId: Id, sourceShareId: Id, mode: z.literal("MULTI_DIRECT") }),
  acceptedQuote: z.object({ enterpriseId: Id, seller: z.object({ id: Id }) }) }) });
const CoordinatorBasis = z.object({ id: Id, revision: Revision, orderId: Id, enterpriseId: Id }).strict();
const ProjectBasis = z.object({ kind: z.literal("customer_project"), id: Id, projectId: Id, revision: Revision }).strict();

function current(scope: ClientScope, lifetime: ClientLifetime) {
  lifetime.assertCurrent();
  if (scope.principal.audience !== "client") throw new ClientError("denied");
}

const localTime = (at: string) => new Date(at).toLocaleString("zh-CN", { hour12: false });
function currentBasis(page: ClientPageData, request: ClientPageRequest) {
  let input: unknown;
  try { input = JSON.parse(page.actionBasis ?? "null"); } catch { return; }
  const basis = CoordinatorBasis.safeParse(input);
  if (basis.success && basis.data.orderId === request.params.orderId && Id.safeParse(request.params.id).success) return basis.data;
}

// 旧操作登记来源份额，当前登记项目。同一项目切换不同的候选合同仍须先查原号。
export function pendingCoordination(page: ClientPageData, request: ClientPageRequest, pending: readonly ClientOperationReference[]) {
  const basis = currentBasis(page, request);
  return pending.some(ref => ref.coreId === "multimodal" && coordinationAction(ref.actionId)
    && (ref.targetId === request.params.id || ref.targetId === basis?.id));
}

export function coordinationReview(action: string, page: ClientPageData, request: ClientPageRequest, values: Readonly<Record<string, string>>): Review {
  const revoke = action === "revoke-project-coordinator";
  const missing = { problem: "当前授权或所选合同无法核对，请返回原项目重新选择。", confirm: "" };
  const basis = currentBasis(page, request), items = new Map(page.items.map(item => [item.id, item]));
  if (!basis || !coordinationAction(action) || items.size !== page.items.length
    || items.get("coordination-project")?.destination?.params?.id !== request.params.id
    || !page.availableActionIds?.includes(action)) return missing;
  const required = ["coordination-number", "project-current-coordination", "coordination-effect", ...(revoke ? [] : [basis.orderId])];
  const lines: string[] = [];
  for (const key of required) {
    const item = items.get(key);
    if (!item?.title || item.destination) return missing;
    lines.push([item.title, item.detail].filter(Boolean).join(" · "));
  }
  if (revoke) return { lines, confirm: "确认撤销本项目的当前协调授权。此操作不会解除运输合同，也不会指定接手方。" };
  if (!(Date.parse(values.validFrom) < Date.parse(values.validUntil) && Date.parse(values.validUntil) > Date.now()))
    return { lines, problem: "请核对授权日期，截止时间须晚于开始时间和当前时间。", confirm: "" };
  lines.push("本次授权时段（本机时间）" + localTime(values.validFrom) + " 至 " + localTime(values.validUntil));
  return { lines, confirm: "已核对所选企业和交接安排，确认发送邀请。原企业接受记录不沿用，新授权须对方接受并在有效期内方可使用。" };
}

export function withCustomerProjectCoordination(factory: OrdersFactory): OrdersFactory {
  return (http, options) => {
    const port = factory(http, options);
    return { ...withCoordinationResults(port, factory, http, options), async projectCoordinator(request: ClientPageRequest, scope: ClientScope, lifetime: ClientLifetime) {
      current(scope, lifetime);
      const shareId = Id.parse(request.params.id), orderId = Id.parse(request.params.orderId);
      let rawInitial: unknown, initialReads = 0;
      const projectPage = await factory({ async request(path, input, life) {
        current(scope, lifetime);
        if (life !== lifetime || path !== `/my/transport/shares/${shareId}/project` || input.method !== "get" || ++initialReads !== 1)
          throw new ClientError("denied");
        rawInitial = await http.request(path, input, life); current(scope, lifetime); return rawInitial;
      } }, options).project({ params: { id: shareId }, search: "" }, scope, lifetime);
      current(scope, lifetime);
      const initial = ProjectLocation.parse(rawInitial).project,
        projectBasis = ProjectBasis.parse(JSON.parse(projectPage.actionBasis ?? "null"));
      if (initialReads !== 1 || initial.tenantId !== scope.principal.tenantId || initial.requesterUserId !== scope.principal.subjectId
        || projectBasis.id !== shareId || projectBasis.projectId !== initial.id || projectBasis.revision !== initial.revision)
        throw new ClientError("unavailable");
      // 状态取原项目页面；随后原授权页再次核同版项目，并最后读取当前本人合同，才交出企业名称及导航。
      let rawProject: unknown, rawOrder: unknown, projectReads = 0, orderReads = 0;
      const selected: OrdersClientRequest = { async request(path, input, life) {
        current(scope, lifetime);
        if (life !== lifetime || input.method !== "get") throw new ClientError("denied");
        if (path === `/my/transport/shares/${shareId}/project`) {
          if (++projectReads !== 1) throw new ClientError("unavailable");
          rawProject = await http.request(path, input, life); current(scope, lifetime); return rawProject;
        }
        if (path !== `/my/transport/records/order/${orderId}` || ++orderReads !== 1) throw new ClientError("denied");
        rawOrder = await http.request(path, input, life); current(scope, lifetime); return rawOrder;
      } };
      const page = await factory(selected, options).projectCoordinator(request, scope, lifetime);
      current(scope, lifetime);
      const { project } = ProjectLocation.parse(rawProject), { value: order } = OrderLocation.parse(rawOrder),
        basis = CoordinatorBasis.parse(JSON.parse(page.actionBasis ?? "null"));
      if (projectReads !== 1 || orderReads !== 1 || project.tenantId !== scope.principal.tenantId
        || project.requesterUserId !== scope.principal.subjectId || order.id !== orderId || order.tenantId !== project.tenantId
        || order.customerUserId !== project.requesterUserId || !project.contractIds.includes(orderId)
        || order.projectScope.projectId !== project.id || order.projectScope.sourceShareId !== project.sourceShareId
        || order.acceptedQuote.enterpriseId !== order.enterpriseId || order.acceptedQuote.seller.id !== order.enterpriseId
        || basis.id !== project.id || basis.revision !== project.revision || basis.orderId !== orderId || basis.enterpriseId !== order.enterpriseId)
        throw new ClientError("unavailable");
      if (JSON.stringify(initial) !== JSON.stringify(project)) throw new ClientError("stale");
      // 入口可能来自项目重订子份额；返回使用原项目的正式来源份额，目标页仍重新核本人读权。
      const statuses = projectPage.items.filter(item => item.id === "coordination");
      if (statuses.length !== 1 || statuses[0].destination) throw new ClientError("unavailable");
      const candidate = page.items.find(item => item.id === order.id);
      if (!candidate || candidate.destination) throw new ClientError("unavailable");
      const original = project.coordinator, same = original?.enterpriseId === order.enterpriseId;
      const effect = !original ? "本项目尚未指定协调企业。" : same
        ? "当前授权对应所选企业。再次授权会替换原授权，企业须重新答复。"
        : "当前授权属于另一家企业。发出新邀请会替换原授权，撤销操作也只针对当前授权。";
      const items = [{ id: "coordination-number", title: "项目 " + project.number + " · 修订 " + project.revision,
        detail: "仅协调共同计划和进度，各合同仍独立签约、收款和开票。" },
        { ...statuses[0], id: "project-current-coordination", title: original && same ? "当前协调授权 · " + candidate.title : statuses[0].title,
          detail: [statuses[0].detail, original && "原授权时间（本机）" + localTime(original.authorizedAt),
            original?.response && "企业答复时间（本机）" + localTime(original.response.respondedAt)].filter(Boolean).join(" · ") },
        { ...candidate, title: "所选合同企业 · " + candidate.title, detail: [candidate.detail, "企业编号 " + order.enterpriseId].filter(Boolean).join(" · ") },
        { id: "coordination-effect", title: "本次操作的影响", detail: effect + "请另行核对在途货物、未完任务和交接联系人。" },
        { id: "coordination-project", title: "返回本项目与各份合同",
          destination: { routeId: "transport-project", params: { id: project.sourceShareId } } },
        { id: "coordination-contract", title: "返回所选原合同与履行",
          destination: { routeId: "transport-order", params: { id: order.id } } }];
      if (shareId !== project.sourceShareId) {
        // 原收据登记来源份额。新办理从原项目入口进入，旧的待核操作仍保留其原号与定位。
        return { ...page, actionBasis: undefined, availableActionIds: [], items: [...items,
          { id: "coordination-original-entry", title: "到原项目办理协调授权",
            destination: { routeId: "transport-project-coordinator", params: { id: project.sourceShareId, orderId: order.id } } }] };
      }
      const actions = ["authorize-project-coordinator", ...(project.coordinator ? ["revoke-project-coordinator"] : [])];
      return { ...page, availableActionIds: actions.filter(action => page.availableActionIds?.includes(action) !== false),
        items };
    } };
  };
}
