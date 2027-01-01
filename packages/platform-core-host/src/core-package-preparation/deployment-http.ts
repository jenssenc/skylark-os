/** 有界部署入口沿原 SaaS Guard；宿主未装配可信执行器时明确 unavailable。 */
import { Body, Controller, HttpCode, HttpException, Inject, Post, Header } from "@nestjs/common";
import { z } from "zod";
import { CoreAccessError } from "@rental-os/core-host";
import type { RegisteredCoreHttpAccess } from "@rental-os/platform-server";
import { CORE_PACKAGE_HTTP_BASE } from "../core-package-ports";
import { corePackageAccess } from "../core-package-access";
import type { CorePackageDeploymentApplication } from "./deployment-ports";
import { CORE_PACKAGE_DEPLOYMENT_HTTP, corePackageDeploymentFailureMessage } from "./deployment-protocol";

export const CORE_PACKAGE_DEPLOYMENT_APPLICATION = Symbol("platform.core-packages.deployment");
export function createCorePackageDeploymentHttpAccess(): RegisteredCoreHttpAccess {
  return corePackageAccess(CORE_PACKAGE_DEPLOYMENT_HTTP, () => new CoreAccessError("denied", "部署路径或方法未登记"));
}
@Controller(CORE_PACKAGE_HTTP_BASE)
export class CorePackageDeploymentController {
  constructor(@Inject(CORE_PACKAGE_DEPLOYMENT_APPLICATION) private readonly application: CorePackageDeploymentApplication) {}
  @Post(CORE_PACKAGE_DEPLOYMENT_HTTP.dispatch.path) @HttpCode(200) @Header("Cache-Control", "no-store")
  dispatch(@Body() value: unknown) { return this.respond(() => this.application.dispatch(value)); }
  @Post(CORE_PACKAGE_DEPLOYMENT_HTTP.receipt.path) @HttpCode(200) @Header("Cache-Control", "no-store")
  receipt(@Body() value: unknown) { return this.respond(() => this.application.receipt(value)); }
  @Post(CORE_PACKAGE_DEPLOYMENT_HTTP.review.path) @HttpCode(200) @Header("Cache-Control", "no-store")
  review(@Body() value: unknown) { return this.respond(() => this.application.review(value)); }
  @Post(CORE_PACKAGE_DEPLOYMENT_HTTP.state.path) @HttpCode(200) @Header("Cache-Control", "no-store")
  state(@Body() value: unknown) {
    const read = this.application.state;
    if (!read) throw new HttpException({ code: "deployment_state_unavailable", message: corePackageDeploymentFailureMessage("deployment_state_unavailable") }, 503);
    return this.respond(() => read.call(this.application, value));
  }
  private async respond<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof z.ZodError) throw new HttpException({ code: "input_invalid", message: corePackageDeploymentFailureMessage("input_invalid") }, 400);
      if (error instanceof CoreAccessError) throw new HttpException({ code: error.code,
        message: corePackageDeploymentFailureMessage(error.code) },
        error.code === "denied" ? 403 : error.code === "core_unavailable" ? 503 : 409);
      throw new HttpException({ code: "deployment_unavailable", message: corePackageDeploymentFailureMessage("deployment_unavailable") }, 503);
    }
  }
}
