/** 宿主在原Core事务供给当前主体、MM04与C06；同Native参加者不建立连接、事务或第二操作账。 */
import type { CorePrincipal } from "@rental-os/core-contracts";
import type { AiExecutionContext } from "@rental-os/platform-contracts/ai-gateway";
import type { AiKnowledgeDocumentDraft, AiKnowledgeOwnerDraft } from "@rental-os/platform-contracts";
import type { MultimodalSqlTransaction } from "../postgres";
import type { ExecutionRequest, MultimodalAccess, MultimodalRepository } from "../service";
import type { MultimodalPortalService } from "../portal/service";
import type { BindingDocument, BindingQuery, BindingReceipt, BindingSource, KnowledgeBinding } from "./contracts";

export interface StoredBindingReceipt extends BindingReceipt { actorId: string; fingerprint: string }
export interface BindingOperations {
  operation(id: string): Promise<{ status: "absent" | "other" } | { status: "recorded"; receipt: StoredBindingReceipt }>;
  /** 中心接唯一multimodal_operations及原审计，须与binding保存共用Native。 */
  saveReceipt(receipt: StoredBindingReceipt): Promise<void>;
}
export interface BindingRepository {
  get(id: string): Promise<KnowledgeBinding | undefined>;
  page(query: BindingQuery): Promise<{ rows: KnowledgeBinding[]; total: number }>;
  history(id: string, offset: number, limit: number): Promise<{ rows: KnowledgeBinding[]; total: number }>;
  candidates(categoryId: string, projection: KnowledgeBinding["projection"]): Promise<KnowledgeBinding[]>;
  save(value: KnowledgeBinding, expectedRevision: number): Promise<void>;
}
/** 只读原文档及其检索授权。原 C06 的完整服务由选装宿主提供。 */
export interface BindingKnowledgePersistence {
  readonly ports: object;
  documents: { read(context: AiExecutionContext, id: string): Promise<{ document: AiKnowledgeDocumentDraft }> };
  authorization: {
    authorize(context: AiExecutionContext, request: { action: "search"; scope: AiExecutionContext["scope"];
      document: AiKnowledgeDocumentDraft; aclRevision: number }): Promise<{
        scope: AiExecutionContext["scope"]; actor: AiKnowledgeOwnerDraft; audience: AiExecutionContext["audience"]; accessKey: string;
      } | null>;
  };
  isKnowledgeError(error: unknown): boolean;
}
export interface BindingKnowledge {
  /** 只能是宿主真实获权上下文；不得把tenant伪装成workspace。 */
  context: AiExecutionContext;
  ports: object;
  /** 选装宿主从同版本公共出口提供，普通宿主和旧接线缺配时不能启用知识绑定。 */
  persistence?: BindingKnowledgePersistence;
  /** 从原导入/文件绑定记录核来源，不能以调用方输入、相同标题或人工备注充当导入证据。 */
  provenance?: { readIn(context: BindingContext, source: BindingSource, document: BindingDocument): Promise<{ revision: string } | null> };
}
export interface BindingContext {
  principal: CorePrincipal; access: MultimodalAccess; store: MultimodalRepository; native: MultimodalSqlTransaction;
  bindings: BindingRepository; operations: BindingOperations; portal: MultimodalPortalService; knowledge?: BindingKnowledge;
  revalidate(): Promise<void>;
}
export interface BindingExecution {
  /** 原createPostgresMultimodalExecution的适配；宿主仍持主体/Core锁和最终复权。 */
  run<T>(request: ExecutionRequest, work: (context: BindingContext) => Promise<T>): Promise<T>;
}
