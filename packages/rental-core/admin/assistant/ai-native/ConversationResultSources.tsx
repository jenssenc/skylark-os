/** The original result supplies the source reference. Reopening it uses the
 * same guarded source reader for current and saved results. */
import { useCallback, useLayoutEffect, useRef } from 'react';
import type { AiTaskModelObservationDraft } from '@rental-os/shared';
import { TaskModelSources, type TaskModelSourceReader } from '@rental-os/rental-legacy-ai-admin/source/ai-native/TaskModelSources';
import { useRentalAssistant } from '../host';
import { conversationReadAccessDenied, conversationReceiptUnavailable } from './conversation-read-errors';

export function ConversationResultSources({ result, current, onUnavailable }: {
  result: AiTaskModelObservationDraft; current(): boolean; onUnavailable(): void;
}) {
  const { aiTaskCenterApi, currentSessionSignal } = useRentalAssistant();
  const signal = currentSessionSignal();
  const available = result.status === 'available' && result.sources.length > 0 && !signal.aborted && current();
  const scope = useRef({ current, onUnavailable, reader: null as TaskModelSourceReader | null });
  const read = useCallback<TaskModelSourceReader>(async (reference, sourceSignal) => {
    const live = () => available && !signal.aborted && !sourceSignal.aborted && !document.hidden
      && scope.current.reader === read && scope.current.current();
    const source = result.sources.find(item => item.kind === reference.source.kind && item.index === reference.source.index
      && item.referenceHash === reference.source.referenceHash);
    if (!live() || reference.taskId !== result.taskId || reference.resultId !== result.resultId || !source) throw Error('AI_SCOPE_CHANGED');
    // A server refusal can arrive after switching to review. Report it only
    // to the original owner, which checks the exact result before withdrawal.
    const withdraw = scope.current.onUnavailable;
    try {
      const value = await aiTaskCenterApi.source({ taskId: result.taskId, resultId: result.resultId, source }, AbortSignal.any([sourceSignal, signal]));
      if (!live()) throw Error('AI_SCOPE_CHANGED');
      // A different source invalidates the answer too. The shared renderer
      // still checks the content contract and renders only inert text.
      if (value?.taskId !== result.taskId || value.runId !== result.runId || value.resultId !== result.resultId
        || value.source?.kind !== source.kind || value.source.index !== source.index || value.source.referenceHash !== source.referenceHash)
        throw Error('AI_REVISION_CONFLICT');
      const text = value.content?.value;
      if (typeof text !== 'string' || text.length > 65536 || new TextEncoder().encode(text).length > 65536) throw Error('AI_RESOURCE_UNAVAILABLE');
      return value;
    } catch (failure) {
      if (!signal.aborted && (conversationReceiptUnavailable(failure) || live() && conversationReadAccessDenied(failure))) withdraw();
      throw failure;
    }
  }, [available, result, aiTaskCenterApi, signal]);
  useLayoutEffect(() => {
    scope.current = { current, onUnavailable, reader: read };
    return () => { scope.current.reader = null; };
  }, [read, current, onUnavailable]);
  return available ? <TaskModelSources result={result} read={read} /> : null;
}
