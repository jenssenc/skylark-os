/** 准确模板的界面参加者；选择只交原办理组件，不创建任务、批准或执行权。 */
import type { ComponentType } from "react";
import type { CoreAiCollaborationReference } from "@rental-os/core-contracts/ai";
import type { CoreAiMemberCollaboration } from "@rental-os/core-contracts/ai/collaboration-configuration";

export interface AgentCollaborationProps {
  collaboration: CoreAiMemberCollaboration;
  /** 发送、展示异步结果和回原任务前均须核对；服务端仍独立复权。 */
  isCurrent(): boolean;
}
export interface AgentCollaborationContribution {
  reference: CoreAiCollaborationReference;
  /** 原登记的新办理页面，供当前Core权限和容器复核；不接受任意路径。 */
  pageId: string;
  /** 复用原Task办理与读取，不得因挂载自动开始模型分析或业务写入。 */
  Panel: ComponentType<AgentCollaborationProps>;
}
