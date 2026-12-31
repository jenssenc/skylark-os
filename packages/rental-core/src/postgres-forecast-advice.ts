/** 建议修订和原 Rental 收据同事务。历史回放只读该次原件，不重新生成、准备或执行业务。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { postgresUtc } from "./postgres-utc";
import { adviceReceipt } from "./forecast-advice-validation";
import type { ForecastAdvice, ForecastAdviceReceipt, ForecastAdviceOriginal, ForecastAdviceListQuery } from "./forecast-advice";
import type { ForecastActor } from "./forecast-access";
import type { ForecastServices } from "./forecast-application";
import type { AdviceTarget } from "./forecast-advice-targets";
import type { Prisma } from "@prisma/client";
export interface AdviceDocument {
  view:Omit<ForecastAdvice,"adviceHash"|"actions">;ownerId:string;target:AdviceTarget|null;targetHash:string|null;
  preparationIdentity:string|null;
}
interface Row {tenantId:string;workspaceId:string;id:string;createdBy:string;sourceRunId:string;locationId:string;kind:string;
  revision:number;createdAt:Date;updatedAt:Date;bodySha256:string;body:AdviceDocument}
export const adviceConflict=()=>new ConflictException("建议的原依据、修订或收据不完整，请保留原操作号核对");
export async function adviceClock(tx:Prisma.TransactionClient) {
  const [row]=await tx.$queryRaw<Array<{at:Date}>>(sql`SELECT date_trunc('milliseconds',clock_timestamp() AT TIME ZONE 'UTC') AS at`);
  if (!row?.at || !Number.isFinite(row.at.getTime())) throw adviceConflict();
  return row.at.toISOString();
}
const namespace="forecast.advice";
const key=(actor:ForecastActor,operationId:string)=>hash([actor.tenantId,actor.workspaceId,actor.userId,namespace,operationId]);
export class ForecastAdviceStore {
  constructor(private readonly services:ForecastServices) {}
  private async prove(tx:Prisma.TransactionClient,actor:ForecastActor,heads:Row[]) {
    if (!heads.length) return;
    const expected=heads.map(row=>({id:row.id,revision:row.revision,hash:row.bodySha256}));
    const events=await tx.$queryRaw<Array<{id:string;revision:number;digest:string;actorId:string;operationId:string;
      action:string;occurredAt:Date;receipt:unknown;requestSha256:string;requestHash:string;idempotencyKey:string}>>(sql`
      SELECT h.id,e.revision,e."bodySha256" AS digest,e."actorId",e."operationId",e.action,e."occurredAt",e.receipt,
        e."requestSha256",r."requestHash",r."idempotencyKey"
      FROM jsonb_to_recordset(CAST(${JSON.stringify(expected)} AS JSONB)) AS h(id text,revision integer,hash text)
      JOIN rental_forecast_advice_events e ON e."tenantId"=${actor.tenantId} AND e."workspaceId"=${actor.workspaceId}
        AND e."adviceId"=h.id AND e.revision=h.revision AND e."bodySha256"=h.hash
      JOIN rental_forecast_advices a ON a."tenantId"=e."tenantId" AND a."workspaceId"=e."workspaceId" AND a.id=e."adviceId"
        AND a.revision=e.revision AND a.body=e.body AND a."createdBy"=e."actorId"
      JOIN rental_order_idempotency_records r ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId"
        AND r.action=${namespace} AND r.status='succeeded' AND r."orderId" IS NULL AND r.response=e.receipt`);
    if (events.length!==heads.length || new Set(events.map(event=>event.id)).size!==heads.length) throw adviceConflict();
    for (const event of events) {
      const receipt=adviceReceipt.safeParse(event.receipt).data;
      if (!receipt || receipt.adviceId!==event.id || receipt.revision!==event.revision || receipt.adviceHash!==event.digest
        || receipt.operationId!==event.operationId || receipt.action!==event.action || receipt.occurredAt!==event.occurredAt.toISOString()
        || event.requestHash!==event.requestSha256 || event.idempotencyKey!==key({...actor,userId:event.actorId},event.operationId)) throw adviceConflict();
    }
  }
  decode(actor:ForecastActor,row:Row) {
    const doc=row.body,v=doc?.view;
    if (!v || row.tenantId!==actor.tenantId || row.workspaceId!==actor.workspaceId || doc.ownerId!==row.createdBy
      || v.version!=="rental-forecast-advice-1" || v.adviceId!==row.id || v.revision!==row.revision
      || v.createdAt!==row.createdAt.toISOString() || v.updatedAt!==row.updatedAt.toISOString()
      || v.evidence.sourceRunId!==row.sourceRunId || v.locationId!==row.locationId || v.kind!==row.kind
      || hash(doc)!==row.bodySha256 || doc.targetHash!==(doc.target ? hash(doc.target):null)) throw adviceConflict();
    return doc;
  }
  async read(tx:Prisma.TransactionClient,actor:ForecastActor,id:string,lock=false):Promise<AdviceDocument> {
    const rows=await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_forecast_advices
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${id} ${lock?sql`FOR UPDATE`:sql``}`);
    if (!rows.length) throw new NotFoundException("当前范围未找到经营建议");
    if (rows.length!==1) throw adviceConflict();
    await this.prove(tx,actor,rows);
    return this.decode(actor,rows[0]);
  }
  async list(tx:Prisma.TransactionClient,actor:ForecastActor,q:ForecastAdviceListQuery) {
    const rows=await tx.$queryRaw<Row[]>(sql`SELECT * FROM rental_forecast_advices
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "locationId"=${q.locationId}
      AND "createdBy"=${actor.userId} ${q.kind?sql`AND kind=${q.kind}`:sql``}
      ${q.before?sql`AND ("createdAt",id)<(${postgresUtc(new Date(q.before.createdAt))},${q.before.adviceId})`:sql``}
      ORDER BY "createdAt" DESC,id DESC LIMIT 21`);
    const selected=rows.slice(0,20),last=selected.at(-1);
    await this.prove(tx,actor,selected);
    return {documents:selected.map(row=>this.decode(actor,row)),
      next:rows.length>20 && last ? {createdAt:last.createdAt.toISOString(),adviceId:last.id}:null};
  }
  async original(tx:Prisma.TransactionClient,actor:ForecastActor,operationId:string,request?:object):Promise<ForecastAdviceOriginal> {
    const original=await this.services.foundation.idempotent.readReceipt({tenantId:actor.tenantId,action:namespace,
      key:key(actor,operationId),orderId:null,replay:async value=>adviceReceipt.safeParse(value).data},tx);
    if (!original) {
      const [found]=await tx.$queryRaw<Array<{revision:number}>>(sql`SELECT revision FROM rental_forecast_advice_events
        WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "actorId"=${actor.userId} AND "operationId"=${operationId} LIMIT 1`);
      if (found) throw adviceConflict();
      return {state:"unknown",operationId,retryable:false};
    }
    const rows=await tx.$queryRaw<Array<{body:AdviceDocument;bodySha256:string;requestSha256:string;receipt:unknown;requestHash:string;occurredAt:Date}>>(sql`
      SELECT e.body,e."bodySha256",e."requestSha256",e.receipt,r."requestHash",e."occurredAt" FROM rental_forecast_advice_events e
      JOIN rental_order_idempotency_records r ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId"
        AND r.action=${namespace} AND r."idempotencyKey"=${key(actor,operationId)} AND r.status='succeeded' AND r.response=e.receipt
      WHERE e."tenantId"=${actor.tenantId} AND e."workspaceId"=${actor.workspaceId} AND e."actorId"=${actor.userId}
        AND e."operationId"=${operationId} AND e."adviceId"=${original.adviceId} AND e.revision=${original.revision}`);
    const event=rows[0];
    if (rows.length!==1 || original.operationId!==operationId || event.bodySha256!==hash(event.body)
      || original.adviceHash!==event.bodySha256 || event.body.view.revision!==original.revision
      || event.body.view.adviceId!==original.adviceId || hash(event.receipt)!==hash(original)
      || event.requestHash!==event.requestSha256 || original.occurredAt!==event.occurredAt.toISOString()
      || request && event.requestSha256!==hash(request)) throw adviceConflict();
    if (event.body.ownerId!==actor.userId) throw new ForbiddenException("只能核对本人建议操作");
    return original;
  }
  async record(tx:Prisma.TransactionClient,actor:ForecastActor,request:{action:ForecastAdviceReceipt["action"];input:{operationId:string}},
    produce:()=>Promise<AdviceDocument>):Promise<ForecastAdviceReceipt> {
    const {operationId}=request.input;
    const outcome=await this.services.foundation.idempotent.executeInTransaction({tenantId:actor.tenantId,action:namespace,
      key:key(actor,operationId),fallbackKey:key(actor,operationId),request,
      replay:async value=>{
        const parsed=adviceReceipt.safeParse(value).data;
        if (!parsed) return;
        const original=await this.original(tx,actor,operationId,request);
        return original.state==="committed"?original:undefined;
      },run:async()=>{
        const document=await produce(),v=document.view,bodySha256=hash(document),requestSha256=hash(request);
        if (Buffer.byteLength(JSON.stringify(document),"utf8")>512*1024) throw new ConflictException("建议原件超过有界保存范围");
        const receipt:ForecastAdviceReceipt={state:"committed",action:request.action,adviceId:v.adviceId,revision:v.revision,
          adviceHash:bodySha256,operationId,occurredAt:v.updatedAt,...(v.preparation?{preparationId:v.preparation.preparationId}:{})};
        if (request.action==="generate") await tx.$executeRaw(sql`INSERT INTO rental_forecast_advices
          ("tenantId","workspaceId",id,"createdBy","sourceRunId","locationId",kind,revision,"createdAt","updatedAt","bodySha256",body)
          VALUES (${actor.tenantId},${actor.workspaceId},${v.adviceId},${document.ownerId},${v.evidence.sourceRunId},${v.locationId},${v.kind},
            ${v.revision},${postgresUtc(new Date(v.createdAt))},${postgresUtc(new Date(v.updatedAt))},${bodySha256},CAST(${JSON.stringify(document)} AS JSONB))`);
        else {
          const updated=await tx.$executeRaw(sql`UPDATE rental_forecast_advices SET revision=${v.revision},
            "updatedAt"=${postgresUtc(new Date(v.updatedAt))},"bodySha256"=${bodySha256},body=CAST(${JSON.stringify(document)} AS JSONB)
            WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND id=${v.adviceId} AND revision=${v.revision-1}`);
          if (updated!==1) throw adviceConflict();
        }
        await tx.$executeRaw(sql`INSERT INTO rental_forecast_advice_events
          ("tenantId","workspaceId","adviceId",revision,"actorId","operationId",action,"occurredAt","requestSha256","bodySha256",body,receipt)
          VALUES (${actor.tenantId},${actor.workspaceId},${v.adviceId},${v.revision},${actor.userId},${operationId},${request.action},
            ${postgresUtc(new Date(v.updatedAt))},${requestSha256},${bodySha256},CAST(${JSON.stringify(document)} AS JSONB),CAST(${JSON.stringify(receipt)} AS JSONB))`);
        return receipt;
      }},tx);
    return outcome.result;
  }
}
