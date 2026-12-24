-- Migration: the two early ad signals between sign-up and purchase (SHO-708)
--
-- Meta saw a sign-up (~700/wk) and a purchase (~19/wk) with only `Activated`
-- between them, and `Activated` fires for ~71% of sign-ups because it counted
-- the first turn — usually a message the app sent for the person. Two sharper
-- moments now carry custom events, each claimed once per user:
--
--   * `Engaged`  — the 5th typed message inside 24h of sign-up (14.5% of
--     sign-ups, 4.8% checkout, 3.0x the base rate).
--   * `Returned` — a typed message 20h-7d after sign-up (8.5%, 10.2% checkout,
--     6.4x the base rate).
--
-- `typedMessages24h` is the counter `Engaged` reads back from its own atomic
-- `increment`, so two concurrent turns read 5 and 6 instead of both reading 4.
-- `engagedAt` / `returnedAt` are claims taken by a conditional `updateMany`
-- before the send, the same shape as `activatedAt`, so a retried POST or two
-- racing turns still produce one event.
--
-- Additive, with a default for the counter so existing rows need no backfill.

ALTER TABLE "signup_attributions" ADD COLUMN "typedMessages24h" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "signup_attributions" ADD COLUMN "engagedAt" TIMESTAMP(3);
ALTER TABLE "signup_attributions" ADD COLUMN "returnedAt" TIMESTAMP(3);
