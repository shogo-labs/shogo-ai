-- Migration: sho683_signup_intent_tag
-- Desktop (SQLite) twin of prisma/migrations/20261203130000_sho683_signup_intent_tag.
--
-- The funnel letter a marketing link carried (`?intent=funnel_b`), stored on the
-- attribution row at sign-up so the Stripe checkout that follows can stamp
-- `intentTag` / `funnel` on the session and its subscription (SHO-683).
--
-- `apps/desktop/prisma/schema.prisma` never declared SignupAttribution — the
-- table is pre-existing drift, created by 20260504050000_align_local_with_pg —
-- so this column lands by migration on both tracks and by schema on the two
-- mirrored schemas. Nullable, no backfill: a row with no tag is a sign-up that
-- carried no funnel.

-- AlterTable
ALTER TABLE "signup_attributions" ADD COLUMN "signupIntentTag" TEXT;

-- CreateIndex
CREATE INDEX "signup_attributions_signupIntentTag_idx"
    ON "signup_attributions"("signupIntentTag");
