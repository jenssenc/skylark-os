/** Rental 客户详情与获权关联共用对象可见性。调用方负责核实原主体及经营空间的实际数据范围。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";

export async function assertRentalCustomerVisible(client: Pick<Prisma.TransactionClient, "customerProfile" | "rentalOrder">,
  tenantId: string, workspaceId: string | undefined, customerId: string, scope: "all" | "organization" | "store" | "own",
  userId: string | undefined, locationIds: string[] | undefined) {
  const currentWorkspaceId = workspaceId;
  if (!currentWorkspaceId || (scope === "own" && !userId)) {
    throw new ForbiddenException("客户数据范围缺少已验证的账号或经营空间");
  }
  if (scope === "organization" && locationIds === undefined) {
    throw new ForbiddenException("组织客户范围未解析为授权履约地点，已拒绝访问");
  }
  const profileVisible = locationIds === undefined && (scope === "own" || scope === "store")
    ? await client.customerProfile.findFirst({
        where: {
          id: customerId,
          tenantId,
          createdInWorkspaceId: currentWorkspaceId,
          ...(scope === "own" ? { createdByUserId: userId! } : {})
        },
        select: { id: true }
      })
    : null;
  const orderScope: Prisma.RentalOrderWhereInput[] = [];
  if (locationIds !== undefined) {
    const safeIds = locationIds.length ? locationIds : ["__no_authorized_location__"];
    orderScope.push({ OR: [
      { fulfillmentLocationId: { in: safeIds } },
      { returnLocationId: { in: safeIds } }
    ] });
  }
  if (scope === "own") {
    const currentUserId = userId;
    orderScope.push(currentUserId ? { OR: [
      { createdBy: currentUserId },
      { workOrders: { some: { OR: [{ createdBy: currentUserId }, { assigneeId: currentUserId }] } } }
    ] } : { id: "__no_current_user__" });
  }
  const orderVisible = profileVisible ? true : await client.rentalOrder.findFirst({
    where: {
      tenantId,
      workspaceId: currentWorkspaceId,
      AND: [
        ...orderScope,
        { OR: [
        { customerId },
        { contractSubjectCustomerId: customerId },
        { payerSubjectCustomerId: customerId },
        { userSubjectCustomerId: customerId }
        ] }
      ]
    },
    select: { id: true }
  });
  if (!profileVisible && !orderVisible) throw new NotFoundException("客户不存在或不在当前账号的数据范围内");
}
