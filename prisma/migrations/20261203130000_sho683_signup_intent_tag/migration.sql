-- Migration: the sign-up intent tag on the attribution row (SHO-683)
--
-- The funnel letter a marketing link carried (`?intent=funnel_b`) has to survive
-- long enough to be stamped on the Stripe checkout that follows. It cannot live
-- on `User.signupIntent`: onboarding completion nulls that column, and
-- `DELETE /onboarding/intent` clears it outright, so a buyer who finishes
-- onboarding first (the normal path) arrives at checkout with no funnel at all.
--
-- The attribution row is created at sign-up and never rewritten wholesale, so
-- the sanitized tag (`[A-Za-z0-9._-]`, 40 chars max) is stored here once.
--
-- Additive and nullable. No backfill: older checkouts are joined the long way
-- (Stripe session → userId → this row).
--
-- Indexed because the Ads Agent counts sign-ups and trials per funnel arm.

ALTER TABLE "signup_attributions" ADD COLUMN "signupIntentTag" TEXT;

CREATE INDEX "signup_attributions_signupIntentTag_idx"
    ON "signup_attributions"("signupIntentTag");

-- The exact funnel claim (`__shogo_funnel_attribution`): the arm letter, the
-- funnel run id from the claim URL's `artifact`, and the funnel's own PostHog
-- id. Kept apart from first-touch UTM so an earlier marketing visit cannot
-- replace the artifact that actually produced the account.
ALTER TABLE "signup_attributions" ADD COLUMN "funnel" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "funnelRunId" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "funnelPhDid" TEXT;

CREATE INDEX "signup_attributions_funnel_createdAt_idx"
    ON "signup_attributions"("funnel", "createdAt");
CREATE INDEX "signup_attributions_funnelRunId_idx"
    ON "signup_attributions"("funnelRunId");
