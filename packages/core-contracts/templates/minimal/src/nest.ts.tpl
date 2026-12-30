/**
 * 条目的Nest HTTP适配；宿主原Guard/ALS提供当前主体，输入仍由本Core唯一schema解析。
 * 模块不会绕过原全局Guard、自动授权或装配进主应用；未知路由继续默认拒绝。
 */
import { Body, Controller, RequestMapping, RequestMethod, HttpCode, HttpException, Inject, Module, Param, Query, type DynamicModule, type FactoryProvider, type ModuleMetadata } from "@nestjs/common";
import { CoreActionError } from "@rental-os/core-contracts/server-sdk";
import type { CorePrincipal } from "@rental-os/core-contracts";
import { z } from "zod";
import { ItemError } from "./contracts";
import { HTTP, HTTP_BASE } from "./http";
import { ItemService } from "./service";

export interface ItemsPrincipalAccessor { current(): CorePrincipal }
const principalToken = Symbol("{{CORE_ID}}.current-principal");
const itemsHttpApplicationToken = Symbol("{{CORE_ID}}.http-application");
export interface ItemsHttpApplication { service: ItemService; principals: ItemsPrincipalAccessor }
const queryNumber = (value: unknown) => typeof value === "string" && /^\d+$(?![\s\S])/.test(value) ? Number(value) : value;
const listInput = (query: Record<string, unknown>) => ({ ...query,
  ...(query.offset !== undefined ? { offset: queryNumber(query.offset) } : {}),
  ...(query.limit !== undefined ? { limit: queryNumber(query.limit) } : {}) });

/** 只让已登记的方法和路径生成 Nest 元数据；同时供静态合同核对与真实模块使用。 */
type Action = keyof typeof HTTP;
const route = (id: Action) => RequestMapping({ method: RequestMethod[HTTP[id].method], path: HTTP[id].path });

@Controller(HTTP_BASE)
export class ItemsController {
  constructor(@Inject(ItemService) private readonly service: ItemService,
    @Inject(principalToken) private readonly principal: ItemsPrincipalAccessor) {}

  @route("list")
  list(@Query() query: Record<string, unknown>) { return this.invoke("list", {}, listInput(query)); }

  @route("get")
  get(@Param() params: unknown, @Query() query: unknown) { return this.invoke("get", params, query); }

  @route("receipt")
  receipt(@Param() params: unknown, @Query() query: unknown) { return this.invoke("receipt", params, query); }

  @route("create") @HttpCode(200)
  create(@Body() body: unknown) { return this.invoke("create", {}, body); }

  @route("update") @HttpCode(200)
  update(@Param() params: unknown, @Body() body: unknown) { return this.invoke("update", params, body); }

  @route("archive") @HttpCode(200)
  archive(@Param() params: unknown, @Body() body: unknown) { return this.invoke("archive", params, body); }

  private async invoke(id: Action, params: unknown, payload: unknown) {
    const principal = this.principal.current(), action = HTTP[id];
    let input;
    try { input = action.parseHttp(params, payload); }
    catch (error) {
      if (!(error instanceof z.ZodError)) throw error;
      throw new HttpException({ code: "input_invalid", message: "输入不符合条目接口要求" }, action.definition.errorCodes.input_invalid);
    }
    try { return await this.service.run(principal, id, input); }
    catch (error) {
      if (error instanceof ItemError || error instanceof CoreActionError) {
        const codes: Readonly<Record<string, number>> = action.definition.errorCodes;
        if (Object.hasOwn(codes, error.code)) throw new HttpException({ code: error.code, message: error.message }, codes[error.code]);
      }
      throw error;
    }
  }
}

@Module({ controllers: [ItemsController] })
export class ItemsHttpModule {
  static register(service: ItemService, principal: ItemsPrincipalAccessor): DynamicModule {
    return { module: ItemsHttpModule, providers: [
      { provide: ItemService, useValue: service }, { provide: principalToken, useValue: principal }
    ] };
  }

  /** 主宿主从导出的依赖创建同一个业务实例，子模块不重建数据库或公共Auth。 */
  static registerFactory(options: { imports?: ModuleMetadata["imports"] } & Pick<FactoryProvider<ItemsHttpApplication>, "inject" | "useFactory">): DynamicModule {
    return { module: ItemsHttpModule, imports: options.imports ?? [], providers: [
      { provide: itemsHttpApplicationToken, inject: options.inject ?? [], useFactory: options.useFactory },
      { provide: ItemService, inject: [itemsHttpApplicationToken], useFactory: (application: ItemsHttpApplication) => application.service },
      { provide: principalToken, inject: [itemsHttpApplicationToken], useFactory: (application: ItemsHttpApplication) => application.principals }
    ] };
  }
}
