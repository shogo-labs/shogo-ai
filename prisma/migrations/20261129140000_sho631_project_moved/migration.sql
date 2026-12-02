-- Per-project "moved" marker for a partial move (SHO-631).
--
-- A move into an *existing* workspace hands over only the projects that were
-- selected, so the source workspace stays live: its other projects keep running
-- and it must not carry the workspace-wide "Moved to" banner. What does move is
-- this marker — set on each switched-over project, cleared by "Switch back" —
-- so the source UI can say which project now lives elsewhere without lying
-- about the workspace around it.
--
-- Additive and nullable: every existing project keeps running as before.

ALTER TABLE "projects" ADD COLUMN "movedToWorkspaceId" TEXT;
ALTER TABLE "projects" ADD COLUMN "movedAt" TIMESTAMP(3);
