/** 开发期隔离验证。Core 提供合成样本、现有宿主请求和独立读口；这里不签发身份、连接数据库或代办业务。
 * 回包必须来自原 Guard/ALS 和业务入口。完整比较样本投影，报告只保留固定检查名和计数。 */
import type { CoreHostVersions } from "./compatibility";
import type { CoreHttpContribution } from "./http";
import type { CoreServerRegistration } from "./server";

export interface ComplianceReply { status: number; body: unknown }
export type ComplianceRequest = () => Promise<ComplianceReply>;
/** 与业务事务独立的累计观察，含所有合成主体，不能用 HTTP 请求次数代替写入数。 */
export interface ComplianceCounts {
  writes: number;
  receipts: number;
  /** 由宿主在入口计数，包含失败和重放；不含测试夹具设置。 */
  commands: number;
  reads: number;
  events: number;
  consumed: number;
}
export interface ComplianceRead {
  request: ComplianceRequest;
  /** 整份获权投影，含计数、字段、对象及修订；禁止按实际回包临时生成。 */
  expected: unknown;
}

/** 拒绝需逐字段比对原错误投影（包括历史读口的安全缺省响应）。 */
export interface ComplianceDenial {
  request: ComplianceRequest;
  expected: ComplianceReply;
}
export interface ComplianceView {
  list: ComplianceRead;
  detail: ComplianceRead;
  page?: ComplianceRead;
  search?: ComplianceRead;
  counts?: ComplianceRead;
  summary?: ComplianceRead;
  export?: ComplianceRead;
  attachment?: ComplianceRead;
  forbidden: { detail: ComplianceDenial; write: ComplianceDenial; receipt: ComplianceDenial };
}
export type ComplianceAccess = "noGrant" | "noAssignment" | "noAction" | "revoked" | "roleDisabled";
export interface ComplianceOperation {
  operationId: string;
  expectedEvents: number;
  /** 独立核原业务与收据，二者均不存在返回 null；投影必须与原读口对应。 */
  original(): Promise<{ operationId: string; result: unknown } | null>;
  receipt: ComplianceRequest;
}
export interface ComplianceWrite extends ComplianceOperation {
  /** 成功应答、独立结果与原收据取同一业务投影，保留全部可见字段。 */
  submit: ComplianceRequest;
  conflict: ComplianceDenial;
  /** 丢弃首次提交应答后刷新、重登或切回，必须只读原键。 */
  recover: ComplianceRequest;
  delivery?: { deliver(): Promise<void>; effects(): Promise<number> };
}
export interface ComplianceProposal {
  proposalId: string;
  revision: number;
  payloadHash: string;
  state: "pending" | "approved";
}
export interface ComplianceAgentAction extends ComplianceOperation {
  propose(): Promise<ComplianceProposal>;
  approve(proposal: ComplianceProposal): Promise<ComplianceProposal>;
  execute: ComplianceRequest;
  /** 从原 Task、消费与业务结果交叉核回；只批准或只有任务状态不能提供此证据。 */
  verify(): Promise<{ proposal: ComplianceProposal; operationId: string; result: unknown }>;
}
export interface ComplianceAgent {
  /** 每例独立且未办理。准备工作在取计数基线前结束。 */
  prepare(scenario: "approved" | "pending" | "revised" | "revoked" | "takeover"): Promise<ComplianceAgentAction>;
  /** 核对原业务改稿/提案后继、当前权限或接管记录，返回当次事实和原入口的安全拒绝投影。 */
  restrict(scenario: "pending" | "revised" | "revoked" | "takeover", action: ComplianceAgentAction,
    proposal: ComplianceProposal): Promise<{ expected: ComplianceReply; observed: "pending" | "revised" | "revoked" | "taken_over_by_human" }>;
}

/** 页面和导入只从真实消费者取证。切换快照包括身份、Core、范围、对象、修订和可用内容。 */
export interface ComplianceClient {
  current: ComplianceRead;
  switched: ComplianceRead;
  lateResponse: ComplianceRead;
  back: ComplianceRead;
  offline: ComplianceRead;
  restored: ComplianceRead;
  denied: ComplianceRead;
}
export interface ComplianceFixtures {
  counts(): Promise<ComplianceCounts>;
  /** 派发后使用独立观察验证真实效果，包括首次合法操作。 */
  allow(): Promise<ComplianceWrite>;
  auth: Record<"anonymous" | "invalid" | "expired" | "wrongAudience" | "externalCustomer", ComplianceDenial>;
  views: Record<"owner" | "member" | "tenant", ComplianceView> &
    Partial<Record<"container" | "location" | "customer" | "supplier" | "relationship", ComplianceView>>;
  access: {
    change(mode: ComplianceAccess | "enabled" | "noRead"): Promise<void>;
    current(): Promise<ComplianceAccess | "enabled" | "noRead">;
    read: ComplianceRead;
    refused: Record<ComplianceAccess, { write: ComplianceDenial; read: ComplianceDenial; receipt?: ComplianceReply }>;
    hiddenReceipt: ComplianceReply;
  };
  /** 各次调用创建全新原键。并发首办与失应答必须分用不同样本。 */
  operations: { commit(): Promise<ComplianceWrite>; draft?(): Promise<ComplianceWrite> };
  lifecycle: {
    change(state: "accepting" | "stopped"): Promise<void>;
    current(): Promise<"accepting" | "stopped">;
    history: ComplianceRead;
    stoppedHistory?: ComplianceReply;
    stoppedReceipt?: ComplianceReply;
    stoppedWrite: ComplianceDenial;
    login: ComplianceRead;
    settings: ComplianceRead;
    otherCore?: ComplianceRead;
  };
  agent?: ComplianceAgent;
  client?: Partial<Record<"member" | "core" | "space" | "object" | "revision", ComplianceClient>>;
  configuration?: { member: ComplianceDenial; administrator: ComplianceRead; notReady: ComplianceDenial; alreadyBound: ComplianceDenial };
  imports?: { preview: ComplianceRead; duplicate: ComplianceRead; interrupted: ComplianceRead; original: ComplianceOperation };
  /** 已选装但缺少观察时必须列出，不能按未选装处理。 */
  required?: readonly ("location" | "customer" | "supplier" | "relationship" | "page" | "search" | "counts" |
    "summary" | "export" | "attachment" | "configuration" | "imports" | "client" | "draft" | "delivery")[];
}
export type ComplianceGroup = "authentication" | "scope" | "access" | "operations" | "lifecycle" | "agent";
export type ComplianceStatus = "passed" | "failed" | "unverified" | "not_applicable";
export interface ComplianceGroupReport {
  group: ComplianceGroup;
  status: ComplianceStatus;
  checks: { path: string; status: ComplianceStatus; code?: number; delta?: ComplianceCounts;
    /** 本次投递在消费者原账造成的效果增量，区别于生产方的事件交接。 */
    deliveryEffects?: number }[];
}
export interface CoreComplianceOptions<Storage> extends CoreServerRegistration {
  host: CoreHostVersions;
  others?: readonly CoreServerRegistration[];
  /** 兼容直接装配原 HTTP 适配器的宿主。使用装配时选定的入口及登记的路由 ID。 */
  aiHttp?: { entry: string; contribution: CoreHttpContribution; execute: string; result: string };
  /** 不提供即为纯预检。由已获准的测试宿主管理独占空库及退出清理，不接收 URL 或凭据。 */
  sandbox?: {
    withIsolatedStorage<T>(work: (storage: Storage) => Promise<T>): Promise<T>;
    seedFixtures(storage: Storage, registration: CoreServerRegistration): Promise<ComplianceFixtures>;
  };
}
export interface CoreComplianceReport {
  coreId: string;
  version: string;
  mode: "preflight" | "sandbox";
  sandboxError?: "setup" | "cleanup";
  registration: "valid" | "invalid";
  ai: { declared: boolean; installed: boolean; receiptVerified: boolean };
  groups: ComplianceGroupReport[];
  passed: boolean;
}
