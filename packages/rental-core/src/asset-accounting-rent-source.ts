/** 冻结正文缺证保留原财务拒绝。经营交接读口仅消费已核权的原行定位和实物依据。 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { OrderRentBasis } from "./order-rent-basis";

export class RentConfirmationSourceInvalid extends ServiceUnavailableException {
  constructor(readonly quoteLine: number, readonly original?: OrderRentBasis) {
    super("原确认分摊记录不能核对");
  }
}
