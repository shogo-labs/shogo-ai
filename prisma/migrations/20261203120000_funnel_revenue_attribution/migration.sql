-- Immutable funnel claim attribution captured at Studio signup.
-- Nullable additive columns keep every existing attribution row valid.
ALTER TABLE "signup_attributions" ADD COLUMN "funnel" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "funnelRunId" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "funnelPhDid" TEXT;

CREATE INDEX "signup_attributions_funnel_createdAt_idx" ON "signup_attributions"("funnel", "createdAt");
CREATE INDEX "signup_attributions_funnelRunId_idx" ON "signup_attributions"("funnelRunId");
