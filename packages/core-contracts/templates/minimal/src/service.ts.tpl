/** 身份及授权由宿主按原事务注入；只核本人对象和原账，读取不改变当前业务状态。 */
import { randomUUID } from "node:crypto";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { bindCoreResource, readCoreOperationReceipt, type CoreActionContext,
  type CoreActionHost, type CoreOperationStore } from "@rental-os/core-contracts/server-sdk";
import { ItemError, ItemSchema, ItemViewSchema, type Item, type ListQuery, type Receipt } from "./contracts";
import { items } from "./http";

export interface StoredReceipt { operationId: string; actorId: string; fingerprint: string; item: Item }
export interface ItemRepository {
  authorizeNew(): Promise<void>;
  page(query: ListQuery): Promise<{ rows: Item[]; total: number }>;
  find(id: string): Promise<Item | undefined>;
  create(item: Item): Promise<void>;
  update(item: Item, expectedRevision: number): Promise<void>;
  receipt(operationId: string): Promise<StoredReceipt | undefined>;
  saveReceipt(receipt: StoredReceipt): Promise<void>;
}
export type ItemExecution = CoreActionHost<ItemRepository>;
type Context = CoreActionContext<ItemRepository>;
type Original = CoreOperationStore<StoredReceipt, Receipt>;
type Write = "create" | "update" | "archive";
function visible(value: Item | undefined, ctx: Context) {
  if (!value || value.tenantId !== ctx.tenantId || value.createdBy !== ctx.actorId)
    throw new ItemError("not_found", "条目不存在或不属于当前成员");
  return ItemSchema.parse(value);
}
function view(item: Item) { const { tenantId: _tenantId, ...fields } = item; return ItemViewSchema.parse(fields); }

function original(ctx: Context): Pick<Original, "read" | "project"> {
  const store = ctx.transaction;
  return {
    read: id => store.receipt(id),
    async project({ actorId, fingerprint, operationId, item }) {
      if (actorId !== ctx.actorId) throw new ItemError("denied", "当前成员无权读取原操作");
      // 当前对象只用于确定可见性。原结果必须是当时的字段，不能用最新修订回填。
      visible(await store.find(item.id), ctx);
      return { operationId, fingerprint, result: { operationId, item: view(visible(item, ctx)) } };
    }
  };
}

type Input<K extends Write> = ReturnType<typeof items.actions[K]["definition"]["inputSchema"]["parse"]>;
function change<K extends Write>(action: K, apply: (ctx: Context, input: Input<K>) => Promise<Item>) {
  return {
    // 保留原指纹字段顺序；动作属于意图，不改变原 tenant_id + operation_id 唯一性。
    encodeIntent: (ctx: Context, input: Input<K>) => JSON.stringify([ctx.actorId, action, input]),
    operation(ctx: Context, input: Input<K>): Original {
      return { ...original(ctx), authorizeNew: () => ctx.transaction.authorizeNew(), async record({ operationId, fingerprint }) {
        const item = visible(await apply(ctx, input), ctx);
        const fact = { operationId, item, actorId: ctx.actorId, fingerprint };
        await ctx.transaction.saveReceipt(fact);
        return fact;
      } };
    }
  };
}

export class ItemService {
  readonly run;
  constructor(execution: ItemExecution, private readonly clock: () => Date = () => new Date()) {
    if (typeof execution?.run !== "function") throw new Error("item_execution_unavailable");
    this.run = bindCoreResource(items, execution, {
      list: { async handler(ctx, query) {
        const page = await ctx.transaction.page(query);
        return { total: page.total, rows: page.rows.map(row => view(visible(row, ctx))) };
      } },
      get: { async handler(ctx, { itemId }) { return view(visible(await ctx.transaction.find(itemId), ctx)); } },
      receipt: { async handler(ctx, { operationId }) {
        const reader = original(ctx);
        // 查无记录与他人记录均不向本调用者提供执行或重试依据。
        const previous = await readCoreOperationReceipt(operationId, { ...reader, async read(id) {
          const fact = await reader.read(id);
          return fact?.actorId === ctx.actorId ? fact : undefined;
        } });
        return previous ? { status: "recorded" as const, receipt: previous.result } : { status: "unavailable" as const };
      } },
      create: change("create", async (ctx, input) => {
        const now = this.clock().toISOString();
        const item = ItemSchema.parse({ id: randomUUID(), tenantId: ctx.tenantId, createdBy: ctx.actorId,
          title: input.title, description: input.description, state: "active", revision: 1, createdAt: now, updatedAt: now });
        await ctx.transaction.create(item); return item;
      }),
      update: change("update", (ctx, input) => this.edit(ctx, input, { title: input.title, description: input.description })),
      archive: change("archive", (ctx, input) => this.edit(ctx, input, { state: "archived" }))
    });
  }
  list(principal: CorePrincipal, input: unknown = {}) { return this.run(principal, "list", input); }
  get(principal: CorePrincipal, itemId: string) { return this.run(principal, "get", { itemId }); }
  receipt(principal: CorePrincipal, operationId: string) { return this.run(principal, "receipt", { operationId }); }
  create(principal: CorePrincipal, input: unknown) { return this.run(principal, "create", input); }
  update(principal: CorePrincipal, input: unknown) { return this.run(principal, "update", input); }
  archive(principal: CorePrincipal, input: unknown) { return this.run(principal, "archive", input); }

  private async edit(ctx: Context, input: Input<"archive">, update: Partial<Pick<Item, "title" | "description" | "state">>) {
    const item = visible(await ctx.transaction.find(input.itemId), ctx);
    if (item.revision !== input.expectedRevision || item.revision >= Number.MAX_SAFE_INTEGER)
      throw new ItemError("revision_conflict", "条目已变化，请重新读取后操作");
    if (item.state !== "active") throw new ItemError("state_conflict", "已归档条目不能编辑或再次归档");
    const next = ItemSchema.parse({ ...item, ...update, revision: item.revision + 1, updatedAt: this.clock().toISOString() });
    await ctx.transaction.update(next, input.expectedRevision); return next;
  }
}
