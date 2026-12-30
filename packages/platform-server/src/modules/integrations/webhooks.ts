/** 版本固定的Webhook交接与接收。运输结果/接收回执不替代原业务结果；失应答不换业务键、不自动重执。
 * worker默认由宿主显式推进；原事件同事务交接只冻结引用，网络请求完全在交接事务之外。 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { AutomationEventEnvelopeSchema, isPlatformEvent, type AutomationEventEnvelope } from "@rental-os/core-contracts/platform-events";
import { WEBHOOK_FORMAT, WebhookConnectionDefinitionSchema, WebhookEnvelopeSchema, WebhookIdSchema, WebhookReceiptSchema, WebhookSubscriptionSchema,
  webhookEventSource, type WebhookEnvelope, type WebhookReceipt } from "@rental-os/core-contracts/external-webhooks";
import type { ServiceIdentityLease } from "@rental-os/core-contracts/service-identities";
import type { PlatformEventState } from "@rental-os/platform-contracts/events";
import type { WebhookConnectionSummary, WebhookDeliverySummary, WebhookDeliveryState, WebhookReceiptSummary } from "@rental-os/platform-contracts/external-webhooks";
import { requestFingerprint } from "@rental-os/platform-contracts/request-fingerprint";
import type { AutomationOutboundHandoff, AutomationEventRetention } from "../automation/events";
import type { PlatformDiagnosticRecorder } from "../../diagnostics/recorder";
import type { DiagnosticObservation } from "@rental-os/platform-contracts/diagnostics";
import type { SecretBox } from "../../common/secret-box";
import type { ServiceIdentitiesApplication } from "../service-identities/service";
import type { ServiceIdentityManagement } from "../service-identities/authority";
import { serviceIdentityRow } from "../service-identities/store";
import { IntegrationHttpTransport, IntegrationTransportError } from "./system-outbound";
import { signWebhook, verifyWebhook, locateWebhookSignature, type WebhookSigningKey } from "./webhook-signature";
import { WEBHOOK_POLICY, webhookTenant, webhookConnection, webhookVersion, webhookAudit, webhookClock, webhookJson,
  type WebhookDatabase, type WebhookTransaction, type WebhookConnector, type WebhookConnectionDefinition,
  type StoredWebhookConnection, type StoredWebhookVersion, type StoredWebhookDelivery, type StoredWebhookReceipt } from "./webhook-store";

type Keyring = { current: WebhookSigningKey; previous?: WebhookSigningKey };
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const businessFinished = (receipt: WebhookReceipt) => receipt.acceptance === "rejected" || ["succeeded", "failed", "denied"].includes(receipt.business);
const receiptResult = WebhookReceiptSchema.pick({ business: true, resultReference: true });
/** 两端都在锁住原记录后比较；迟到的非终态不能冲掉已确认的业务事实或重置保留期。 */
function keepConfirmed(previous: WebhookReceipt, next: WebhookReceipt): boolean {
  if (previous.deliveryId !== next.deliveryId || previous.eventId !== next.eventId
    || previous.receiptId !== next.receiptId || previous.originalKey !== next.originalKey)
    throw new ConflictException("原接收回执或动作键发生变化，请人工核对");
  const confirmed = businessFinished(previous), referenceChanged = previous.resultReference?.type !== next.resultReference?.type
    || previous.resultReference?.id !== next.resultReference?.id;
  if (previous.acceptance !== next.acceptance || confirmed && businessFinished(next)
    && (previous.business !== next.business || referenceChanged)
    || referenceChanged && (confirmed ? next.resultReference !== null : previous.resultReference !== null))
    throw new ConflictException("原回执的业务结果或结果引用冲突，请人工核对");
  return confirmed;
}
export const WEBHOOK_DIAGNOSTIC_OPERATIONS = ["external.webhook.delivery", "external.webhook.receipt"] as const;
export class WebhookApplication<Tx extends WebhookTransaction = WebhookTransaction> {
  private readonly connectors: ReadonlyMap<string, WebhookConnector<Tx>>;
  readonly outbound: AutomationOutboundHandoff<Tx>;
  readonly retention: AutomationEventRetention<Tx>;
  constructor(private readonly database: WebhookDatabase<Tx>, private readonly management: ServiceIdentityManagement<Tx>,
    private readonly services: ServiceIdentitiesApplication<Tx>, private readonly secrets: SecretBox,
    private readonly transport: IntegrationHttpTransport, connectors: readonly WebhookConnector<Tx>[],
    private readonly diagnostics?: PlatformDiagnosticRecorder) {
    if (connectors.length > 32 || new Set(connectors.map(value => `${value.id}:${value.version}`)).size !== connectors.length)
      throw new Error("webhook_connector_registration_invalid");
    this.connectors = new Map(connectors.map(value => {
      const events = value.events.map(event => WebhookSubscriptionSchema.parse(event));
      if (!events.length || events.length > 100 || new Set(events.map(event => `${webhookEventSource(event)}:${event.type}:${event.version}`)).size !== events.length)
        throw new Error("webhook_connector_events_invalid");
      return [`${value.id}:${value.version}`, Object.freeze({ ...value, events: structuredClone(events),
        target: value.target.bind(value), eventTarget: value.eventTarget.bind(value), project: value.project.bind(value),
        accept: value.accept.bind(value), readOriginalResult: value.readOriginalResult.bind(value) })];
    }));
    this.outbound = Object.freeze({ id: "external.webhook", append: (tx: Tx, event: Readonly<AutomationEventEnvelope>, state: PlatformEventState) => this.handoff(tx, event, state) });
    this.retention = Object.freeze({ id: "external.webhook", retain: async (tx: Tx, tenantId: string, eventId: string) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM webhook_deliveries WHERE "tenantId" = ${tenantId} AND "eventId" = ${eventId} LIMIT 1`;
      return rows.length > 0;
    } });
  }
  private observe(tenantId: string, eventId: string, operation: typeof WEBHOOK_DIAGNOSTIC_OPERATIONS[number],
    state: DiagnosticObservation["state"], durationMs: number | null = null) {
    if (!this.diagnostics?.policy.enabled) return;
    try {
      // 复用原事件关联；没有URL、密钥、正文或业务字段。观察失败不改变已提交的原结果。
      this.diagnostics.observe({ kind: "event", tenantId, id: eventId }, { operation, observedAt: new Date().toISOString(),
        state, error: state === "unknown" ? "unknown" : state === "rejected" ? "denied" : "none", durationMs,
        slow: durationMs !== null && durationMs >= this.diagnostics.policy.slowRequestMs,
        count: 1, countCoverage: "exact", oldestAgeMs: null });
    } catch { /* 采样不是投递账或重发依据。 */ }
  }
  private connector(definition: WebhookConnectionDefinition) {
    const value = this.connectors.get(`${definition.connectorId}:${definition.connectorVersion}`);
    if (!value || definition.direction === "inbound" && !value.inbound || definition.direction === "outbound" && !value.outbound)
      throw new ForbiddenException("当前连接器或方向尚未装配");
    return value;
  }
  private keys(version: StoredWebhookVersion): Keyring {
    const result = JSON.parse(this.secrets.decrypt(version.keysEncrypted).keys) as Keyring;
    if (result.previous && version.previousKeyUntil) result.previous.acceptUntil = version.previousKeyUntil;
    else delete result.previous;
    return result;
  }
  private async summary(tx: Tx, row: StoredWebhookConnection): Promise<WebhookConnectionSummary<WebhookConnectionDefinition>> {
    const version = await webhookVersion(tx, row.tenantId, row.id, row.version);
    return { id: row.id, revision: row.revision, version: row.version, enabled: Boolean(row.enabled),
      definition: WebhookConnectionDefinitionSchema.parse(webhookJson(version.definition)), configurationHash: version.configurationHash,
      signingKeyId: version.keyId, previousKeyUntil: version.previousKeyUntil?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
  }
  async save(input: unknown, previous?: { id: string; revision: number }) {
    const definition = WebhookConnectionDefinitionSchema.parse(input), connector = this.connector(definition);
    for (const selected of definition.subscriptions) {
      const event = connector.events.find(value => webhookEventSource(value) === webhookEventSource(selected) && value.type === selected.type && value.version === selected.version);
      if (!event || selected.fields.some(field => !event.fields.includes(field))) throw new ForbiddenException("订阅事件、版本或字段未在当前连接器登记");
    }
    if (previous) WebhookIdSchema.parse(previous.id);
    if (definition.direction === "outbound") {
      if (!definition.target || !definition.subscriptions.length || definition.sourceConnectionId !== null || definition.sourceVersion !== null)
        throw new ConflictException("出站连接须明确目标与事件选择");
      const target = await this.transport.validate(definition.target);
      if (target.search) throw new ConflictException("Webhook目标不接受查询参数或URL凭据");
    } else if (definition.target !== null || definition.subscriptions.length || !definition.sourceConnectionId || !definition.sourceVersion)
      throw new ConflictException("入站连接须固定来源连接与版本");
    const selection = definition.subscriptions.map(value => `${webhookEventSource(value)}:${value.type}:${value.version}`);
    if (new Set(selection).size !== selection.length || definition.subscriptions.some(value => new Set(value.fields).size !== value.fields.length))
      throw new ConflictException("事件和字段选择不能重复");
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      await webhookTenant(tx, user.tenantId);
      const service = await serviceIdentityRow(tx, user.tenantId, definition.serviceId), now = await webhookClock(tx);
      if (service.revokedAt || service.expiresAt <= now) throw new ForbiddenException("连接所选服务身份已失效");
      const old = previous ? await webhookConnection(tx, user.tenantId, previous.id, false) : null;
      if (old && (old.revision !== previous!.revision || old.direction !== definition.direction)) throw new ConflictException("连接修订已变化或方向不能替换");
      const counts = await tx.$queryRaw<Array<{ count: bigint | number }>>`SELECT COUNT(*) AS "count" FROM webhook_connections WHERE "tenantId" = ${user.tenantId}`;
      if (!old && Number(counts[0].count) >= WEBHOOK_POLICY.subscriptions) throw new ConflictException("Webhook连接已达容量上限");
      const id = old?.id ?? randomUUID(), version = (old?.version ?? 0) + 1;
      if (version > 1000) throw new ConflictException("连接不可变版本已达上限，请保留原结果并建立新的明确连接");
      const key = { id: randomUUID(), secret: randomBytes(32).toString("base64url") }, encrypted = this.secrets.encrypt({ keys: JSON.stringify({ current: key }) });
      const encoded = JSON.stringify(definition), hash = requestFingerprint(definition);
      if (!old) await tx.$executeRaw`INSERT INTO webhook_connections ("id", "tenantId", "name", "serviceId", "direction", "revision", "version", "enabled", "createdAt", "updatedAt")
        VALUES (${id}, ${user.tenantId}, ${definition.name}, ${definition.serviceId}, ${definition.direction}, 1, ${version}, FALSE, ${now}, ${now})`;
      else await tx.$executeRaw`UPDATE webhook_connections SET "name" = ${definition.name}, "serviceId" = ${definition.serviceId}, "revision" = "revision" + 1, "version" = ${version},
        "enabled" = FALSE, "updatedAt" = ${now} WHERE "tenantId" = ${user.tenantId} AND "id" = ${id}`;
      await tx.$executeRaw`INSERT INTO webhook_connection_versions ("tenantId", "connectionId", "version", "definition", "configurationHash", "keyId", "keysEncrypted", "createdAt")
        VALUES (${user.tenantId}, ${id}, ${version}, CAST(${encoded} AS JSONB), ${hash}, ${key.id}, ${encrypted}, ${now})`;
      await webhookAudit(tx, user.tenantId, user.id, "webhook.connection_saved", id, { version, configurationHash: hash, enabled: false });
      return { connection: await this.summary(tx, await webhookConnection(tx, user.tenantId, id, false)),
        signingKey: { id: key.id, secret: key.secret, display: "once" as const } };
    }));
  }
  async setEnabled(id: string, revision: number, enabled: boolean) {
    WebhookIdSchema.parse(id);
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const row = await webhookConnection(tx, user.tenantId, id, false);
      if (row.revision !== revision) throw new ConflictException("连接修订已变化");
      await tx.$executeRaw`UPDATE webhook_connections SET "enabled" = ${enabled}, "revision" = "revision" + 1, "updatedAt" = (CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC')
        WHERE "tenantId" = ${user.tenantId} AND "id" = ${id}`;
      await webhookAudit(tx, user.tenantId, user.id, enabled ? "webhook.enabled" : "webhook.disabled", id, { revision: revision + 1 });
      return { id, revision: revision + 1, enabled };
    }));
  }
  async rotate(id: string, revision: number, overlapSeconds: number, imported?: { id: string; secret: string }) {
    WebhookIdSchema.parse(id);
    if (!Number.isInteger(overlapSeconds) || overlapSeconds < 0 || overlapSeconds > 600) throw new ConflictException("Webhook旧密钥过渡最多10分钟");
    if (imported && (!WebhookIdSchema.safeParse(imported.id).success || !/^[A-Za-z0-9_-]{43}$(?![\s\S])/.test(imported.secret)))
      throw new ConflictException("签名密钥格式无效");
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const row = await webhookConnection(tx, user.tenantId, id, false);
      if (row.revision !== revision) throw new ConflictException("连接修订已变化");
      if (imported && row.direction !== "inbound") throw new ConflictException("仅入站连接导入发送方一次性签名密钥");
      const version = await webhookVersion(tx, user.tenantId, id, row.version), current = this.keys(version).current;
      const key = imported ?? { id: randomUUID(), secret: randomBytes(32).toString("base64url") }, now = await webhookClock(tx);
      if (key.id === current.id) throw new ConflictException("轮换须使用新的密钥版本");
      const until = overlapSeconds ? new Date(now.getTime() + overlapSeconds * 1000) : null;
      const encrypted = this.secrets.encrypt({ keys: JSON.stringify({ current: key, ...(until ? { previous: current } : {}) }) });
      await tx.$executeRaw`UPDATE webhook_connection_versions SET "keyId" = ${key.id}, "keysEncrypted" = ${encrypted}, "previousKeyUntil" = ${until}
        WHERE "tenantId" = ${user.tenantId} AND "connectionId" = ${id} AND "version" = ${row.version}`;
      await tx.$executeRaw`UPDATE webhook_connections SET "revision" = "revision" + 1, "updatedAt" = ${now} WHERE "tenantId" = ${user.tenantId} AND "id" = ${id}`;
      await webhookAudit(tx, user.tenantId, user.id, "webhook.key_rotated", id, { keyId: key.id, overlapSeconds, targetVersion: row.version });
      return { id, revision: revision + 1, key: imported ? { id: key.id } : { ...key, display: "once" as const } };
    }));
  }
  async list() {
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const rows = await tx.$queryRaw<StoredWebhookConnection[]>`SELECT * FROM webhook_connections WHERE "tenantId" = ${user.tenantId} ORDER BY "id" LIMIT 101`;
      if (rows.length > WEBHOOK_POLICY.subscriptions) throw new Error("webhook_connection_capacity");
      const items = []; for (const row of rows) items.push(await this.summary(tx, row));
      return { items, connectors: [...this.connectors.values()].map(value => ({ id: value.id, version: value.version, inbound: value.inbound, outbound: value.outbound, events: structuredClone(value.events) })) };
    }));
  }
  private async handoff(tx: Tx, event: Readonly<AutomationEventEnvelope>, state: PlatformEventState): Promise<void> {
    if ("$transaction" in tx) throw new Error("webhook_requires_event_transaction");
    // 原平台权威已在同一事件事务确认事实；冻结只阻止实际派发，仍保存当时订阅/目标版引用。
    // Core交接与所有派发/接收路径仍要求active，不在交接时读取字段或发网络。
    await webhookTenant(tx, event.tenantId, !isPlatformEvent(event));
    const rows = await tx.$queryRaw<Array<StoredWebhookConnection & { definition: unknown }>>`SELECT c.*, v."definition" FROM webhook_connections c
      JOIN webhook_connection_versions v ON v."tenantId" = c."tenantId" AND v."connectionId" = c."id" AND v."version" = c."version"
      WHERE c."tenantId" = ${event.tenantId} AND c."enabled" = TRUE AND c."direction" = 'outbound' ORDER BY c."id" LIMIT 101`;
    if (rows.length > WEBHOOK_POLICY.subscriptions) throw new Error("webhook_connection_capacity");
    const counts = await tx.$queryRaw<Array<{ count: bigint | number }>>`SELECT COUNT(*) AS "count" FROM webhook_deliveries
      WHERE "tenantId" = ${event.tenantId} AND "finishedAt" IS NULL`;
    let backlog = Number(counts[0].count);
    for (const row of rows) {
      const definition = WebhookConnectionDefinitionSchema.parse(webhookJson(row.definition));
      const selected = definition.subscriptions.find(value => webhookEventSource(value) === webhookEventSource(event) && value.type === event.type);
      if (!selected) continue;
      if (++backlog > WEBHOOK_POLICY.backlog) throw new Error("webhook_backlog_capacity");
      const now = await webhookClock(tx), valid = state === "recorded" && selected.version === event.version;
      const status = valid ? "queued" : "manual", reason = state !== "recorded" ? state : selected.version !== event.version ? "unsupported_version" : "event_committed";
      const expires = new Date(now.getTime() + definition.lifetimeSeconds * 1000), id = randomUUID();
      await tx.$executeRaw`INSERT INTO webhook_deliveries
        ("id", "tenantId", "connectionId", "targetVersion", "eventId", "state", "attempt", "nextAttemptAt", "expiresAt", "reason", "createdAt")
        VALUES (${id}, ${event.tenantId}, ${row.id}, ${row.version}, ${event.id}, ${status}, 0, ${now}, ${expires}, ${reason}, ${now})`;
    }
  }
  private async bound(tx: Tx, row: StoredWebhookConnection, version: number, purpose: "business" | "original_receipt") {
    const current = await webhookConnection(tx, row.tenantId, row.id, false);
    if (current.serviceId !== row.serviceId || purpose === "business" && (!current.enabled || current.version !== version)) throw new ForbiddenException("Webhook连接已停用或目标变化，旧积压不得派发");
  }
  private async event(tx: Tx, row: StoredWebhookDelivery): Promise<AutomationEventEnvelope> {
    const events = await tx.$queryRaw<Array<{ envelope: unknown; fingerprint: string }>>`SELECT "envelope", "fingerprint" FROM automation_events WHERE "tenantId" = ${row.tenantId} AND "id" = ${row.eventId}`;
    if (events.length !== 1) throw new Error("webhook_original_event_missing");
    const event = AutomationEventEnvelopeSchema.parse(webhookJson(events[0].envelope));
    if (event.tenantId !== row.tenantId || event.id !== row.eventId || requestFingerprint(event) !== events[0].fingerprint)
      throw new Error("webhook_original_event_inconsistent");
    return event;
  }
  private async projected(tx: Tx, delivery: StoredWebhookDelivery, purpose: "business" | "original_receipt") {
    const row = await webhookConnection(tx, delivery.tenantId, delivery.connectionId, false), version = await webhookVersion(tx, row.tenantId, row.id, delivery.targetVersion);
    const definition = WebhookConnectionDefinitionSchema.parse(webhookJson(version.definition)), connector = this.connector(definition), event = await this.event(tx, delivery);
    const selection = definition.subscriptions.find(value => webhookEventSource(value) === webhookEventSource(event) && value.type === event.type && value.version === event.version);
    if (!selection || !definition.target) throw new Error("webhook_event_selection_changed");
    const target = connector.eventTarget(event, selection.fields, purpose);
    if (target.purpose !== purpose || purpose === "business" && definition.serviceId !== row.serviceId)
      throw new ForbiddenException("Webhook出站用途或服务不符");
    if (isPlatformEvent(event) ? !("source" in target) || target.source !== event.source
      : !("coreId" in target) || target.coreId !== event.coreId) throw new ForbiddenException("Webhook事件必须由同一原来源复权");
    const envelope = await this.services.withConnection(tx, { tenantId: row.tenantId, serviceId: definition.serviceId, connectionId: row.id, version: version.version },
      target, () => this.bound(tx, row, version.version, purpose), async lease => {
        const projection = await connector.project(tx, lease, event, selection.fields);
        if (webhookEventSource(projection) !== webhookEventSource(event) || projection.type !== event.type || projection.version !== event.version
          || projection.object.id !== event.object.objectId || projection.object.type !== event.object.objectType
          || projection.object.revision !== event.object.revision
          || Object.keys(projection.payload).some(field => !selection.fields.includes(field))) throw new Error("webhook_field_projection_invalid");
        return WebhookEnvelopeSchema.parse({ format: WEBHOOK_FORMAT, deliveryId: delivery.id, eventId: event.id, connectionId: row.id,
          targetVersion: version.version, occurredAt: event.occurredAt, event: projection });
      });
    const bytes = Buffer.from(JSON.stringify(envelope));
    if (delivery.payloadHash && digest(bytes) !== delivery.payloadHash) throw new ForbiddenException("原投递字段投影已变化，禁止自动重发");
    return { bytes, envelope, row, version, definition };
  }
  async advance(limit: number) {
    if (!Number.isInteger(limit) || limit < 1 || limit > WEBHOOK_POLICY.batch) throw new ConflictException("每轮最多20条");
    const { tenantId, userId, ids } = await this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const { tenantId } = user;
      await webhookTenant(tx, tenantId);
      // 租约到期只说明领取失效；请求可能已发送，必须转原结果核对。
      await tx.$executeRaw`UPDATE webhook_deliveries SET "state" = 'unknown', "claimToken" = NULL, "leaseUntil" = NULL, "reason" = 'transport_result_unknown'
        WHERE "tenantId" = ${tenantId} AND "state" = 'sending' AND "leaseUntil" <= (statement_timestamp() AT TIME ZONE 'UTC')`;
      const ids = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM webhook_deliveries WHERE "tenantId" = ${tenantId}
        AND "state" IN ('queued', 'retry_wait') AND "nextAttemptAt" <= (statement_timestamp() AT TIME ZONE 'UTC') ORDER BY "nextAttemptAt", "id" LIMIT 20`;
      return { tenantId, userId: user.id, ids };
    }));
    let advanced = 0;
    for (const value of ids.slice(0, limit)) { await this.dispatch(tenantId, userId, value.id); advanced++; }
    return { advanced };
  }
  private async dispatch(tenantId: string, userId: string, id: string): Promise<void> {
    const withManager = <T>(work: (tx: Tx) => Promise<T>) => this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      if (user.tenantId !== tenantId || user.id !== userId) throw new ForbiddenException("原投递处理人已变化");
      return work(tx);
    }));
    const claimed = await withManager(async tx => {
      await webhookTenant(tx, tenantId);
      const rows = await tx.$queryRaw<StoredWebhookDelivery[]>`SELECT * FROM webhook_deliveries WHERE "tenantId" = ${tenantId} AND "id" = ${id} FOR UPDATE`;
      const row = rows[0], now = await webhookClock(tx);
      if (!row || !["queued", "retry_wait"].includes(row.state) || row.nextAttemptAt && row.nextAttemptAt > now) return null;
      if (row.expiresAt <= now) { await this.terminal(tx, row, "expired", "delivery_expired"); return null; }
      let projection: Awaited<ReturnType<WebhookApplication<Tx>["projected"]>>;
      try { projection = await this.projected(tx, row, "business"); }
      catch { await this.terminal(tx, row, "denied", "current_access_or_target_denied"); return null; }
      if (row.attempt >= projection.definition.maxAttempts) { await this.terminal(tx, row, "manual", "retry_exhausted"); return null; }
      const token = randomUUID(), until = new Date(now.getTime() + WEBHOOK_POLICY.claimSeconds * 1000), hash = digest(projection.bytes);
      await tx.$executeRaw`UPDATE webhook_deliveries SET "state" = 'sending', "claimToken" = ${token}, "leaseUntil" = ${until}, "attempt" = "attempt" + 1, "payloadHash" = ${hash}, "reason" = 'transport_started'
        WHERE "tenantId" = ${tenantId} AND "id" = ${id}`;
      return { token, attempt: row.attempt + 1, eventId: row.eventId, connectionId: row.connectionId, targetVersion: row.targetVersion,
        backoffSeconds: projection.definition.backoffSeconds, maxAttempts: projection.definition.maxAttempts };
    });
    if (!claimed) return;
    const started = this.diagnostics?.policy.enabled ? performance.now() : null;
    let state: WebhookDeliveryState = "unknown", reason = "transport_result_unknown", status: number | null = null, receiptId: string | null = null;
    let observedReceipt: WebhookReceipt | null = null;
    try {
      // 外部等待前再次短事务复权；发送动作不持有数据库连接。
      const prepared = await withManager(async tx => {
        await webhookTenant(tx, tenantId);
        const rows = await tx.$queryRaw<StoredWebhookDelivery[]>`SELECT * FROM webhook_deliveries WHERE "tenantId" = ${tenantId} AND "id" = ${id} FOR UPDATE`;
        const row = rows[0];
        if (!row || row.claimToken !== claimed.token || row.state !== "sending") return null;
        if (row.connectionId !== claimed.connectionId || row.targetVersion !== claimed.targetVersion || row.eventId !== claimed.eventId)
          throw new ForbiddenException("Webhook领取目标已变化");
        const projection = await this.projected(tx, row, "business"), now = await webhookClock(tx);
        if (!row.leaseUntil || row.leaseUntil <= now) { await this.terminal(tx, row, "unknown", "transport_result_unknown"); return null; }
        if (row.expiresAt <= now) { await this.terminal(tx, row, "expired", "delivery_expired"); return null; }
        return { ...projection, now };
      });
      if (!prepared) return;
      const key = this.keys(prepared.version).current;
      const headers = signWebhook(prepared.bytes, { keyId: key.id, timestamp: Math.floor(prepared.now.getTime() / 1000), deliveryId: id,
        eventId: claimed.eventId, connectionId: claimed.connectionId, targetVersion: claimed.targetVersion }, key);
      const result = await this.transport.request({ url: prepared.definition.target!, method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: prepared.bytes, allowedOrigins: [new URL(prepared.definition.target!).origin], maxResponseBytes: 8192 });
      status = result.status;
      if ([200, 201, 202].includes(status)) {
        const receipt = WebhookReceiptSchema.parse(JSON.parse(result.bytes.toString("utf8")));
        if (receipt.deliveryId !== id || receipt.eventId !== claimed.eventId) throw new Error("webhook_receipt_identity_mismatch");
        observedReceipt = receipt;
        receiptId = receipt.receiptId; state = receipt.acceptance === "accepted" ? "accepted" : "rejected";
        reason = receipt.acceptance === "accepted" ? "durably_received" : "receiver_rejected";
      }
    } catch (error) {
      if (error instanceof IntegrationTransportError && !error.submitted) {
        state = claimed.attempt < claimed.maxAttempts ? "retry_wait" : "manual";
        reason = state === "retry_wait" ? "transport_not_submitted" : "retry_exhausted";
      } else if (error instanceof ForbiddenException) { state = "denied"; reason = "current_access_or_target_denied"; }
    }
    const recorded = await this.database.$transaction(async tx => {
      await webhookTenant(tx, tenantId);
      const now = await webhookClock(tx), next = state === "retry_wait" ? new Date(now.getTime()
        + Math.min(86400, claimed.backoffSeconds * 2 ** (claimed.attempt - 1)) * 1000) : null;
      const finished = state === "denied" || observedReceipt && businessFinished(observedReceipt) ? now : null;
      const originalResult = observedReceipt ? JSON.stringify(observedReceipt) : null;
      const changed = await tx.$executeRaw`UPDATE webhook_deliveries SET "state" = ${state}, "reason" = ${reason}, "lastStatus" = ${status}, "originalReceiptId" = ${receiptId}, "originalResult" = CAST(${originalResult} AS JSONB),
        "claimToken" = NULL, "leaseUntil" = NULL, "nextAttemptAt" = ${next}, "finishedAt" = ${finished}
        WHERE "tenantId" = ${tenantId} AND "id" = ${id} AND "claimToken" = ${claimed.token} AND "state" = 'sending'`;
      if (changed !== 1) return false;
      await webhookAudit(tx, tenantId, null, "webhook.transport_observed", id, { state, reason, httpStatus: status, attempt: claimed.attempt });
      return true;
    });
    if (recorded) this.observe(tenantId, claimed.eventId, "external.webhook.delivery",
      state === "unknown" || state === "manual" ? "unknown" : state === "denied" || state === "rejected" ? "rejected"
        : state === "retry_wait" ? "pending" : "succeeded", started === null ? null : Math.round((performance.now() - started) * 1000) / 1000);
  }
  private async terminal(tx: Tx, row: StoredWebhookDelivery, state: WebhookDeliveryState, reason: string) {
    const finished = state === "manual" || state === "unknown" ? null : await webhookClock(tx);
    await tx.$executeRaw`UPDATE webhook_deliveries SET "state" = ${state}, "reason" = ${reason}, "finishedAt" = ${finished}, "claimToken" = NULL, "leaseUntil" = NULL
      WHERE "tenantId" = ${row.tenantId} AND "id" = ${row.id}`;
  }
  private withInbound<T>(tx: Tx, connection: StoredWebhookConnection, version: StoredWebhookVersion, definition: WebhookConnectionDefinition,
    envelope: WebhookEnvelope, purpose: "business" | "original_receipt",
    work: (connector: WebhookConnector<Tx>, lease: ServiceIdentityLease) => Promise<T>) {
    if (connection.direction !== "inbound" || definition.direction !== "inbound" || definition.sourceConnectionId !== envelope.connectionId
      || definition.sourceVersion !== envelope.targetVersion || purpose === "business" && connection.serviceId !== definition.serviceId)
      throw new ForbiddenException("Webhook入站连接与原来源或服务不符");
    const connector = this.connector(definition);
    const registered = connector.events.find(value => webhookEventSource(value) === webhookEventSource(envelope.event)
      && value.type === envelope.event.type && value.version === envelope.event.version);
    if (!registered || Object.keys(envelope.event.payload).some(field => !registered.fields.includes(field)))
      throw new UnauthorizedException("入站事件版本或字段未登记");
    const target = connector.target(envelope, purpose);
    if (target.purpose !== purpose) throw new ForbiddenException("Webhook服务用途不符");
    return this.services.withConnection(tx, { tenantId: connection.tenantId, serviceId: definition.serviceId,
      connectionId: connection.id, version: version.version }, target, () => this.bound(tx, connection, version.version, purpose),
      lease => work(connector, lease));
  }
  private originalEnvelope(row: StoredWebhookReceipt) {
    const envelope = WebhookEnvelopeSchema.parse(JSON.parse(this.secrets.decrypt(row.envelopeEncrypted).envelope));
    if (row.deliveryId !== envelope.deliveryId || row.eventId !== envelope.eventId)
      throw new ConflictException("入站报文与原回执不符");
    return envelope;
  }
  private receipt(row: StoredWebhookReceipt): WebhookReceipt {
    const result = row.result === null ? null : receiptResult.parse(webhookJson(row.result));
    return { format: WEBHOOK_FORMAT, receiptId: row.id, deliveryId: row.deliveryId, eventId: row.eventId,
      acceptance: "accepted", business: result?.business ?? (row.dispatchedAt ? "unknown" : "pending"),
      originalKey: row.originalKey, resultReference: result?.resultReference ?? null };
  }
  async receive(connectionId: string, bytes: Uint8Array, headers: Readonly<Record<string, string | readonly string[] | undefined>>) {
    WebhookIdSchema.parse(connectionId);
    if (bytes.byteLength > 65536) throw new ConflictException("Webhook正文超过上限");
    return this.database.$transaction(async tx => {
      const locations = await tx.$queryRaw<Array<{ tenantId: string }>>`SELECT "tenantId" FROM webhook_connections WHERE "id" = ${connectionId} AND "direction" = 'inbound'`;
      if (locations.length !== 1) throw new UnauthorizedException("Webhook接收入口不可用");
      const tenantId = locations[0].tenantId; await webhookTenant(tx, tenantId);
      const row = await webhookConnection(tx, tenantId, connectionId, false), located = locateWebhookSignature(headers);
      const old = await tx.$queryRaw<StoredWebhookReceipt[]>`SELECT * FROM webhook_receipts
        WHERE "tenantId" = ${tenantId} AND "connectionId" = ${connectionId} AND ("deliveryId" = ${located.deliveryId} OR "eventId" = ${located.eventId}) FOR UPDATE`;
      if (old.length > 1) throw new ConflictException("Webhook事件与投递定位冲突");
      const version = await webhookVersion(tx, tenantId, connectionId, old[0]?.targetVersion ?? row.version);
      const definition = WebhookConnectionDefinitionSchema.parse(webhookJson(version.definition)), keys = this.keys(version), now = await webhookClock(tx);
      const signed = verifyWebhook(bytes, headers, [keys.current, ...(keys.previous ? [keys.previous] : [])], now);
      if (signed.connectionId !== definition.sourceConnectionId || signed.targetVersion !== definition.sourceVersion) throw new UnauthorizedException("Webhook来源版本不匹配");
      const envelope = WebhookEnvelopeSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      if (envelope.connectionId !== signed.connectionId || envelope.targetVersion !== signed.targetVersion
        || envelope.deliveryId !== signed.deliveryId || envelope.eventId !== signed.eventId) throw new UnauthorizedException("Webhook报文与签名身份不同");
      if (old.length) {
        if (old[0].payloadHash !== digest(bytes) || old[0].deliveryId !== envelope.deliveryId || old[0].eventId !== envelope.eventId)
          throw new ConflictException("原投递身份不能绑定不同字节");
        return this.withInbound(tx, row, version, definition, envelope, "original_receipt", async () => this.receipt(old[0]));
      }
      if (!row.enabled || Date.parse(envelope.occurredAt) > now.getTime() + 60000
        || Date.parse(envelope.occurredAt) < now.getTime() - definition.lifetimeSeconds * 1000)
        throw new UnauthorizedException("Webhook入口停用或原事件已超出接收时效");
      await this.withInbound(tx, row, version, definition, envelope, "business", async () => undefined);
      const id = randomUUID(), key = `webhook:${connectionId}:${envelope.deliveryId}`, hash = digest(bytes), encrypted = this.secrets.encrypt({ envelope: JSON.stringify(envelope) });
      await tx.$executeRaw`INSERT INTO webhook_receipts
        ("id", "tenantId", "connectionId", "targetVersion", "deliveryId", "eventId", "payloadHash", "envelopeEncrypted", "originalKey", "state", "receivedAt")
        VALUES (${id}, ${tenantId}, ${connectionId}, ${version.version}, ${envelope.deliveryId}, ${envelope.eventId}, ${hash}, ${encrypted}, ${key}, 'accepted', ${now})`;
      await webhookAudit(tx, tenantId, null, "webhook.received", id, { connectionId, deliveryId: envelope.deliveryId, targetVersion: version.version });
      return this.receipt({ id, tenantId, connectionId, targetVersion: version.version, deliveryId: envelope.deliveryId, eventId: envelope.eventId,
        payloadHash: hash, envelopeEncrypted: encrypted, originalKey: key, state: "accepted", dispatchedAt: null, result: null, receivedAt: now, finishedAt: null });
    });
  }
  /** 只读签名查询，不触发accept或新业务实例。发送方失应答只能用原投递身份到原目标查这项。 */
  async queryReceipt(connectionId: string, headers: Readonly<Record<string, string | readonly string[] | undefined>>) {
    WebhookIdSchema.parse(connectionId);
    return this.database.$transaction(async tx => {
      const locations = await tx.$queryRaw<Array<{ tenantId: string }>>`SELECT "tenantId" FROM webhook_connections WHERE "id" = ${connectionId} AND "direction" = 'inbound'`;
      if (locations.length !== 1) throw new UnauthorizedException("Webhook接收入口不可用");
      const tenantId = locations[0].tenantId; await webhookTenant(tx, tenantId);
      const connection = await webhookConnection(tx, tenantId, connectionId, false), located = locateWebhookSignature(headers);
      const rows = await tx.$queryRaw<StoredWebhookReceipt[]>`SELECT * FROM webhook_receipts
        WHERE "tenantId" = ${tenantId} AND "connectionId" = ${connectionId} AND "deliveryId" = ${located.deliveryId} AND "eventId" = ${located.eventId}`;
      const version = await webhookVersion(tx, tenantId, connectionId, rows[0]?.targetVersion ?? connection.version);
      const definition = WebhookConnectionDefinitionSchema.parse(webhookJson(version.definition)), keys = this.keys(version);
      const signature = verifyWebhook(Buffer.alloc(0), headers, [keys.current, ...(keys.previous ? [keys.previous] : [])], await webhookClock(tx));
      if (signature.connectionId !== definition.sourceConnectionId || signature.targetVersion !== definition.sourceVersion) throw new UnauthorizedException("Webhook来源版本不匹配");
      if (rows.length !== 1) return { state: "unknown" as const, receipt: null };
      const row = rows[0];
      return this.withInbound(tx, connection, version, definition, this.originalEnvelope(row), "original_receipt", async () => this.receipt(row));
    });
  }
  async reconcile(id: string) {
    WebhookIdSchema.parse(id);
    const prepared = await this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const rows = await tx.$queryRaw<StoredWebhookDelivery[]>`SELECT * FROM webhook_deliveries WHERE "tenantId" = ${user.tenantId} AND "id" = ${id} FOR UPDATE`;
      const row = rows[0];
      if (!row || !["unknown", "manual", "accepted"].includes(row.state)) throw new ConflictException("本项无需原结果核对");
      const projection = await this.projected(tx, row, "original_receipt");
      return { ...projection, tenantId: user.tenantId };
    }));
    const key = this.keys(prepared.version).current, bytes = Buffer.alloc(0);
    const headers = signWebhook(bytes, { keyId: key.id, timestamp: Math.floor(Date.now() / 1000), deliveryId: id,
      eventId: prepared.envelope.eventId, connectionId: prepared.row.id, targetVersion: prepared.version.version }, key);
    let receipt: WebhookReceipt | null = null;
    try {
      const result = await this.transport.request({ url: prepared.definition.target!, method: "GET", headers,
        allowedOrigins: [new URL(prepared.definition.target!).origin], maxResponseBytes: 8192 });
      if (result.status === 200) {
        const parsed = WebhookReceiptSchema.safeParse(JSON.parse(result.bytes.toString("utf8")));
        if (parsed.success && parsed.data.deliveryId === id && parsed.data.eventId === prepared.envelope.eventId) receipt = parsed.data;
      }
    } catch { /* 无可靠原回执保持unknown，不重投。 */ }
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      if (user.tenantId !== prepared.tenantId) throw new ForbiddenException("原结果租户已变化");
      const rows = await tx.$queryRaw<StoredWebhookDelivery[]>`SELECT * FROM webhook_deliveries WHERE "tenantId" = ${user.tenantId} AND "id" = ${id} FOR UPDATE`;
      if (rows.length !== 1) throw new ConflictException("原投递不存在");
      await this.projected(tx, rows[0], "original_receipt");
      const oldReceipt = rows[0].originalResult ? WebhookReceiptSchema.parse(webhookJson(rows[0].originalResult)) : null;
      if (receipt) {
        if (oldReceipt && keepConfirmed(oldReceipt, receipt)) return { id, state: "observed" as const, receipt: oldReceipt };
        if (!["unknown", "manual", "accepted"].includes(rows[0].state))
          throw new ConflictException("原投递状态已变化，请重新读取");
        const state = receipt.acceptance === "accepted" ? "accepted" : "rejected";
        const finished = businessFinished(receipt) ? rows[0].finishedAt ?? await webhookClock(tx) : null, encoded = JSON.stringify(receipt);
        const changed = await tx.$executeRaw`UPDATE webhook_deliveries SET "state" = ${state}, "originalReceiptId" = ${receipt.receiptId}, "originalResult" = CAST(${encoded} AS JSONB), "reason" = 'original_receipt_observed', "finishedAt" = ${finished}
          WHERE "tenantId" = ${user.tenantId} AND "id" = ${id} AND "state" IN ('unknown', 'manual', 'accepted')`;
        if (changed !== 1) throw new ConflictException("原投递状态已变化，请重新读取");
      }
      const observed = receipt ?? oldReceipt;
      return { id, state: observed ? "observed" as const : "unknown" as const, receipt: observed };
    }));
  }
  private deliverySummary(row: StoredWebhookDelivery): WebhookDeliverySummary {
    return { id: row.id, connectionId: row.connectionId, targetVersion: row.targetVersion,
      eventId: row.eventId, state: row.state, attempt: row.attempt, expiresAt: row.expiresAt.toISOString(), nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
      lastStatus: row.lastStatus, reason: row.reason, originalReceiptId: row.originalReceiptId,
      business: row.originalResult ? WebhookReceiptSchema.parse(webhookJson(row.originalResult)).business : "not_observed",
      recovery: ["unknown", "manual", "accepted"].includes(row.state) ? "read_original_result" : row.state === "retry_wait" ? "bounded_transport_retry" : "none" };
  }
  private receiptSummary(row: StoredWebhookReceipt): WebhookReceiptSummary {
    // 管理读取仅定位原账；原业务字段/结果引用仍须通过服务的原结果读权。
    return { id: row.id, connectionId: row.connectionId, targetVersion: row.targetVersion, deliveryId: row.deliveryId,
      eventId: row.eventId, state: row.state, receivedAt: row.receivedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
      recovery: !row.dispatchedAt && row.state === "accepted" ? "process_received" : "read_original_result" };
  }
  async delivery(id: string) {
    WebhookIdSchema.parse(id);
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const rows = await tx.$queryRaw<StoredWebhookDelivery[]>`SELECT * FROM webhook_deliveries WHERE "tenantId" = ${user.tenantId} AND "id" = ${id}`;
      if (!rows[0]) throw new NotFoundException("Webhook原投递不存在或不可访问");
      return this.deliverySummary(rows[0]);
    }));
  }
  async receiptRecord(id: string) {
    WebhookIdSchema.parse(id);
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const rows = await tx.$queryRaw<StoredWebhookReceipt[]>`SELECT * FROM webhook_receipts WHERE "tenantId" = ${user.tenantId} AND "id" = ${id}`;
      if (!rows[0]) throw new NotFoundException("Webhook原回执不存在或不可访问");
      return this.receiptSummary(rows[0]);
    }));
  }
  async deliveries(cursor: string | null = null) {
    if (cursor) WebhookIdSchema.parse(cursor);
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const rows = await tx.$queryRaw<StoredWebhookDelivery[]>`SELECT * FROM webhook_deliveries WHERE "tenantId" = ${user.tenantId} AND "id" > ${cursor ?? ""} ORDER BY "id" LIMIT 51`;
      const items = rows.slice(0, 50).map(row => this.deliverySummary(row));
      return { items, nextCursor: rows.length > 50 ? items.at(-1)!.id : null };
    }));
  }
  async receipts(cursor: string | null = null) {
    if (cursor) WebhookIdSchema.parse(cursor);
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const rows = await tx.$queryRaw<StoredWebhookReceipt[]>`SELECT * FROM webhook_receipts WHERE "tenantId" = ${user.tenantId}
        AND "id" > ${cursor ?? ""} ORDER BY "id" LIMIT 51`;
      const items = rows.slice(0, 50).map(row => this.receiptSummary(row));
      return { items, nextCursor: rows.length > 50 ? items.at(-1)!.id : null };
    }));
  }
  private async lockReceipt(tx: Tx, tenantId: string, id: string) {
    await webhookTenant(tx, tenantId);
    const rows = await tx.$queryRaw<StoredWebhookReceipt[]>`SELECT * FROM webhook_receipts WHERE "tenantId" = ${tenantId} AND "id" = ${id} FOR UPDATE`;
    if (rows.length !== 1) throw new ConflictException("Webhook原回执不存在");
    const row = rows[0], connection = await webhookConnection(tx, tenantId, row.connectionId, false);
    const version = await webhookVersion(tx, tenantId, row.connectionId, row.targetVersion);
    const definition = WebhookConnectionDefinitionSchema.parse(webhookJson(version.definition)), envelope = this.originalEnvelope(row);
    return { row, connection, version, definition, envelope };
  }
  async processReceipt(id: string) {
    WebhookIdSchema.parse(id);
    // 先核当前管理人、连接和服务范围再提交标记。没有拿到该次提交确认的调用只可查原键。
    const claim = await this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const { row, connection, version, definition, envelope } = await this.lockReceipt(tx, user.tenantId, id);
      const execute = !row.dispatchedAt && row.state === "accepted" && row.result === null && !row.finishedAt;
      if (execute) await this.withInbound(tx, connection, version, definition, envelope, "business", async () => {
        const changed = await tx.$executeRaw`UPDATE webhook_receipts SET "dispatchedAt" = (clock_timestamp() AT TIME ZONE 'UTC'), "state" = 'unknown'
          WHERE "tenantId" = ${user.tenantId} AND "id" = ${id} AND "dispatchedAt" IS NULL AND "state" = 'accepted'`;
        if (changed !== 1) throw new ConflictException("原回执已派发，请核对原结果");
      });
      return { tenantId: user.tenantId, userId: user.id, execute, originalKey: row.originalKey, connectionId: row.connectionId,
        targetVersion: row.targetVersion, deliveryId: row.deliveryId, eventId: row.eventId, payloadHash: row.payloadHash };
    }));
    const { tenantId } = claim;
    const observed = await this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      if (user.tenantId !== tenantId || user.id !== claim.userId) throw new ForbiddenException("原回执处理人已变化");
      const { row, connection, version, definition, envelope } = await this.lockReceipt(tx, tenantId, id);
      if (claim.originalKey !== row.originalKey || claim.connectionId !== row.connectionId || claim.targetVersion !== row.targetVersion
        || claim.deliveryId !== row.deliveryId || claim.eventId !== row.eventId || claim.payloadHash !== row.payloadHash)
        throw new ConflictException("原回执与派发记录不符");
      const previous = this.receipt(row);
      // 另一笔核对可能先读到原结果；只允许写入标记的调用办理，且已核到的结果不能再触发办理。
      if (claim.execute && row.dispatchedAt && row.state === "unknown" && row.result === null && !row.finishedAt)
        await this.withInbound(tx, connection, version, definition, envelope, "business",
          (connector, lease) => connector.accept(tx, lease, envelope, row.originalKey));
      const result = await this.withInbound(tx, connection, version, definition, envelope, "original_receipt",
        (connector, lease) => connector.readOriginalResult(tx, lease, envelope, row.originalKey));
      const parsed = receiptResult.safeParse(result);
      if (!parsed.success) throw new ConflictException("原业务结果格式不符，请核对原回执");
      const next = { ...previous, ...parsed.data };
      if (keepConfirmed(previous, next)) return previous;
      const state = next.business === "pending" ? "accepted" : next.business;
      const finished = businessFinished(next) ? await webhookClock(tx) : null, encoded = JSON.stringify(parsed.data);
      const changed = await tx.$executeRaw`UPDATE webhook_receipts SET "state" = ${state}, "result" = CAST(${encoded} AS JSONB), "finishedAt" = ${finished}
        WHERE "tenantId" = ${tenantId} AND "id" = ${id}`;
      if (changed !== 1) throw new ConflictException("原回执状态已变化，请重新读取");
      await webhookAudit(tx, tenantId, null, "webhook.original_result_observed", id, { state, originalKey: row.originalKey });
      return next;
    }));
    this.observe(tenantId, observed.eventId, "external.webhook.receipt", observed.business === "pending" ? "pending"
      : observed.business === "denied" ? "rejected" : observed.business);
    return observed;
  }
  async prune() {
    return this.database.$transaction(tx => this.management.withCurrent(tx, async user => {
      const deliveries = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM webhook_deliveries WHERE "tenantId" = ${user.tenantId}
        AND "state" IN ('accepted', 'rejected', 'denied', 'expired') AND "finishedAt" < ((CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC') - INTERVAL '90 days')
        AND "claimToken" IS NULL ORDER BY "finishedAt", "id" LIMIT 50`;
      for (const row of deliveries) await tx.$executeRaw`DELETE FROM webhook_deliveries WHERE "tenantId" = ${user.tenantId} AND "id" = ${row.id}`;
      const receipts = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM webhook_receipts WHERE "tenantId" = ${user.tenantId}
        AND "state" IN ('succeeded', 'failed', 'denied') AND "finishedAt" < ((CURRENT_TIMESTAMP(3) AT TIME ZONE 'UTC') - INTERVAL '90 days') ORDER BY "finishedAt", "id" LIMIT 50`;
      for (const row of receipts) await tx.$executeRaw`DELETE FROM webhook_receipts WHERE "tenantId" = ${user.tenantId} AND "id" = ${row.id}`;
      return { deliveries: deliveries.length, receipts: receipts.length, retentionDays: WEBHOOK_POLICY.retentionDays };
    }));
  }
}
