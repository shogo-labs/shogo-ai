-- Migration: Drift is the default chat message tone (SHO-719)
--
-- Drift (two kalimba taps, D5 -> A5) replaces Soft Knock as the tone a chat
-- message plays on web and desktop. Soft Knock stays selectable, and Ember (one
-- marimba note on A4) is added — both are new values for `messageTone`, not new
-- columns, so the column default is the only schema change.
--
-- Existing `knock` rows move to `drift` (Russell, 2026-12-12). Any settings
-- write — status, DND, keywords — upserts the row stamped with the default of
-- the time, so a `knock` row is overwhelmingly "never chose" rather than a
-- deliberate pick, and without this UPDATE the new default would be invisible
-- to everyone who already has a row. Soft Knock stays in the picker, so anyone
-- who wants it back can choose it; a tone someone did choose is never touched.
--
-- Generated with `prisma migrate diff` from the schema before and after; the
-- data statement at the end is hand-written and mirrored in the desktop track
-- (apps/desktop/prisma/migrations/20261212055820_sho719_drift_default_tone).

-- AlterTable
ALTER TABLE "chat_user_settings" ALTER COLUMN "messageTone" SET DEFAULT 'drift';

-- Data: rows still holding the old default never chose a tone.
UPDATE "chat_user_settings" SET "messageTone" = 'drift' WHERE "messageTone" = 'knock';
