/** 一个合作操作键只对应本人和本空间的一次意图。原结果不可核时只返回未知，不自动重投。 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalHttpApplications } from "./http-applications";
import { requestFingerprint } from "./postgres-idempotency";
import { partnerActor, partnerIntent, partnerNamespace, partnerOperationKey } from "./postgres-partner-storage";
import { PARTNER_ACTIONS, partnerCommand, partnerOperation, type PartnerOperation } from "./partner-assets";

const uuid = z.string().uuid();
const original = z.object({ id: uuid, action: z.enum(PARTNER_ACTIONS), operationId: partnerOperation }).strict();
const receipt = z.discriminatedUnion("status", [
  original.extend({ status: z.literal("committed"), revision: z.number().positive().int(), eventId: uuid, recordedAt: z.string().datetime() }),
  original.extend({ status: z.literal("rejected"), expectedRevision: z.number().positive().int(), message: z.string().min(1),
    rejectionFingerprint: z.string().regex(/^[a-f0-9]{64}$/u) })
]);
type Result = z.infer<typeof receipt>;
function publicReceipt(result: Result): PartnerOperation {
  if (result.status === "committed") return result;
  const { rejectionFingerprint: _internal, ...visible } = result;
  return visible;
}
export class RentalPartnerApplication {
  constructor(private readonly core: RentalHttpApplications["core"], private readonly idempotent: RentalHttpApplications["idempotent"]) {}
  private context(tenantId: string, id: string, operationId: string) {
    if (!uuid.safeParse(id).success || !partnerOperation.safeParse(operationId).success)
      throw new BadRequestException("合作协议或操作号无效");
    const actor = partnerActor(tenantId), repository = this.core.partnerAgreements(tenantId);
    const key = partnerOperationKey(actor, operationId);
    const replay = async (value: unknown): Promise<Result | undefined> => {
      actor.current();
      const decoded = receipt.safeParse(value);
      if (!decoded.success || decoded.data.id !== id || decoded.data.operationId !== operationId
        || !await repository.verify(tenantId, decoded.data)) return undefined;
      actor.current();
      return decoded.data;
    };
    return { actor, repository, key, replay };
  }
  async original(tenantId: string, id: string, operationId: string): Promise<PartnerOperation> {
    const { key, replay, actor } = this.context(tenantId, id, operationId);
    const result = await this.idempotent.readReceipt({ tenantId, action: partnerNamespace, orderId: null, key, replay });
    actor.current();
    return result ? publicReceipt(result) : { status: "unknown" };
  }
  async execute(tenantId: string, id: string, body: unknown): Promise<PartnerOperation> {
    const parsed = partnerCommand.safeParse(body);
    if (!parsed.success) throw new BadRequestException({ message: "合作办理字段无效",
      issues: parsed.error.issues.map(row => ({ field: row.path.join("."), message: row.message })) });
    const input = parsed.data, { operationId, action, expectedRevision } = input;
    const { actor, repository, key, replay } = this.context(tenantId, id, operationId);
    partnerActor(tenantId, action);
    const request = partnerIntent(actor, id, input);
    const result = await this.idempotent.execute<Result>({ tenantId, action: partnerNamespace, orderId: null, key, fallbackKey: key,
      request, replay, run: async tx => {
        actor.current();
        await tx.$executeRaw(sql`SAVEPOINT rental_partner_command`);
        try {
          const response = await repository.command(tx, tenantId, id, input);
          actor.current();
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_partner_command`);
          return response;
        } catch (error) {
          if (!(error instanceof ConflictException || error instanceof BadRequestException)) throw error;
          await tx.$executeRaw(sql`ROLLBACK TO SAVEPOINT rental_partner_command`);
          await tx.$executeRaw(sql`RELEASE SAVEPOINT rental_partner_command`);
          actor.current();
          if (!expectedRevision) {
            // 并发首建等待空间锁后可能已被同键办成。交回原执行器再核指纹和当前读权，空对象不登记拒绝。
            const [prior] = await tx.$queryRaw<Array<{ response: unknown }>>(sql`SELECT response FROM rental_order_idempotency_records
              WHERE "tenantId"=${tenantId} AND "workspaceId"=${actor.workspaceId} AND action=${partnerNamespace}
                AND "idempotencyKey"=${key} AND status='succeeded' AND "orderId" IS NULL`);
            const existing = receipt.safeParse(prior?.response);
            if (!existing.success) throw error;
            return existing.data;
          }
          const rejected = { id, operationId, action, status: "rejected" as const, expectedRevision, message: error.message };
          return { ...rejected, rejectionFingerprint: requestFingerprint({ key, rejected, requestHash: requestFingerprint(request) }) };
        }
      } });
    actor.current();
    return publicReceipt(result);
  }
}
