/** 原候选、持久派发和目标观察分别呈现。挂载不派发；未知只读原号，批准仍由服务端逐次核验。 */
import { useId, useState } from "react";
import { corePackageDeploymentFailureMessage } from "@rental-os/platform-core-host/core-package-preparation/deployment-protocol";
import { ActionButton, Alert, ConfirmAction, DataTableStatus, Input, ListSection, RecordFacts } from "../../components/ui";
import type { CorePackagePreparationControls } from "./useCorePackagePreparation";

export function CorePackageDeploymentPanel({ sha256, dispatchId, controls, en, allowSubmit = false }: {
  sha256: string; dispatchId?: string; controls: CorePackagePreparationControls; en: boolean; allowSubmit?: boolean;
}) {
  const approvalId = useId(), [approvalReference, setApprovalReference] = useState("");
  const observed = controls.deployment?.sha256 === sha256 && (!dispatchId || controls.deployment.binding.status !== "recorded"
    || controls.deployment.binding.operation.dispatchId === dispatchId) ? controls.deployment : undefined;
  const pending = controls.pending?.kind === "deployment" && controls.pending.sha256 === sha256 ? controls.pending : undefined;
  const result = controls.deploymentResult;
  const receipt = result && (result.status === "unavailable" ? pending : result.sha256 === sha256
    && (!dispatchId || result.dispatchId === dispatchId)) ? result : undefined;
  const operation = observed?.binding.status === "recorded" ? observed.binding.operation : undefined;
  const review = controls.deploymentReview?.value.sha256 === sha256
    && controls.deploymentReview.approvalReference === approvalReference ? controls.deploymentReview.value : undefined;
  const blocked = controls.busy || Boolean(controls.pending) || Boolean(controls.storageError);
  const terminal = receipt?.status === "succeeded" || receipt?.status === "failed" ? receipt : undefined;
  const label = receipt?.status === "succeeded" ? en ? "Succeeded" : "已成功"
    : receipt?.status === "failed" ? en ? "Confirmed failure" : "已确认失败"
    : receipt?.status === "pending" ? en ? "Submitted, pending execution" : "已提交待执行"
    : receipt?.status === "unavailable" ? en ? "Unavailable" : "暂不可用"
    : operation ? en ? "Dispatch recorded, result unknown" : "派发已登记，结果待核"
    : en ? "Result needs reconciliation" : "结果待核";
  const reason = terminal?.status === "succeeded"
    ? en ? "The original receipt matches the candidate running lock" : "原收据与候选实际运行锁相符"
    : terminal?.status === "failed"
      ? en ? "The original receipt provides no public failure reason; operations must reconcile it" : "原收据未提供可公开的失败原因，待部署运维核对"
      : receipt?.status === "pending"
        ? en ? "The original observation is pending; no terminal result is established" : "原观察返回待执行，尚无终态依据"
        : receipt?.status === "unavailable" ? corePackageDeploymentFailureMessage(receipt.error.code)
          : en ? "Complete original target evidence is not available; the cause remains unverified" : "尚无完整的目标原结果，原因待核";
  return <ListSection title={en ? "Deployment and original result" : "部署与原结果"}>
    <RecordFacts items={[
      { key: "candidate", label: en ? "Candidate evidence" : "候选原件", value: observed
        ? observed.candidate.status === "prepared" ? en ? "Prepared files verified" : "已准备文件已核定"
          : en ? "Evidence incomplete" : "证据待核"
        : en ? "Read the original state" : "请读取原状态" },
      { key: "binding", label: en ? "Dispatch binding" : "派发绑定", value: operation
        ? en ? "Original binding verified" : "原派发绑定已核定"
        : observed?.binding.status === "not_observed" ? en ? "Not observed" : "未观察到原绑定"
          : en ? "Unknown" : "待核" },
      ...(operation || pending ? [{ key: "id", label: en ? "Original dispatch ID" : "原派发 ID", value: operation?.dispatchId ?? pending?.dispatchId, wide: true }] : []),
      ...(operation ? [
        { key: "actor", label: en ? "Original operator" : "原经办主体", value: operation.actor.userId },
        { key: "executor", label: en ? "Target" : "目标", value: operation.executorId },
        { key: "approval", label: en ? "Original approval" : "原批准引用", value: operation.approvalReference },
        { key: "requested", label: en ? "Recorded at" : "登记时间", value: operation.requestedAt }
      ] : []),
      { key: "reason", label: en ? "Evidence and reason" : "依据与原因", value: reason, wide: true },
      { key: "impact", label: en ? "Verified impact" : "已核影响", value: terminal?.status === "succeeded"
        ? en ? "The target reports the candidate running combination; business access is checked separately" : "目标已观察到候选运行组合；业务授权另行核对"
        : terminal?.status === "failed"
          ? en ? "The target still matches the original running lock; data and external effects require their original evidence" : "目标实际锁仍为原组合；数据及外部效果须沿原依据核对"
          : en ? "The final running impact is not established; retain the original ID" : "最终运行影响尚未核定，保留原号", wide: true },
      ...(receipt ? [{ key: "result", label: en ? "Target result" : "目标结果", value: <DataTableStatus variant="soft"
        tone={receipt.status === "succeeded" ? "success" : receipt.status === "failed" ? "error" : "warning"}>{label}</DataTableStatus> }] : []),
      ...(terminal ? [
        { key: "receipt", label: en ? "Original receipt" : "原收据", value: terminal.receipt, wide: true },
        { key: "platform", label: en ? "Observed platform version" : "目标观察的底座版本", value: terminal.current.platform.versions.platform },
        { key: "cores", label: en ? "Observed Core versions" : "目标观察的 Core 版本",
          value: terminal.current.cores.map(core => `${core.manifest.id} ${core.manifest.version}`).join(" · ") || (en ? "Zero Core" : "零 Core"), wide: true }
      ] : []),
      { key: "next", label: en ? "Next responsibility" : "后续处理", value: terminal?.status === "succeeded"
        ? en ? "Access and business readiness follow their original entries" : "授权与业务生效仍沿原入口核对"
        : en ? "Deployment operations reconcile this original dispatch" : "部署运维按原派发核查", wide: true }
    ]} />
    <Alert type="info" title={en ? "A missing observation does not prove no submission" : "未观察到记录不证明从未提交"}
      description={en ? "Missing evidence, conflicts or lost responses keep the original ID. Querying does not submit or retry."
        : "缺证据、冲突或失应答均保留原号。读取不提交，也不重试部署。"} />
    {receipt?.status === "unavailable" && <Alert type="warning" title={corePackageDeploymentFailureMessage(receipt.error.code)} />}
    {observed && !observed.submissionAvailable && <Alert type="warning"
      title={en ? "Trusted submission or persistent storage is unavailable" : "可信提交端口或持久存储未就绪"}
      description={en ? "Original reads remain independent." : "原结果按当前读权独立核对。"} />}
    <ActionButton label={en ? "Read deployment state" : "读取部署状态"} intent="review" pending={controls.busy}
      disabled={controls.busy || Boolean(controls.pending && !pending)} onAction={() => pending
        ? controls.reconcile(pending) : dispatchId ? controls.reconcile({ kind: "deployment", sha256, dispatchId }) : controls.readDeploymentState(sha256)} />
    {allowSubmit && !operation && !receipt && <div>
      <label htmlFor={approvalId}>{en ? "Existing approval reference" : "已有批准引用"}</label>
      <Input id={approvalId} value={approvalReference} maxLength={128} disabled={blocked}
        onChange={event => { if (controls.isCurrent() && !blocked) setApprovalReference(event.target.value); }} />
      <p>{en ? "The server checks this candidate, target, maintenance window and license. A platform administrator has no deployment authority by default."
        : "服务端核对本候选、目标、维护窗口和许可。平台管理权本身不授予部署权。"}</p>
      <ActionButton label={en ? "Review target and approval" : "核对目标与批准"} intent="review" pending={controls.busy}
        disabled={blocked || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(approvalReference)}
        onAction={() => controls.reviewDeployment(approvalReference)} />
      {review && <>
        <RecordFacts items={[
          { key: "target", label: en ? "Reviewed target" : "已核目标", value: review.targetId },
          { key: "base", label: en ? "Base lock SHA-256" : "原锁 SHA-256", value: review.baseLockSha256, wide: true },
          { key: "next", label: en ? "Candidate lock SHA-256" : "目标锁 SHA-256", value: review.candidateLockSha256, wide: true },
          { key: "current", label: en ? "Current evidence" : "在用材料收据", value: review.currentReceipt },
          { key: "recovery", label: en ? "Recovery evidence" : "可恢复材料收据", value: review.recoveryReceipt },
          { key: "valid", label: en ? "Evidence valid until" : "材料有效至", value: review.validUntil }
        ]} />
        <ConfirmAction label={en ? "Submit this candidate once" : "提交本候选一次"}
          confirmLabel={en ? "Confirm one submission" : "确认提交一次"} doneLabel={en ? "Read original state" : "请核对原状态"}
          disabled={blocked || Date.parse(review.validUntil) <= Date.now()} onConfirm={() => controls.dispatchDeployment({
            sha256, approvalReference, dispatchId: crypto.randomUUID()
          })} />
      </>}
    </div>}
  </ListSection>;
}
