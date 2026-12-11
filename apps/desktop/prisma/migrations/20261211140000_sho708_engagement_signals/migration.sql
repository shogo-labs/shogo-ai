-- Migration: sho708_engagement_signals
-- Desktop (SQLite) twin of prisma/migrations/20261211140000_sho708_engagement_signals.
--
-- The two early ad signals between sign-up and purchase (SHO-708): `Engaged`
-- (5th typed message inside 24h) and `Returned` (a typed message 20h-7d after
-- sign-up). `typedMessages24h` is the counter `Engaged` reads back from its own
-- atomic increment; `engagedAt` / `returnedAt` are the once-per-user claims,
-- taken before the send, mirroring `activatedAt`.
--
-- Additive with a default, so existing rows need no backfill. The table is
-- declared on both mirrored schemas, so cloud and desktop stay identical.

-- AlterTable
ALTER TABLE "signup_attributions" ADD COLUMN "typedMessages24h" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "signup_attributions" ADD COLUMN "engagedAt" DATETIME;
ALTER TABLE "signup_attributions" ADD COLUMN "returnedAt" DATETIME;
