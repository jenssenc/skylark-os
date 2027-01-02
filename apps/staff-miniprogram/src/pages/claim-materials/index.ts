/** 原案件的逐件材料办理。当前页面不持有下载地址，操作和上传失应答各查本人原号。 */
import type { InspectionClaimMaterialCommand, InspectionClaimMaterialsView } from "@rental-os/rental-core/clients/staff";
import { claimMaterials, claims } from "../../api/claim-materials";
import { cachedContext, contextEvents, loadContext } from "../../core/context";
import { describeError } from "../../core/errors";
import { ApiError } from "../../core/http";
import { newKey } from "../../core/keys";
import { can, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { zoneSupported, zonedToInstant } from "../../core/time";
import { confirmDialog } from "../../core/ui";
import { assetPageScopeKey } from "../asset-ledger/exit-operation";
import { canReadClaimMaterials, endMaterialUpload, finishMaterialUpload, handleMaterialOperation, operationId, originalId,
  pendingMaterialOperation, pendingMaterialUpload, uploadMaterial, verifyMaterialUpload } from "./operation";

const labels = { attach: "补件", disclose: "向订单本人披露", withdraw: "停止本人查看" };
const providers = ["employee", "customer", "third_party"] as const;
interface ClaimMaterialsData {
  loading: boolean;
  busy: boolean;
  error: string;
  result: string;
  orderNo: string;
  revision: number;
  canAttach: boolean;
  canDisclose: boolean;
  attachmentStorageUnavailable: boolean;
  cases: string[];
  caseIndex: number;
  sources: string[];
  sourceIndex: number;
  materials: { id: string; title: string; available: boolean; visible: boolean; hash: string; detail: string; history: string[] }[];
  providerLabels: string[];
  providerIndex: number;
  reason: string;
  retention: string;
  date: string;
  time: string;
  zone: string;
  preview: string;
  image: string;
  operation: string;
  pending: string;
  uploadKey: string;
  uploaded: string;
  uploadReady: boolean;
}
const initial = (): ClaimMaterialsData => ({ loading: true, busy: false, error: "", result: "", orderNo: "", revision: 0, canAttach: false, canDisclose: false,
  attachmentStorageUnavailable: false,
  cases: [], caseIndex: -1, sources: [], sourceIndex: -1, materials: [],
  providerLabels: ["员工", "客户提供", "第三方提供"], providerIndex: 0, reason: "", retention: "", date: "", time: "", zone: "",
  preview: "", image: "", operation: "", pending: "", uploadKey: "", uploaded: "", uploadReady: false });

Page({
  behaviors: [themeBehavior], data: initial(), id: "", caseId: "", shown: false, epoch: 0, scope: "",
  view: undefined as InspectionClaimMaterialsView | undefined, caseIds: [] as string[],
  offSession: undefined as (() => void) | undefined, offContext: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) { this.id = query.id ?? ""; this.caseId = query.caseId ?? ""; },
  onShow() { this.shown = true; void this.load(); },
  onHide() { this.shown = false; this.clear(); },
  onUnload() { this.shown = false; this.clear(); },
  clear() {
    this.clearImage();
    this.epoch++; this.scope = ""; this.view = undefined; this.caseIds = [];
    this.offSession?.(); this.offContext?.(); this.offSession = undefined; this.offContext = undefined;
    this.setData(initial());
  },
  current(epoch?: number) {
    return this.shown && (epoch === undefined || epoch === this.epoch) && !!this.scope && this.scope === assetPageScopeKey() && canReadClaimMaterials();
  },
  recovery() {
    if (!this.caseId) return;
    const ref = pendingMaterialOperation(this.id, this.caseId), upload = pendingMaterialUpload(this.id, this.caseId);
    this.setData({ pending: ref?.operationId ?? "", operation: ref?.operationId ?? this.data.operation,
      uploadKey: upload?.operationKey ?? "", uploaded: upload?.fileAssetId ?? "", uploadReady: !!upload?.completed });
  },
  fail(error: unknown, epoch: number) {
    if (!this.shown || epoch !== this.epoch) return;
    this.clearImage();
    const message = describeError(error).message;
    if (!this.current() || error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      this.clear();
      this.setData({ loading: false, error: message });
      return;
    }
    this.setData({ busy: false, loading: false, error: message, preview: "", image: "" });
    try { this.recovery(); } catch { this.setData({ error: "原材料操作无法核对，请保留本机记录。" }); }
  },
  async load(result = "") {
    this.clear(); const epoch = this.epoch;
    try {
      if (!originalId.test(this.id) || !canReadClaimMaterials()) throw new Error("请从获权原订单进入检查材料");
      await loadContext();
      if (!this.shown || epoch !== this.epoch) return;
      this.scope = assetPageScopeKey() ?? "";
      if (!this.current(epoch)) throw new Error("当前员工或经营范围已变化");
      const changed = () => { if (!this.current(epoch)) this.fail(new Error("本人或地点范围已变化，请重新读取"), epoch); };
      this.offSession = sessionEvents.on(changed); this.offContext = contextEvents.on(changed);
      const original = pendingMaterialOperation(this.id) ?? pendingMaterialUpload(this.id);
      if (!this.caseId && original) this.caseId = original.caseId;
      this.recovery();
      const book = await claims.detail(this.id);
      if (!this.current(epoch)) return;
      if (book.orderId !== this.id || !Array.isArray(book.cases)) throw new Error("原订单案件无法核对");
      this.caseIds = book.cases.map(item => item.id);
      if (!this.caseId) this.caseId = this.caseIds[0] ?? "";
      const index = this.caseIds.indexOf(this.caseId);
      this.setData({ loading: false, orderNo: book.orderNo, caseIndex: index,
        cases: book.cases.map((item, i) => "案件 " + (i + 1) + " · " + (item.state === "open" ? "办理中" : "已结") + " · " + item.id) });
      if (index < 0) {
        if (this.caseId) throw new Error("原案件不在当前可读范围，请核对案件编号");
        return;
      }
      const view = await claimMaterials.detail(this.id, this.caseId);
      if (!this.current(epoch)) return;
      if (view.orderId !== this.id || view.caseId !== this.caseId) throw new Error("原案件材料范围已变化");
      const upload = pendingMaterialUpload(this.id, this.caseId);
      const sourceIndex = upload?.orderId === this.id && upload.caseId === this.caseId
        ? view.sources.findIndex(source => JSON.stringify(source) === JSON.stringify(upload.source)) : view.sources.length === 1 ? 0 : -1;
      if (upload?.orderId === this.id && upload.caseId === this.caseId && sourceIndex < 0)
        throw new Error("原上传对应的检查或地点已变化，请保留原上传号并核对案件");
      this.view = view;
      this.setData({ revision: view.revision, canAttach: view.canAttach && can("rental-core:claim:manage"),
        canDisclose: view.canDisclose && can("rental-core:claim:manage") && can("rental-core:claim:disclose"), result,
        attachmentStorageUnavailable: view.attachmentStorageUnavailable === true,
        sources: view.sources.map(item => (item.stage === "pickup" ? "领取" : "归还") + "检查 " + item.source.inspectionId
          + " · 异常 " + (item.source.exceptionIndex + 1)), sourceIndex,
        materials: view.materials.map((item, i) => ({ id: item.materialId, title: "材料 " + (i + 1) + " · " + (item.kind === "original" ? "原检查" : "补件"),
          available: item.available, visible: item.visibility === "order_customer", hash: item.contentHash ?? "",
          detail: [item.available ? "原件可核" : "原件待核", item.visibility === "order_customer" ? "已向订单本人披露" : "内部",
            "检查 " + item.source.inspectionId + " · 异常 " + (item.source.exceptionIndex + 1),
            item.uploadedAt && "上传 " + item.uploadedAt, item.occurredAt && "发生 " + item.occurredAt,
            item.retentionBasis && "保留依据 " + item.retentionBasis].filter(Boolean).join("\n"),
          history: item.history.map(row => "修订 " + row.revision + " · " + labels[row.action] + " · " + row.recordedAt + "\n" + row.reason) })) });
      this.sourceZone(); this.recovery();
    } catch (error) { this.fail(error, epoch); }
  },
  sourceZone() {
    const source = this.view?.sources[this.data.sourceIndex];
    this.setData({ zone: cachedContext()?.locations.find(item => item.id === source?.locationId)?.timezone ?? "" });
  },
  refresh() { if (!this.data.busy) void this.load(); },
  selectCase(event: WechatMiniprogram.PickerChange) {
    if (!this.current() || this.data.busy) return;
    const selected = this.caseIds[Number(event.detail.value)];
    if (selected && selected !== this.caseId) { this.caseId = selected; void this.load(); }
  },
  field(event: WechatMiniprogram.Input | WechatMiniprogram.PickerChange) {
    if (!this.current() || this.data.busy) return;
    const name = String(event.currentTarget.dataset.name ?? ""), value = String(event.detail.value ?? "");
    if (name === "sourceIndex") {
      if (this.data.uploadKey || this.data.pending) return;
      const index = Number(value);
      if (this.view?.sources[index]) { this.setData({ sourceIndex: index, date: "", time: "" }); this.sourceZone(); }
    } else if (name === "providerIndex") {
      const index = Number(value);
      if (providers[index]) this.setData({ providerIndex: index });
    } else if (["reason", "retention", "date", "time", "operation"].includes(name)) this.setData({ [name]: value });
  },
  clearTime() { if (this.current() && !this.data.busy) this.setData({ date: "", time: "" }); },
  async preview(event: WechatMiniprogram.TouchEvent) {
    if (!this.current() || this.data.busy) return;
    const item = this.view?.materials.find(row => row.materialId === event.currentTarget.dataset.id && row.available);
    if (!item) return;
    const epoch = this.epoch, selected = this.data.preview === item.materialId;
    this.clearImage(); this.setData({ error: "" });
    if (selected) return;
    this.setData({ busy: true });
    try {
      const bytes = await claimMaterials.content(this.id, this.caseId, item.materialId);
      if (!this.current(epoch)) return;
      if (bytes.byteLength !== item.sizeBytes || !item.mediaType || !["image/png", "image/jpeg"].includes(item.mediaType))
        throw new Error("原材料格式或内容已变化");
      this.setData({ preview: item.materialId, image: wx.createBufferURL(bytes) });
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  clearImage() {
    if (this.data.image) wx.revokeBufferURL(this.data.image);
    this.setData({ image: "", preview: "" });
  },
  imageError() { this.clearImage(); this.setData({ error: "图片暂不可显示，请重新读取。" }); },
  async choosePhoto() {
    if (!this.current() || !this.data.canAttach || this.data.busy || this.data.pending || this.data.uploadKey) return;
    const source = this.view?.sources[this.data.sourceIndex];
    if (!source) { this.setData({ error: "请先选择本案原检查异常" }); return; }
    let epoch = this.epoch;
    const scope = this.scope, orderId = this.id, caseId = this.caseId;
    this.setData({ busy: true, error: "" });
    try {
      const chosen = await new Promise<WechatMiniprogram.ChooseImageSuccessCallbackResult>((resolve, reject) =>
        wx.chooseImage({ count: 1, sizeType: ["compressed"], sourceType: ["camera", "album"], success: resolve, fail: reject }));
      // 相机可能使页面隐藏。返回后须重读同一主体和原案件，才能继续原选择的上传。
      if (!this.shown || scope !== assetPageScopeKey() || orderId !== this.id || caseId !== this.caseId) return;
      if (!this.current(epoch)) { await this.load(); epoch = this.epoch; }
      if (!this.current(epoch)) return;
      if (!this.data.canAttach || !this.view?.sources.some(row => JSON.stringify(row) === JSON.stringify(source)))
        throw new Error("原异常或补件权限已变化，请重新选择");
      this.setData({ busy: true });
      const local = chosen.tempFiles[0];
      const info = await new Promise<WechatMiniprogram.GetImageInfoSuccessCallbackResult>((resolve, reject) =>
        wx.getImageInfo({ src: local.path, success: resolve, fail: reject }));
      if (!this.current(epoch)) return;
      const mediaType = info.type === "png" ? "image/png" : ["jpg", "jpeg"].includes(info.type) ? "image/jpeg" : "";
      if (!mediaType || local.size < 1 || local.size > 20971520) throw new Error("请选择不超过 20MB 的 PNG 或 JPEG 照片");
      await uploadMaterial(() => this.current(epoch), this.id, this.caseId, source, { path: local.path, size: local.size,
        fileName: "claim-material." + (mediaType === "image/png" ? "png" : "jpg"), mimeType: mediaType });
      if (this.current(epoch)) { this.recovery(); this.setData({ result: "原上传已完成，请核对来源和保留依据后关联本案。" }); }
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async recoverUpload() {
    if (!this.current() || this.data.busy || !this.data.uploadKey) return;
    const epoch = this.epoch; this.setData({ busy: true, error: "" });
    try {
      await verifyMaterialUpload(() => this.current(epoch), this.id, this.caseId);
      if (this.current(epoch)) { this.recovery(); this.setData({ result: this.data.canAttach
        ? "原上传已核验，可继续关联本案。" : "原上传已核验，请在原案件恢复补件条件后核对关联。" }); }
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async endUpload() {
    if (!this.current() || this.data.busy || this.data.pending || !this.data.uploadKey) return;
    const epoch = this.epoch;
    this.setData({ busy: true, error: "" });
    try {
      const confirmed = await confirmDialog({ title: "结束本次待关联选择", content: "先核原上传终态。原文件继续保留，本次结束后可重新选择材料。" });
      if (!confirmed || !this.current(epoch)) return;
      await endMaterialUpload(() => this.current(epoch), this.id, this.caseId);
      if (this.current(epoch)) { this.recovery(); this.setData({ result: "原上传终态已核对，本次待关联选择已结束。" }); }
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async submit(event: WechatMiniprogram.TouchEvent) {
    const view = this.view, action = event.currentTarget.dataset.action as InspectionClaimMaterialCommand["action"];
    if (!view || !this.current() || this.data.busy || this.data.pending
      || !(action === "attach" ? this.data.canAttach : this.data.canDisclose)) return;
    const reason = this.data.reason.trim();
    if (!reason) { this.setData({ error: "请填写本次办理原因" }); return; }
    const epoch = this.epoch;
    this.setData({ busy: true, error: "" });
    try {
      const common = { operationId: newKey("claim-material"), expectedRevision: view.revision, sourceVersion: view.sourceVersion, reason, confirmed: true as const };
      let command: InspectionClaimMaterialCommand;
      if (action === "attach") {
        const upload = pendingMaterialUpload(this.id, this.caseId), retentionBasis = this.data.retention.trim();
        if (!upload?.completed || !upload.fileAssetId || upload.orderId !== this.id || upload.caseId !== this.caseId || !retentionBasis)
          throw new Error("请先核验原上传并填写保留依据");
        const { date, time, zone } = this.data;
        if (!!date !== !!time || date && !zone) throw new Error("请完整选择发生日期、时间及原地点时区，缺证时可留空");
        if (date && !zoneSupported(zone)) throw new Error("当前设备不能核对该地点时区，请保留未核实时间并从支持的原入口办理");
        command = { ...common, action, source: upload.source.source, fileAssetId: upload.fileAssetId,
          providedBy: providers[this.data.providerIndex], retentionBasis, occurredAt: date ? zonedToInstant(date, time, zone) : null };
      } else {
        const item = view.materials.find(row => row.materialId === event.currentTarget.dataset.id);
        if (!this.data.canDisclose || !item || action !== "disclose" && action !== "withdraw") throw new Error("缺少该件材料的披露权限");
        if (action === "disclose" && (this.data.preview !== item.materialId || !this.data.image || !item.contentHash))
          throw new Error("请先查看这一件原图，核对将向订单本人披露的内容");
        command = action === "disclose" ? { ...common, action, materialId: item.materialId, contentHash: item.contentHash!, recipient: "order_customer" }
          : { ...common, action, materialId: item.materialId };
      }
      const confirmed = await confirmDialog({ title: labels[action], confirmText: "确认", content: this.data.orderNo + "\n"
        + (action === "attach" ? "补件仅关联本案，初始为内部可见。" : action === "disclose"
          ? "仅向原订单本人开放当前这一件材料。\n摘要 " + ("contentHash" in command ? command.contentHash : "") : "停止订单本人后续读取这一件材料。") + "\n" + reason });
      if (!confirmed || !this.current(epoch)) return;
      const receipt = await handleMaterialOperation(() => this.current(epoch), this.id, this.caseId, command);
      if (!this.current(epoch)) return;
      if (receipt.status === "committed" && action === "attach") finishMaterialUpload(this.id, this.caseId);
      await this.load(receipt.status === "committed" ? labels[action] + "已登记 · 修订 " + receipt.revision : receipt.message);
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  },
  async original() {
    if (!this.current() || this.data.busy || !operationId.test(this.data.operation.trim()) || !this.caseId) return;
    const epoch = this.epoch, id = this.data.operation.trim();
    this.setData({ busy: true, error: "" });
    try {
      const before = pendingMaterialOperation(this.id, this.caseId);
      const result = await handleMaterialOperation(() => this.current(epoch), this.id, this.caseId, id);
      if (!this.current(epoch)) return;
      if (result.status === "committed" && before?.action === "attach") finishMaterialUpload(this.id, this.caseId);
      await this.load(result.status === "committed" ? labels[result.action] + "原结果已核对 · 修订 " + result.revision : result.message);
    } catch (error) { this.fail(error, epoch); }
    finally { if (this.current(epoch)) this.setData({ busy: false }); }
  }
});
