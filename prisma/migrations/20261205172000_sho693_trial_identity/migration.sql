-- Migration: one free trial per person (SHO-693).
--
-- Every trial guard until now keyed on something a farm changes per account:
-- the card fingerprint, the user, and the IP/device stored on
-- `signup_risk_assessments` **at signup**. The Belarus ring used a fresh
-- virtual card and a fresh VPS address for each of its 9 trials and then
-- logged every account in from the same two IPs — a link nothing was storing.
--
-- `account_network_sightings` keeps every network an account has been seen on
-- (signup, session creation, checkout), so later-login IPs and devices become
-- matchable. Rows must outlive the session: signing out deletes the `sessions`
-- row, so `sessions.ipAddress` alone cannot answer this.
--
-- `trial_redemptions` gains the card's billing identity: cardholder name,
-- billing country and postal code, plus the evidence behind a
-- `blocked_linked_identity` block for admin review.
--
-- Additive only. No backfill here: `--backfill` in
-- `apps/api/scripts/trial-identity-replay.ts` seeds sightings from surviving
-- `sessions` rows and from `signup_risk_assessments`, primary-region only.

-- CreateTable
CREATE TABLE "account_network_sightings" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "ip" TEXT,
    "ipPrefix" TEXT,
    "deviceId" TEXT,
    "hosting" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_network_sightings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "account_network_sightings_ipPrefix_idx" ON "account_network_sightings"("ipPrefix");

-- CreateIndex
CREATE INDEX "account_network_sightings_deviceId_idx" ON "account_network_sightings"("deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "account_network_sightings_userId_ipPrefix_deviceId_key" ON "account_network_sightings"("userId", "ipPrefix", "deviceId");

-- AlterTable
ALTER TABLE "trial_redemptions" ADD COLUMN "cardholderName" TEXT;
ALTER TABLE "trial_redemptions" ADD COLUMN "billingCountry" TEXT;
ALTER TABLE "trial_redemptions" ADD COLUMN "billingPostal" TEXT;
ALTER TABLE "trial_redemptions" ADD COLUMN "linkEvidence" JSONB;

-- AlterTable
ALTER TABLE "users" ADD COLUMN "nameCanonical" TEXT;

-- CreateIndex
CREATE INDEX "users_nameCanonical_idx" ON "users"("nameCanonical");
