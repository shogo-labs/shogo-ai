// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Forking a chat must show what it is doing and never lose the fork.
 *
 * A fork of a workspace chat used to be missing from the sidebar until a
 * reload. One that took a while showed only a small spinner, was dropped if
 * you had left a workspace chat, and in a project pulled you out of the chat
 * you had moved to. A failed one said nothing.
 *
 * The chats, the fork and the lists are the real local API. Only the runtime
 * is stubbed, and the fork request is held or failed where a case needs it.
 *
 *   E2E_LOCAL_START_STACK=1 npx playwright test --config e2e/local/playwright.config.ts chat-fork-feedback
 */
import { expect, test, type Page } from "@playwright/test"
import { ignoreDevErrorToast, writeActiveWorkspaceSelection } from "./helpers"

const API = process.env.E2E_API_URL || "http://localhost:8002"
const FORK_ROUTE = "**/api/chat-sessions/*/fork"

interface Chat {
  id: string
  name: string
}

async function apiJson(page: Page, method: string, path: string, body?: unknown) {
  const res = await page.request.fetch(`${API}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    data: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => null)
  expect(res.status(), `${method} ${path}: ${JSON.stringify(json)}`).toBeLessThan(300)
  return json
}

/** Two finished turns, so the last reply has a Fork button. */
async function seedMessages(page: Page, chat: Chat) {
  for (let n = 1; n <= 4; n += 1) {
    const at = new Date(Date.now() - (10 - n) * 60_000)
    const role = n % 2 === 1 ? "user" : "assistant"
    const text = `${chat.name} message ${n}`
    const timing = {
      type: "data-turn-timing",
      data: { turnId: `seed-${n}`, startedAt: at.getTime() - 1_000, completedAt: at.getTime() },
    }
    await apiJson(page, "POST", "/api/chat-messages", {
      sessionId: chat.id,
      role,
      content: text,
      agent: "technical",
      parts: JSON.stringify([{ type: "text", text }, ...(role === "assistant" ? [timing] : [])]),
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    })
  }
}

/** Created the way the app creates them: a chat without an owner is not listed. */
async function createChat(page: Page, path: string, name: string): Promise<Chat> {
  const created = await apiJson(page, "POST", path, { name, inferredName: name })
  const chat = { id: (created?.session?.id ?? created?.id) as string, name }
  expect(chat.id).toBeTruthy()
  await seedMessages(page, chat)
  return chat
}

async function stubRuntime(page: Page) {
  await page.route("**/api/projects/*/sandbox/url", (route) =>
    route.fulfill({
      json: {
        ready: true,
        status: "running",
        agentUrl: `${API}/stub-agent`,
        url: `${API}/stub-preview`,
        canvasBaseUrl: `${API}/stub-preview`,
      },
    }),
  )
  await page.route("**/api/{projects,workspaces}/*/agent-proxy/**", (route) => route.fulfill({ json: {} }))
  await page.route("**/api/{projects,workspaces}/*/chat/*/turn", (route) =>
    route.fulfill({ json: { status: "completed" } }),
  )
  await page.route("**/api/{projects,workspaces}/*/chat/*/stream*", (route) =>
    route.fulfill({ status: 204, body: "" }),
  )
  await page.route("**/api/{projects,workspaces}/*/chat/*/tasks*", (route) =>
    route.fulfill({ json: { tasks: [] } }),
  )
}

async function boot(page: Page, workspaceId: string, kind: "team" | "personal") {
  await ignoreDevErrorToast(page)
  await stubRuntime(page)
  await page.goto("/")
  await page.getByRole("navigation", { name: "App sidebar" }).first().waitFor({ timeout: 120_000 })
  await page.evaluate(writeActiveWorkspaceSelection, [workspaceId, kind] as const)
}

const row = (page: Page, name: string) => page.getByLabel(`Chat: ${name}`, { exact: true }).first()
const notice = (page: Page, status: string) => page.getByTestId(`chat-fork-notice-${status}`)
const openChatId = (page: Page) => new URL(page.url()).searchParams.get("chatSessionId")
const lastMessage = (page: Page, chat: Chat) =>
  page.getByText(`${chat.name} message 4`, { exact: true }).filter({ visible: true }).first()

async function clickFork(page: Page) {
  await page.getByTestId("turn-footer-fork").filter({ visible: true }).last().click()
}

/** Hold the next fork request at the door until `release` is called. */
async function holdFork(page: Page): Promise<() => void> {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(FORK_ROUTE, async (route) => {
    await gate
    await route.continue()
  })
  return release
}

test.describe("forking a chat", () => {
  test.setTimeout(240_000)
  test.use({ viewport: { width: 1440, height: 900 } })

  let personalId = ""
  let teamId = ""
  let projectId = ""
  const created: string[] = []
  const run = Date.now().toString(36)

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage()
    await page.goto("/")
    await page.getByRole("navigation", { name: "App sidebar" }).first().waitFor({ timeout: 120_000 })
    const list = await apiJson(page, "GET", "/api/workspaces")
    const workspaces = (list?.items ?? list?.data?.items) as Array<{ id: string; kind?: string }>
    personalId = workspaces.find((w) => w.kind === "personal")!.id
    const team = await apiJson(page, "POST", "/api/workspaces", { name: `QA fork ${run}`, kind: "team" })
    teamId = team?.data?.id ?? team?.id
    const project = await apiJson(page, "POST", "/api/projects", {
      name: `QA fork ${run}`,
      workspaceId: teamId,
      tier: "starter",
      status: "draft",
      accessLevel: "anyone",
      schemas: [],
      settings: JSON.stringify({ activeMode: "canvas", techStackId: "react-app" }),
    })
    projectId = project?.data?.id ?? project?.id
    await page.close()
  })

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage()
    await page.goto("/")
    await page.getByRole("navigation", { name: "App sidebar" }).first().waitFor({ timeout: 120_000 })
    for (const id of created) await page.request.delete(`${API}/api/chat-sessions/${id}`)
    if (projectId) await page.request.delete(`${API}/api/projects/${projectId}`)
    if (teamId) await page.request.delete(`${API}/api/workspaces/${teamId}`)
    await page.close()
  })

  async function workspaceChat(page: Page, name: string) {
    const chat = await createChat(page, `/api/workspaces/${personalId}/sessions`, name)
    created.push(chat.id)
    return chat
  }

  test("a workspace chat's fork opens, is listed at once, and the original is one click away", async ({ page }) => {
    await boot(page, personalId, "personal")
    const source = await workspaceChat(page, `Workspace source ${run}`)
    await page.goto(`/agent?chatSessionId=${source.id}`)
    await expect(lastMessage(page, source)).toBeVisible({ timeout: 60_000 })
    await expect(row(page, source.name)).toBeVisible()

    const answered = page.waitForResponse((r) => r.url().endsWith("/fork"))
    await clickFork(page)
    const { sessionId: forkId } = await (await answered).json()
    created.push(forkId)

    await expect(notice(page, "opened")).toBeVisible()
    await expect(row(page, `${source.name} (fork)`)).toBeVisible({ timeout: 5_000 })
    await expect.poll(() => openChatId(page)).toBe(forkId)

    // The row that is highlighted is the one on screen, so the source's row
    // still leads back to the source.
    await row(page, source.name).click()
    await expect.poll(() => openChatId(page)).toBe(source.id)
    await expect(lastMessage(page, source)).toBeVisible()
  })

  test("leaving a workspace chat while its fork is made: told when it is ready, and it can be opened", async ({ page }) => {
    await boot(page, personalId, "personal")
    const source = await workspaceChat(page, `Slow source ${run}`)
    const other = await workspaceChat(page, `Slow other ${run}`)
    await page.goto(`/agent?chatSessionId=${source.id}`)
    await expect(lastMessage(page, source)).toBeVisible({ timeout: 60_000 })

    const release = await holdFork(page)
    await clickFork(page)
    await expect(notice(page, "preparing")).toBeVisible()

    await row(page, other.name).click()
    await expect(lastMessage(page, other)).toBeVisible()
    await expect(notice(page, "preparing")).toBeVisible()

    const answered = page.waitForResponse((r) => r.url().endsWith("/fork"))
    release()
    const { sessionId: forkId } = await (await answered).json()
    created.push(forkId)
    await expect(notice(page, "ready")).toBeVisible()
    await expect(notice(page, "preparing")).toHaveCount(0)
    await expect(row(page, `${source.name} (fork)`)).toBeVisible()
    expect(openChatId(page)).toBe(other.id)

    await page.getByRole("button", { name: "Open fork" }).click()
    await expect.poll(() => openChatId(page)).toBe(forkId)
    await expect(lastMessage(page, source)).toBeVisible()
  })

  test("on a phone, a late fork does not cover the chat you moved to", async ({ page }) => {
    // Here the forked chat stays mounted under the next one, at the same path.
    await page.setViewportSize({ width: 390, height: 844 })
    await ignoreDevErrorToast(page)
    await stubRuntime(page)
    await page.goto("/")
    const openChats = page.getByRole("button", { name: /^(Open chat sessions|Chats)$/ }).filter({ visible: true })
    await openChats.first().waitFor({ timeout: 120_000 })
    await page.evaluate(writeActiveWorkspaceSelection, [personalId, "personal"] as const)
    const source = await workspaceChat(page, `Phone source ${run}`)
    const other = await workspaceChat(page, `Phone other ${run}`)
    await page.goto(`/agent?chatSessionId=${source.id}`)
    await expect(lastMessage(page, source)).toBeVisible({ timeout: 60_000 })

    const release = await holdFork(page)
    await clickFork(page)
    await expect(notice(page, "preparing")).toBeVisible()
    // It sits over the header, so a long wait must not keep it there.
    await page.getByRole("button", { name: "Hide", exact: true }).click()
    await expect(notice(page, "preparing")).toHaveCount(0)

    await openChats.first().click()
    await row(page, other.name).click()
    await expect(lastMessage(page, other)).toBeVisible()

    const answered = page.waitForResponse((r) => r.url().endsWith("/fork"))
    release()
    const { sessionId: forkId } = await (await answered).json()
    created.push(forkId)
    await expect(notice(page, "ready")).toBeVisible()
    await expect(lastMessage(page, other)).toBeVisible()
    expect(openChatId(page)).toBe(other.id)
  })

  test("in a project, a late fork does not pull you out of the chat you moved to", async ({ page }) => {
    await boot(page, teamId, "team")
    const path = `/api/local/projects/${projectId}/workspace-sessions`
    const source = await createChat(page, path, `Project source ${run}`)
    const other = await createChat(page, path, `Project other ${run}`)
    await page.goto(`/projects/${projectId}?chatSessionId=${source.id}`)
    await expect(lastMessage(page, source)).toBeVisible({ timeout: 60_000 })

    const release = await holdFork(page)
    await clickFork(page)
    await expect(notice(page, "preparing")).toBeVisible()
    await row(page, other.name).click()
    await expect(lastMessage(page, other)).toBeVisible()

    const answered = page.waitForResponse((r) => r.url().endsWith("/fork"))
    release()
    const { sessionId: forkId } = await (await answered).json()
    await expect(notice(page, "ready")).toBeVisible()
    await expect(row(page, `${source.name} (fork)`)).toBeVisible()
    await expect(lastMessage(page, other)).toBeVisible()
    expect(openChatId(page)).toBe(other.id)

    // Opening it brings the chat column back when it is collapsed.
    await page.getByLabel("Collapse chat", { exact: true }).click()
    await expect(page.getByLabel("Expand chat", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Open fork" }).click()
    await expect(page.getByLabel("Collapse chat", { exact: true })).toBeVisible()
    await expect.poll(() => openChatId(page)).toBe(forkId)
    await expect(lastMessage(page, source)).toBeVisible()
  })

  test("in a project, a fork of a chat collapsed meanwhile waits to be opened", async ({ page }) => {
    await boot(page, teamId, "team")
    const source = await createChat(
      page,
      `/api/local/projects/${projectId}/workspace-sessions`,
      `Collapsed source ${run}`,
    )
    await page.goto(`/projects/${projectId}?chatSessionId=${source.id}`)
    await expect(lastMessage(page, source)).toBeVisible({ timeout: 60_000 })

    const release = await holdFork(page)
    await clickFork(page)
    await expect(notice(page, "preparing")).toBeVisible()
    await page.getByLabel("Collapse chat", { exact: true }).click()
    await expect(page.getByLabel("Expand chat", { exact: true })).toBeVisible()
    release()
    await expect(notice(page, "ready")).toBeVisible()
    expect(openChatId(page)).toBe(source.id)
  })

  test("a fork that fails says so, and Try again makes it", async ({ page }) => {
    await boot(page, personalId, "personal")
    const source = await workspaceChat(page, `Failing source ${run}`)
    await page.goto(`/agent?chatSessionId=${source.id}`)
    await expect(lastMessage(page, source)).toBeVisible({ timeout: 60_000 })

    await page.route(FORK_ROUTE, (route) =>
      route.fulfill({
        status: 502,
        json: { error: { code: "attachment_copy_failed", message: "Could not copy chat attachments" } },
      }),
    )
    await clickFork(page)
    await expect(notice(page, "failed")).toContainText("files couldn't be copied")
    expect(openChatId(page)).toBe(source.id)

    await page.unroute(FORK_ROUTE)
    const answered = page.waitForResponse((r) => r.url().endsWith("/fork") && r.status() === 201)
    await page.getByRole("button", { name: "Try again" }).click()
    const { sessionId: forkId } = await (await answered).json()
    created.push(forkId)
    await expect(notice(page, "opened")).toBeVisible()
    await expect(notice(page, "failed")).toHaveCount(0)
    await expect.poll(() => openChatId(page)).toBe(forkId)
  })
})
