/** 结案仅核每条原待办及其现权去向。原待办、岗位请求和行业结果各自独立，不在这里代办。 */
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import { CrmError } from "./contracts";
import { crmMatterTaskKey, crmMatterTaskSnapshot, type CrmMatter, type CrmMatterTaskReview } from "./customer-matter-contracts";
import type { CrmMatterUnit } from "./customer-matter-service";

export function checkCrmMatterTaskReviews(current: CrmMatter, reviews: readonly CrmMatterTaskReview[] = []) {
  const tasks = current.crmTasks ?? [], selected = new Map(reviews.map(row => [crmMatterTaskKey(row.task), row]));
  if (selected.size !== reviews.length) throw new CrmError("state_conflict", "关联待办核对包含重复项，请逐条核对原记录");
  if (new Set(tasks.map(crmMatterTaskKey)).size !== tasks.length) throw new CrmError("state_conflict", "原关联待办存在重复，请先核对原事项");
  const missing = tasks.find(task => !selected.has(crmMatterTaskKey(task)));
  if (missing || tasks.length !== reviews.length) throw new CrmError("state_conflict", missing
    ? "尚未核对关联待办 " + missing.id + "，请保留原追办" : "待办核对包含原事项之外的项目");
  for (const task of tasks) {
    const review = selected.get(crmMatterTaskKey(task))!, { observed } = review;
    if (review.task.revision !== task.revision || observed.source.id !== task.id || observed.source.revision < task.revision)
      throw new CrmError("revision_conflict", "关联待办 " + task.id + " 的原引用或修订不符");
    if (observed.state === "transferred" && (!observed.destination || !observed.receiving))
      throw new CrmError("state_conflict", "关联待办 " + task.id + " 的接收责任仍待核，请保留原追办");
    const effective = observed.state === "transferred" ? observed.receiving! : observed;
    if ((effective.state === "pending") !== (review.disposition === "independent"))
      throw new CrmError("state_conflict", "关联待办 " + task.id + " 仍待办理或处置不符，请逐条保留独立办理依据");
  }
}

export async function verifyCrmMatterTaskReviews(unit: CrmMatterUnit, current: CrmMatter, reviews: readonly CrmMatterTaskReview[] = []) {
  checkCrmMatterTaskReviews(current, reviews);
  if (!reviews.length) return;
  if (!unit.taskClosureAvailable) throw new CrmError("state_conflict", "关联待办逐笔结案的数据版本尚未准备，请保留原追办");
  for (const review of [...reviews].sort((a, b) => crmMatterTaskKey(a.task).localeCompare(crmMatterTaskKey(b.task)))) {
    let observed;
    try { [observed] = await unit.checkTasks([review.task], "review"); }
    catch (error) {
      if (!(error instanceof CrmError)) throw error;
      throw new CrmError(error.code, "关联待办 " + review.task.id + " 的当前权限或原记录不可核，请保留原追办");
    }
    if (observed?.status !== "observed") throw new CrmError("denied", "关联待办 " + review.task.id + " 当前不可核，请保留原追办");
    if (requestFingerprint(crmMatterTaskSnapshot(observed)) !== requestFingerprint(review.observed))
      throw new CrmError("revision_conflict", "关联待办 " + review.task.id + " 的修订、状态、责任人或去向已变化，请重新读取");
  }
}
