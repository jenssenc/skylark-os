import type { AssetPeriodView, AssetReport } from "@rental-os/rental-core";

/** 仅在重新授权并核对预览后调用，保留服务端完整口径与原币精度。 */
export function downloadAccounting(data: AssetPeriodView | AssetReport) {
  const name = "filter" in data
    ? ["asset-report", data.filter.kind, data.filter.basis, data.filter.fromMonth, data.filter.throughMonth]
    : ["asset-accounting", data.target.kind, data.target.id, data.month];
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name.join("-") + ".json";
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
