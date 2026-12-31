/** 调度入口只认当前宿主应用。按原号读取不触发重试，业务字段由服务端逐项复核。 */
import { BadRequestException, Body, Controller, Get, Header, HttpCode, Inject, Param, Post, Req, UnauthorizedException } from "@nestjs/common";
import type { ClientRequestContext } from "./client-context";
import type { DispatchReliefAssessment, DispatchReliefAssignment, DispatchReliefAcceptance, DispatchReliefCancellation,
  DispatchReliefDecline } from "./transport-dispatch-relief";
import { RENTAL_HTTP_DISPATCH, type RentalHttpApplications } from "./http-applications";
import { rentalHttpIdempotencyKey } from "./http-context";
import type { DispatchAssessment, DispatchAssignment, DispatchCancellation, DispatchDecision, DispatchExecution, DispatchList,
  DispatchIntake, DispatchPendingList, DispatchResourceCommand, DispatchResourceKey, DispatchResourceList, DispatchRouteKey, DispatchSource,
  DispatchCarrierQuery, DispatchRoutingQuery, DispatchCarrierCallbackLookup } from "./transport-dispatch";

import type { DispatchCostCommand, DispatchCostList, DispatchCostOriginal, DispatchCostTask } from "./transport-dispatch-costs";
type Request = { headers?: Record<string, unknown> };
function checked<T extends { operationId: string }>(req: Request, input: T): T {
  if (!input?.operationId || rentalHttpIdempotencyKey(req) !== input.operationId)
    throw new BadRequestException("调度原操作号与请求不一致");
  return input;
}

@Controller("client/v1/orders/:orderId/dispatch")
export class ClientDispatchController {
  constructor(@Inject(RENTAL_HTTP_DISPATCH) private readonly app: RentalHttpApplications["dispatch"]) {}

  @Get() @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  personal(@Req() req: { client?: ClientRequestContext }, @Param("orderId") orderId: string) {
    if (!req.client) throw new UnauthorizedException("请登录本人账号");
    return this.app.personal(req.client, orderId);
  }
}

@Controller("rental/v1/dispatch")
export class RentalDispatchController {
  constructor(@Inject(RENTAL_HTTP_DISPATCH) private readonly app: RentalHttpApplications["dispatch"]) {}

  @Post("costs/basis") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  costBasis(@Body() input: DispatchCostTask) { return this.app.costs.basis(input); }
  @Post("costs/list") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  costs(@Body() input: DispatchCostList) { return this.app.costs.list(input); }
  @Get("costs/:id") @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  cost(@Param("id") id: string) { return this.app.costs.detail(id); }
  @Post("costs/original") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  costOriginal(@Body() input: DispatchCostOriginal) { return this.app.costs.original(input); }
  @Post("costs/commands") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  costCommand(@Req() req: Request, @Body() input: DispatchCostCommand) { return this.app.costs.command(checked(req, input)); }

  @Get("capabilities/:locationId") capabilities(@Param("locationId") id: string) { return this.app.capabilities(id); }
  @Post("carrier/query") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  carrierQuery(@Body() input: DispatchCarrierQuery) { return this.app.carrierQuery(input); }
  @Post("carrier/callbacks/original") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  carrierCallbackOriginal(@Body() input: DispatchCarrierCallbackLookup) { return this.app.carrierCallbackOriginal(input); }
  @Post("routing/query") @HttpCode(200) @Header("Cache-Control", "private, no-store") @Header("Vary", "Authorization")
  routingQuery(@Body() input: DispatchRoutingQuery) { return this.app.routingQuery(input); }
  @Post("pending") @HttpCode(200) pending(@Body() input: DispatchPendingList) { return this.app.pending(input); }
  @Post("origin") @HttpCode(200) origin(@Body() input: DispatchSource) { return this.app.origin(input); }
  @Post("preview") @HttpCode(200) preview(@Body() input: DispatchAssessment) { return this.app.preview(input); }
  @Post("routes") @HttpCode(200) routes(@Body() input: DispatchList) { return this.app.routes(input); }
  @Post("route") @HttpCode(200) route(@Body() input: DispatchRouteKey) { return this.app.route(input); }
  @Post("resources") @HttpCode(200) resources(@Body() input: DispatchResourceList) { return this.app.resources(input); }
  @Post("resource") @HttpCode(200) resource(@Body() input: DispatchResourceKey) { return this.app.resource(input); }
  @Get("operations/:operationId") original(@Param("operationId") id: string) { return this.app.original(id); }

  @Post("resources/record") @HttpCode(200)
  recordResource(@Req() req: Request, @Body() input: DispatchResourceCommand) {
    return this.app.recordResource(checked(req, input));
  }

  @Post("assign") @HttpCode(200)
  assign(@Req() req: Request, @Body() input: DispatchAssignment) {
    return this.app.assign(checked(req, input));
  }

  @Post("decide") @HttpCode(200)
  decide(@Req() req: Request, @Body() input: DispatchDecision) {
    return this.app.decide(checked(req, input));
  }

  @Post("execute") @HttpCode(200)
  execute(@Req() req: Request, @Body() input: DispatchExecution) {
    return this.app.execute(checked(req, input));
  }

  @Post("receive-return") @HttpCode(200)
  receiveReturn(@Req() req: Request, @Body() input: DispatchIntake) {
    return this.app.receiveReturn(checked(req, input));
  }

  @Post("cancel") @HttpCode(200)
  cancel(@Req() req: Request, @Body() input: DispatchCancellation) {
    return this.app.cancel(checked(req, input));
  }

  @Post("relief/preview") @HttpCode(200)
  reliefPreview(@Body() input: DispatchReliefAssessment) { return this.app.reliefPreview(input); }

  @Post("relief/assign") @HttpCode(200)
  assignRelief(@Req() req: Request, @Body() input: DispatchReliefAssignment) { return this.app.assignRelief(checked(req, input)); }

  @Post("relief/accept") @HttpCode(200)
  acceptRelief(@Req() req: Request, @Body() input: DispatchReliefAcceptance) { return this.app.acceptRelief(checked(req, input)); }

  @Post("relief/cancel") @HttpCode(200)
  cancelRelief(@Req() req: Request, @Body() input: DispatchReliefCancellation) { return this.app.cancelRelief(checked(req, input)); }

  @Post("relief/decline") @HttpCode(200)
  declineRelief(@Req() req: Request, @Body() input: DispatchReliefDecline) { return this.app.declineRelief(checked(req, input)); }
}
