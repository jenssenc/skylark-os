/** 工单可选AI的闭合HTTP合同、原Guard贡献与Nest适配；不启动服务或产生默认授权。
 * 公开请求只接原引用/操作键与业务输入，所有响应沿原平台信封，错误不外发存储细节。
 */
import { Body, Controller, Header, HttpCode, HttpException, Inject, Logger, Module, Param, Post, Req,
  type DynamicModule, type FactoryProvider, type ModuleMetadata } from "@nestjs/common";
import { createRequire } from "node:module";
import type { ZodTypeAny, infer as ZodInfer } from "zod";
import { CoreHttpContributionSchema, CoreOpenApiContributionSchema, coreOpenApiSchema } from "@rental-os/core-contracts";
import { createTicketsHttpContribution, createTicketsOpenApi, TicketError, TICKETS_CORE_ID } from "@rental-os/example-tickets-core";
import { TicketsStartOriginalSchema, TicketsTaskDiagnosticsSchema, TicketsTaskDeliveryViewSchema, TICKETS_TASK_DIAGNOSTICS_DOCUMENT, TICKETS_AI_TASK_RESPONSES,
  TICKETS_AI_READ_HTTP, TICKETS_AI_READ_RESPONSES as TICKETS_READ_RESPONSES } from "@rental-os/example-tickets-core/ai-http";
import { TICKETS_READ_COLLABORATION_STATUS_HTTP, type TicketsReadCollaborationContract } from '@rental-os/example-tickets-core/ai-http';
import { aiLeafToOpenApi30 } from '@rental-os/platform-contracts/ai-gateway';
import { AI_TASK_DELIVERY_VIEW_SCHEMAS } from '@rental-os/platform-contracts/ai-task-delivery';
import { TICKETS_AI_INPUTS, type TicketsAiAction, type TicketsAiRequests, type TicketsAiRequest } from "./tickets-application.mjs";
import { TicketsAiPolicySchema, TicketsAiPublicationReceiptSchema } from "./tickets-publication.mjs";
import { TicketsAiSceneError, TicketsAiUnknownError } from "./tickets-authority.mjs";
import { TicketsCollaborationOriginalVersionUnavailableError } from './tickets-collaboration-task.mjs';
import { AiTaskRunnerError } from "@rental-os/platform-server/ai-runtime";
import { validateAiDevelopmentInput } from "@rental-os/core-contracts/development-ai";

// 正式Core/OpenAPI为CJS；固定同一Zod实例，避免ESM双入口令instanceof漏认同源schema。
const { z } = createRequire(import.meta.url)("zod") as typeof import("zod");

const publicationResponses = {
  publication: z.object({ policy: TicketsAiPolicySchema.nullable(), executionGranted: z.literal(false) }).strict(),
  publish: TicketsAiPublicationReceiptSchema,
  publicationOperation: z.object({ receipt: TicketsAiPublicationReceiptSchema.nullable(), retryable: z.literal(false), absence: z.literal("not_proof_of_no_commit") }).strict()
};
const responses: typeof TICKETS_AI_TASK_RESPONSES & typeof publicationResponses & typeof TICKETS_READ_RESPONSES = {
  ...TICKETS_AI_TASK_RESPONSES, ...publicationResponses, ...TICKETS_READ_RESPONSES
} satisfies Record<TicketsAiAction, ZodTypeAny>;
const writes = new Set<TicketsAiAction>(["publish", "prepareInput", "createTask", "prepareApproval", "decide", "execute", "observeInterrupted"]);
const historical = new Set<TicketsAiAction>(["readReceipt", "originalInput", "originalTask", "result", "observeInterrupted", "taskList", "taskAttention",
  "taskDeliveries", "taskDeliveryPreview", "taskEvents", "taskDiagnostics"]);
const descriptions: Record<TicketsAiAction, string> = {
  readTicket: '经当前技能配置和原工单权限只读状态，不调用模型',
  readReceipt: '经当前技能配置只读本人原操作状态，缺原收据不推断未执行',
  status: "读取工单内置任务当前可用性", publication: "读取精确工具发布及累计限额",
  readFacts: "只读当前受权工单依据，不保存输入、不准备批准或执行",
  taskList: "在当前本人范围按原任务编号、状态和创建时间筛选，复用同一原游标和工单对象读权", taskEvents: "受权读取同一原Task事件，不暴露正文或自动恢复执行",
  taskAttention: "按原任务筛选和游标或准确编号，只读复核本人待确认的原提案或结果待核的原步骤，不返回正文或操作权",
  taskDeliveries: "按当前本人任务只读核对有限的业务原收据和结果待核摘要，不返回正文或操作权",
  taskDeliveryPreview: "同一次原交付摘要核对附准确原收据定位，不返回收据正文或操作权",
  taskDiagnostics: "沿原Task与工单ACL读取本对象有限脱敏诊断，不返回全局状态或执行权",
  publish: "显式发布或停用唯一工单工具", publicationOperation: "读取原发布操作结果", prepareInput: "保存原受权工单事实",
  originalInput: "读取原操作键对应输入", createTask: "从同一原输入创建任务元数据", originalTask: "读取原输入的任务创建结果",
  prepareApproval: "计量准备原计划、步骤和待批准提案", approval: "读取原工单提案及人类决定", decide: "记录人类批准或拒绝，不执行工单",
  execute: "经原Runner执行已批准的同一工单动作", observeInterrupted: "计量观察原中断任务，不重放工具", result: "核对原任务、批准消费和工单收据；已装双岗可显式只读原交付与原账，缺证保持待核" };
export const TICKETS_AI_HTTP = Object.fromEntries(Object.entries(TICKETS_AI_INPUTS).map(([name, body]) => {
  const action = name as TicketsAiAction;
  const path = action === 'readTicket' || action === 'readReceipt' ? TICKETS_AI_READ_HTTP[action].path.slice(1)
    : `ai/${action.replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`)}`;
  return [action, { path, method: "POST" as const, body, response: responses[action], write: writes.has(action),
    permission: ["readFacts", "prepareInput", "createTask", "prepareApproval", "execute"].includes(action) ? "start" as const : "read" as const,
    purpose: historical.has(action) ? "original_receipt" as const : "business" as const, summary: descriptions[action] }];
})) as { [Action in TicketsAiAction]: { path: string; method: "POST"; body: typeof TICKETS_AI_INPUTS[Action]; response: typeof responses[Action];
  write: boolean; permission: "read" | "start"; purpose: "business" | "original_receipt"; summary: string } };
export type TicketsAiResponses = { [Action in TicketsAiAction]: ZodInfer<typeof responses[Action]> };

/** 同一次已装配合同同时约束入口、交付、文档和开发错误定位；不改变路由政策。
 * 未选协作或不属于 Task 的动作仍使用原单助手/发布/技能合同。
 */
function selectAiHttpRoute(action: TicketsAiAction, collaboration?: TicketsReadCollaborationContract) {
  const route = TICKETS_AI_HTTP[action];
  const installed = collaboration?.task.http[action as keyof TicketsReadCollaborationContract['task']['http']];
  return { ...route, body: installed?.body ?? route.body, response: installed?.response ?? route.response,
    inputSource: installed
      ? { module: '@rental-os/example-tickets-core/ai-http', file: 'src/ai-http.ts', symbol: 'createTicketsReadCollaborationContract' }
      : { module: '@rental-os/example-tickets-core/ai', file: 'examples/ai-integration/tickets-application.mts', symbol: 'TICKETS_AI_INPUTS' } };
}

const deliverySchemaName = (name: string) => `${TICKETS_CORE_ID}.ai.delivery.${name}`;
const deliverySchemaReference = (name: string) => `#/components/schemas/${deliverySchemaName(name)}`;

/** 公共合同保留原名；仅在本 Core 文档投影内改名，并将传递引用绑定到同一组登记。
 * 遍历 schema 关键字，不改 example/default 等业务值；转换器返回的新对象可安全就地投影。 */
function deliveryOpenApiSchema(schema: unknown, name: string) {
  const project = (value: ReturnType<typeof aiLeafToOpenApi30>) => {
    if (value.$ref) {
      const target = value.$ref.slice('#/components/schemas/'.length);
      if (!Object.hasOwn(AI_TASK_DELIVERY_VIEW_SCHEMAS, target)) throw new Error('工单交付文档缺少原公共定义');
      value.$ref = deliverySchemaReference(target);
    }
    for (const child of Object.values(value.properties ?? {})) project(child);
    for (const child of [value.items, value.not]) if (child) project(child);
    for (const children of [value.oneOf, value.allOf, value.anyOf]) for (const child of children ?? []) project(child);
    if (typeof value.additionalProperties === 'object') project(value.additionalProperties);
  };
  const projected = aiLeafToOpenApi30(schema, name);
  project(projected);
  return projected;
}

/** 仅补此HTTP合同的联合/null与原事实跨字段约束；标量仍由正式转换器校验。
 * OpenAPI 3.0不能表达字段相等，明确登记该约束；运行时继续使用同一个superRefine。
 */
function describeAiSchema(schema: ZodTypeAny): Record<string, unknown> {
  if (schema === TicketsTaskDiagnosticsSchema) return { ...aiLeafToOpenApi30(TICKETS_TASK_DIAGNOSTICS_DOCUMENT, 'TicketsTaskDiagnostics') };
  if (schema === TicketsTaskDeliveryViewSchema) return { $ref: deliverySchemaReference('AiTaskDeliveryViewDraft') };
  if (schema === TicketsStartOriginalSchema) return { ...describeAiSchema(TicketsStartOriginalSchema.innerType()),
    "x-field-equalities": ["fact.tenantId=principal.tenantId", "fact.id=command.ticketId", "fact.revision=command.expectedRevision"] };
  if (schema instanceof z.ZodEffects) return { ...describeAiSchema(schema.innerType()), 'x-runtime-refinement': true };
  if (schema instanceof z.ZodTuple) {
    if (schema._def.rest) throw new Error('工单AI只接受固定长度元组');
    const items = schema.items.map(describeAiSchema);
    return { type: 'array', minItems: items.length, maxItems: items.length, items: { oneOf: items },
      'x-tuple-items': items };
  }
  if (schema instanceof z.ZodOptional) return describeAiSchema(schema.unwrap());
  if (schema instanceof z.ZodNullable) {
    const result: Record<string, unknown> = { ...describeAiSchema(schema.unwrap()), nullable: true };
    if (Array.isArray(result.enum)) result.enum = [...result.enum, null];
    return result;
  }
  if (schema instanceof z.ZodNull) return { type: "string", nullable: true, enum: [null] };
  if (schema instanceof z.ZodUnion) return { anyOf: schema.options.map(describeAiSchema) };
  if (schema instanceof z.ZodDiscriminatedUnion) return { oneOf: schema.options.map(describeAiSchema), discriminator: { propertyName: schema.discriminator } };
  if (schema instanceof z.ZodArray) return { type: 'array', items: describeAiSchema(schema.element),
    ...(schema._def.minLength ? { minItems: schema._def.minLength.value } : {}),
    ...(schema._def.maxLength ? { maxItems: schema._def.maxLength.value } : {}),
    ...(schema._def.exactLength ? { minItems: schema._def.exactLength.value, maxItems: schema._def.exactLength.value } : {}) };
  if (schema instanceof z.ZodObject) {
    if (!(schema._def.catchall instanceof z.ZodNever) || schema._def.unknownKeys !== "strict")
      throw new Error("工单AI文档只接受闭合对象");
    const entries = Object.entries(schema.shape) as [string, ZodTypeAny][];
    return { type: "object", additionalProperties: false,
      properties: Object.fromEntries(entries.map(([key, value]) => [key, describeAiSchema(value)])),
      required: entries.filter(([, value]) => !(value instanceof z.ZodOptional || value instanceof z.ZodDefault)).map(([key]) => key) };
  }
  return coreOpenApiSchema(schema);
}

const collaborationPaths = ['/ai/read-collaboration-status', '/ai/read-collaboration/create', '/ai/read-collaboration/original',
  '/ai/read-collaboration/control-state', '/ai/read-collaboration/control'] as const;
export function createTicketsAiHttpContribution() {
  const regular = createTicketsHttpContribution();
  return CoreHttpContributionSchema.parse({ ...regular, routes: [...regular.routes, ...Object.entries(TICKETS_AI_HTTP).map(([action, route]) => ({
    id: `ai.${route.path.slice(3)}`, path: `/${route.path}`, method: route.method, audiences: ["operator"],
    permissions: [{ resource: "ticket", action: route.permission }], purpose: route.purpose, startsNewBusiness: false })),
    ...collaborationPaths.map((path, index) => ({ id: ['ai.read-collaboration-status', 'ai.read-collaboration.create', 'ai.read-collaboration.original',
      'ai.read-collaboration.control-state', 'ai.read-collaboration.control'][index],
      path, method: 'POST', audiences: ['operator'], permissions: [{ resource: 'ticket', action: 'read' }],
      purpose: index === 1 ? 'business' : 'original_receipt', startsNewBusiness: false }))] });
}
export function createTicketsAiOpenApi(collaboration?: TicketsReadCollaborationContract) {
  const document = createTicketsOpenApi(), json = (name: string) => ({ "application/json": { schema: { $ref: `#/components/schemas/${name}` } } });
  if (collaboration) for (const [name, schema] of Object.entries(AI_TASK_DELIVERY_VIEW_SCHEMAS))
    document.schemas[deliverySchemaName(name)] = { ...deliveryOpenApiSchema(schema, name) };
  for (const action of Object.keys(TICKETS_AI_HTTP) as TicketsAiAction[]) {
    const route = selectAiHttpRoute(action, collaboration);
    const name = `example-tickets.ai.${action}`;
    document.schemas[`${name}.Request`] = describeAiSchema(route.body);
    document.schemas[`${name}.Response`] = { type: "object", required: ["data", "requestId"], properties: {
      data: describeAiSchema(route.response), requestId: { type: "string" } } };
    document.paths[`/api/cores/example-tickets/${route.path}`] = { post: { operationId: name, summary: route.summary,
      security: [{ bearerAuth: [] }], requestBody: { required: true, content: json(`${name}.Request`) },
      "x-core-permissions": [`example-tickets:ticket:${route.permission}`], "x-core-audiences": ["operator"],
      "x-core-purpose": route.purpose, "x-core-starts-new-business": false,
      description: "当前Core/对象准入及原tenant签名身份；发布另核system:params:manage，批准不授予执行权。读写均不自动重发。",
      responses: { 200: { description: "当前观察或原操作结果", content: json(`${name}.Response`) }, 400: { description: "闭合输入不符" },
        401: { description: "原会话无效" }, 403: { description: "当前权限、权益或发布不足" },
        409: { description: "依据/额度冲突或原写结果待核对，不自动重发" }, 503: { description: "原权威或原证据不可用；同Core同模板的原版本缺失时仅提示人工核对，不交付正文" } } } };
  }
  if (collaboration) {
    const routes = { status: TICKETS_READ_COLLABORATION_STATUS_HTTP, ...collaboration.http };
    for (const [action, route] of Object.entries(routes)) {
      // delivery 是原 result 的显式视图，完整联合合同已在上面登记；不能覆盖旧回包文档。
      if (action === 'delivery') continue;
      const name = `example-tickets.ai.read-collaboration.${action}`;
      document.schemas[`${name}.Request`] = describeAiSchema(route.body);
      document.schemas[`${name}.Response`] = { type: 'object', required: ['data', 'requestId'], additionalProperties: false,
        properties: { data: describeAiSchema(route.response), requestId: { type: 'string' } } };
      document.paths[`/api/cores/example-tickets${route.path}`] = { post: { operationId: name, summary: action === 'create'
        ? '明确选择同单双角色只读协作，沿原Task登记' : action === 'control'
        ? '显式接管或按原计划续接，转交唤醒不代表已领取或执行' : '按当前读权只读原协作定位与就绪，禁止重发', security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: json(`${name}.Request`) }, 'x-core-permissions': ['example-tickets:ticket:read'],
        'x-core-audiences': ['operator'], 'x-core-purpose': action === 'create' ? 'business' : 'original_receipt', 'x-core-starts-new-business': false,
        responses: { 200: { description: '原协作观察，不授执行权', content: json(`${name}.Response`) }, 400: { description: '闭合输入不符' },
          403: { description: '当前读权不足' }, 409: { description: '原号冲突或结果待核，不重发' },
          503: { description: '原权威或原证据不可用；同Core同模板的原版本缺失时仅提示人工核对，不交付正文' } } } };
    }
  }
  return CoreOpenApiContributionSchema.parse(document);
}

export type TicketsAiHttpRequest = TicketsAiRequest & { aborted?: boolean; once?(event: "aborted", callback: () => void): unknown;
  removeListener?(event: "aborted", callback: () => void): unknown;
  res?: { once(event: "close", callback: () => void): unknown; removeListener(event: "close", callback: () => void): unknown } };
export async function withTicketsAiRequest<T>(request: TicketsAiHttpRequest, work: (signal: AbortSignal) => Promise<T>) {
  const cancellation = new AbortController(), abort = () => cancellation.abort();
  if (request.aborted) abort();
  request.once?.("aborted", abort); request.res?.once("close", abort);
  try { return await work(AbortSignal.any([cancellation.signal, AbortSignal.timeout(120000)])); }
  finally { request.removeListener?.("aborted", abort); request.res?.removeListener("close", abort); }
}
const token = Symbol("example-tickets.ai-requests");
@Controller("cores/example-tickets/ai")
class TicketsAiController {
  private readonly logger = new Logger("TicketsAi");
  constructor(@Inject(token) private readonly requests: TicketsAiRequests) {}
  @Post('read-collaboration-status') @HttpCode(200) @Header('Cache-Control', 'no-store')
  collaborationStatus(@Req() request: TicketsAiHttpRequest, @Body() body: unknown) { return this.readCollaboration('status', request, body); }
  @Post('read-collaboration/:action') @HttpCode(200) @Header('Cache-Control', 'no-store')
  collaboration(@Param('action') action: string, @Req() request: TicketsAiHttpRequest, @Body() body: unknown) {
    if (action === 'control-state') return this.readCollaboration('controlState', request, body);
    if (action !== 'create' && action !== 'original' && action !== 'control') throw new HttpException({ code: 'AI_INVALID_INPUT', retryable: false }, 400);
    return this.readCollaboration(action, request, body);
  }
  private async readCollaboration(action: 'status' | 'create' | 'original' | 'controlState' | 'control', request: TicketsAiHttpRequest, body: unknown) {
    const contract = this.requests.collaborationContract;
    if (!contract && action !== 'original') throw new HttpException({ code: 'AI_RESOURCE_UNAVAILABLE', retryable: false }, 503);
    const route = contract ? action === 'status' ? TICKETS_READ_COLLABORATION_STATUS_HTTP : contract.http[action] : undefined;
    let valid = false;
    try {
      const command = (route?.body ?? TICKETS_AI_INPUTS.originalInput).parse(body); valid = true;
      return await withTicketsAiRequest(request, async signal => {
        const result = await this.requests.consumeReadCollaboration(action, request, command, signal);
        // 缺模板的 original 只允许无正文的旧号提示，不能伪造当前响应合同。
        if (!route) throw new TicketsAiSceneError('authority_unavailable');
        return route.response.parse(result);
      });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      const safe = !valid && error instanceof z.ZodError ? 'AI_INVALID_INPUT'
        : error instanceof TicketError && ['denied', 'not_found'].includes(error.code) || code === 'AI_ACCESS_DENIED' ? 'AI_ACCESS_DENIED'
        : code === 'AI_REVISION_CONFLICT' || code === 'TICKETS_AI_BASIS_CHANGED' ? 'AI_REVISION_CONFLICT'
        : (action === 'create' || action === 'control') && valid ? 'AI_RESULT_UNKNOWN' : 'AI_RESOURCE_UNAVAILABLE';
      throw new HttpException({ code: safe, retryable: false, ...(safe === 'AI_RESULT_UNKNOWN' ? { nextAction: 'read_original_result' }
        : safe === 'AI_RESOURCE_UNAVAILABLE' && error instanceof TicketsCollaborationOriginalVersionUnavailableError ? { nextAction: 'manual_handoff' } : {}) },
        safe === 'AI_INVALID_INPUT' ? 400 : safe === 'AI_ACCESS_DENIED' ? 403 : safe === 'AI_RESOURCE_UNAVAILABLE' ? 503 : 409);
    }
  }
  @Post(":action") @HttpCode(200) @Header("Cache-Control", "no-store")
  async consume(@Param("action") name: string, @Req() request: TicketsAiHttpRequest, @Body() body: unknown) {
    const selected = Object.entries(TICKETS_AI_HTTP).find(([, route]) => route.path === `ai/${name}`);
    if (!selected) throw new HttpException({ code: "AI_INVALID_INPUT", retryable: false }, 400);
    const action = selected[0] as TicketsAiAction, route = selectAiHttpRoute(action, this.requests.collaborationContract);
    let called = false, taskContinuation = false, phase: "input" | "request" | "response" = "input";
    try {
      const command = route.body.parse(body); called = true; phase = "request";
      taskContinuation = (action === "taskList" || action === "taskAttention") && typeof command === "object" && command !== null
        && "cursor" in command && typeof command.cursor === "string" && command.cursor.length > 0;
      return await withTicketsAiRequest(request, async signal => {
        const result = await this.requests.consume(action, request, command, signal);
        phase = "response";
        return route.response.parse(result);
      });
    } catch (error) {
      if (!called && error instanceof z.ZodError) throw new HttpException({ code: "AI_INVALID_INPUT", retryable: false,
        validation: validateAiDevelopmentInput({ source: route.inputSource, schema: route.body, value: body }) }, 400);
      if (called && route.write) {
        // 只记服务端固定阶段与有限错误码，不记输入、身份、SQL、堆栈或凭据；保留原HTTP错误映射。
        const original = error instanceof TicketsAiUnknownError && error.cause ? error.cause : error;
        const cause = original instanceof Error && "code" in original ? original.code : undefined;
        const allowed = ["AI_RESULT_UNKNOWN", "AI_ACCESS_DENIED", "AI_RESOURCE_UNAVAILABLE", "AI_STORAGE_UNAVAILABLE",
          "AI_INVALID_INPUT", "AI_REVISION_CONFLICT", "AI_RUN_LIMIT", "P2024", "P2028", "P2034"];
        // 只映射原Runner固定文案，不输出任意Error.message、对象引用或输入。
        const runnerPhases: Record<string, string> = {
          "task outcome commit acknowledgement is uncertain": "task_outcome_commit",
          "task outcome acknowledgement requires original receipt": "task_outcome_receipt",
          "lease release acknowledgement is uncertain": "release_run",
          "released Run time acknowledgement is uncertain": "released_overhead_record",
          "post-result accounting cannot be admitted": "post_result_accounting"
        };
        const runnerPhase = original instanceof AiTaskRunnerError && Object.hasOwn(runnerPhases, original.message)
          ? runnerPhases[original.message] : undefined;
        this.logger.warn(JSON.stringify({ event: "tickets-ai-failure", action, phase: error instanceof TicketsAiUnknownError ? error.phase ?? phase : phase,
          cause: typeof cause === "string" && allowed.includes(cause) ? cause : "unclassified",
          ...(runnerPhase ? { runnerPhase } : {}),
          ...(error instanceof TicketsAiUnknownError && error.timing ? error.timing : {}) }));
      }
      const code = error instanceof Error && "code" in error ? error.code : null;
      // This original reader can reject a continuation whose criteria or
      // scope changed. Preserve that outcome without turning outages into
      // cursor errors or changing any write/approval status.
      const continuationRead = taskContinuation && phase === "request";
      const attentionBasisChanged = action === "taskAttention" && continuationRead && (code === "AI_REVISION_CONFLICT"
        || code === "TICKETS_AI_BASIS_CHANGED" || error instanceof TicketsAiSceneError && error.reason === "basis_changed");
      const safe = continuationRead && code === "AI_INVALID_INPUT" ? "AI_INVALID_INPUT"
        : attentionBasisChanged ? "AI_REVISION_CONFLICT"
        : error instanceof TicketError ? error.code === "denied" || error.code === "not_found" ? "AI_ACCESS_DENIED" : "AI_PROPOSAL_STALE"
        : code === "AI_ACCESS_DENIED" || code === "FORBIDDEN" ? "AI_ACCESS_DENIED"
        : code === "TICKETS_AI_BASIS_CHANGED" || code === "AI_REVISION_CONFLICT" ? "AI_PROPOSAL_STALE"
        : code === "AI_RUN_LIMIT" ? "AI_RUN_LIMIT" : route.write ? "AI_RESULT_UNKNOWN" : "AI_RESOURCE_UNAVAILABLE";
      throw new HttpException({ code: safe, retryable: false, ...(safe === "AI_RESULT_UNKNOWN" ? { nextAction: "read_original_result" }
        : safe === "AI_RESOURCE_UNAVAILABLE" && error instanceof TicketsCollaborationOriginalVersionUnavailableError ? { nextAction: "manual_handoff" } : {}) },
        safe === "AI_ACCESS_DENIED" ? 403 : safe === "AI_INVALID_INPUT" ? 400 : safe === "AI_RESOURCE_UNAVAILABLE" ? 503 : 409);
    }
  }
}
@Module({})
export class TicketsAiHttpModule {
  static register(options: { imports?: ModuleMetadata["imports"] } & Pick<FactoryProvider<TicketsAiRequests>, "inject" | "useFactory">): DynamicModule {
    return { module: TicketsAiHttpModule, imports: options.imports ?? [], controllers: [TicketsAiController], providers: [{
      provide: token, inject: options.inject ?? [], useFactory: options.useFactory }] };
  }
}
