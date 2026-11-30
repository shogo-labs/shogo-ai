-- Migration: LinkedIn share reward for a finished course (SHO-573), PostgreSQL.
--
-- One row per learner per course, recording the proof of the share (the
-- LinkedIn member, keyed, and the post URN) and the wallet the credit went to.
-- The money itself is a `shogo_credit_grants` row with source 'learn_reward'
-- and source_ref = this row's id, so a repeat callback cannot pay twice.
--
-- Both unique keys are load-bearing:
--   * (userId, courseId)          - one reward per learner per course.
--   * (linkedinMemberHash, courseId) - one reward per LinkedIn account per
--     course, so a second Shogo account cannot claim the same post.

-- CreateTable
CREATE TABLE "learn_rewards" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "amountUsd" DOUBLE PRECISION NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "linkedinMemberHash" TEXT NOT NULL,
    "linkedinPostUrn" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'granted',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "learn_rewards_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "learn_rewards_userId_courseId_key" ON "learn_rewards"("userId", "courseId");

-- CreateIndex
CREATE UNIQUE INDEX "learn_rewards_linkedinMemberHash_courseId_key" ON "learn_rewards"("linkedinMemberHash", "courseId");

-- CreateIndex
CREATE INDEX "learn_rewards_userId_idx" ON "learn_rewards"("userId");

-- CreateIndex
CREATE INDEX "learn_rewards_workspaceId_idx" ON "learn_rewards"("workspaceId");

-- AddForeignKey
ALTER TABLE "learn_rewards" ADD CONSTRAINT "learn_rewards_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
