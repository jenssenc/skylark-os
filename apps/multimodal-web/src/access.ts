/** 货主页面准入消费同一Core的本人读取器；不根据菜单、角色名或本机缓存授予业务权限。
 * 新草稿也先读原本人需求入口，恢复只读原操作。业务状态及提交点仍由原服务复核。 */
import { ClientError, type ClientAccessPort, type ClientRoute, type ClientSessionPort } from "@rental-os/platform-client-contracts";
import type { OrdersClientRequest } from "@rental-os/multimodal-core/client-orders";
import { createQuoteNegotiationClientPort } from "@rental-os/multimodal-core/client-quote-negotiation";
import { quoteNegotiationClientRoute } from "./quote-negotiation";
import { transportClientRoutes, TRANSPORT_CLIENT_ROUTES } from "./transport";
import { transportTrackingClientRoutes } from "./transport/tracking";
import { bookingClientRoutes } from "./transport/bookings";
import { createCustomerWaybillTrackingPort } from "./transport/waybill-tracking";
import { createCustomerOrderFlowPorts } from "./transport/customer-order-flow";
import { createCustomerAftercareClientPort } from "./transport/customer-aftercare";
import { createCustomerDeliveryProgressPort } from "./transport/delivery-progress";
import { receiptAction, returnedDeliveryCheck } from "./transport/delivery-result";
import { exceptionsClientRoutes } from "./transport/exceptions";
import { deliveryReceiptFileDestination } from "./transport/receipt-file";
import { financialAction } from "./finance/results";
import { matchesSurplus, surplusAction } from "./finance/surplus";
import { aftercareAction } from "./transport/aftercare-result";
import { coordinationAction } from "./transport/project-coordination-result";
import { createCustomerBusinessRoutes, type InvoiceClientFiles } from "./client-business";
import { websiteCommunicationRoutes } from "./messages/inbox-settings";
import { suggestionRewardDestination } from "@rental-os/multimodal-core/client-benefits";
import { createCustomerMessagesConsumer } from "./messages/customer";
import { createMessagesPublishingAccess, createMessagesPublishingContribution } from "./messages";
import { createPortalClientPort } from "@rental-os/multimodal-core/client-portal";
import { portalClientRoutes } from "./portal/client";
import { createCustomerProfileAccess, createCustomerProfileContribution } from "./profile";
import { createCustomerAttachmentAccess, isAttachmentAction } from "./attachments/access";
import type { CustomerAttachmentServices } from "./attachments/runtime";

export function createMultimodalClientAccess(http: OrdersClientRequest, session: ClientSessionPort, files?: InvoiceClientFiles,
  attachments?: CustomerAttachmentServices): ClientAccessPort {
  const customerMessages = createCustomerMessagesConsumer(websiteCommunicationRoutes(http, { suggestionRewardDestination }), session),
    customerMessageRoutes = new Set(customerMessages.contribution.routes.map(route => route.id));
  const profileOptions = { verification: attachments?.verification };
  const profile = createCustomerProfileAccess(http, session, profileOptions);
  const profileRoutes = new Set(createCustomerProfileContribution(http, session, profileOptions).routes.map(route => route.id));
  const { orders, bookings } = createCustomerOrderFlowPorts(http);
  const tracking = createCustomerWaybillTrackingPort(http);
  const negotiation = createQuoteNegotiationClientPort(http);
  type Policy = { read: ClientRoute["load"]; actions: readonly string[]; receipt: typeof orders.readReceipt };
  const policies: Record<string, Policy> = Object.create(null);
  // 运输准入与页面共用动作声明，份额、复制和周期操作也按所在路由提交和回查。
  const drafts = new Set<string>([TRANSPORT_CLIENT_ROUTES.transportDraft, TRANSPORT_CLIENT_ROUTES.serviceDraft]);
  const messages = createMessagesPublishingAccess(http, session), messageRoutes = new Set(createMessagesPublishingContribution(http).routes.map(route => route.id));
  const portal = createPortalClientPort(http);
  for (const route of portalClientRoutes(portal)) policies[route.id] = { read: route.load, actions: route.actions?.map(action => action.id) ?? [], receipt: portal.readReceipt };
  for (const route of [...transportClientRoutes(orders), ...transportTrackingClientRoutes(tracking),
    ...bookingClientRoutes(bookings), quoteNegotiationClientRoute(negotiation, orders.quote, http), ...createCustomerBusinessRoutes(http, files)]) policies[route.id] = {
    // 空白新建页不能证明有办理权，先核原本人需求读取。
    read: drafts.has(route.id) ? orders.demands : route.load,
    actions: route.actions?.map(action => action.id) ?? [], receipt: (reference, scope, life) => {
      const action = route.actions?.find(value => value.id === reference.actionId); if (!action) throw new ClientError("denied");
      return action.readReceipt(reference, scope, life);
    } };
  const exceptions = createCustomerDeliveryProgressPort(http, createCustomerAftercareClientPort, TRANSPORT_CLIENT_ROUTES.order,
    attachments ? { deliveryReceiptFileDestination } : {});
  for (const route of exceptionsClientRoutes(exceptions)) policies[route.id] = {
    read: route.load, actions: route.actions?.map(action => action.id) ?? [], receipt: exceptions.readReceipt
  };
  const attachmentAccess = attachments && createCustomerAttachmentAccess(attachments, (routeId, request, scope, life) => {
    const support = customerMessages.contribution.routes.find(route => route.id === routeId);
    if (support) return support.load(request, scope, life);
    const policy = policies[routeId]; if (!policy) throw new ClientError("denied"); return policy.read(request, scope, life);
  });
  return { async authorize(request, lifetime) {
    if (customerMessageRoutes.has(request.routeId) && !isAttachmentAction(request.actionId)) return customerMessages.access.authorize(request, lifetime);
    if (messageRoutes.has(request.routeId)) return messages.authorize(request, lifetime);
    if (profileRoutes.has(request.routeId)) return profile.authorize(request, lifetime);
    lifetime.assertCurrent();
    const active = session.getSnapshot(), policy = policies[request.routeId];
    if (request.coreId !== "multimodal" || request.scope.principal.audience !== "client"
      || active.status !== "authenticated" || active.scope.principal.audience !== "client"
      || active.scope.principal.tenantId !== request.scope.principal.tenantId || active.scope.principal.subjectId !== request.scope.principal.subjectId
      || active.scope.sessionRevision !== request.scope.sessionRevision || active.scope.authorizationRevision !== request.scope.authorizationRevision
      || request.scope.workspaceId !== active.scope.workspaceId || request.scope.locationId !== active.scope.locationId)
      return { status: "denied" };
    try {
      if (attachmentAccess && await attachmentAccess(request, lifetime) === "allowed") return { status: "allowed" };
      if (!policy || request.actionId && !policy.actions.includes(request.actionId)) return { status: "denied" };
      if (request.purpose === "original_receipt") {
        const ref = request.reference;
        if (!ref || ref.coreId !== request.coreId || ref.routeId !== request.routeId || ref.actionId !== request.actionId) return { status: "denied" };
        await policy.receipt(ref, request.scope, lifetime);
      } else {
        if (request.purpose !== "page" && !request.actionId) return { status: "denied" };
        const page = request.request ?? { params: {}, search: "" };
        if (drafts.has(request.routeId) && page.params.id) return { status: "denied" };
        const aftercare = request.actionId && (receiptAction(request.actionId) || aftercareAction(request.actionId));
        if (request.purpose === "action" && aftercare && request.reference) {
          const ref = request.reference;
          if (ref.coreId !== request.coreId || ref.routeId !== request.routeId || ref.actionId !== request.actionId
            || ref.targetId !== page.params.id) return { status: "denied" };
          // 签收和售后提交会改变原页，不能用失效表单或更新后的方案替代本次原收据。
          const check = returnedDeliveryCheck(lifetime, ref);
          if (check) {
            const result = await policy.receipt(ref, request.scope, lifetime);
            lifetime.assertCurrent();
            return { status: check(result) ? "allowed" : "unavailable" };
          }
        }
        if (request.purpose === "action" && request.actionId && surplusAction(request.actionId) && request.reference) {
          const ref = request.reference;
          if (ref.coreId !== request.coreId || ref.routeId !== request.routeId || ref.actionId !== request.actionId
            || !matchesSurplus(ref, page)) return { status: "denied" };
          // 派发前和返回后共用此检查。保存草稿、确认或撤回后原页面可能已不再允许该动作。
          // 当前依据已变时仅允许同一主体、同一原号、同一方向的已记录结果通过，不能从页面消失推断成功。
          const current = await policy.read(page, request.scope, lifetime).catch(error => {
            if (error instanceof ClientError && error.code === "unavailable") return undefined;
            throw error;
          });
          lifetime.assertCurrent();
          if (current?.actionBasis && current.actionBasis === page.actionBasis && current.availableActionIds?.includes(request.actionId) !== false)
            return { status: "allowed" };
          const result = await policy.receipt(ref, request.scope, lifetime); lifetime.assertCurrent();
          return { status: result.status === "recorded" ? "allowed" : "unavailable" };
        }
        const currentPage = await policy.read(page, request.scope, lifetime);
        if (request.purpose === "action" && (!request.reference || aftercare) && request.actionId) {
          if (currentPage.availableActionIds?.includes(request.actionId) === false) return { status: "unavailable" };
          // 提交前核所见批次、项目授权和账票依据。派发后记录本就可能变化，只核原操作结果。
          if ((aftercare || financialAction(request.actionId)
            || coordinationAction(request.actionId) || request.actionId === "request-quote-negotiation" || request.actionId === "accept-quote")
            && (!page.actionBasis || page.actionBasis !== currentPage.actionBasis))
            return { status: "unavailable" };
        }
      }
      lifetime.assertCurrent();
      return { status: "allowed" };
    } catch (error) {
      lifetime.assertCurrent();
      if (error instanceof ClientError && error.code === "stale") throw error;
      return { status: error instanceof ClientError && ["anonymous", "denied"].includes(error.code) ? "denied" : "unavailable" };
    }
  } };
}
