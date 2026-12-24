-- Migration: refused-wallet state for published hosting (SHO-670)
--
-- When a workspace's wallet refuses a published-hosting charge the site used to
-- stay up forever at max-scale 1, billing was retried against the whole backlog
-- every hour, and nothing recorded that the owner had been cut off.
--
-- These four nullable columns make the refusal a state machine on the
-- environment row:
--   * `walletRefusedAt` — the first minute of the current unpaid stretch (the
--     oldest unbilled `published_usage_minutes` row, not the moment we noticed),
--     so the grace period is measured from when charging actually started
--     failing. Cleared when a charge finally succeeds.
--   * `walletPausedAt` — set once that stretch outlived the grace period and the
--     edge started serving the "paused, billing" page for the subdomain.
--   * `preRefusalMinReplicas` / `preRefusalMaxReplicas` — the scale to restore
--     when the wallet pays again. Also where an owner's scale request lands
--     while the site is refused, so a refused site cannot add a warm pod back.
--
-- Additive and nullable: every existing row keeps serving exactly as it did.

ALTER TABLE "published_environments"
    ADD COLUMN "walletRefusedAt" TIMESTAMP(3),
    ADD COLUMN "walletPausedAt" TIMESTAMP(3),
    ADD COLUMN "preRefusalMinReplicas" INTEGER,
    ADD COLUMN "preRefusalMaxReplicas" INTEGER;
