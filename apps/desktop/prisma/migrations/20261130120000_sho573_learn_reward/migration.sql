-- Migration: LinkedIn share reward for a finished course (SHO-573), SQLite/desktop track.
--
-- Mirrors prisma/migrations/20261130120000_sho573_learn_reward. Desktop has no
-- LinkedIn share flow of its own yet, but the table and its migration ship on
-- both tracks — see the schema-parity rule in the channel doc — so a database
-- that moves between surfaces keeps its reward rows.
--
-- Both unique keys are load-bearing:
--   * (userId, courseId)            - one reward per learner per course.
--   * (linkedinMemberHash, courseId) - one reward per LinkedIn account per course.

-- CreateTable
CREATE TABLE "learn_rewards" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "amountUsd" REAL NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "linkedinMemberHash" TEXT NOT NULL,
    "linkedinPostUrn" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'granted',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "learn_rewards_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "learn_rewards_userId_courseId_key" ON "learn_rewards"("userId", "courseId");

-- CreateIndex
CREATE UNIQUE INDEX "learn_rewards_linkedinMemberHash_courseId_key" ON "learn_rewards"("linkedinMemberHash", "courseId");

-- CreateIndex
CREATE INDEX "learn_rewards_userId_idx" ON "learn_rewards"("userId");

-- CreateIndex
CREATE INDEX "learn_rewards_workspaceId_idx" ON "learn_rewards"("workspaceId");
