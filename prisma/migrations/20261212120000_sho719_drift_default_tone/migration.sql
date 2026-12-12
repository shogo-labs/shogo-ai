-- Migration: Drift is the default chat message tone (SHO-719)
--
-- Drift (two kalimba taps, D5 -> A5) replaces Soft Knock as the tone a chat
-- message plays on web and desktop. Soft Knock stays selectable, and Ember (one
-- marimba note on A4) is added — both are new values for `messageTone`, not new
-- columns, so the column default is the only schema change.
--
-- The default is all that moves. Existing rows keep whatever they hold: a
-- `knock` row cannot be told apart from someone who picked Soft Knock on
-- purpose (any settings write, including status or DND, stamps the row with the
-- default of the time), and rewriting it would silently change the sound of a
-- person who chose it deliberately.
--
-- Generated with `prisma migrate diff` from the schema before and after.

-- AlterTable
ALTER TABLE "chat_user_settings" ALTER COLUMN "messageTone" SET DEFAULT 'drift';
