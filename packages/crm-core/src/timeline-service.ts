/** 原客户业务服务，不执行来源租赁动作。活动与后继待办独立提交，各有同事务原收据。
 * HTTP和自动化共用这些用例。回访创建依据仅从当次获权原服务留存，旧记录不回填。
 * join只能由已授权执行器在活跃原事务调用。 */
import { createHash, randomUUID } from "node:crypto";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { CrmError, CrmIdSchema } from "./contracts";
import type { CrmCustomer } from "./customer-contracts";
import { CrmActivitySchema, CrmFollowUpTaskSchema, CrmRecordServiceSchema, CrmCreateFollowUpSchema,
  CrmServiceSourceSchema, CrmTimelineReceiptSchema, CrmTimelineQuerySchema,
  type CrmActivity, type CrmFollowUpTask, type CrmServiceSource, type CrmTimelineReceipt, type CrmRecordService } from "./timeline-contracts";

export interface CrmTimelineAccess { tenantId: string; userId: string }
export interface CrmTimelineRequest { principal: CorePrincipal; action: "read" | "activity.recordService" | "task.createFollowUp";
  purpose: "business" | "original_receipt"; authentication: "session" | "automation" }
export interface CrmStoredTimelineReceipt extends CrmTimelineReceipt { tenantId: string; actorId: string; fingerprint: string }
export interface CrmTimelineStore {
  customer(id: string, ownerId: string): Promise<CrmCustomer | undefined>;
  activity(id: string): Promise<CrmActivity | undefined>;
  task(id: string): Promise<CrmFollowUpTask | undefined>;
  list(customerId: string, offset: number, limit: number): Promise<{ activities: CrmActivity[]; tasks: CrmFollowUpTask[]; nextOffset: number | null }>;
  /** 同一服务的获权回访。旧存储缺此读口时保持不可核，不用全客户任务拼接。 */
  listRelated?(customerId: string, activityId: string, collaborationId: string, offset: number, limit: number):
    Promise<{ tasks: CrmFollowUpTask[]; nextOffset: number | null }>;
  receipt(operationId: string): Promise<CrmStoredTimelineReceipt | undefined>;
  recordActivity(value: CrmActivity): Promise<void>;
  createTask(value: CrmFollowUpTask): Promise<void>;
  saveReceipt(value: CrmStoredTimelineReceipt): Promise<void>;
}
export interface CrmTimelineContext {
  store: CrmTimelineStore; access: CrmTimelineAccess;
  confirmSource(command: CrmRecordService): Promise<CrmServiceSource>;
  confirmFollowUp(command: ReturnType<typeof CrmCreateFollowUpSchema.parse>): Promise<void>;
  /** 记录过来源不保留读取许可；列表、后继动作和原收据继续核双方当前范围。 */
  observeSource(source: CrmServiceSource): Promise<void>;
  assertAssignee(customerId: string, assigneeId: string): Promise<void>;
  /** 原领域业务/收据后同Tx可靠交接，失败回滚本次领域提交。 */
  committed(receipt: CrmTimelineReceipt, object: CrmActivity | CrmFollowUpTask): Promise<void>;
}
export interface CrmTimelineExecution<Tx> {
  run<T>(request: CrmTimelineRequest, work: (context: CrmTimelineContext) => Promise<T>): Promise<T>;
  join<T>(transaction: Tx, request: CrmTimelineRequest, work: (context: CrmTimelineContext) => Promise<T>): Promise<T>;
}
export class CrmTimelineService<Tx> {
  constructor(readonly execution: CrmTimelineExecution<Tx>, private readonly clock: () => Date = () => new Date(),
    private readonly id: () => string = randomUUID) {}
  recordService(principal: CorePrincipal, input: unknown) {
    return this.execution.run({ principal, action: "activity.recordService", purpose: "business", authentication: "session" },
      context => this.record(context, CrmRecordServiceSchema.parse(input)));
  }
  recordServiceInTransaction(transaction: Tx, principal: CorePrincipal, input: unknown) {
    return this.execution.join(transaction, { principal, action: "activity.recordService", purpose: "business", authentication: "automation" },
      context => this.record(context, CrmRecordServiceSchema.parse(input)));
  }
  inspectRecordService(context: CrmTimelineContext, input: unknown) {
    return this.recordFacts(context, CrmRecordServiceSchema.parse(input));
  }
  private async recordFacts(context: CrmTimelineContext, command: CrmRecordService) {
    const customer = await this.customer(context, command.customerId, command.customerRevision);
    const source = CrmServiceSourceSchema.parse(await context.confirmSource(command));
    if (source.reference.tenantId !== context.access.tenantId || source.eventId !== command.sourceEventId)
      throw new CrmError("denied", "原服务完成事实不属于当前租户及事件");
    return { customer, source };
  }
  private async record(context: CrmTimelineContext, command: CrmRecordService): Promise<CrmTimelineReceipt> {
    const fingerprint = this.fingerprint(context, "activity.recordService", command);
    const previous = await this.previous(context, command.operationId, fingerprint);
    if (previous) return previous;
    const { source } = await this.recordFacts(context, command);
    const activity = CrmActivitySchema.parse({ id: this.id(), operationId: command.operationId, tenantId: context.access.tenantId, customerId: command.customerId,
      collaborationId: command.collaborationId, kind: "service_completed", source, summary: "已完成的租赁服务",
      occurredAt: source.occurredAt, recordedAt: this.clock().toISOString(), createdBy: context.access.userId, revision: 1, revoked: false });
    await context.store.recordActivity(activity);
    return this.finish(context, { operationId: command.operationId, action: "activity.recordService", customerId: command.customerId,
      objectId: activity.id, revision: 1 }, fingerprint, activity);
  }
  createFollowUp(principal: CorePrincipal, input: unknown) {
    return this.execution.run({ principal, action: "task.createFollowUp", purpose: "business", authentication: "session" },
      context => this.followUp(context, input));
  }
  createFollowUpInTransaction(transaction: Tx, principal: CorePrincipal, input: unknown) {
    return this.execution.join(transaction, { principal, action: "task.createFollowUp", purpose: "business", authentication: "automation" },
      context => this.followUp(context, input));
  }
  private async followUp(context: CrmTimelineContext, input: unknown): Promise<CrmTimelineReceipt> {
    const command = CrmCreateFollowUpSchema.parse(input), fingerprint = this.fingerprint(context, "task.createFollowUp", command);
    const previous = await this.previous(context, command.operationId, fingerprint);
    if (previous) return previous;
    const { activity } = await this.inspectFollowUp(context, command);
    const now = this.clock().toISOString();
    const task = CrmFollowUpTaskSchema.parse({ id: this.id(), operationId: command.operationId, tenantId: context.access.tenantId, customerId: command.customerId,
      activityId: activity.id, collaborationId: command.collaborationId, title: command.title, dueAt: command.dueAt,
      serviceBasis: { activityId: activity.id, activityRevision: activity.revision, activityOperationId: activity.operationId,
        collaborationId: activity.collaborationId, source: activity.source },
      assigneeId: command.assigneeId, state: "pending", revision: 1, createdBy: context.access.userId, createdAt: now, updatedAt: now });
    await context.store.createTask(task);
    return this.finish(context, { operationId: command.operationId, action: "task.createFollowUp", customerId: command.customerId,
      objectId: task.id, revision: 1 }, fingerprint, task);
  }
  async inspectFollowUp(context: CrmTimelineContext, input: unknown) {
    const command = CrmCreateFollowUpSchema.parse(input);
    await context.confirmFollowUp(command);
    const customer = await this.customer(context, command.customerId, command.customerRevision);
    const raw = await context.store.activity(command.activityId);
    const activity = raw && CrmActivitySchema.parse(raw);
    if (!activity || activity.id !== command.activityId || activity.revoked || activity.tenantId !== context.access.tenantId
      || activity.source.reference.tenantId !== context.access.tenantId || activity.customerId !== command.customerId
      || activity.collaborationId !== command.collaborationId) throw new CrmError("not_found", "后续跟进缺少当前获权的原服务记录");
    await context.observeSource(activity.source);
    await context.assertAssignee(command.customerId, command.assigneeId);
    return { customer, activity };
  }
  list(principal: CorePrincipal, input: unknown) {
    const query = CrmTimelineQuerySchema.parse(input);
    return this.execution.run({ principal, action: "read", purpose: "business", authentication: "session" }, async context => {
      const customer = await this.customer(context, query.customerId);
      if (query.location) {
        const location = query.location;
        if (customer.revision !== location.customerRevision) throw new CrmError("revision_conflict", "客户版本变化，请重读原服务定位");
        // 沿原收据的先待办、后服务锁顺序，避免并发核对相互反向等待。
        const rawTask = location.kind === "task" ? await context.store.task(location.taskId) : undefined;
        const selectedTask = rawTask && CrmFollowUpTaskSchema.parse(rawTask);
        if (location.kind === "task") {
          if (!selectedTask || selectedTask.id !== location.taskId || selectedTask.tenantId !== context.access.tenantId
            || selectedTask.customerId !== query.customerId || selectedTask.activityId !== location.activityId
            || selectedTask.collaborationId !== location.collaborationId) throw new CrmError("not_found", "原回访不属于当前服务定位");
          if (selectedTask.revision !== location.taskRevision || selectedTask.operationId !== location.operationId)
            throw new CrmError("revision_conflict", "原回访已变化，请重读当前版本");
        }
        const raw = await context.store.activity(location.activityId);
        const activity = raw && CrmActivitySchema.parse(raw);
        if (!activity || activity.id !== location.activityId || activity.revoked || activity.tenantId !== context.access.tenantId || activity.customerId !== query.customerId
          || activity.collaborationId !== location.collaborationId) throw new CrmError("not_found", "原服务定位当前不可读");
        await context.observeSource(activity.source);
        if (location.kind === "task") return { activities: [activity], tasks: [await this.readTask(context, selectedTask!, activity)], nextOffset: null };
        // 两端经同一来源schema归一后比较，覆盖原订单、容器、修订、事件及完成收据。
        if (activity.revision !== location.activityRevision || activity.operationId !== location.operationId
          || JSON.stringify(activity.source) !== JSON.stringify(location.source))
          throw new CrmError("revision_conflict", "原服务或来源版本变化，请重新定位");
        if (!context.store.listRelated) throw new CrmError("not_initialized", "当前版本缺少原服务回访定位读口");
        const page = await context.store.listRelated(query.customerId, activity.id, activity.collaborationId, query.offset, query.limit);
        if (page.tasks.length > query.limit || new Set(page.tasks.map(task => task.id)).size !== page.tasks.length || page.nextOffset !== null
          && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= query.offset))
          throw new CrmError("state_conflict", "原服务回访分页不可核实");
        const tasks: CrmFollowUpTask[] = [];
        for (const task of page.tasks) tasks.push(await this.readTask(context, task, activity));
        return { activities: [activity], tasks, nextOffset: page.nextOffset };
      }
      const page = await context.store.list(query.customerId, query.offset, query.limit);
      for (const activity of page.activities) await context.observeSource(activity.source);
      const tasks: CrmFollowUpTask[] = [];
      for (const task of page.tasks) {
        const raw = await context.store.activity(task.activityId);
        const activity = raw && CrmActivitySchema.parse(raw);
        if (!activity || activity.id !== task.activityId || activity.tenantId !== context.access.tenantId
          || activity.customerId !== query.customerId) throw new CrmError("not_found", "原服务记录不可读");
        await context.observeSource(activity.source);
        tasks.push(await this.readTask(context, task, activity));
      }
      return { ...page, tasks };
    });
  }
  private async readTask(context: CrmTimelineContext, raw: CrmFollowUpTask, activity: CrmActivity): Promise<CrmFollowUpTask> {
    const task = CrmFollowUpTaskSchema.parse(raw);
    if (task.tenantId !== context.access.tenantId || task.customerId !== activity.customerId
      || task.activityId !== activity.id || task.collaborationId !== activity.collaborationId)
      throw new CrmError("not_found", "回访不属于当前原服务及协作");
    const { serviceBasis, ...current } = task;
    if (!serviceBasis || activity.revoked) return current;
    if (serviceBasis.activityId !== task.activityId || serviceBasis.collaborationId !== task.collaborationId
      || serviceBasis.source.reference.tenantId !== task.tenantId) return current;
    // 创建时的获权不保留历史来源的读取许可。单独撤下不可核依据，保留已核的当前记录。
    try { await context.observeSource(serviceBasis.source); } catch { return current; }
    return task;
  }
  receipt(principal: CorePrincipal, operationId: string) {
    return this.execution.run({ principal, action: "read", purpose: "original_receipt", authentication: "session" },
      context => this.readReceipt(context, operationId));
  }
  receiptInTransaction(transaction: Tx, principal: CorePrincipal, operationId: string) {
    return this.execution.join(transaction, { principal, action: "read", purpose: "original_receipt", authentication: "automation" },
      context => this.readReceipt(context, operationId));
  }
  private async readReceipt(context: CrmTimelineContext, operationId: string) {
    const value = await context.store.receipt(CrmIdSchema.parse(operationId));
    if (!value || value.tenantId !== context.access.tenantId || value.actorId !== context.access.userId)
      return { status: "unavailable" as const };
    await this.customer(context, value.customerId);
    const task = await this.receiptSource(context, value);
    return { status: "recorded" as const, receipt: this.publicReceipt(value),
      ...(task?.serviceBasis ? { serviceBasis: task.serviceBasis } : {}) };
  }
  private async customer(context: CrmTimelineContext, id: string, revision?: number) {
    const customer = await context.store.customer(id, context.access.userId);
    if (!customer || customer.tenantId !== context.access.tenantId || customer.ownerId !== context.access.userId)
      throw new CrmError("not_found", "客户不在当前主关联读取范围");
    if (revision !== undefined && (customer.archived || customer.revision !== revision))
      throw new CrmError("revision_conflict", "客户已归档或版本变化，请重新确认");
    return customer;
  }
  private fingerprint(context: CrmTimelineContext, action: string, command: unknown) {
    return createHash("sha256").update(JSON.stringify([context.access.tenantId, context.access.userId, action, command])).digest("hex");
  }
  private publicReceipt(value: CrmTimelineReceipt) {
    return CrmTimelineReceiptSchema.parse({ operationId: value.operationId, action: value.action, customerId: value.customerId,
      objectId: value.objectId, revision: value.revision });
  }
  private async previous(context: CrmTimelineContext, operationId: string, fingerprint: string) {
    const value = await context.store.receipt(operationId);
    if (!value) return;
    if (value.tenantId !== context.access.tenantId || value.actorId !== context.access.userId || value.fingerprint !== fingerprint)
      throw new CrmError("operation_conflict", "原操作键已有不同的服务记录或跟进请求");
    await this.customer(context, value.customerId);
    await this.receiptSource(context, value);
    return this.publicReceipt(value);
  }
  private async receiptSource(context: CrmTimelineContext, value: CrmTimelineReceipt) {
    const rawTask = value.action === "task.createFollowUp" ? await context.store.task(value.objectId) : undefined;
    const task = rawTask && CrmFollowUpTaskSchema.parse(rawTask);
    if (value.action === "task.createFollowUp" && (!task || task.id !== value.objectId || task.tenantId !== context.access.tenantId
      || task.customerId !== value.customerId || task.operationId !== value.operationId))
      throw new CrmError("not_found", "原回访创建结果不可读");
    const activityId = value.action === "activity.recordService" ? value.objectId : task!.activityId;
    const raw = await context.store.activity(activityId);
    const activity = raw && CrmActivitySchema.parse(raw);
    if (!activity || activity.id !== activityId || activity.tenantId !== context.access.tenantId || activity.customerId !== value.customerId || activity.revoked
      || value.action === "activity.recordService" && activity.operationId !== value.operationId)
      throw new CrmError("not_found", "原服务记录不可读");
    await context.observeSource(activity.source);
    return task ? this.readTask(context, task, activity) : undefined;
  }
  private async finish(context: CrmTimelineContext, value: CrmTimelineReceipt, fingerprint: string, object: CrmActivity | CrmFollowUpTask) {
    const receipt = this.publicReceipt(value);
    await context.store.saveReceipt({ ...receipt, tenantId: context.access.tenantId, actorId: context.access.userId, fingerprint });
    await context.committed(receipt, object);
    return receipt;
  }
}
