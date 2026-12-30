/** Rental keeps its own SQL view marker. Only the column codec and body format
 * are shared with the selected SDK. No entry here grants access to a row. */
import { AiBodyStorageCodec, isAiBodyRecord } from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';
import { AiTaskRepositoryError } from '../../task-errors';
export { AiBodyStorageCodec, isAiBodyRecord, AI_BODY_STORAGE_VERSION, AI_BODY_TITLE_PLACEHOLDER, type AiBodyCipher }
  from '@rental-os/ai-native-server/runtime/public-rental-adapter-ports';

export const AI_BODY_STORAGE = Symbol('AI_BODY_STORAGE');
const unavailable = () => new AiTaskRepositoryError('AI_RESOURCE_UNAVAILABLE');
type RecordValue = Record<string, unknown>;

export function requireAiBodyStorage(db: object): AiBodyStorageCodec {
  const codec: unknown = Reflect.get(db, AI_BODY_STORAGE);
  if (!(codec instanceof AiBodyStorageCodec)) throw unavailable();
  return codec;
}

const clientBinding = (row: RecordValue) => [row.id, row.tenantId, row.workspaceId,
  row.channel, row.principalKind, row.principalHash];

/** Raw SQL repositories use this explicitly at their original parameter/read
 * boundary. No generic SQL parsing, transaction replacement or second copy. */
export function encodeAiClientMaterialBodies(db: object, row: RecordValue) {
  const codec = requireAiBodyStorage(db), binding = clientBinding(row);
  return Object.fromEntries((['command', 'material', 'publication'] as const).map(column =>
    [column, codec.encode('aiClientSceneMaterial', column, binding, row[column])]));
}

export function decodeAiClientMaterialBodies(db: object, row: unknown): unknown {
  if (!isAiBodyRecord(row)) throw unavailable();
  const codec = requireAiBodyStorage(db), binding = clientBinding(row);
  return { ...row, ...Object.fromEntries((['command', 'material', 'publication'] as const).map(column =>
    [column, codec.decode('aiClientSceneMaterial', column, binding, row[column])])) };
}
