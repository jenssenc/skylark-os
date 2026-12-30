/** 合作供给 SDK。宿主维持当前会话与空间代次，失联后由 original 读取同一操作号。 */
import type { PartnerAgreement, PartnerAssetList, PartnerAssetQuery, PartnerCommand, PartnerList, PartnerListQuery,
  PartnerOperation, PartnerPreview, PartnerStatement } from "./partner-assets";

export interface RentalPartnerClientPorts {
  request<T>(path: string, options: { method: "GET" | "POST"; data?: PartnerCommand; query?: Record<string, string | undefined>;
    scope: "workspace"; idempotencyKey?: string; replayAfterRefresh: false }): Promise<T>;
  contextVersion(): number;
  staleContext(): Error;
}

function matchesOperation(value: PartnerOperation, id: string, operationId: string, input?: Pick<PartnerCommand, "action" | "expectedRevision">) {
  if (value.status === "unknown") return true;
  if (value.id !== id || value.operationId !== operationId || !value.action || input && value.action !== input.action) return false;
  if (value.status === "committed") return Number.isSafeInteger(value.revision) && value.revision > 0
    && !!value.eventId && Number.isFinite(Date.parse(value.recordedAt)) && (!input || value.revision === input.expectedRevision + 1);
  return value.status === "rejected" && Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0
    && !!value.message && (!input || value.expectedRevision === input.expectedRevision);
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
    assets(query: PartnerAssetQuery = {}) {
      return call<PartnerAssetList>("/rental/v1/partner-assets", value => Array.isArray(value.rows)
        && value.rows.every(row => (!query.agreementId || row.agreementId === query.agreementId)
          && (!query.operatorId || row.operatorId === query.operatorId) && (!query.locationId || row.locationId === query.locationId)
          && (!query.ownerName || row.ownerName === query.ownerName.trim())
          && (!query.expiresBy || Date.parse(row.expiresAt) <= Date.parse(query.expiresBy))
          && (!query.status || row.status === query.status) && (!query.itemGroupId || row.itemGroupId === query.itemGroupId)), { ...query });
    },
    detail(id: string) {
      return call<PartnerAgreement>(agreement(id), value => value.id === id && value.revision > 0);
    },
    preview(id: string, month: string) {
      return call<PartnerPreview>(agreement(id) + "/preview", value => value.month === month && !!value.previewToken, { month });
    },
    statement(id: string, operatorId: string, month: string) {
      return call<PartnerStatement>(agreement(id) + "/statement", value => value.agreementId === id
        && value.operatorId === operatorId && value.month === month && !!value.previewToken, { operatorId, month });
    },
    exportStatement({ agreementId, operatorId, month, previewToken }: PartnerStatement) {
      return call<PartnerStatement>(agreement(agreementId) + "/statement/export", value => value.agreementId === agreementId
        && value.operatorId === operatorId && value.month === month && value.canExport && value.previewToken === previewToken,
        { operatorId, month, previewToken });
    },
    command(id: string, input: PartnerCommand) {
      const { operationId, action, expectedRevision } = input;
      return call<PartnerOperation>(agreement(id) + "/commands", value =>
        matchesOperation(value, id, operationId, { action, expectedRevision }), undefined, input);
    },
    original(id: string, operationId: string) {
      return call<PartnerOperation>(agreement(id) + "/operations/" + encodeURIComponent(operationId), value =>
        matchesOperation(value, id, operationId));
    }
  };
}
