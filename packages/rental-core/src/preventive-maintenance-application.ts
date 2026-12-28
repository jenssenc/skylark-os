/**
 * Rental 预防性养护原操作幂等应用服务（REX-PM-02～PM-05）。
 * 负责将每个预防性养护写命令绑定到 (workspaceId, actorId, action, targetId, operationId) 原幂等账，
 * 在同一数据库事务内提交业务结果与原操作收据，提供 unknown 失应答只读回查入口，绝不盲目重发。
 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getRequestIdentity, getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { RentalHttpApplications } from "./http-applications";
import { assertPreventiveMaintenanceAuthority, type PmAuthorityAction } from "./postgres-preventive-maintenance";
import type { PmOperationReceipt } from "./preventive-maintenance";

interface StoredPmReceipt {
  tenantId: string;
  workspaceId: string;
  actorId: string;
  action: string;
  targetId: string;
  receipt: Exclude<PmOperationReceipt, { status: "unknown" }>;
}

const VALID_OPERATION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const VALID_ACTION_PATTERN = /^[a-z_]{2,48}$/u;

export class RentalPreventiveMaintenanceApplication {
  constructor(
    private readonly core: RentalHttpApplications["core"],
    private readonly idempotent: RentalHttpApplications["idempotent"],
  ) {}

  private context(
    tenantId: string,
    actorId: string,
    action: string,
    targetId: string,
    operationId: string,
    authority: PmAuthorityAction,
  ) {
    if (
      !VALID_ACTION_PATTERN.test(action)
      || !VALID_OPERATION_PATTERN.test(operationId)
      || !targetId.trim()
      || targetId.length > 191
    ) {
      throw new BadRequestException("预防性养护原操作标识或目标无效");
    }
    const identity = structuredClone(getRequestIdentity());
    const locations = structuredClone(getRequestLocationIds());
    const workspaceId = identity?.workspaceId ?? "";
    const current = () => {
      if (
        actorId !== identity?.userId
        || !isDeepStrictEqual(identity, getRequestIdentity())
        || !isDeepStrictEqual(locations, getRequestLocationIds())
      ) {
        throw new ForbiddenException("预防性养护操作身份或地点范围已变化");
      }
      assertPreventiveMaintenanceAuthority(getRequestIdentity(), tenantId, workspaceId, authority);
    };
    current();
    return {
      tenantId,
      workspaceId,
      actorId,
      action,
      targetId,
      operationId,
      current,
      key: createHash("sha256").update(JSON.stringify([workspaceId, actorId, action, targetId, operationId])).digest("hex"),
    };
  }

  private async replay(
    ctx: ReturnType<RentalPreventiveMaintenanceApplication["context"]>,
    value: unknown,
  ): Promise<StoredPmReceipt | undefined> {
    ctx.current();
    const stored = value as StoredPmReceipt | undefined;
    const receipt = stored?.receipt;
    if (
      !stored
      || stored.tenantId !== ctx.tenantId
      || stored.workspaceId !== ctx.workspaceId
      || stored.actorId !== ctx.actorId
      || stored.action !== ctx.action
      || stored.targetId !== ctx.targetId
      || !receipt
      || receipt.operationId !== ctx.operationId
      || receipt.action !== ctx.action
    ) {
      return undefined;
    }
    await this.core.verifyPreventiveMaintenanceReceiptScope(ctx.tenantId);
    ctx.current();
    return stored;
  }

  /** 按本人、当前空间、动作与原操作键只读核对结果；PRO 关闭后仍允许核对原结果，缺收据保持 unknown。 */
  async readReceipt(
    tenantId: string,
    actorId: string,
    action: string,
    targetId: string,
    operationId: string,
  ): Promise<PmOperationReceipt> {
    const ctx = this.context(tenantId, actorId, action, targetId, operationId, "read");
    await this.core.verifyPreventiveMaintenanceReceiptScope(tenantId);
    ctx.current();
    const stored = await this.idempotent.readReceipt({
      tenantId,
      action: `pm.${action}`,
      key: ctx.key,
      orderId: null,
      replay: value => this.replay(ctx, value),
    });
    ctx.current();
    return stored?.receipt ?? { status: "unknown" };
  }

  /** 在同一事务内提交业务写入及原操作收据；可解释的业务拒绝也会落账，防止客户端重复试探。 */
  async execute<T extends { id?: string; revision?: number; workOrderId?: string | null; assetControlId?: string | null }>(
    tenantId: string,
    actorId: string,
    action: string,
    targetId: string,
    authority: PmAuthorityAction,
    payload: { operationId: string; expectedRevision?: number; [key: string]: unknown },
    run: (tx: Prisma.TransactionClient) => Promise<{
      objectId: string;
      revision: number;
      workOrderId?: string | null;
      assetControlId?: string | null;
      summary?: Record<string, unknown>;
    }>,
  ): Promise<PmOperationReceipt> {
    if (!payload || typeof payload.operationId !== "string") {
      throw new BadRequestException("预防性养护写操作必须提供有效的 operationId");
    }
    const ctx = this.context(tenantId, actorId, action, targetId, payload.operationId, authority);
    const expectedRevision = typeof payload.expectedRevision === "number" ? payload.expectedRevision : 0;

    const stored = await this.idempotent.execute<StoredPmReceipt>({
      tenantId,
      action: `pm.${action}`,
      key: ctx.key,
      fallbackKey: ctx.key,
      request: { tenantId, workspaceId: ctx.workspaceId, actorId, action, targetId, payload },
      replay: value => this.replay(ctx, value),
      run: async tx => {
        try {
          const committed = await run(tx);
          ctx.current();
          return {
            tenantId,
            workspaceId: ctx.workspaceId,
            actorId,
            action,
            targetId,
            receipt: {
              status: "committed",
              operationId: payload.operationId,
              action,
              objectId: committed.objectId,
              revision: committed.revision,
              workOrderId: committed.workOrderId ?? null,
              assetControlId: committed.assetControlId ?? null,
              ...(committed.summary ? { summary: committed.summary } : {}),
            },
          };
        } catch (err) {
          if (err instanceof ConflictException || err instanceof BadRequestException) {
            ctx.current();
            return {
              tenantId,
              workspaceId: ctx.workspaceId,
              actorId,
              action,
              targetId,
              receipt: {
                status: "rejected",
                operationId: payload.operationId,
                action,
                targetId,
                expectedRevision,
                message: err.message || "预防性养护操作被业务规则拒绝",
              },
            };
          }
          throw err;
        }
      },
    });
    ctx.current();
    return stored.receipt;
  }
}
