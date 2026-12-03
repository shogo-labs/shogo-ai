// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { resolve } from "path"
import { defineConfig, devices } from "@playwright/test"
import { TUNNEL_AUTH_SECRET } from "./helpers"

/**
 * Playwright E2E config for tests that require Shogo running in local
 * desktop / SHOGO_LOCAL_MODE. These tests rely on auto-sign-in and the
 * local API at http://localhost:8002 and will hang or misbehave against
 * a hosted deployment. Keep them isolated from the hosted suite.
 *
 * Start the local stack first:
 *   SHOGO_LOCAL_MODE=true bun run api:dev &
 *   SHOGO_LOCAL_MODE=true bun run web:dev &
 *
 * Then:
 *   npx playwright test --config e2e/local/playwright.config.ts
 *
 * Override the frontend URL with E2E_TARGET_URL or the legacy
 * STAGING_URL (both supported for backward compatibility).
 *
 * `E2E_LOCAL_START_STACK=1` (PR CI) makes Playwright boot the stack itself:
 * a throwaway SQLite DB, the local-mode API on :8002 and Expo web on :8081
 * (override with E2E_LOCAL_API_PORT / E2E_LOCAL_WEB_PORT).
 */
const startStack = process.env.E2E_LOCAL_START_STACK === "1"
const apiPort = process.env.E2E_LOCAL_API_PORT || "8002"
const apiUrl = `http://localhost:${apiPort}`
const webPort = process.env.E2E_LOCAL_WEB_PORT || "8081"
const webUrl = `http://localhost:${webPort}`
// Some specs default to a developer's API port; point them at the stack's.
if (startStack) process.env.E2E_API_URL = apiUrl
const repoRoot = resolve(__dirname, "../..")
// `E2E_LOCAL_DB` lets a second run on the same machine use its own database.
// The default path is shared, and the stack below `rm -f`s it on boot, so two
// runs at once (or a run beside a developer's own stack) would otherwise
// delete each other's data mid-spec.
const localDbPath = resolve(
  repoRoot,
  process.env.E2E_LOCAL_DB || "test-results/e2e-local.db",
)
const localEnv = {
  SHOGO_LOCAL_MODE: "true",
  // Pinned so a spec can act as the desktop tunnel (SHO-654); a shipped desktop
  // never sets it and generates its own per-process secret.
  SHOGO_TUNNEL_AUTH_SECRET: TUNNEL_AUTH_SECRET,
  DATABASE_URL: `file:${localDbPath}`,
  BETTER_AUTH_SECRET: "e2e-local-secret",
  BETTER_AUTH_URL: apiUrl,
  NODE_ENV: "development",
  EXPO_PUBLIC_LOCAL_MODE: "true",
  API_PORT: apiPort,
  EXPO_PUBLIC_API_PORT: apiPort,
  EXPO_PUBLIC_API_URL: apiUrl,
  // A developer's apps/mobile/.env.local otherwise wins over the values above.
  EXPO_NO_DOTENV: "1",
  // Every spec shares one local user and IP, so the suite trips the default
  // 600/min global and 60/min auth limits partway through.
  RATE_LIMIT_GLOBAL_MAX: "100000",
  RATE_LIMIT_AUTH_MAX: "100000",
  // Keep recordings in the browser instead of a running desktop app's mic.
  SHOGO_RECORDING_BRIDGE: "off",
  // Channel agents reply from a script file that team-chat-agents.test.ts writes.
  SHOGO_CHANNEL_AGENT_SCRIPT: resolve(repoRoot, "test-results/team-chat-agents.script.json"),
  // Trigger (event subscription) agents run from a script that automations-agent.test.ts writes.
  SHOGO_EVENT_AGENT_SCRIPT: resolve(repoRoot, "test-results/event-agents.script.json"),
  // chat-task-interrupted-restart.test.ts restarts the host runtime through
  // POST /api/local/system/restart-runtime, which needs this secret.
  SHOGO_E2E_BOOTSTRAP_SECRET: "e2e-local-restart",
  BROWSER: "none",
  // desktop-cloud-workspaces.test.ts: a cloud-mode API for the desktop to sign in to.
  ...(process.env.E2E_CLOUD_URL ? { SHOGO_CLOUD_URL: process.env.E2E_CLOUD_URL } : {}),
  ...(process.env.CI ? { CI: "true" } : {}),
}

// Specs written for a phone viewport; the other projects skip them.
// `phone-glass-header` is the SHO-490 phone navigation standard: it asserts the
// one glass header on every pushed screen and pane, the profile pages included,
// so it belongs in the phone job rather than being run by hand.
// `team-chat-quiet-cpu` is the SHO-600 gate that measures idle CPU and scroll
// re-renders through CDP, so it runs on the Chromium device and skips WebKit.
const PHONE_SPECS =
  /(mobile-personal-walkthrough|team-nav-tabs-phone|team-chat-thread-phone|team-home-phone-perf|phone-build-first|phone-continue-chip|phone-composer-attach|phone-glass-header|team-chat-quiet-cpu)\.test\.ts$/

// Specs that have their own entry in the ci.yml matrix: they must not also
// run inside a `--shard` job. Centralising the list here (testIgnore) rather
// than per-spec `test.skip(Boolean(process.env.E2E_SHARD))` means a new
// own-entry spec only needs to be added here, not inside its own file (SHO-450).
const OWN_ENTRY_SPECS = /(slides-preview|chat-send-body-size|chat-return-to-live-chat|chat-resume-replay-storm)\.test\.ts$/

export default defineConfig({
  ...(startStack
    ? {
        webServer: [
          {
            command:
              `rm -f "${localDbPath}" && ` +
              `bun x prisma db push --schema=prisma/schema.local.prisma --url "file:${localDbPath}" --accept-data-loss && ` +
              "bun --no-env-file apps/api/src/entry.ts",
            cwd: repoRoot,
            env: localEnv,
            url: `${apiUrl}/api/health`,
            timeout: 180_000,
            reuseExistingServer: !process.env.CI,
            stdout: "pipe",
          },
          {
            // --clear: Metro caches inlined EXPO_PUBLIC_* values, which would
            // otherwise keep pointing at a developer's .env.local API port.
            command: `bun run --cwd apps/mobile dev:web -- --port ${webPort} --clear`,
            cwd: repoRoot,
            env: localEnv,
            url: webUrl,
            timeout: 300_000,
            reuseExistingServer: !process.env.CI,
          },
        ],
      }
    : {}),
  globalSetup: resolve(__dirname, "global-setup.ts"),
  testDir: __dirname,
  testMatch: /.*\.test\.ts$/,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 1,
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: "../../test-results/e2e-local-report", open: "never" }]],
  timeout: 120_000,
  expect: { timeout: 15_000 },
  outputDir: "../../test-results/e2e-local-artifacts",

  use: {
    baseURL:
      process.env.E2E_TARGET_URL ||
      process.env.STAGING_URL ||
      webUrl,
    trace: "retain-on-failure",
    screenshot: "on",
    video: "retain-on-failure",
    actionTimeout: 15_000,
    // A cold `/projects/:id` is a Metro on-demand compile plus a project
    // runtime spawn, which on a loaded runner outruns the 30s default and reds
    // a spec at `page.goto` before it asserts anything (SHO-134). Behaviour is
    // still asserted on its own budgets; this only stops the harness failing
    // on cold-start latency.
    navigationTimeout: 120_000,
  },

  projects: [
    {
      name: "chromium",
      testIgnore: process.env.E2E_SHARD ? [PHONE_SPECS, OWN_ENTRY_SPECS] : PHONE_SPECS,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "iphone-15-pro",
      testMatch: PHONE_SPECS,
      use: {
        ...devices["iPhone 15 Pro"],
        hasTouch: true,
        isMobile: true,
      },
    },
    {
      name: "pixel-7",
      testMatch: PHONE_SPECS,
      use: {
        ...devices["Pixel 7"],
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
})
