/** Versioned plan proposal and accepted graph. Neither shape carries authority
 * to read source objects, start Tasks, or execute tools. */
export const AI_COLLABORATION_PLAN_VERSION = 'ai-collaboration-plan-v1' as const;
export const AI_COLLABORATION_ROLES = Object.freeze([
  'coordinator', 'customer_analysis', 'rental_analysis', 'policy_knowledge'
] as const);

export type AiCollaborationRole = typeof AI_COLLABORATION_ROLES[number];
export type AiCollaborationMode = 'single' | 'multi';
export type AiCollaborationGeneration = 1 | 2;
export type AiCollaborationNodeId = `${AiCollaborationRole}:${AiCollaborationGeneration}`;

export interface AiCollaborationPlanNodeProposal {
  readonly role: AiCollaborationRole;
  readonly roleVersion: number;
  readonly generation: AiCollaborationGeneration;
  readonly required: boolean;
  readonly dependsOn: readonly AiCollaborationNodeId[];
}

export interface AiCollaborationPlanProposal {
  readonly contractVersion: typeof AI_COLLABORATION_PLAN_VERSION;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly expectedRevision: number;
  readonly nodes: readonly AiCollaborationPlanNodeProposal[];
}

export interface AiCollaborationPlanNode extends AiCollaborationPlanNodeProposal {
  readonly nodeId: AiCollaborationNodeId;
  readonly taskKey: string;
  readonly dispatchKey: string;
}

export interface AiCollaborationPlan {
  readonly contractVersion: typeof AI_COLLABORATION_PLAN_VERSION;
  readonly collaborationId: string;
  readonly templateId: string;
  readonly templateVersion: number;
  readonly mode: AiCollaborationMode;
  readonly revision: number;
  readonly nodes: readonly AiCollaborationPlanNode[];
}

/** 通用协作只提议模板中的节点及代次。模板、依赖、角色版本和原键由服务端固定。
 * Reference 由消费方传入 Core 的原引用类型，底层协议不反向依赖 Core 包。 */
export const AI_COLLABORATION_PLAN_V2 = 'ai-collaboration-plan-v2' as const;
export interface AiCollaborationPlanProposalV2 {
  readonly contractVersion: typeof AI_COLLABORATION_PLAN_V2;
  readonly expectedRevision: number;
  readonly nodes: readonly { readonly role: string; readonly generation: number }[];
}

export interface AiCollaborationPlanNodeV2<Reference> {
  /** 模板内的节点名。相同名称的外部岗位由 reference 区分。 */
  readonly role: string;
  readonly reference: Reference;
  readonly nodeId: string;
  readonly generation: number;
  readonly required: boolean;
  readonly dependsOn: readonly string[];
  readonly taskKey: string;
  readonly dispatchKey: string;
}

export interface AiCollaborationPlanV2<Reference> {
  readonly contractVersion: typeof AI_COLLABORATION_PLAN_V2;
  readonly template: Reference;
  readonly collaborationId: string;
  readonly mode: AiCollaborationMode;
  readonly revision: number;
  readonly nodes: readonly AiCollaborationPlanNodeV2<Reference>[];
}
