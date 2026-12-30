/** 审阅、生成和运行期组装共用同一业务投影。只读已校验的声明，不能触及 Node 或业务实现。 */
import { CORE_CONTRACT_VERSION, corePermissionCode } from "./manifest";
import { blueprintReconcileRead, type CoreDomainBlueprint } from "./blueprint";

export const canonical = (value: unknown) => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
const byKey = <T>(items: T[], key: (item: T) => string) => Object.fromEntries(items.map(item => [key(item), item]));
export const sorted = <T>(values: T[]) => [...values].sort();

// 身份明确的清单项按键比较。检查点和一次动作内的事件保留顺序，不靠排序掩盖先后变化。
export function businessView(b: CoreDomainBlueprint) {
  const code = (p: { resource: string; action: string }) => corePermissionCode(b.coreId, p);
  return {
    contractVersion: CORE_CONTRACT_VERSION, format: b.format, coreId: b.coreId, packageName: b.packageName,
    version: b.version, scope: b.scope, pendingRules: sorted(b.pendingRules),
    permissions: Object.fromEntries(b.permissions.map(p => [code(p), p.grant])),
    entities: byKey(b.entities.map(({ name: _name, states, precision, storage, ...entity }) => ({ ...entity,
      states: byKey(states, s => s.id), precision: byKey(precision, f => f.field), storage: storage && {
        table: storage.table, indexes: sorted(storage.indexes), constraints: sorted(storage.constraints) }
    })), e => e.id),
    actions: byKey(b.actions.map(a => ({ ...a, reconcileRead: blueprintReconcileRead(a), permissions: sorted(a.permissions), scopeKinds: sorted(a.scopeKinds),
      audiences: sorted(a.audiences), entries: sorted(a.entries), from: sorted(a.from) })), a => a.actionId),
    events: byKey(b.events.map(({ title: _title, fields, readPermissions, ...event }) => ({ ...event,
      fields: byKey(fields, f => f.id), readPermissions: sorted(readPermissions.map(code)) })), e => e.type + "@" + e.version),
    pages: byKey(b.pages.map(({ title: _title, menu, permissions, actions, ...page }) => ({ ...page,
      menu: !!menu, permissions: sorted(permissions.map(code)), actions: byKey(actions, a => a.actionId) })), p => p.host + ":" + p.id)
  };
}
