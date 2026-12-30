/** 合作供给 SDK。宿主维持当前会话与空间代次，失联后由 original 读取同一操作号。 */
import type { PartnerAgreement, PartnerCommand, PartnerList, PartnerListQuery, PartnerOperation, PartnerPreview } from "./partner-assets";

export interface RentalPartnerClientPorts {
  request<T>(path: string, options: { method: "GET" | "POST"; data?: PartnerCommand; query?: Record<string, string | undefined>;
    scope: "workspace"; idempotencyKey?: string; replayAfterRefresh: false }): Promise<T>;
  contextVersion(): number;
  staleContext(): Error;
}
export function createRentalPartnerClient(ports: RentalPartnerClientPorts) {
  const base = "/rental/v1/partner-agreements";
  const agreement = (id: string) => base + "/" + encodeURIComponent(id);
  async function call<T>(path: string, matches: (value: T) => boolean, query?: Record<string, string | undefined>, data?: PartnerCommand) {
    const version = ports.contextVersion();
    const value = await ports.request<T>(path, { method: data ? "POST" : "GET", scope: "workspace", query, data,
      idempotencyKey: data?.operationId, replayAfterRefresh: false });
    if (version !== ports.contextVersion() || !value || !matches(value)) throw ports.staleContext();
    return value;
  }
  return {
    list(query: PartnerListQuery = {}) {
      return call<PartnerList>(base, value => Array.isArray(value.rows), { ...query });
    },
    detail(id: string) {
      return call<PartnerAgreement>(agreement(id), value => value.id === id && value.revision > 0);
    },
    preview(id: string, month: string) {
      return call<PartnerPreview>(agreement(id) + "/preview", value => value.month === month && !!value.previewToken, { month });
    },
    command(id: string, input: PartnerCommand) {
      const { operationId, action } = input;
      return call<PartnerOperation>(agreement(id) + "/commands", value => value.status === "unknown"
        || value.id === id && value.action === action && value.operationId === operationId, undefined, input);
    },
    original(id: string, operationId: string) {
      return call<PartnerOperation>(agreement(id) + "/operations/" + encodeURIComponent(operationId), value =>
        value.status === "unknown" || value.id === id && value.operationId === operationId);
    }
  };
}
