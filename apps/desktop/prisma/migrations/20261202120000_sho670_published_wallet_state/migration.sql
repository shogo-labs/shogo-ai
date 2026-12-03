-- Migration: sho670_published_wallet_state
-- Desktop (SQLite) twin of prisma/migrations/20261202120000_sho670_published_wallet_state.
--
-- Same four columns, SQLite spells timestamps DATETIME. Published hosting itself
-- runs in the cloud, but the schema and the migration history match on both
-- tracks so a database that moves between surfaces keeps its refusal state.
-- Nullable, no backfill: a row with no `walletRefusedAt` is a site whose wallet
-- has never been refused.

-- AlterTable
ALTER TABLE "published_environments" ADD COLUMN "walletRefusedAt" DATETIME;
ALTER TABLE "published_environments" ADD COLUMN "walletPausedAt" DATETIME;
ALTER TABLE "published_environments" ADD COLUMN "preRefusalMinReplicas" INTEGER;
ALTER TABLE "published_environments" ADD COLUMN "preRefusalMaxReplicas" INTEGER;
