-- Local SQLite mirror of the cloud funnel revenue attribution columns.
-- Additive and nullable so existing desktop databases remain compatible.
PRAGMA foreign_keys = OFF;

ALTER TABLE "signup_attributions" ADD COLUMN "funnel" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "funnelRunId" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "funnelPhDid" TEXT;

CREATE INDEX "signup_attributions_funnel_createdAt_idx" ON "signup_attributions"("funnel", "createdAt");
CREATE INDEX "signup_attributions_funnelRunId_idx" ON "signup_attributions"("funnelRunId");

PRAGMA foreign_keys = ON;
