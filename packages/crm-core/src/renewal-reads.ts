/** 续租场景消费原客户与显式Rental映射；不注册业务写动作、不读取未映射订单、不取得后台身份。 */
import { ForbiddenException } from "@nestjs/common";
import type { PlatformPrincipal } from "@rental-os/platform-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { CollaborationDefinition, CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import type { PlatformCoreTransaction } from "@rental-os/platform-core-host";
import { CollaborationMemberReads, type CollaborationMemberProjection } from "@rental-os/platform-server/collaboration";
import { createCrmMemberCustomerReader, CRM_MEMBER_CUSTOMER_PROJECTION_V1 } from "./customer-collaboration";
import { CrmError, CrmIdSchema, CrmRenewalOrderLookupSchema, CrmRenewalQuerySchema, CrmRenewalReviewSchema, CrmRenewalSelectionSchema,
  type CrmRenewalSelection } from "./contracts";

type Observation = Awaited<ReturnType<CollaborationMemberReads<PlatformCoreTransaction>["readTargetOn"]>> & {
  hash: string; locatedOrder?: CrmRenewalSelection["locatedOrder"];
};

/** 先重读完整获权窗口，再缩到本人选择。旧摘要只检出变更，不能作为查询其他订单的凭据。 */
export function selectCrmRenewalOrders(observation: Observation, input: CrmRenewalSelection) {
  const selection = CrmRenewalSelectionSchema.parse(input);
  const keys = new Set(selection.orders);
  if (keys.size !== selection.orders.length || selection.from >= selection.until)
    throw new CrmError("state_conflict", "请选择不同订单和有效的时间范围");
  const sources = observation.sources.filter(source => keys.has(source.hash));
  if (observation.hash !== selection.observationHash || sources.length !== keys.size
    || observation.locatedOrder?.orderId !== selection.locatedOrder?.orderId
    || observation.locatedOrder?.workspaceId !== selection.locatedOrder?.workspaceId || sources.some(source => {
      const date = source.source.fields[selection.timeField];
      return typeof date !== "string" || date < selection.from || date >= selection.until;
    })) throw new CrmError("revision_conflict", "订单依据或范围已变化，请重新核对");
  const selected = { target: observation.target, sources, mappingCoverage: observation.mappingCoverage };
  return { ...selected, hash: requestFingerprint(selected) };
}

/** 只投影原订单的状态与时间。隐藏订单、映射管理字段和客户正文均不进入浏览器响应。 */
export function projectCrmRenewalReview(observation: Observation, customerId: string, input: unknown) {
  const { expectedRevision, selection, locatedOrder } = CrmRenewalQuerySchema.parse(input);
  if (locatedOrder && (selection || locatedOrder.orderId !== observation.locatedOrder?.orderId
    || locatedOrder.workspaceId !== observation.locatedOrder.workspaceId)) throw new CrmError("state_conflict", "请重新核对所选订单");
  const { reference } = observation.target;
  if (reference.objectId !== customerId || reference.revision !== String(expectedRevision))
    throw new CrmError("revision_conflict", "客户资料已变化，请重新读取客户");
  const { sources } = selection ? selectCrmRenewalOrders(observation, selection) : observation;
  return CrmRenewalReviewSchema.parse({ customerId, revision: expectedRevision, observedAt: new Date().toISOString(),
    observationHash: observation.hash, mappingCoverage: observation.mappingCoverage,
    orders: sources.map(({ source, mapping, hash }) => ({ hash, workspaceId: source.reference.container?.id,
      orderId: source.reference.objectId, revision: source.reference.revision, mappingRevision: mapping.revision,
      status: source.fields.status, startAt: source.fields.startAt, actualRentalStartAt: source.fields.actualRentalStartAt,
      completedAt: source.fields.completedAt, endAt: source.fields.endAt, effectiveEndAt: source.fields.effectiveEndAt,
      carrierRentalDueAt: source.fields.carrierRentalDueAt })) });
}

export function createCrmRenewalMappingReader<Tx extends PlatformCoreTransaction>(input: {
  customer: Parameters<typeof createCrmMemberCustomerReader<Tx>>[0];
  ownOnly?: boolean;
  /** 使用同宿主已注册的原映射版本；投影由Rental正式出口提供。 */
  definition: CollaborationDefinition;
  rental: { projection: CollaborationMemberProjection; memberObject: CollaborationObjectParticipant<Tx> };
}) {
  if (input.definition.id !== "rental.service-followup" || input.definition.version !== 1
    || input.definition.source.coreId !== "rental" || input.definition.source.objectType !== "order"
    || input.definition.target.coreId !== "crm" || input.definition.target.objectType !== "customer")
    throw new ForbiddenException("续租协作没有已登记的原映射版本");
  const reads = new CollaborationMemberReads(input.customer.principals, { definition: input.definition,
    sourceProjection: input.rental.projection, targetProjection: CRM_MEMBER_CUSTOMER_PROJECTION_V1,
    memberObjects: [createCrmMemberCustomerReader(input.customer, input.ownOnly), input.rental.memberObject] });
  const readOn = async (tx: Tx, principal: PlatformPrincipal, customerId: string, lookup?: unknown): Promise<Observation> => {
    principal = structuredClone(principal);
    CrmIdSchema.parse(customerId);
    const locatedOrder = CrmRenewalOrderLookupSchema.optional().parse(lookup);
    const { containerType } = input.rental.projection;
    if (locatedOrder && !containerType) throw new ForbiddenException("订单所属空间不可用");
    const value = await reads.readTargetOn(tx, principal, { tenantId: principal.tenantId, coreId: "crm",
      objectType: "customer", objectId: customerId, revision: "current" }, locatedOrder && containerType ? {
      tenantId: principal.tenantId, coreId: "rental", objectType: "order", objectId: locatedOrder.orderId,
      container: { type: containerType, id: locatedOrder.workspaceId }, revision: "current" } : undefined);
    if (locatedOrder && (value.mappingCoverage !== "partial" || value.sources.length !== 1
      || value.sources[0].source.reference.objectId !== locatedOrder.orderId
      || value.sources[0].source.reference.container?.id !== locatedOrder.workspaceId)) throw new ForbiddenException("当前关联来源不可用");
    const window = locatedOrder ? { ...value, locatedOrder } : value;
    return { ...window, hash: requestFingerprint(window) };
  };
  return { readOn, async revalidateOn(tx: Tx, principal: PlatformPrincipal, original: Awaited<ReturnType<typeof readOn>>) {
    original = structuredClone(original);
    const current = await readOn(tx, principal, original.target.reference.objectId, original.locatedOrder);
    if (requestFingerprint(current) !== requestFingerprint(original)) throw new ForbiddenException("续租原客户、映射或订单依据已变化");
    return current;
  } };
}
