/** Confirmation is scoped to one exact item. Receipt recovery lives above
 * the queue: after taking over the item may already have left the page. */
import { useLayoutEffect, useRef, useState } from 'react';
import type { CoreMandateHandoffCommand, CoreMandateHandoffLocator } from '@rental-os/core-contracts/ai';
import { useLocale } from '../../app/locale';
import { ActionButton, Alert, ConfirmAction } from '../../components/ui';
import type { PlatformAgentTaskSource } from './agent-task-sources';
import { confirmHandoff, handoffKey, handoffReferences, readHandoffOffer, type HandoffOffer } from './mandate-handoff';
import { useAgentTaskReadExpiry } from './useAgentTaskReadExpiry';

function storage() {
  try { return window.localStorage; } catch { return undefined; }
}

export function useMandateHandoff(port: PlatformAgentTaskSource['mandateHandoff'], scope: string,
  session: AbortSignal, current: () => boolean, refresh: () => void) {
  const { locale } = useLocale(), text = (zh: string, en: string) => locale === 'en-US' ? en : zh;
  const [offer, setOffer] = useState<HandoffOffer & { current(): boolean }>();
  const [accepted, setAccepted] = useState<{ taskId: string; itemId: string; acceptedAt: string }>();
  const flights = useRef(new Map<string, AbortController>());
  const [references, setReferences] = useState<ReturnType<typeof handoffReferences>>();
  useLayoutEffect(() => {
    if (!port) return;
    const abort = () => {
      for (const controller of flights.current.values()) controller.abort();
      flights.current.clear();
    };
    const visibility = () => {
      abort(); setOffer(undefined); setAccepted(undefined);
      setReferences(session.aborted || document.hidden ? undefined : handoffReferences(storage(), scope));
    };
    const reload = (event: StorageEvent) => {
      if (!event.key) return visibility();
      if (session.aborted || document.hidden || !event.key.startsWith(scope + ':')) return;
      setOffer(previous => previous && event.key === handoffKey(scope, previous.locator) ? undefined : previous);
      setReferences(handoffReferences(storage(), scope));
    };
    visibility();
    window.addEventListener('storage', reload);
    document.addEventListener('visibilitychange', visibility);
    session.addEventListener('abort', visibility);
    return () => {
      abort();
      window.removeEventListener('storage', reload);
      document.removeEventListener('visibilitychange', visibility);
      session.removeEventListener('abort', visibility);
    };
  }, [scope, port, session]);
  useAgentTaskReadExpiry(offer?.until ?? Infinity, () => setOffer(undefined));

  const blocked = (point: Pick<CoreMandateHandoffLocator, 'taskId' | 'itemId'>) => {
    const key = handoffKey(scope, point);
    return !references || !navigator.locks || references.has(key) || flights.current.has(key);
  };
  async function review(point: CoreMandateHandoffLocator, signal: AbortSignal, live: () => boolean) {
    if (!port || blocked(point) || !live()) throw Error('AI_SCOPE_CHANGED');
    setOffer(undefined); setAccepted(undefined);
    const checked = await readHandoffOffer(port, point, signal, live);
    if (live()) setOffer({ ...checked, current: live });
  }
  const visible = offer && !blocked(offer.locator) && offer.until > performance.now() && offer.current() ? offer : undefined;
  async function run(target: NonNullable<typeof offer> | CoreMandateHandoffCommand) {
    const key = handoffKey(scope, 'locator' in target ? target.locator : target);
    if (!port || flights.current.has(key) || !current() || !navigator.locks) throw Error('AI_SCOPE_CHANGED');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, session]);
    const live = () => !signal.aborted && current() && (!('locator' in target) || target.current());
    flights.current.set(key, controller);
    setAccepted(undefined);
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock || !live()) throw Error('AI_SCOPE_CHANGED');
        const result = await confirmHandoff(port, storage(), scope, target, signal, live);
        const { taskId, itemId } = 'locator' in target ? target.locator : target;
        if (live()) setAccepted({ taskId, itemId, acceptedAt: result.acceptedAt });
      });
    } finally {
      if (flights.current.get(key) === controller) {
        flights.current.delete(key);
        setReferences(handoffReferences(storage(), scope));
        if ('locator' in target) {
          setOffer(previous => previous === target ? undefined : previous);
          if (current()) refresh();
        }
      }
    }
  }
  const banner = !port || !current() ? null : <>
    {(!references || !navigator.locks || [...references.values()].includes(null)) && <Alert type="warning"
      title={text('请检查本机接手记录和存储权限', 'Check local handoff data and storage access')} />}
    {references && [...references].map(([key, pending]) => pending && <Alert key={key} type="warning"
      title={text('接手结果待核对，请勿重复提交', 'Handoff unverified. Do not submit again.')}
      description={[pending.taskId, pending.itemId].join(' · ')}
      action={<ActionButton variant="secondary" disabled={!navigator.locks || flights.current.has(key)}
        label={text('核对原接手结果', 'Check original handoff')} onAction={() => run(pending)} />} />)}
    {accepted && <Alert type="success" title={text('已确认接手，后续办理仍需按原权限操作', 'Handoff accepted. Original permissions still apply.')}
        description={[accepted.taskId, accepted.itemId, new Date(accepted.acceptedAt).toLocaleString(locale)].join(' · ')} />}
    {visible && <Alert type="info" title={text('接手后将停止该任务的自动办理', 'Taking over stops automatic work on this task')}
        description={[visible.locator.taskId, visible.locator.itemId, text('响应截止', 'Respond by'),
          new Date(visible.validUntil).toLocaleString(locale, { timeZoneName: 'short' })].join(' · ')}
        action={<ConfirmAction key={JSON.stringify(visible.locator)} tone="neutral" label={text('接手此项', 'Take over')}
          prompt={text('确认由我接手？', 'Take responsibility?')} onConfirm={() => run(visible)} />} />}
  </>;
  return { banner, review, blocked };
}
