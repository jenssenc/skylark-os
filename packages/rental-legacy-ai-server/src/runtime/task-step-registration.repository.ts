/** Independent-host registration facade. The host retains its transaction,
 * catalogue and customer-only client policy; no external Native is accepted. */
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AiTaskTransactionBoundary } from '../task-transactions';
import { createIndependentAiTaskStepRegistrations, type IndependentAiTaskStepRegistrations,
  type AiStepRegistrationAuthority, type AiStepReplayAuthority } from '@rental-os/ai-native-server/task-steps';

export { aiStepActionId, AiStepOriginalRegistrationUnavailableError, AiStepRegistrationCommitUnknownError,
  type AiStepRegistrationCommand, type AiStepReplayCommand, type AiStepReplayAuthority,
  type AiStepOriginalRegistrationGrant, type AiStepRegistrationAuthority } from '@rental-os/ai-native-server/task-steps';

export class TaskStepRegistrationRepository {
  readonly #registrations: IndependentAiTaskStepRegistrations;
  constructor(db: Pick<PrismaClient, '$transaction'>, authority: AiStepRegistrationAuthority,
    clock: () => Date, newId: (() => string) | undefined, readAuthority: AiStepReplayAuthority | undefined,
    transactions: Pick<AiTaskTransactionBoundary<Prisma.TransactionClient>, 'withAiTaskTransaction'>,
    admitsTool: (toolCode: string, toolVersion: string) => boolean, nativeScope = false) {
    this.#registrations = createIndependentAiTaskStepRegistrations({ db, registration: authority, clock, newId,
      replay: readAuthority, transactions, admitsTool, nativeScope });
  }

  register(value: unknown, existingOnly = false): ReturnType<IndependentAiTaskStepRegistrations['register']> {
    return this.#registrations.register(value, existingOnly);
  }

  readReplay(value: unknown): ReturnType<IndependentAiTaskStepRegistrations['readReplay']> {
    return this.#registrations.readReplay(value);
  }
}
