-- Local (SQLite) mirror of the per-project "moved" marker (SHO-631).
-- See prisma/migrations/20261129140000_sho631_project_moved for the rationale.
--
-- Additive and nullable: existing desktop databases keep working.

PRAGMA foreign_keys = OFF;

ALTER TABLE "projects" ADD COLUMN "movedToWorkspaceId" TEXT;
ALTER TABLE "projects" ADD COLUMN "movedAt" DATETIME;

PRAGMA foreign_keys = ON;
