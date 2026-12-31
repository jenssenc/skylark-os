/** 真实保险参加者在原租户与订单授权内装配。业务请求持久化原目标后至多派发一次，恢复只查该目标。 */
import type { Prisma } from "@prisma/client";
import type { InsuranceAvailability, InsuranceBinding, InsuranceObservation, InsuranceOffer, InsurancePlan,
  InsurancePolicy, InsuranceProduct, InsuranceSubject, InsuranceRelated } from "./rental-insurance";

export interface InsuranceScope { tenantId: string; workspaceId: string; orderId: string }
export interface InsuranceOrderSource extends InsuranceScope {
  orderNo: string; orderVersion: string; currency: string; categoryCode: string; sourceVersion: string;
  customerId: string; customerType: string; locationIds: string[]; startAt: string; endAt: string;
  status: string; subjects: InsuranceSubject[];
  subjectStates: Array<{ kind: InsuranceSubject["kind"]; id: string; status: string; activeQuantity?: number }>;
  incidents: Array<{ inspectionId: string; exceptionIndex: number; allocationId: string | null;
    incidentAt: string | null; discoveredAt: string }>;
}
export interface InsuranceDispatch extends InsuranceScope {
  insuranceId: string; requestId: string; operationId: string; requestHash: string; binding: InsuranceBinding;
  action: InsurancePlan["action"]; plan: InsurancePlan; offer: InsuranceOffer; source: InsuranceOrderSource;
  priorPolicy: InsurancePolicy | null; related: InsuranceRelated[];
}
export type InsuranceProviderResult = { status: "observed"; observation: InsuranceObservation } | { status: "unknown" };
export interface RentalInsuranceProvider {
  /** 保险人承保和受理理赔须分别提供能力。 */
  claims?: import("./insurance-claim-ports").InsuranceClaimProvider;
  /** 复用原真实配置及当前主体许可，原申请查询核传入的原商户和配置身份。 */
  availability(tx: Prisma.TransactionClient, scope: InsuranceScope, original?: InsuranceBinding): Promise<InsuranceAvailability>;
  catalog(binding: Readonly<InsuranceBinding>, source: Readonly<InsuranceOrderSource>, signal: AbortSignal): Promise<InsuranceProduct[]>;
  /** 产品、实名关系、告知授权、地区和事故资格取受信原件，返回有据的保险人报价。 */
  quote(binding: Readonly<InsuranceBinding>, source: Readonly<InsuranceOrderSource>, plan: Readonly<InsurancePlan>,
    prior: Readonly<InsurancePolicy> | null, signal: AbortSignal, related: readonly InsuranceRelated[],
    origin: Readonly<Pick<InsuranceDispatch, "insuranceId" | "operationId" | "requestHash">>): Promise<InsuranceOffer>;
  /** 保险人须绑定 requestId 为永久原申请键，拒绝同号异参。 */
  submit(request: Readonly<InsuranceDispatch>, signal: AbortSignal): Promise<InsuranceProviderResult>;
  query(request: Readonly<InsuranceDispatch>, signal: AbortSignal): Promise<InsuranceProviderResult>;
}
