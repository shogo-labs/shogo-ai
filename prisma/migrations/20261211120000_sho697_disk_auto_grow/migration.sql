-- Migration: disk auto-grow (SHO-697).
--
-- A drive at 90% full should grow itself and be charged, the way Supabase does,
-- instead of failing an agent with ENOSPC and waiting for a click in Settings.
-- These four columns are the whole state the decision needs:
--
--   workspaces.diskAutoGrow           — the per-workspace off switch (default on,
--                                       so existing workspaces start growing).
--   workspaces.diskAutoGrowMaxGiB     — optional cap, never below the size in force.
--   workspaces.runtimeDiskAutoGrewAt  — the 1 h cooldown and "Last grew …" line
--                                       for the bare `ws:<id>` runtime drive.
--   projects.diskAutoGrewAt           — the same two things per project drive.
--
-- Additive only; no backfill. Body: apps/api/src/services/disk-auto-grow.service.ts.

-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN "diskAutoGrow" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "diskAutoGrowMaxGiB" INTEGER,
ADD COLUMN "runtimeDiskAutoGrewAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "projects" ADD COLUMN "diskAutoGrewAt" TIMESTAMP(3);
