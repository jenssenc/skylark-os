-- 本人处理状态随原通知删除；不可变收据与停止围栏独立保留，均不复制通知正文。
CREATE TABLE "personal_notification_states" (
    "notificationId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "isRead" BOOLEAN NOT NULL,
    "archived" BOOLEAN NOT NULL,
    "revision" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personal_notification_states_pkey" PRIMARY KEY ("notificationId", "tenantId", "userId")
);

CREATE TABLE "personal_notification_operations" (
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "operationId" VARCHAR(36) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "receipt" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personal_notification_operations_pkey" PRIMARY KEY ("tenantId", "userId", "operationId")
);

CREATE INDEX "NotificationSendLog_personal_sent_idx" ON "NotificationSendLog"("tenantId", "targetName", "sentAt", "id");

ALTER TABLE "personal_notification_states" ADD CONSTRAINT "personal_notification_states_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "NotificationSendLog"("id") ON DELETE CASCADE ON UPDATE CASCADE;
