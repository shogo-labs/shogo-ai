-- Ad consent and the one-shot `Activated` marker on the signup row (SHO-635).
-- `country` is the edge country the sign-up came from (ISO-3166 alpha-2),
-- `adConsent` the cookie banner's answer (null = never asked, true = accepted,
-- false = declined), and `activatedAt` the moment the server sent this user's
-- one `Activated` conversion. All three are nullable and nothing else in the
-- table changes, so this is a pure additive migration.
ALTER TABLE "signup_attributions" ADD COLUMN "adConsent" BOOLEAN;
ALTER TABLE "signup_attributions" ADD COLUMN "country" TEXT;
ALTER TABLE "signup_attributions" ADD COLUMN "activatedAt" TIMESTAMP(3);
