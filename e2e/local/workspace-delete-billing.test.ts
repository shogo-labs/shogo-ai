// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { test, expect, type Page, type Locator } from "@playwright/test"
import { LOCAL_API_BASE, seedActiveWorkspace } from "./helpers"

/**
 * SHO-688 — the delete dialog tells the owner what happens to their plan.
 *
 * Deleting a workspace now cancels its Stripe subscriptions first, so the
 * confirm dialog has to say so before the owner types the workspace name:
 * which plan, which interval, how many seats, when it would have renewed, that
 * it is cancelled now, and that unused time is not refunded automatically. The
 * confirm button reads "Cancel plan and delete".
 *
 * The server side — cancel before delete, fail closed, the child-workspace
 * rule — is covered by `apps/api/src/__tests__/sho-688-workspace-delete-billing.acceptance.test.ts`
 * and the dialog copy by
 * `apps/mobile/components/settings/__tests__/workspace-deletion-billing.rtl.test.tsx`.
 * This spec is the whole dialog against the real local stack: the settings
 * screen, the preview request, and the button label. It stubs only the preview
 * payload, which is what the server returns once a `Subscription` row exists
 * (seeding a billed workspace in a shared E2E database is not worth it).
 *
 * Start the local stack first (or let Playwright boot it with
 * `E2E_LOCAL_START_STACK=1`):
 *   SHOGO_LOCAL_MODE=true bun run api:dev &
 *   SHOGO_LOCAL_MODE=true bun run web:dev &
 * Then: npx playwright test --config e2e/local/playwright.config.ts workspace-delete-billing
 */

function anyAccountTrigger(page: Page): Locator {
  return page.getByRole("button", { name: /— open account/ })
}

async function goHome(page: Page, attempts = 8): Promise<Locator> {
  const trigger = anyAccountTrigger(page)
  for (let i = 0; i < attempts; i++) {
    await page.goto("/")
    const menuButton = page.getByLabel("Open menu")
    if (await menuButton.isVisible().catch(() => false)) await menuButton.click()

    const appeared = await trigger.waitFor({ state: "visible", timeout: 3_000 }).then(
      () => true,
      () => false,
    )
    if (!appeared) continue
    await page.waitForTimeout(600)
    if (await trigger.isVisible().catch(() => false)) return trigger
  }
  throw new Error(`Account trigger never stayed visible after ${attempts} navigation attempts`)
}

async function openAccountPopover(page: Page, trigger: Locator) {
  const popoverOpen = () => page.getByLabel("Sign in to Shogo Cloud").isVisible().catch(() => false)

  await trigger.click()
  await page.waitForTimeout(400)
  if (await popoverOpen()) return

  await trigger.dispatchEvent("pointerdown")
  await page.waitForTimeout(100)
  await trigger.dispatchEvent("pointerup")
  await page.waitForTimeout(400)
  if (await popoverOpen()) return

  await trigger.evaluate((el: HTMLElement) => el.click())
  await page.waitForTimeout(400)
}

interface WorkspaceRow {
  id: string
  name: string
  kind?: string
}

async function listWorkspaces(page: Page): Promise<WorkspaceRow[]> {
  const response = await page.request.get(`${LOCAL_API_BASE}/api/workspaces`)
  expect(response.ok()).toBeTruthy()
  const body = await response.json()
  return (body?.items ?? body?.data ?? []) as WorkspaceRow[]
}

/** Settings → Workspace → the delete dialog, the way the switcher points people. */
async function openDeleteDialog(page: Page) {
  const trigger = await goHome(page)
  await openAccountPopover(page, trigger)
  await page.getByLabel("Manage workspaces").click()
  await expect(page).toHaveURL(/\/settings\?tab=workspace/, { timeout: 20_000 })
  await page.getByLabel("Delete workspace").first().click()
  await page
    .getByPlaceholder(/Type ".+" to confirm/)
    .waitFor({ state: "visible", timeout: 15_000 })
}

const previewBody = (workspace: WorkspaceRow) => ({
  ok: true,
  preview: {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    projects: [],
    removedDirs: [],
    channelCount: 0,
    boardCount: 0,
    chatCount: 0,
    bucketBytes: 0,
    totalBytes: 0,
    billing: {
      stripeConfigured: true,
      subscriptions: [
        {
          kind: "plan",
          label: "Business plan",
          planId: "business",
          seats: 3,
          billingInterval: "annual",
          status: "active",
          currentPeriodEnd: "2027-12-03T00:00:00.000Z",
          cancelAtPeriodEnd: false,
          stripeSubscriptionId: "sub_e2e_sho688",
        },
      ],
    },
  },
})

test.describe("Delete workspace dialog — billing (local mode)", () => {
  test.describe.configure({ mode: "serial" })

  let page: Page
  let teamWorkspace: WorkspaceRow

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000)
    page = await browser.newPage()
    await page.setViewportSize({ width: 1280, height: 800 })
    await goHome(page)
    const workspaces = await listWorkspaces(page)
    const team = workspaces.find((w) => (w.kind ?? "team") === "team")
    expect(team, "the local stack seeds a team workspace").toBeTruthy()
    teamWorkspace = team!
    // Settings only offers the delete section for a deletable workspace (owner,
    // more than one workspace, not the companion space), and a fresh tab opens
    // on the seeded personal one. Land every load on the team workspace first,
    // the way the switcher would.
    await seedActiveWorkspace(page, teamWorkspace.id, "team")
  })

  test.afterAll(async () => {
    await page?.close()
  })

  test("shows the paid plan and reads 'Cancel plan and delete'", async () => {
    await page.route("**/api/workspaces/*/deletion-preview", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(previewBody(teamWorkspace)),
      })
    })

    await openDeleteDialog(page)

    const notice = page.locator('[data-testid="workspace-deletion-billing"]')
    await expect(notice).toBeVisible({ timeout: 10_000 })
    await expect(notice).toContainText("Business plan · annual · 3 seats · renews Dec 3, 2027")
    await expect(notice).toContainText("cancels it now")
    await expect(notice).toContainText("You will not be charged again")
    await expect(notice).toContainText("not refunded automatically")
    await expect(notice).toContainText("support@shogo.ai")
    await expect(page.getByLabel("Confirm delete workspace")).toHaveText("Cancel plan and delete")

    // Closing must delete nothing: the seeded team workspace stays.
    // RN-web renders the dialog buttons as text, not <button>: click the label.
    await page.getByText("Cancel", { exact: true }).last().click()
    await page.unroute("**/api/workspaces/*/deletion-preview")
    const workspaces = await listWorkspaces(page)
    expect(workspaces.some((w) => w.id === teamWorkspace.id)).toBe(true)
  })

  test("says nothing about billing for a free workspace", async () => {
    // The real API answers here: the seeded local database has no subscription row.
    await openDeleteDialog(page)

    await expect(page.locator('[data-testid="workspace-deletion-billing"]')).toHaveCount(0)
    await expect(page.getByLabel("Confirm delete workspace")).toHaveText("Delete workspace")
    // RN-web renders the dialog buttons as text, not <button>: click the label.
    await page.getByText("Cancel", { exact: true }).last().click()
  })
})
