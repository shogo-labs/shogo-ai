-- CreateTable
CREATE TABLE "thread_sidebar_pins" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "threadRootId" TEXT NOT NULL,
    "position" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "thread_sidebar_pins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "thread_sidebar_pins_userId_workspaceId_createdAt_idx" ON "thread_sidebar_pins"("userId", "workspaceId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "thread_sidebar_pins_userId_threadRootId_key" ON "thread_sidebar_pins"("userId", "threadRootId");

-- AddForeignKey
ALTER TABLE "thread_sidebar_pins" ADD CONSTRAINT "thread_sidebar_pins_threadRootId_fkey" FOREIGN KEY ("threadRootId") REFERENCES "conversation_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
