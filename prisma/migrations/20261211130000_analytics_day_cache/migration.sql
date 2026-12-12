-- Migration: analytics day cache.
--
-- Closed-day results of the analytics aggregates, so a 30-day panel scans only
-- the still-open edges of its window instead of a month of usage_events,
-- tool_call_logs and chat_messages. Additive only; filled on first read.
-- Body: apps/api/src/lib/analytics-day-cache.ts.

-- CreateTable
CREATE TABLE "analytics_day_cache" (
    "key" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "rows" TEXT NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analytics_day_cache_pkey" PRIMARY KEY ("key","day")
);

-- CreateIndex
CREATE INDEX "analytics_day_cache_computedAt_idx" ON "analytics_day_cache"("computedAt");
