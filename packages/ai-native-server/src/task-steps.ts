/** Public assembly of the original step registration, transition and receipts.
 * The host owns current action evidence and a fixed published tool catalogue. */
import type { Prisma, PrismaClient } from '@prisma/client';
import { isStrictAiTaskTransactionBoundary, withRequiredHeldAiTaskTransaction, type AiTaskTransactionBoundary } from './task-transactions';
import { AiTaskRepositoryError } from './task-errors';
import { TaskStepRegistrationRepository, type AiStepRegistrationAuthority, type AiStepReplayAuthority } from './runtime/task-step-registration.repository';
import { TaskStepTransitionRepository, type AiStepTransitionAuthority } from './runtime/task-step-transition.repository';
import { isPublicAiStepState } from './runtime/task-step-state-validation';
import type { AiStepStateDraft, AiStepStatusDraft, AiTaskEventDraft } from '@rental-os/platform-contracts/ai-task';
import { createAiTaskRunnerRepositoryPorts, type AiTaskRunnerRepositoryAdapters } from './runtime/runner/ai-task-runner.repository-adapter';
import type { AiTaskRepositoryAuthority } from './task-persistence';

/** Use the same normalized scope as Step registration when preparing a proposal. */
export { aiPersistenceScopeColumns, aiPersistenceEventCursor, type AiPersistenceScopeColumns }
  from './runtime/persistence-scope';
export { isPublicAiStepState } from './runtime/task-step-state-validation';
export { aiStepActionId, AiStepOriginalRegistrationUnavailableError, AiStepRegistrationCommitUnknownError,
  type AiStepRegistrationCommand, type AiStepRegistrationAuthority, type AiStepOriginalRegistrationGrant,
  type AiStepReplayCommand, type AiStepReplayAuthority } from './runtime/task-step-registration.repository';
export { AiStepTransitionResultUnknownError, type AiStepTransitionCommand, type AiStepTransitionAuthority,
  type AiStepTransitionGrant } from './runtime/task-step-transition.repository';
export { TaskStepEvidenceAuthority } from './runtime/runner/task-step-evidence.authority';
/** Existing hosts bind their own registration, transition and confirmation repositories. */
export { createAiTaskRunnerRepositoryPorts, type AiTaskRunnerRepositoryCommandFactory,
  type AiTaskRunnerConfirmationCheckpointPort, type AiTaskRunnerRepositoryAdapters } from './runtime/runner/ai-task-runner.repository-adapter';

/** Name the receipt at the formal boundary so downstream declaration emit never
 * needs a private repository path to express an inferred registration method. */
export interface IndependentAiTaskStepRegistrations {
  register(value: unknown, existingOnly?: boolean): Promise<{
    stepId: string; runId: string; sequence: number; stepRevision: number; taskRevision: number;
  } & ({ replayed: true; event: null; runRevision: null } | {
    replayed: false; event: Extract<AiTaskEventDraft, { type: 'step.registered' }>; runRevision: number;
  })>;
  readReplay(value: unknown): Promise<{
    stepId: string; runId: string; sequence: number; stepRevision: number; taskRevision: number;
    status: AiStepStatusDraft; resultRef: string | null; errorCode: string | null;
  }>;
}

/** Original independent-host registration and receipt reads, with a fixed
 * customer-only client policy. This port exposes no borrowed-transaction write. */
export function createIndependentAiTaskStepRegistrations(input: {
  db: Pick<PrismaClient, '$transaction'>;
  registration: AiStepRegistrationAuthority;
  clock: () => Date;
  newId?: () => string;
  replay?: AiStepReplayAuthority;
  transactions: Pick<AiTaskTransactionBoundary<Prisma.TransactionClient>, 'withAiTaskTransaction'>;
  admitsTool(toolCode: string, toolVersion: string): boolean;
  nativeScope?: boolean;
}): IndependentAiTaskStepRegistrations {
  return TaskStepRegistrationRepository.forCustomerClient(input.db, input.registration, input.clock, input.newId, input.replay,
    input.transactions, input.admitsTool, input.nativeScope ?? false);
}

export function createPublicAiTaskSteps(input: {
  db: Pick<PrismaClient, '$transaction'>;
  transactions: AiTaskTransactionBoundary<Prisma.TransactionClient>;
  registration: Required<AiStepRegistrationAuthority>;
  replay: AiStepReplayAuthority;
  transition: AiStepTransitionAuthority;
  /** Current read_step_terminal authority for a committed acknowledgement. */
  delivery: AiTaskRepositoryAuthority;
  /** Only a server-owned scene/tool publication may supply this catalogue. */
  admitsTool(toolCode: string, toolVersion: string): boolean;
  clock?: () => Date;
  newId?: () => string;
}) {
  if (!isStrictAiTaskTransactionBoundary(input?.transactions) || typeof input.db?.$transaction !== 'function'
    || typeof input.registration?.resolveOriginal !== 'function' || typeof input.replay?.resolve !== 'function'
    || typeof input.delivery?.resolve !== 'function' || typeof input.admitsTool !== 'function') throw new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
  const { db, transactions, registration, replay, transition, admitsTool, newId, delivery } = input;
  const clock = input.clock ?? (() => new Date());
  const registrations = new TaskStepRegistrationRepository(db, registration, clock, newId, replay, transactions, admitsTool, true);
  const transitions = new TaskStepTransitionRepository(db, transition, clock, transactions,
    (value): value is AiStepStateDraft => isPublicAiStepState(value) && admitsTool(value.toolCode, value.toolVersion) === true, delivery);
  return Object.freeze({ register: (value: unknown, existingOnly = false) => registrations.register(value, existingOnly),
    registerPendingOn: (tx: Prisma.TransactionClient, command: Parameters<AiStepRegistrationAuthority['resolve']>[0]) =>
      withRequiredHeldAiTaskTransaction(transactions, tx, { kind: 'task', taskId: command.taskId }, () => registrations.register(command, false, tx)),
    readReplay: registrations.readReplay.bind(registrations),
    transition: transitions.transition.bind(transitions) });
}

/** Bind repository acknowledgements to the original Runner lease and revisions. */
export function createPublicAiTaskRunnerStepPorts(input: ReturnType<typeof createPublicAiTaskSteps>,
  adapters: Pick<AiTaskRunnerRepositoryAdapters, 'tasks' | 'commands'>) {
  return createAiTaskRunnerRepositoryPorts({ ...adapters, confirmation: undefined, registrations: input, replays: input, transitions: input });
}
