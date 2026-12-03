// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Backup & export is reachable by clicking, and a project can send itself there
 * (SHO-678).
 *
 * SHO-631 built Settings → Backup & export → **Move workspace** — the desktop →
 * cloud move Russell needs for his projects — and shipped it in v2.7.0. Nobody
 * could open it on desktop: `settings.tsx` rendered `activeTab === "data"`, but
 * `"data"` was in none of the three nav lists, so the only way in was
 * `/settings?tab=data`, a URL an Electron window has no bar for. SHO-631's QA
 * exercised the API and the component, never the path a person clicks.
 *
 * The first test is that path: wide Settings → the sidebar row labeled
 * **Backup & export** → the export/import cards **and** the Move workspace card.
 * On `main` the row does not exist, so the click times out.
 *
 * The second test is the entry point the card adds for a single project: the
 * project menu → **Move to a cloud workspace…** → Backup & export opens with
 * *Desktop → Cloud*, *An existing workspace* and that project already included.
 * The desktop shell (`window.shogoDesktop.isDesktop`) and the cloud sign-in are
 * the two preconditions the item is gated on, so both are stubbed here — the
 * bridge is an Electron preload a browser does not have, and the cloud list is
 * the local API's `/api/local/cloud-workspaces` read of a cloud account this
 * stack has no session for. Everything below them (the menu, the route, the
 * params, the section's state) is the real app against the real local API — and
 * nothing is planned or moved: the plan is only requested when Review is
 * clicked.
 *
 * Needs the local stack:
 *   E2E_LOCAL_START_STACK=1 npx playwright test --config e2e/local/playwright.config.ts workspace-move-entry
 */
import { expect, test, type Page } from "@playwright/test"
import { LOCAL_API_BASE, ignoreDevErrorToast } from "./helpers"
import { activateTeamWorkspace, api, signIn } from "./team-nav-seed"

const WIDE = { width: 1440, height: 900 }

const MOVE_MENU_ITEM = "Move to a cloud workspace…"
const MOVE_CARD_TITLE = "Move workspace"
const PROJECTS_ONLY_COPY =
  "Projects only: the destination keeps its own channels, boards, members and agent profile."

let workspaceId = ""
let projectId = ""
let projectName = ""

/** The one project-cut that a move into an existing workspace is: projects only. */
async function createWorkspaceAndProject(page: Page): Promise<void> {
  const suffix = Date.now().toString(36)
  const workspace = await api(page, "POST", "/api/workspaces", {
    name: `QA move entry ${suffix}`,
    kind: "team",
  })
  workspaceId = workspace.json?.data?.id ?? workspace.json?.id
  expect(workspaceId, JSON.stringify(workspace.json)).toBeTruthy()

  projectName = `QA move entry ${suffix} project`
  const project = await api(page, "POST", "/api/projects", {
    name: projectName,
    workspaceId,
    tier: "starter",
    status: "draft",
    accessLevel: "anyone",
    schemas: [],
    settings: JSON.stringify({ activeMode: "canvas", techStackId: "react-app" }),
  })
  projectId = project.json?.data?.id ?? project.json?.id
  expect(projectId, JSON.stringify(project.json)).toBeTruthy()
}

/** The Electron shell a browser does not have, and a signed-in cloud account. */
async function stubDesktopAndCloud(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { shogoDesktop?: Record<string, unknown> }
    // `isDesktop` is what the project menu's gate reads; the recording calls are
    // the bridge the chat composer makes on mount once the page believes it is
    // the desktop (use-recording), so they exist here as no-ops.
    w.shogoDesktop = {
      ...(w.shogoDesktop ?? {}),
      isDesktop: true,
      getRecordingStatus: async () => ({ isRecording: false, duration: 0, id: null }),
      onRecordingStarted: () => {},
      onRecordingDuration: () => {},
      onRecordingStopped: () => {},
      removeRecordingListeners: () => {},
      setMeetingsWorkspace: () => {},
    }
  })
  await page.route("**/api/local/cloud-workspaces", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        signedIn: true,
        cloudUrl: "https://cloud.e2e.test",
        reachable: true,
        user: { id: "e2e-cloud-user", name: "E2E", email: "e2e@shogo.test" },
        workspaces: [
          { id: "e2e-cloud-workspace", name: "Shogo AI", slug: "shogo-ai", kind: "team" },
        ],
      }),
    }),
  )
}

/** A project runtime needs the built runtime template, which this stack lacks. */
async function stubProjectRuntime(page: Page): Promise<void> {
  await page.route("**/api/projects/*/sandbox/url", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ready: true,
        status: "running",
        agentUrl: `${LOCAL_API_BASE}/stub-agent`,
        url: `${LOCAL_API_BASE}/stub-preview`,
        canvasBaseUrl: `${LOCAL_API_BASE}/stub-preview`,
      }),
    }),
  )
  await page.route("**/api/projects/*/agent-proxy/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
  )
}

test.describe("Backup & export is reachable, and a project can move itself", () => {
  test.describe.configure({ mode: "serial" })
  test.use({ viewport: WIDE })

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000)
    const page = await browser.newPage({ viewport: WIDE })
    await ignoreDevErrorToast(page)
    await signIn(page)
    await createWorkspaceAndProject(page)
    await page.close()
  })

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage()
    if (projectId) await page.request.delete(`${LOCAL_API_BASE}/api/projects/${projectId}`).catch(() => {})
    if (workspaceId) await page.request.delete(`${LOCAL_API_BASE}/api/workspaces/${workspaceId}`).catch(() => {})
    await page.close()
  })

  test("the desktop Settings sidebar offers Backup & export, and it opens Move workspace", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    await ignoreDevErrorToast(page)
    await signIn(page)
    await activateTeamWorkspace(page, workspaceId)

    await page.goto("/settings")
    // The wide Settings sidebar — the nav a desktop window actually has.
    const entry = page.getByText("Backup & export", { exact: true })
    await expect(entry.first()).toBeVisible({ timeout: 120_000 })
    await entry.first().click()

    // The tab switch is client state here, so the proof is the card the tab
    // renders: the export/import cards, and the Move workspace card SHO-631
    // built and nobody could reach.
    await expect(page.getByText(MOVE_CARD_TITLE, { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText("Import a workspace", { exact: true })).toBeVisible()
  })

  test("the project menu opens Backup & export with this project preselected", async ({ page }) => {
    test.setTimeout(240_000)
    await ignoreDevErrorToast(page)
    await stubDesktopAndCloud(page)
    await stubProjectRuntime(page)
    await signIn(page)
    await activateTeamWorkspace(page, workspaceId)

    await page.goto(`/projects/${projectId}`)
    await page.getByTestId("project-switcher-trigger").first().click({ timeout: 120_000 })

    // The item only exists where the move can run: the desktop shell, signed in
    // to cloud, on a workspace that lives on this machine.
    const item = page.getByText(MOVE_MENU_ITEM, { exact: true })
    await expect(item).toBeVisible({ timeout: 60_000 })
    await item.click()

    await expect(page).toHaveURL(/\/settings\?.*tab=data/)
    await expect(page).toHaveURL(/move=desktop_to_cloud/)
    await expect(page.getByText(MOVE_CARD_TITLE, { exact: true })).toBeVisible({ timeout: 60_000 })

    // *An existing workspace* + projects only, from the link — not the defaults.
    await expect(page.getByText(PROJECTS_ONLY_COPY, { exact: true })).toBeVisible()
    await expect(
      page.getByText("An existing workspace", { exact: true }).locator("xpath=.."),
    ).toHaveClass(/border-primary/)
    await expect(page.getByText("Desktop → Cloud", { exact: true }).locator("xpath=..")).toHaveClass(
      /border-primary/,
    )

    // The project the menu was opened on is the one included.
    await expect(page.getByText(projectName, { exact: true }).first()).toBeVisible({
      timeout: 60_000,
    })
    const included = page.getByText("included", { exact: true })
    await expect(included).toHaveCount(1)
    await expect(included.first().locator("xpath=..")).toContainText(projectName)

    // Nothing was planned or started: no plan summary, and no error either.
    await expect(page.getByText("Review what will move", { exact: true })).toBeVisible()
    await expect(page.getByText(/rows · .* files/)).toHaveCount(0)
  })
})
