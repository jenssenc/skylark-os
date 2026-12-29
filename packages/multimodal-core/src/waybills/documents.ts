/** 原始承运单据据实登记并逐运单分配；内部编号不冒充铁路、水路或航空正式签发。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { TransportDocumentCarriage } from "../transport-plans/contracts";
import type { WaybillsContext } from "./ports";
import type { MultimodalWaybillsService } from "./service";
import { add, compare, decimal } from "../billing/decimal";
import { planConflict, positive, sumQuantity } from "../transport-plans/rules";
import { RegisterCarrierDocument, type CarrierDocument } from "./contracts";
import { WaybillsWorkflow } from "./context";

/** 单证登记仅选择当前可读的本合同正向运单。本方登记的承运原件按运单投影，受托企业的内部凭证另由该方办理。 */
export async function documentCarriageIn(service: MultimodalWaybillsService, context: WaybillsContext, enterpriseId: string, orderId: string) {
  const rows: TransportDocumentCarriage[] = [];
  if (!context.access.waybillPermissions.includes("waybills:read")) return rows;
  const repository = context.store.waybills;
  for (const bill of await repository.waybills({ orderId })) {
    if (bill.reverseExecution || ["draft", "deleted", "cancelled"].includes(bill.state)) continue;
    if (bill.orderId !== orderId || bill.enterpriseId !== enterpriseId || bill.tenantId !== context.access.tenantId)
      planConflict("单证关联运单不属于本合同");
    await service.assertReadIn(context, enterpriseId, { kind: "waybill", value: bill });
    const saved = await repository.version("waybill", bill.id, bill.revision);
    if (!saved || requestFingerprint(saved) !== requestFingerprint(bill)) planConflict("运单原修订不一致");
    const originals: TransportDocumentCarriage["originals"] = [];
    const owned = bill.operatorEnterpriseId === enterpriseId ? await repository.documents({ waybillId: bill.id }) : [];
    for (const doc of owned) {
      if (doc.operatorEnterpriseId !== enterpriseId || doc.mode !== bill.mode || !doc.allocations.some(row => row.waybillId === bill.id))
        planConflict("原承运单与本合同运单不符");
      await service.assertReadIn(context, enterpriseId, { kind: "document", value: doc });
      const original = await repository.version("document", doc.id, doc.revision);
      if (!original || requestFingerprint(original) !== requestFingerprint(doc)) planConflict("原承运单修订不一致");
      originals.push({ id: doc.id, revision: doc.revision, number: doc.number, issuer: doc.issuer, issuedAt: doc.issuedAt,
        lines: doc.allocations.filter(row => row.waybillId === bill.id).flatMap(row => row.cargo.map(line => line.lineId)) });
    }
    rows.push({ id: bill.id, revision: bill.revision, number: bill.number, lines: bill.cargo.map(line => line.lineId),
      originals: originals.sort((a, b) => a.id.localeCompare(b.id)) });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export class WaybillDocuments {
  constructor(readonly workflow: WaybillsWorkflow) {}
  register(principal: CorePrincipal, enterpriseId: string, input: unknown) {
    const command = RegisterCarrierDocument.parse(input), { workflow } = this;
    return workflow.change(principal, enterpriseId, "waybills:execute", "register_document", null, command, false, async context => {
      if (Date.parse(command.issuedAt) > workflow.clock().getTime() || new Set(command.allocations.map(value => value.waybillId)).size !== command.allocations.length) planConflict("原单签发时间或分配运单重复");
      const types = { road: ["road_original", "related"], rail: ["rail_original", "related"], water: ["water_original", "related"], air: ["air_master", "air_house", "related"] };
      if (!types[command.mode].includes(command.documentType)) planConflict("原承运单据类型与运输方式不符");
      for (const allocation of command.allocations) {
        const bill = await workflow.get(context, "waybill", allocation.waybillId);
        if (bill.operatorEnterpriseId !== enterpriseId || bill.mode !== command.mode || ["draft", "deleted", "cancelled"].includes(bill.state)) planConflict("原承运单据只能关联本方已办理的真实运单");
        if (new Set(allocation.cargo.map(value => value.lineId)).size !== allocation.cargo.length) planConflict("同一外部单据分配不能重复货物行");
        // 租户写锁内累计同类承运原单。随附资料不占量，航空分单另按主单余额校验。
        const originals = command.documentType === "related" || command.documentType === "air_house" ? []
          : await context.store.waybills.documents({ waybillId: bill.id });
        const assigned = originals.filter(doc => doc.documentType === command.documentType)
          .flatMap(doc => doc.allocations.filter(row => row.waybillId === bill.id).flatMap(row => row.cargo));
        for (const cargo of allocation.cargo) {
          positive(cargo.quantity, cargo.unit); const original = bill.cargo.find(value => value.lineId === cargo.lineId && value.unit === cargo.unit);
          const previous = assigned.filter(row => row.lineId === cargo.lineId);
          if (previous.some(row => row.unit !== cargo.unit)) planConflict("该运单行已有不同单位的原单分配，请先核准计量依据");
          const used = sumQuantity(previous, row => row.quantity);
          if (!original || compare(add(used, decimal(cargo.quantity)), decimal(original.quantity)) > 0)
            planConflict("同类原单累计分配量超出本内部运单对应货物量");
        }
      }
      if (command.documentType === "air_house") {
        const parent = command.parentDocumentId ? await workflow.get(context, "document", command.parentDocumentId) : undefined;
        if (!parent || parent.operatorEnterpriseId !== enterpriseId || parent.documentType !== "air_master") planConflict("航空分单须关联本方真实主单");
        const siblings = await context.store.waybills.documents({ parentDocumentId: parent.id });
        for (const allocation of command.allocations) {
          const original = parent.allocations.find(value => value.waybillId === allocation.waybillId);
          if (!original) planConflict("分航空单不能关联原主单之外的运单");
          for (const cargo of allocation.cargo) {
            const limit = original.cargo.find(value => value.lineId === cargo.lineId && value.unit === cargo.unit);
            const used = sumQuantity(siblings.flatMap(value => value.allocations).filter(value => value.waybillId === allocation.waybillId)
              .flatMap(value => value.cargo).filter(value => value.lineId === cargo.lineId && value.unit === cargo.unit), value => value.quantity);
            if (!limit || compare(add(used, decimal(cargo.quantity)), decimal(limit.quantity)) > 0) planConflict("各航空分单累计分配超过原主单对应货物量");
          }
        }
      } else if (command.parentDocumentId !== null) planConflict("仅航空分单关联主单");
      const { operationId: _operation, ...fields } = command;
      const value: CarrierDocument = { ...fields, ...workflow.stamp(context, enterpriseId), operatorEnterpriseId: enterpriseId, state: "recorded", externalConnection: "not_connected" };
      await context.store.waybills.save({ kind: "document", value }, 0); return workflow.result(context, enterpriseId, command.operationId, "register_document", [{ kind: "document", value }]);
    });
  }
}
