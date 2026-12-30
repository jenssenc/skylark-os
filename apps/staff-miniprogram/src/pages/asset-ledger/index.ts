import type { RentalStockLedgerEntry, RentalWorkOrder } from "@rental-os/shared";
import { listStockLedger } from "../../api/assets";
import { listItemGroups } from "../../api/context";
import { listWorkOrders } from "../../api/workOrders";
import { contextEvents, currentLocation, currentLocationLabel, loadContext, terms } from "../../core/context";
import { workOrderStatusLabel, workOrderTypeLabel } from "../../core/labels";
import { blockedState, emptyState, errorState, handleCommonViewAction, loadingState, readyState, type ViewState } from "../../core/page";
import { can, isSignedIn, sessionEvents } from "../../core/session";
import { themeBehavior } from "../../core/theme-behavior";
import { splitInstant } from "../../core/time";
import { ROUTES, buildUrl, relaunch } from "../../core/ui";
import { assetPageScopeKey, canViewExits, type ExitNavigation } from "./exit-operation";

interface LedgerRow { id: string; name: string; action: string; tone: string; location: string; date: string; time: string; quantity: string; reason: string; operator: string; sortAt: number; }

Page({
  behaviors: [themeBehavior],
  data: { view: loadingState() as ViewState, itemGroupId: "", assetId: "", assetLabel: "物品", locationLabel: "", tab: "all",
    canMaintenance: false, canStock: false, canExit: false, exitResume: null as ExitNavigation | null, rows: [] as LedgerRow[] },
  exitReturn: undefined as ExitNavigation | undefined,
  all: [] as RentalStockLedgerEntry[],
  workOrders: [] as RentalWorkOrder[],
  version: 0,
  visible: false,
  offSession: undefined as (() => void) | undefined,
  offLocation: undefined as (() => void) | undefined,
  onLoad(query: Record<string, string>) {
    this.setData({ itemGroupId: query.itemGroupId ?? "", assetId: query.assetId ?? "",
      tab: ["all", "out", "in", "transfer", "maintenance", "exits"].includes(query.tab) ? query.tab : "all" });
  },
  onShow() {
    if (!isSignedIn()) { relaunch(ROUTES.login); return; }
    this.visible = true;
    void this.load();
  },
  onHide() {
    const resume: ExitNavigation | undefined = this.selectComponent("#asset-exits")?.getNavigation?.();
    this.visible = false;
    this.withdraw(loadingState());
    this.exitReturn = resume;
  },
  onUnload() { this.visible = false; this.version++; this.selectComponent("#asset-exits")?.withdraw?.(); this.offSession?.(); this.offLocation?.(); },
  withdraw(view: ViewState) {
    this.version++;
    this.selectComponent("#asset-exits")?.withdraw?.();
    this.offSession?.(); this.offLocation?.();
    this.all = []; this.workOrders = []; this.groupNames.clear();
    this.exitReturn = undefined;
    this.setData({ view, rows: [], canMaintenance: false, canStock: false, canExit: false, exitResume: null, locationLabel: "" });
  },
  async load(force = false) {
    if (!this.visible) return;
    const resume: ExitNavigation | undefined = this.exitReturn ?? this.selectComponent("#asset-exits")?.getNavigation?.();
    this.withdraw(loadingState());
    const attempt = this.version;
    try {
      const context = await loadContext(force);
      if (!this.visible || attempt !== this.version) return;
      const scope = assetPageScopeKey();
      const current = () => this.visible && attempt === this.version && !!scope && scope === assetPageScopeKey() && isSignedIn();
      const changed = () => {
        if (!current()) this.withdraw(blockedState("本人、权限或地点已变化", "请按当前范围重新核对。", "重新读取", "retry"));
      };
      if (!current()) return changed();
      this.offSession = sessionEvents.on(changed);
      this.offLocation = contextEvents.on(changed);
      const canMaintenance = can("rental-core:maintenance:view");
      const canStock = can("rental-core:asset:view", "rental-core:asset:manage");
      // 经营批次按原批次编号定位，不能用库存清单的型号推定批次或单件。
      const canExit = this.data.assetId ? canViewExits("asset") : !this.data.itemGroupId && canViewExits();
      this.setData({ canExit, canStock, canMaintenance, locationLabel: currentLocationLabel(), assetLabel: terms().assetLabel });
      if (this.data.tab === "exits") {
        this.setData({ exitResume: canExit && resume?.scope === scope ? resume : null,
          view: canExit ? readyState() : blockedState("当前范围无法读取退出单", "请核对经营对象和退出权限。", "重新读取", "retry") });
        return;
      }
      if (!canStock || this.data.tab === "maintenance" && !canMaintenance) {
        this.setData({ view: blockedState("当前范围无法读取记录", "请核对库存和维修权限。", "重新读取", "retry") });
        return;
      }
      const [rows, workOrders, groups] = await Promise.all([
        listStockLedger({ itemGroupId: this.data.itemGroupId || undefined, locationId: currentLocation()?.id, limit: 100 }),
        canMaintenance ? listWorkOrders().catch(() => [] as RentalWorkOrder[]) : Promise.resolve([] as RentalWorkOrder[]),
        listItemGroups().catch(() => [])
      ]);
      if (!current()) return;
      this.all = rows;
      const groupNames = new Map(groups.map((row) => [row.id, row.name]));
      const locationIds = new Set(context.currentLocationId ? [context.currentLocationId] : []);
      this.workOrders = workOrders.filter((row) => (!this.data.itemGroupId || row.itemGroupId === this.data.itemGroupId) && (!locationIds.size || locationIds.has(row.locationId)));
      this.groupNames = groupNames;
      this.filter();
    }
    catch (error) { if (attempt === this.version) this.setData({ view: errorState(error) }); }
  },
  groupNames: new Map<string, string>(),
  filter() {
    const timeZone = currentLocation()?.timezone ?? "Asia/Shanghai";
    const stockRows = this.all.filter((row) => {
      if (this.data.tab === "maintenance") return false;
      if (this.data.tab === "all") return true;
      if (this.data.tab === "transfer") return row.operationType === "transfer";
      if (this.data.tab === "out") return row.quantityDelta < 0 && row.operationType !== "transfer";
      return row.quantityDelta > 0 && row.operationType !== "transfer";
    }).map((row) => {
      const { date, time } = splitInstant(row.createdAt, timeZone);
      const labels: Record<RentalStockLedgerEntry["operationType"], string> = { receive: "入库", count_adjustment: "盘点调整", transfer: "转移", consume: "领用", scrap: "报损", retire: "退役", return_transfer: "归还回库", maintenance_quarantine: "维修隔离", maintenance_release: "维修解除", maintenance_write_off: "维修核销" };
      const tone = row.operationType === "transfer" ? "warning" : row.quantityDelta > 0 ? "success" : "danger";
      return { id: row.id, name: row.itemGroupName, action: labels[row.operationType], tone, location: row.locationName, date, time, quantity: `${row.quantityDelta > 0 ? "+" : ""}${row.quantityDelta}`, reason: row.reason, operator: row.operator, sortAt: Date.parse(row.createdAt) || 0 };
    });
    const maintenanceRows: LedgerRow[] = this.data.canMaintenance && ["all", "maintenance"].includes(this.data.tab) ? this.workOrders.map((row) => {
      const location = currentLocation();
      const { date, time } = splitInstant(row.createdAt, location?.timezone ?? "Asia/Shanghai");
      return { id: `work-order-${row.id}`, name: this.groupNames.get(row.itemGroupId) ?? this.data.assetLabel, action: workOrderTypeLabel(row.type), tone: row.status === "completed" ? "success" : "warning", location: location?.name ?? this.data.locationLabel, date, time, quantity: `×${row.quantity}`, reason: `${workOrderStatusLabel(row.status)} · ${row.reason}`, operator: row.assigneeName ?? "", sortAt: Date.parse(row.createdAt) || 0 };
    }) : [];
    const rows = [...stockRows, ...maintenanceRows].sort((a, b) => b.sortAt - a.sortAt);
    const emptyTitle = this.data.tab === "maintenance" ? "暂无维护记录" : "暂无出入库记录";
    this.setData({ rows, view: rows.length ? readyState() : emptyState(emptyTitle, "调整筛选条件或稍后再试") });
  },
  exitEditing() {
    const panel = this.selectComponent("#asset-exits");
    return panel?.hasPendingEdit?.() === true;
  },
  onTab(event: WechatMiniprogram.TouchEvent) {
    const tab = String(event.currentTarget.dataset.tab);
    if (tab === this.data.tab || this.exitEditing() || tab === "exits" && !this.data.canExit || tab === "maintenance" && !this.data.canMaintenance) return;
    const reload = this.data.tab === "exits" || tab === "exits" || this.data.view.status === "blocked" || this.data.view.status === "error";
    this.setData({ tab });
    if (reload) void this.load();
    else this.filter();
  },
  onViewAction() {
    const { itemGroupId, assetId, tab } = this.data;
    if (!handleCommonViewAction(this.data.view, { redirect: buildUrl(ROUTES.assetLedger, { itemGroupId, assetId, tab }) })) void this.load(true);
  },
  onPullDownRefresh() {
    if (this.exitEditing()) { wx.stopPullDownRefresh(); return; }
    this.load(true).finally(() => wx.stopPullDownRefresh());
  }
});
