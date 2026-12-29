/** 逐合同核作业凭据。只回传当前企业可查的原记录和结论，现场原件仍归交接域。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { compare, decimal } from "../../billing/decimal";
import { MultimodalError } from "../../contracts";
import { HandoverRecordSchema, type Handover, type HandoverRecord, type PickupHandover, type Quality } from "../../handovers/contracts";
import type { MultimodalHandoversService } from "../../handovers/service";
import type { StationTask } from "../../handovers/station-contracts";
import type { Order } from "../../orders/contracts";
import type { CloseoutWorkItem } from "../contracts";
import { settlementConflict } from "../ledger";
import type { CloseoutDetailsContext } from "./ports";

type WorkRecord = Exclude<HandoverRecord, { kind: "station" }>;
type WorkSource = Pick<MultimodalHandoversService, "assertReadIn" | "weighing">;
type Conclusion = Pick<CloseoutWorkItem, "topic" | "role" | "status" | "basis" | "next">;

function belongs(order: Order, record: WorkRecord) {
  const value = record.value;
  if (value.tenantId !== order.tenantId || value.state === "draft") return false;
  if (value.orderId === order.id) return value.enterpriseId === order.enterpriseId;
  // 跨合同只认本段企业实际承接的公开交接或本企业经营的作业。
  if (!order.projectScope || !("projectTransfer" in value) || !value.projectTransfer) return false;
  const transfer = value.projectTransfer;
  if (transfer.source.projectId !== order.projectScope.projectId || transfer.source.orderId !== value.orderId
    || transfer.receiver.projectId !== order.projectScope.projectId || transfer.receiver.orderId !== order.id
    || transfer.receiverEnterpriseId !== order.enterpriseId) return false;
  if (record.kind === "handover") return !!record.value.submittedAt && record.value.receiverEnterpriseId === order.enterpriseId;
  return value.operatorEnterpriseId === order.enterpriseId;
}

function stamp(record: WorkRecord, conclusion: Conclusion): CloseoutWorkItem {
  const { id, revision, state, updatedAt } = record.value;
  return { id, revision, state, updatedAt, kind: record.kind, ...conclusion };
}

function transfer(value: Handover | PickupHandover): Conclusion {
  const topic = "transfer";
  if (value.state === "submitted") return { topic, role: "receiver", status: "pending", basis: "已交出，接收方尚未决定", next: "核实本批交出行并办理接收" };
  if (value.state === "correction_requested") return { topic, role: "receiver", status: "pending", basis: "交接更正待处理", next: "核对原实收与下游领用" };
  if (value.state !== "confirmed") return { topic, role: "sender", status: "superseded",
    basis: value.state === "reversed" ? "更正已撤回原实收" : value.state === "rejected" ? "接收方已拒绝" : "原方撤回交接" };
  const accepted = new Set(value.accepted.map(row => row.positionId));
  if (!value.submittedBy || !value.submittedAt || !value.decidedBy || !value.decidedAt || !value.receivedAt || !value.decisionEvidence
    || accepted.size !== value.accepted.length || accepted.size !== value.lines.length || value.lines.some(line => !accepted.has(line.positionId)))
    return { topic, role: "receiver", status: "review", basis: "双方办理或实收行缺少依据", next: "核对交接双方凭据和逐行实收" };
  const differences = value.accepted.filter(line => line.difference !== "none").length;
  const signature = "externalSignature" in value && value.externalSignature ? "外部签署" : "双方办理";
  return { topic, role: "receiver", status: "matched", basis: `${signature} · 实收 ${accepted.size} 行，差异 ${differences} 行` };
}

async function weighing(context: CloseoutDetailsContext, enterpriseId: string, service: WorkSource, value: Handover): Promise<Conclusion> {
  const count = value.lines.filter(line => line.originWeighing).length;
  const topic = "weighing", role = "receiver";
  if (value.state !== "confirmed") return { topic, role, status: "pending", basis: `原发磅单 ${count} 行`, next: "核对接收复磅与原件" };
  try {
    if (await service.weighing.reviewedPairsIn(context, enterpriseId, value)) {
      const differences = value.weighingComparisons?.filter(row => row.comparison.assessment !== "within_contract_tolerance").length ?? 0;
      return { topic, role, status: "matched", basis: `原发及复磅原件 ${count} 对，超差或容差待核 ${differences} 行` };
    }
  } catch (error) {
    if (!(error instanceof MultimodalError) || !["not_found", "denied", "state_conflict"].includes(error.code)) throw error;
  }
  return { topic, role, status: "review", basis: "原发与复磅文件未能按原版本配对", next: "复核双方磅单、货物位置和文件读权" };
}

function inspection(value: Quality, recorded: Quality[]): Conclusion {
  const topic = "inspection", role = "inspection";
  if (!value.recordedAt || !value.evaluation) return { topic, role, status: "review", basis: "缺少检验结论", next: "核对原样本与标准" };
  if (value.evaluation.outcome === "passed" && ["released_after_recheck", "not_required"].includes(value.isolation))
    return { topic, role, status: "matched", basis: value.isolation === "released_after_recheck" ? "原隔离量复检通过并解除" : "检验通过，无需隔离" };
  const successors = recorded.filter(next => next.previousQualityId === value.id && next.rootQualityId === value.rootQualityId
    && next.positionId === value.positionId && next.sourceHoldId === value.holdId && !!value.holdId
    && compare(decimal(next.quantity), decimal(value.quantity)) === 0 && Date.parse(next.performedAt) > Date.parse(value.performedAt));
  if (successors.length === 1) return { topic, role, status: "superseded", basis: "已沿原隔离量复检，请查后继记录" };
  return { topic, role, status: "review", basis: "隔离量尚缺明确复检结论", next: "按原检验和隔离量复检" };
}

function stationWork(value: StationTask): Conclusion {
  const topic = "work", role = "station";
  const name = { load: "装载", unload: "卸货", rework: "返工", sort: "分拣", pack: "包装" }[value.process];
  const latest = value.occurrences.at(-1);
  if (value.state === "cancelled") return latest?.action === "cancel"
    ? { topic, role, status: "superseded", basis: `${name}已取消，保留 ${value.completed.length} 行实际进度` }
    : { topic, role, status: "review", basis: `${name}取消凭据待核`, next: "核对原取消依据和保留进度" };
  if (value.state !== "completed") return { topic, role, status: "pending", basis: `${name}尚未完成`, next: "核对排程、在办量及后续作业" };
  const amounts = new Map(value.completed.map(item => [item.positionId, item.quantity]));
  if (latest?.action !== "complete" || !value.safetyReview || amounts.size !== value.completed.length
    || amounts.size !== value.lines.length || value.lines.some(line => {
      const amount = amounts.get(line.positionId);
      return !amount || compare(decimal(amount), decimal(line.quantity)) !== 0;
    })) return { topic, role, status: "review", basis: `${name}完工量或原作业凭据待核`, next: "核对逐行完成量与最后一次完工记录" };
  return { topic, role, status: "matched", basis: `${name}完工 ${amounts.size} 行${value.scheduleStatus === "overrun" ? "，曾超出排程" : ""}` };
}

export async function workMaterialsIn(context: CloseoutDetailsContext, order: Order, service?: WorkSource) {
  if (!service || context.access.operationsRead || !context.access.handoverPermissions?.includes("handovers:read")) return;
  const repo = context.store.handovers, projectId = order.projectScope?.projectId;
  const records: WorkRecord[] = [], items: CloseoutWorkItem[] = [];
  for (const kind of ["handover", "pickup_handover", "quality", "stay", "task"] as const) {
    const rows = await repo.records(order.id, kind);
    if (projectId && (kind === "handover" || kind === "stay" || kind === "task")) {
      const project = await repo.projectRecords(projectId, kind);
      rows.push(...project.filter(value => value.orderId !== order.id));
    }
    for (const value of rows) {
      const record = HandoverRecordSchema.parse({ kind, value });
      if (record.kind === "station" || !belongs(order, record)) continue;
      await service.assertReadIn(context, record, order.enterpriseId);
      const saved = await repo.version(kind, value.id, value.revision);
      if (!saved || requestFingerprint(record.value) !== requestFingerprint(saved)) settlementConflict("交接或场站材料缺少准确的历史修订");
      records.push(record);
    }
  }
  const inspections = records.flatMap(record => record.kind === "quality" ? [record.value] : []);
  for (const record of records) {
    if (record.kind === "handover" || record.kind === "pickup_handover") {
      items.push(stamp(record, transfer(record.value)));
      if (record.kind !== "handover" || !["confirmed", "submitted", "correction_requested"].includes(record.value.state)) continue;
      const value = record.value;
      if (value.lines.some(line => line.originWeighing) || value.weighingComparisons?.length || value.accepted.some(row => row.receiptFileId))
        items.push(stamp(record, await weighing(context, order.enterpriseId, service, value)));
      if (value.wholeBoxTransfer) {
        const boxes = value.wholeBoxTransfer.boxes;
        const missing = boxes.filter(row => !row.received).length;
        items.push(stamp(record, { topic: "box", role: "receiver", status: missing ? "pending" : "matched",
          basis: `整箱 ${boxes.length} 箱，已回传验封 ${boxes.length - missing} 箱`, ...(missing ? { next: "核对原装箱清单及双方验封记录" } : {}) }));
      }
    } else if (record.kind === "quality") items.push(stamp(record, inspection(record.value, inspections)));
    else if (record.kind === "task") items.push(stamp(record, stationWork(record.value)));
    else if (record.kind === "stay") {
      const released = record.value.state === "released" && !!record.value.releasedAt;
      items.push(stamp(record, { topic: "storage", role: "station", status: released ? "matched" : "pending",
        basis: released ? "原存储承诺已释放" : record.value.receivedAt ? "已接收，库位尚未释放" : "存储预留待核销",
        ...(released ? {} : { next: "核查实际在库、后续作业及释放记录" }) }));
    }
  }
  return { items };
}

/** 历史报告按原版本回查，重新核定当前读取权，不要求旧版等同当前办理状态。 */
export async function assertWorkReadIn(context: CloseoutDetailsContext, order: Order, items: CloseoutWorkItem[], service?: WorkSource) {
  if (!items.length) return;
  const deny = (): never => { throw new MultimodalError("denied", "当前不可读取本合同原作业材料"); };
  if (!service || context.access.operationsRead || !context.access.handoverPermissions?.includes("handovers:read")) return deny();
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.kind}/${item.id}/${item.revision}/${item.state}/${item.updatedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const current = await context.store.handovers.get(item.kind, item.id);
    const original = await context.store.handovers.version(item.kind, item.id, item.revision);
    if (!current || current.id !== item.id || !original || original.id !== item.id || original.revision !== item.revision
      || original.state !== item.state || original.updatedAt !== item.updatedAt) return deny();
    const active = HandoverRecordSchema.parse({ kind: item.kind, value: current });
    const saved = HandoverRecordSchema.parse({ kind: item.kind, value: original });
    if (active.kind === "station" || saved.kind === "station" || !belongs(order, active) || !belongs(order, saved)) return deny();
    await service.assertReadIn(context, active, order.enterpriseId);
  }
}
