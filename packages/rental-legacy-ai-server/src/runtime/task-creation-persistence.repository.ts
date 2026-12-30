/** Rental 只允许原客户使用 client 入口。新建与原号读取都走同一受限仓储，
 * 事务仍由原宿主建立，公共巡检持有的外部事务入口不在此处开放。 */
import { randomUUID } from 'node:crypto';
import { createCustomerClientTaskCreation, type AiTaskCreationReceiptAuthority }
  from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';
export type { AiTaskCreationAuthority, AiTaskCreationReceiptAuthority }
  from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';

type CreationParameters = Parameters<typeof createCustomerClientTaskCreation>;
export class TaskCreationPersistenceRepository {
  readonly #repository: ReturnType<typeof createCustomerClientTaskCreation>;
  constructor(...args: CreationParameters) {
    this.#repository = createCustomerClientTaskCreation(...args);
  }

  static originalReceiptReader(db: CreationParameters[0], authority: AiTaskCreationReceiptAuthority,
    transactions: CreationParameters[4], clock: () => Date = () => new Date()) {
    const { readCreation } = createCustomerClientTaskCreation(db, undefined, clock, randomUUID, transactions, authority);
    return Object.freeze({ readCreation });
  }

  create(value: unknown) { return this.#repository.create(value); }
  readCreation(value: unknown) { return this.#repository.readCreation(value); }
}
