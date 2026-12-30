/** 合并已有协作与 MM 企业客户映射。仅关联不登记事件或动作，不替代两端的对象授权。 */
import { ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { isCoreVersionSupported, type CoreManifest } from "@rental-os/core-contracts";
import { registerCoreCollaborations, type CollaborationDefinition, type CollaborationObjectObservation,
  type CollaborationObjectParticipant } from "@rental-os/core-contracts/collaboration";
import { CoreAccessError } from "@rental-os/core-host";
import type { PlatformCoreAccess, PlatformCoreBusinessAudit, PlatformCoreTransaction } from "@rental-os/platform-core-host";
import type { PlatformPrincipal } from "@rental-os/platform-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { PlatformPrincipalAuthority } from "@rental-os/platform-server/principal";
import type { AutomationCoreParticipants, AutomationIdentityTransaction } from "@rental-os/platform-server/automation";
import { CollaborationMemberReads, type CollaborationCoreParticipants, type CollaborationMemberProjection,
  type CollaborationMemberSource } from "@rental-os/platform-server/collaboration";
import { hasEffectivePermission } from "@rental-os/platform-server/permission-match";
import { createCustomerProjectReads } from "./crm-project-reads";

type ContractWindow = {
  coverage: "complete" | "partial";
  rows: { enterpriseId: string; partyId: string; orderId: string; orderRevision: number; internalNumber: string; acceptedAt: string;
    orderUpdatedAt?: string; contractFields?: Readonly<Record<string, string | number | null>> }[];
};
export type CustomerTransportForOrder<Tx> = {
  (orderId: string): { memberObject: CollaborationObjectParticipant<Tx>; projection: CollaborationMemberProjection };
  listIn?(tx: Tx, principal: PlatformPrincipal, sources: readonly CollaborationObjectObservation[], orderId?: string): Promise<ContractWindow>;
};
const transportRelationHash = ({ source, target, mapping }: CollaborationMemberSource) =>
  requestFingerprint({ source: source.reference, target: target.reference, mapping });

/** 按原客户查找或点查运输合同。两端原成员读口独立核权，不借用映射管理员或自动化执行人的身份。 */
export function createCrmTransportReads<Tx extends PlatformCoreTransaction & AutomationIdentityTransaction>(input: {
  relations: CollaborationCoreParticipants<Tx>; principals: PlatformPrincipalAuthority<Tx>;
  access: PlatformCoreAccess<Tx>; audit: PlatformCoreBusinessAudit<Tx>; forOrder: CustomerTransportForOrder<Tx>;
}) {
  const definition = input.relations.registry.resolve("multimodal.customer-link", 1);
  if (!definition || definition.mode !== "mapping_only" || definition.source.coreId !== "multimodal"
    || definition.source.objectType !== "party" || definition.source.containerType !== "enterprise"
    || definition.target.coreId !== "crm" || definition.target.objectType !== "customer" || definition.target.containerType)
    throw new Error("缺少已登记的物流企业客户映射");
  // 仅两个固定包均已选择时加载。无 CRM 的租赁与物流组合不能被动导入 CRM。
  const crm: typeof import("@rental-os/crm-core/collaboration") = require("@rental-os/crm-core/collaboration");
  const options = { principals: input.principals, access: input.access, audit: input.audit,
    singleOperatorBindings: process.env.CRM_SINGLE_OPERATOR_BINDINGS };
  const customer = crm.createCrmMemberCustomerReader<Tx>(options);
  // 旧 CRM 缺经营归属校验，不能仅凭来源编号或一条活动映射开放履约资料。
  if (!("requireMapping" in customer) || typeof customer.requireMapping !== "function") return undefined;
  const denied = () => new ForbiddenException("当前客户、企业关系或运输合同不可用，请重新核对");
  // 早期协作运行时仅核双方对象。即使与新 CRM 混装，释放合同前也须由 CRM 本身复核经营企业和主体类型。
  const requireMapping = customer.requireMapping.bind(customer);
  const recheckRelation = async (tx: Tx, principal: PlatformPrincipal, source: CollaborationObjectObservation,
    target: CollaborationObjectObservation) => {
    await requireMapping(tx, { actor: { tenantId: principal.tenantId, userId: principal.subjectId, audience: principal.audience },
      definition, purpose: "business", intent: "read", source, target });
  };
  const targetProjection = { ...crm.CRM_MEMBER_CUSTOMER_PROJECTION_V1, fields: ["kind"] };
  const { listIn } = input.forOrder;
  const listOn = listIn && (async (tx: Tx, actor: PlatformPrincipal, query: {
    customerId: string; expectedRevision: number; orderId?: string;
  }): Promise<{ coverage: ContractWindow["coverage"]; rows: (ContractWindow["rows"][number] & { relationHash: string })[] }> => {
    const principal = structuredClone(actor), { customerId, expectedRevision, orderId: locatedOrderId } = structuredClone(query);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw denied();
    const target = { tenantId: principal.tenantId, coreId: "crm", objectType: "customer", objectId: customerId,
      revision: String(expectedRevision) };
    const reads = new CollaborationMemberReads<Tx>(input.principals, { definition, targetProjection,
      sourceProjection: { ...definition.source, fields: ["entityKind"] },
      memberObjects: [customer, ...input.relations.objects.filter(object => object.coreId === definition.source.coreId
        && object.objectType === definition.source.objectType && object.implementationVersion === definition.source.implementationVersion)] });
    const observed = await reads.readTargetOn(tx, principal, target);
    if (!isDeepStrictEqual(observed.target.reference, target)
      || observed.sources.some(match => !isDeepStrictEqual(match.target, observed.target))) throw denied();
    // 没有可核的来源不等于没有合同。映射缺权、歧义、超窗均不对外提供隐藏数量或游标。
    if (!observed.sources.length) return { coverage: "partial", rows: [] };
    const sources = observed.sources.map(match => match.source);
    const page = await listIn(tx, principal, sources, locatedOrderId);
    if (page.rows.length > 10 || new Set(page.rows.map(row => row.orderId)).size !== page.rows.length) throw denied();
    const rows = page.rows.map(row => {
      const { enterpriseId, partyId, orderId, orderRevision, internalNumber, acceptedAt } = row;
      const match = observed.sources.find(({ source }) => source.reference.container?.id === enterpriseId && source.reference.objectId === partyId);
      if (!match
        || !orderId || locatedOrderId !== undefined && orderId !== locatedOrderId
        || !Number.isSafeInteger(orderRevision) || orderRevision < 1 || !internalNumber || !Number.isFinite(Date.parse(acceptedAt)))
        throw denied();
      // 选择键也固定原映射修订。停用再启用同一关系，旧选项仍须重新确认。
      return { enterpriseId, partyId, orderId, orderRevision, internalNumber, acceptedAt,
        ...(row.orderUpdatedAt === undefined ? {} : { orderUpdatedAt: row.orderUpdatedAt }),
        ...(row.contractFields === undefined ? {} : { contractFields: row.contractFields }), relationHash: transportRelationHash(match) };
    });
    // 释放候选前重读整组，连未返回合同的关系也要核对，防止改绑、撤权后沿用旧覆盖。
    if (!isDeepStrictEqual(observed, await reads.readTargetOn(tx, principal, target))) throw denied();
    for (const match of observed.sources) await recheckRelation(tx, principal, match.source, match.target);
    return { coverage: observed.mappingCoverage === "complete" && page.coverage === "complete" ? "complete" : "partial", rows };
  });
  const readOn = async (tx: Tx, actor: PlatformPrincipal, query: {
    customerId: string; expectedRevision: number; enterpriseId: string; partyId: string; orderId: string;
  }) => {
    const principal = structuredClone(actor), { tenantId } = principal;
    const { customerId, expectedRevision, enterpriseId, partyId, orderId } = query;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw denied();
    const transport = input.forOrder(orderId);
    const reads = new CollaborationMemberReads<Tx>(input.principals, { definition,
      sourceProjection: transport.projection, targetProjection,
      memberObjects: [customer, transport.memberObject] });
    const observed = await reads.readTargetOn(tx, principal,
      { tenantId, coreId: "crm", objectType: "customer", objectId: customerId, revision: String(expectedRevision) },
      { tenantId, coreId: "multimodal", objectType: "party", objectId: partyId, revision: "current",
        container: { type: "enterprise", id: enterpriseId } });
    const match = observed.sources[0];
    if (observed.mappingCoverage !== "partial" || observed.sources.length !== 1 || !match
      || observed.target.reference.revision !== String(expectedRevision) || !isDeepStrictEqual(observed.target, match.target)
      || match.source.reference.container?.id !== enterpriseId || match.source.reference.objectId !== partyId
      || match.source.fields.orderId !== orderId) throw denied();
    // 关系修订、双方对象版本和可见履约记录都在原短事务内复核。点查永不声称覆盖客户全部业务。
    const current = await reads.revalidateOn(tx, principal, match);
    await recheckRelation(tx, principal, current.source, current.target);
    const value = { ...current, mappingCoverage: observed.mappingCoverage, relationHash: transportRelationHash(current) };
    return { ...value, hash: requestFingerprint({ principal, value }) };
  };
  return { ...(listOn ? { listOn, projects: createCustomerProjectReads(listOn) } : {}), readOn, async revalidateOn(tx: Tx, principal: PlatformPrincipal, original: Awaited<ReturnType<typeof readOn>>) {
    const previous = structuredClone(original), { source, target } = previous, { orderId } = source.fields;
    if (!source.reference.container || typeof orderId !== "string") throw denied();
    const current = await readOn(tx, principal, { customerId: target.reference.objectId, expectedRevision: Number(target.reference.revision),
      enterpriseId: source.reference.container.id, partyId: source.reference.objectId, orderId });
    if (requestFingerprint(current) !== requestFingerprint(previous)) throw denied();
    return current;
  } };
}

export function withMultimodalCustomerLink<Tx extends PlatformCoreTransaction & AutomationIdentityTransaction>(input: {
  manifests: readonly CoreManifest[]; automation: AutomationCoreParticipants<Tx>; access: PlatformCoreAccess<Tx>;
  crm: CollaborationObjectParticipant<Tx>; customer: CollaborationObjectParticipant<Tx>;
  projection: CollaborationMemberProjection; original?: CollaborationCoreParticipants<Tx>;
}): CollaborationCoreParticipants<Tx> {
  const { original, customer, projection, crm, manifests, access } = input;
  if (projection.coreId !== "multimodal" || projection.containerType !== "enterprise" || projection.objectType !== "party"
    || !isDeepStrictEqual(projection.fields, ["legalName", "entityKind"]) || customer.coreId !== projection.coreId
    || customer.objectType !== projection.objectType || customer.implementationVersion !== projection.implementationVersion
    || crm.coreId !== "crm" || crm.objectType !== "customer") throw new Error("所选 Core 未提供同版企业客户映射参加者");
  const definition: CollaborationDefinition = { id: "multimodal.customer-link", version: 1, title: "物流企业客户关联",
    mode: "mapping_only", steps: [], source: { ...projection, fields: [...projection.fields] },
    target: { coreId: crm.coreId, implementationVersion: crm.implementationVersion, objectType: crm.objectType,
      lookup: "customers", fields: ["name", "kind"] } };
  const registry = registerCoreCollaborations({ manifests, events: input.automation.events, actions: input.automation.actions,
    definitions: [...original?.registry.entries ?? [], definition] });
  const objects = [...original?.objects ?? []];
  // 三 Core 复用原服务跟进所持的同一 CRM 参加者，不接受同名不同实例。
  if (!objects.includes(crm)) objects.push(crm);
  objects.push(customer);
  const required = ["crm:customer:read", "crm:customer-field-name:read", "multimodal:enterprise:read", "multimodal:parties:read"];
  return { registry, objects, async assertDefinition(tx, user, selected, purpose) {
    if (selected.id !== definition.id && original) return original.assertDefinition(tx, user, selected, purpose);
    const denied = () => new ForbiddenException("当前成员不可使用物流企业客户关联");
    if (purpose !== "business" || !isDeepStrictEqual(selected, definition) || !user.isActive || user.mustChangePassword
      || user.isSaasAdmin || !["own", "all"].includes(user.dataScope) || user.locationScope?.mode === "selected"
      || required.some(permission => !hasEffectivePermission(user.permissions, permission))) throw denied();
    try {
      for (const coreId of ["crm", "multimodal"]) {
        const manifest = manifests.find(item => item.id === coreId);
        await access.requireMember(tx, user, coreId);
        await access.requireBusinessAdmission(tx, coreId);
        const binding = await access.binding(tx, { tenantId: user.tenantId, coreId });
        if (!binding || binding.container || !manifest || !isCoreVersionSupported(binding.dataVersion, manifest.data.readable)) throw denied();
      }
    } catch (error) {
      if (error instanceof CoreAccessError) throw denied();
      throw error;
    }
  } };
}
