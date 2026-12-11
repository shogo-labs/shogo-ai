// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Settings → Backup & export, on the path a person actually takes (SHO-682).
 *
 * SHO-678 made the tab reachable and SHO-682 was filed on what happened next:
 * four "Backup & export" titles stacked down the page, and a Move picker that
 * told a cloud owner they owned no cloud workspace. Every earlier test either
 * mocked `/api/local/cloud-workspaces` (so the picker was never asked) or
 * stubbed the API entirely (so the page never met a real refusal).
 *
 * This spec stubs **nothing**: no `page.route` for `/api/local/cloud-workspaces`,
 * the `/api/workspace-moves` routes, the workspace export routes, or auth. It
 * opens the real Settings page against the real local API and checks the page
 * itself:
 *
 *   - the session survives the page (still there after load and after 10s);
 *   - one title, and the three cards the page is made of;
 *   - the estimate loads, Export really downloads an archive;
 *   - Import opens the file picker;
 *   - Move → Review what will move returns a plan for a selected project;
 *   - a desktop with no cloud sign-in is told to connect, not told it owns
 *     nothing.
 *
 * The cloud side of the destination list (a cloud owner sees their own
 * workspaces instead of `[]`) needs a cloud API — Postgres and Redis — so it is
 * pinned by `apps/api/src/__tests__/sho682-move-targets.test.ts` against the
 * real route, and by the desktop case here.
 *
 * Needs the local stack:
 *   E2E_LOCAL_START_STACK=1 npx playwright test --config e2e/local/playwright.config.ts backup-export-real-path
 */
import { expect, test, type Page } from "@playwright/test"
import { LOCAL_API_BASE, ignoreDevErrorToast } from "./helpers"
import { activateTeamWorkspace, api, signIn } from "./team-nav-seed"

const WIDE = { width: 1440, height: 900 }

/** One heading (the Settings header), one row in the sidebar nav. Nothing else. */
const TITLE_COPIES = 2
const TRUTHFUL_EMPTY = /No cloud workspace you own or administer was found/
const CONNECT = "Connect to Shogo Cloud"

let workspaceId = ""
let projectName = ""
let projectId = ""

async function sessionUser(page: Page): Promise<string | null> {
  const res = await page.request.get(`${LOCAL_API_BASE}/api/auth/get-session`)
  const body = (await res.json().catch(() => null)) as any
  return body?.user?.id ?? null
}

test.describe("Settings → Backup & export on the real path", () => {
  test.describe.configure({ mode: "serial" })
  test.use({ viewport: WIDE })

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000)
    const page = await browser.newPage({ viewport: WIDE })
    await ignoreDevErrorToast(page)
    await signIn(page)
    const suffix = Date.now().toString(36)
    const workspace = await api(page, "POST", "/api/workspaces", { name: `QA export ${suffix}`, kind: "team" })
    workspaceId = workspace.json?.data?.id ?? workspace.json?.id
    expect(workspaceId, JSON.stringify(workspace.json)).toBeTruthy()

    projectName = `QA export ${suffix} project`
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
    await page.close()
  })

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage()
    if (projectId) await page.request.delete(`${LOCAL_API_BASE}/api/projects/${projectId}`).catch(() => {})
    if (workspaceId) await page.request.delete(`${LOCAL_API_BASE}/api/workspaces/${workspaceId}`).catch(() => {})
    await page.close()
  })

  test("opening it never signs the user out, and the page has one title", async ({ page }) => {
    test.setTimeout(240_000)
    await ignoreDevErrorToast(page)
    await signIn(page)
    await activateTeamWorkspace(page, workspaceId)
    const before = await sessionUser(page)
    expect(before).toBeTruthy()

    await page.goto("/settings?tab=data")
    await expect(page.getByText("Import a workspace", { exact: true })).toBeVisible({ timeout: 120_000 })

    // Ten seconds is long enough for a late 401 to have reached the auth layer
    // and bounced the shell to /sign-in — which is what the card reported.
    await page.waitForTimeout(10_000)
    expect(await sessionUser(page)).toBe(before)
    expect(new URL(page.url()).pathname).not.toContain("sign-in")
    await expect(page.getByText("Import a workspace", { exact: true })).toBeVisible()

    // Titles: the Settings header and the sidebar row that opens it. The old
    // page drew its own h1 and a third one on the export card (SHO-682).
    await expect(page.getByText("Backup & export", { exact: true })).toHaveCount(TITLE_COPIES)
    await expect(page.getByText("Export workspace", { exact: true })).toHaveCount(1)
    await expect(page.getByText("Import a workspace", { exact: true })).toHaveCount(1)
    await expect(page.getByText("Move workspace", { exact: true })).toHaveCount(1)

    // The estimate really ran: projects · files · size · rows.
    await expect(page.getByText(/projects? · [\d,]+ files · /)).toBeVisible({ timeout: 60_000 })
  })

  test("Export downloads an archive, and Import opens the file picker", async ({ page }) => {
    test.setTimeout(240_000)
    await ignoreDevErrorToast(page)
    await signIn(page)
    await activateTeamWorkspace(page, workspaceId)
    await page.goto("/settings?tab=data")
    await expect(page.getByText("Import a workspace", { exact: true })).toBeVisible({ timeout: 120_000 })

    const download = page.waitForEvent("download", { timeout: 120_000 })
    await page.getByText("Download archive", { exact: true }).click()
    const file = await download
    expect(file.suggestedFilename()).toMatch(/\.shogo-workspace\.zip$/)

    const chooser = page.waitForEvent("filechooser", { timeout: 60_000 })
    await page.getByText("Choose archive…", { exact: true }).click()
    const picker = await chooser
    expect(picker.isMultiple()).toBe(false)
    // Dismiss it: importing an archive creates a workspace, which this spec has
    // no fixture for and no business doing.
    await picker.setFiles([])
    // The page is still alive and signed in after both actions.
    expect(await sessionUser(page)).toBeTruthy()
  })

  test("Move is honest about a desktop with no cloud sign-in, and Review still plans a move", async ({ page }) => {
    test.setTimeout(240_000)
    await ignoreDevErrorToast(page)
    await signIn(page)
    await activateTeamWorkspace(page, workspaceId)
    await page.goto("/settings?tab=data")
    await expect(page.getByText("Move workspace", { exact: true })).toBeVisible({ timeout: 120_000 })

    // An existing cloud destination cannot be offered without a cloud sign-in,
    // and the page says exactly that instead of "you own none" (SHO-682).
    await page.getByText("An existing workspace", { exact: true }).click()
    await expect(page.getByText(CONNECT, { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText(TRUTHFUL_EMPTY)).toHaveCount(0)
    await expect(page.getByText("Sign in to Shogo Cloud", { exact: true })).toBeVisible()

    // A move that lands on *this* machine needs no cloud credential, so Review
    // must return a real plan for the project selected here.
    await page.getByText("Cloud → Desktop", { exact: true }).click()
    await page.getByText("New workspace", { exact: true }).click()
    await page.getByText("Channels & agents", { exact: true }).click()
    await page.getByText(projectName, { exact: true }).first().click()

    await page.getByText("Review what will move", { exact: true }).click()
    // The plan summary: "N rows · M files · size", and the target it will create.
    await expect(page.getByText(/\d+ rows · \d+ files · /)).toBeVisible({ timeout: 120_000 })
    await expect(page.getByText("Start move", { exact: true })).toBeEnabled()

    expect(await sessionUser(page)).toBeTruthy()
  })
})
