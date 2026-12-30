/** A candidate sees an original task, not the owner's mandate. Only an exact
 * current offer can start one acceptance. Unknown replies retain the same key. */
import { CoreMandateHandoffCommandSchema, CoreMandateHandoffLocatorSchema, CoreMandateHandoffOfferSchema,
  CoreMandateHandoffReceiptSchema, type CoreMandateHandoffCommand, type CoreMandateHandoffLocator } from '@rental-os/core-contracts/ai';
import { clearSettingsReference, readSettingsReference, retainSettingsReference, type SettingsReferenceStorage } from '../../operation-reference';
import type { PlatformAgentTaskSource } from './agent-task-sources';
import { ORIGINAL_TASK_DETAIL_READ_WINDOW_MS } from './useAgentTaskReadExpiry';

type Port = NonNullable<PlatformAgentTaskSource['mandateHandoff']>;
export async function readHandoffOffer(port: Port, point: CoreMandateHandoffLocator, signal: AbortSignal, current: () => boolean) {
  const locator = CoreMandateHandoffLocatorSchema.parse(point);
  const start = performance.now();
  if (signal.aborted || !current()) throw Error('AI_SCOPE_CHANGED');
  const offer = CoreMandateHandoffOfferSchema.parse(await port.offer({ ...locator }, signal));
  const until = start + Math.min(ORIGINAL_TASK_DETAIL_READ_WINDOW_MS, Date.parse(offer.validUntil) - Date.parse(offer.checkedAt));
  if (signal.aborted || !current() || !(performance.now() < until) || offer.taskId !== locator.taskId
    || offer.itemId !== locator.itemId || offer.taskRevision !== locator.taskRevision || offer.itemRevision !== locator.itemRevision)
    throw Error('AI_REVISION_CONFLICT');
  return { locator, level: offer.level, validUntil: offer.validUntil, until };
}

export type HandoffOffer = Awaited<ReturnType<typeof readHandoffOffer>>;
// Revisions and levels can change while a reply is lost. They belong in the
// saved command, never in the lock name or the key used to prevent a resend.
export function handoffKey(scope: string, item: Pick<CoreMandateHandoffLocator, 'taskId' | 'itemId'>) {
  return scope + ':' + JSON.stringify([item.taskId, item.itemId]);
}
function handoffReference(storage: SettingsReferenceStorage | undefined, scope: string, key: string) {
  return readSettingsReference(storage, key, value => {
    const command = CoreMandateHandoffCommandSchema.parse(value);
    return key === handoffKey(scope, command) ? command : null;
  });
}

/** Discover only this member's references. Do not require an active queue
 * row, read other values, or allow a damaged item to retire a sibling. */
export function handoffReferences(storage: Storage | undefined, scope: string) {
  if (!storage) return;
  const items = new Map<string, CoreMandateHandoffCommand | null>();
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(scope + ':')) continue;
      const { pending, blocked } = handoffReference(storage, scope, key);
      if (pending || blocked) items.set(key, pending);
    }
    return items;
  } catch { return; }
}

/** Called under the same browser lock as the retained reference. Never use
 * the presence or disappearance of a queue row to decide a write outcome. */
export async function confirmHandoff(port: Port, storage: SettingsReferenceStorage | undefined, scope: string,
  target: HandoffOffer | CoreMandateHandoffCommand, signal: AbortSignal, current: () => boolean) {
  const key = handoffKey(scope, 'locator' in target ? target.locator : target);
  const { blocked, pending } = handoffReference(storage, scope, key);
  if (blocked || signal.aborted || !current()) throw Error('AI_SCOPE_CHANGED');
  const accepting = 'locator' in target;
  if (accepting ? pending || !(performance.now() < target.until) : !pending || JSON.stringify(pending) !== JSON.stringify(target))
    throw Error('AI_REVISION_CONFLICT');
  const command = accepting ? CoreMandateHandoffCommandSchema.parse({ ...target.locator, level: target.level,
    operationId: crypto.randomUUID() }) : target;
  if (accepting) retainSettingsReference(storage, key, command);
  const receipt = CoreMandateHandoffReceiptSchema.parse(accepting
    ? await port.accept({ ...command }, signal) : await port.receipt({ ...command }, signal));
  if (signal.aborted || !current() || receipt.operationId !== command.operationId || receipt.status !== 'accepted'
    || accepting && Date.parse(receipt.acceptedAt) >= Date.parse(target.validUntil)) throw Error('AI_RESULT_UNKNOWN');
  clearSettingsReference(storage, key, command);
  return receipt;
}
