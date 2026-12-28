/** Rental 任务中心和对话只从原快照选择唯一的模型结果引用。正文与当前读权仍由服务端核验。 */
import type { AiTaskSnapshotDraft } from '@rental-os/platform-contracts/ai-task';

export const RENTAL_STANDARD_AI_SCENES = Object.freeze({
  orders: Object.freeze({ code: 'order_explanation', version: '1' }),
  opening: Object.freeze({ code: 'opening_diagnosis', version: '1' }),
  quote: Object.freeze({ code: 'quote_clarification', version: '1' }),
});

export type TaskCenterModelResultReference = Readonly<{ runId: string; stepId: string; resultId: string }>;
const { orders, opening, quote } = RENTAL_STANDARD_AI_SCENES;
const modelResultScenes = new Set<string>([orders.code, opening.code, quote.code]);
export const isRentalModelResultScene = (code: string) => modelResultScenes.has(code);

/** Only unique result keys on retained model steps can be opened precisely. */
export function taskCenterModelResults(snapshot: AiTaskSnapshotDraft): (TaskCenterModelResultReference & { sequence: number })[] {
  if (!isRentalModelResultScene(snapshot.sceneCode)) return [];
  const counts = new Map<string, number>();
  for (const { resultId } of snapshot.steps) {
    if (resultId) counts.set(resultId, (counts.get(resultId) ?? 0) + 1);
  }
  return snapshot.steps.flatMap(({ kind, status, resultId, runId, stepId, sequence }) =>
    kind === 'model' && (status === 'succeeded' || status === 'failed') && resultId && counts.get(resultId) === 1
      ? [{ runId, stepId, resultId, sequence }] : []);
}
