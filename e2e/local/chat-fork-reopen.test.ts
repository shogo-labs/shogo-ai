// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Reopening a long forked chat must not download it again, and a long chat
 * reopened from the device must still be able to load its older messages.
 *
 * The app keeps a chat on the device and asks `/changes` for what moved since
 * (SHO-260). Unlike `chat-history-cache.test.ts`, which answers the message
 * routes itself, everything here goes to the real local API: the fork, the
 * first page, the delta and the older pages. Only the project runtime is
 * stubbed.
 *
 *   E2E_LOCAL_START_STACK=1 npx playwright test --config e2e/local/playwright.config.ts chat-fork-reopen
 */
import { expect, test, type Page, type Response } from "@playwright/test"
import { ignoreDevErrorToast, writeActiveWorkspaceSelection } from "./helpers"

const API = process.env.E2E_API_URL || "http://localhost:8002"
/** Over the delta's 200-row cap, like a real long chat. */
const MESSAGE_COUNT = 260
const PAGE_SIZE = 50

let workspaceId = ""
let projectId = ""
let sourceId = ""
let lastPromptId = ""
const sourceName = `Long transcript ${Date.now().toString(36)}`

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

const marker = (n: number) => `[#${String(n).padStart(3, "0")}]`

/** One finished message. Without `completedAt` a reply reads as still running. */
async function postMessage(page: Page, sessionId: string, n: number, at: Date) {
  const role = n % 2 === 1 ? "user" : "assistant"
  const text = `seeded ${marker(n)}`
  const parts: unknown[] = [{ type: "text", text }]
  if (role === "assistant") {
    parts.push({
      type: "data-turn-timing",
      data: { turnId: `seed-${n}`, startedAt: at.getTime() - 1_000, completedAt: at.getTime() },
    })
  }
  const created = await apiJson(page, "POST", "/api/chat-messages", {
    sessionId,
    role,
    content: text,
    agent: "technical",
    parts: JSON.stringify(parts),
    createdAt: at.toISOString(),
    updatedAt: at.toISOString(),
  })
  return (created?.data?.id ?? created?.id) as string
}

/**
 * The runtime needs the built runtime template, which the local stack does not
 * have. The turn and stream routes answer "nothing is running".
 */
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
  await page.route("**/api/projects/*/agent-proxy/**", (route) => route.fulfill({ json: {} }))
  await page.route("**/api/{projects,workspaces}/*/chat/*/turn", (route) =>
    route.fulfill({ json: { status: "completed" } }),
  )
  await page.route("**/api/{projects,workspaces}/*/chat/*/stream*", (route) =>
    route.fulfill({ status: 204, body: "" }),
  )
}

async function openChat(page: Page, sessionId: string) {
  await ignoreDevErrorToast(page)
  await stubRuntime(page)
  await page.goto("/")
  await page.getByRole("navigation", { name: "App sidebar" }).first().waitFor({ timeout: 120_000 })
  await page.evaluate(writeActiveWorkspaceSelection, [workspaceId, "team"] as const)
  await page.goto(`/projects/${projectId}?chatSessionId=${sessionId}`)
  await expect(visibleText(page, marker(MESSAGE_COUNT))).toBeVisible({ timeout: 120_000 })
}

/** Other chat tabs stay mounted but hidden, and hold the same seeded text. */
function visibleText(page: Page, text: string) {
  return page.getByText(text).filter({ visible: true }).first()
}

function chatParam(page: Page): string | null {
  return new URL(page.url()).searchParams.get("chatSessionId")
}

/** What the device holds for a chat: its delta cursor and row total. */
async function deviceHistory(page: Page, sessionId: string) {
  return page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      const open = indexedDB.open("shogo-chat-history")
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => resolve(null)
    })
    if (!db) return null
    try {
      if (!db.objectStoreNames.contains("project")) return null
      const rows = await new Promise<any[]>((resolve) => {
        const request = db.transaction("project", "readonly").objectStore("project").getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => resolve([])
      })
      const entry = rows.find((row) => String(row.key).endsWith(`:${id}`))?.entry
      if (!entry) return null
      return { cursor: entry.cursor as string | null, total: entry.total as number | null }
    } finally {
      db.close()
    }
  }, sessionId)
}

/** Reloading before the device has its cursor and total would download the page again. */
async function waitForDeviceHistory(page: Page, sessionId: string) {
  await expect
    .poll(
      async () => {
        const saved = await deviceHistory(page, sessionId)
        return !!saved?.cursor && saved.total === MESSAGE_COUNT
      },
      { timeout: 30_000, message: "the device saved the chat with its cursor and total" },
    )
    .toBe(true)
}

/** The history requests the app makes for one chat from here on. */
function watchHistory(page: Page, sessionId: string) {
  const pageReads: string[] = []
  const deltas: Array<Promise<{ bytes: number; body: any }>> = []
  const onResponse = (response: Response) => {
    if (response.request().method() !== "GET") return
    const url = new URL(response.url())
    if (url.pathname === `/api/chat-messages/session/${sessionId}/changes`) {
      deltas.push(response.text().then((text) => ({ bytes: text.length, body: JSON.parse(text) })))
      return
    }
    // A refocus probes the newest row on the same path; that one is harmless.
    // Anything longer is transcript being downloaded again.
    if (
      url.pathname === "/api/chat-messages" &&
      url.searchParams.get("sessionId") === sessionId &&
      url.searchParams.get("limit") !== "1"
    ) {
      pageReads.push(url.search)
    }
  }
  page.on("response", onResponse)
  return { pageReads, deltas, stop: () => page.off("response", onResponse) }
}

/** Reload, and require that the chat came from the device plus a small delta. */
async function reloadFromDevice(page: Page, sessionId: string, total: number) {
  const seen = watchHistory(page, sessionId)
  await page.reload()
  await expect(visibleText(page, marker(total))).toBeVisible({ timeout: 120_000 })
  await expect.poll(() => seen.deltas.length, { timeout: 30_000 }).toBeGreaterThan(0)
  // A rejected delta is followed by the first page; give that time to happen.
  await page.waitForTimeout(3_000)
  seen.stop()

  expect(chatParam(page)).toBe(sessionId)
  for (const { bytes, body } of await Promise.all(seen.deltas)) {
    expect(body.reset).toBe(false)
    expect(body.total).toBe(total)
    expect(body.items.length).toBeLessThanOrEqual(5)
    expect(bytes).toBeLessThan(15_000)
  }
  expect(seen.pageReads).toEqual([])
}

/** After a reload the panel holds one saved page; the rest has to stay reachable. */
async function loadEarlier(page: Page) {
  const transcript = page.getByTestId("turn-list").filter({ visible: true })
  const onScreen = async () =>
    [...(await transcript.innerText()).matchAll(/\[#(\d+)\]/g)].map((match) => Number(match[1]))

  const button = page.getByText("Load earlier messages").filter({ visible: true }).first()
  await expect(button).toBeAttached({ timeout: 20_000 })
  await button.click()
  await expect
    .poll(async () => Math.min(...(await onScreen())), { timeout: 30_000 })
    .toBeLessThanOrEqual(MESSAGE_COUNT - PAGE_SIZE)

  // Walk down to the newest message. Off-screen turns are not mounted, so
  // collect what each step shows.
  const oldest = Math.min(...(await onScreen()))
  const seen = new Set<number>()
  const missing = () =>
    Array.from({ length: MESSAGE_COUNT - oldest + 1 }, (_, i) => oldest + i).filter((n) => !seen.has(n))
  await transcript.hover({ position: { x: 100, y: 100 }, force: true })
  for (let step = 0; step < 200 && missing().length > 0; step += 1) {
    const numbers = await onScreen()
    expect(new Set(numbers).size, "a message is on screen twice").toBe(numbers.length)
    for (const n of numbers) seen.add(n)
    await page.mouse.wheel(0, 400)
    await page.waitForTimeout(100)
  }
  expect(missing()).toEqual([])
}

test.describe("Reopening a long chat (local)", () => {
  test.describe.configure({ mode: "serial", timeout: 240_000 })
  test.use({ viewport: { width: 1440, height: 900 } })

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage()
    await page.goto("/")
    await page.getByRole("navigation", { name: "App sidebar" }).first().waitFor({ timeout: 120_000 })

    const workspace = await apiJson(page, "POST", "/api/workspaces", { name: `QA ${sourceName}`, kind: "team" })
    workspaceId = workspace?.data?.id ?? workspace?.id
    const project = await apiJson(page, "POST", "/api/projects", {
      name: `QA ${sourceName}`,
      workspaceId,
      tier: "starter",
      status: "draft",
      accessLevel: "anyone",
      schemas: [],
      settings: JSON.stringify({ activeMode: "canvas", techStackId: "react-app" }),
    })
    projectId = project?.data?.id ?? project?.id
    const session = await apiJson(page, "POST", "/api/chat-sessions", {
      contextId: projectId,
      contextType: "project",
      inferredName: sourceName,
      name: sourceName,
    })
    sourceId = session?.data?.id ?? session?.id
    expect(sourceId).toBeTruthy()

    // Far enough apart that only the newest row sits in the delta's 5 s window,
    // and recent enough to be inside its 30-day limit.
    const base = Date.now() - (MESSAGE_COUNT + 5) * 60_000
    for (let n = 1; n <= MESSAGE_COUNT; n += 1) {
      const id = await postMessage(page, sourceId, n, new Date(base + n * 60_000))
      if (n === MESSAGE_COUNT - 1) lastPromptId = id
    }
    await page.close()
  })

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage()
    // A new context has no session, and the deletes need one.
    await page.request.post(`${API}/api/local/auto-sign-in`)
    if (projectId) await apiJson(page, "DELETE", `/api/projects/${projectId}`)
    if (workspaceId) await apiJson(page, "DELETE", `/api/workspaces/${workspaceId}`)
    await page.close()
  })

  test("a long chat opened from the device can still load earlier messages", async ({ page }) => {
    await openChat(page, sourceId)
    await waitForDeviceHistory(page, sourceId)
    await reloadFromDevice(page, sourceId, MESSAGE_COUNT)
    await loadEarlier(page)
  })

  test("a fork reopens without downloading the chat again", async ({ page }) => {
    await openChat(page, sourceId)

    const forked = page.waitForResponse(
      (r) => r.url().endsWith(`/api/chat-sessions/${sourceId}/fork`) && r.request().method() === "POST",
    )
    await page
      .getByTestId(`turn-row-turn-${lastPromptId}`)
      .filter({ visible: true })
      .getByTestId("turn-footer-fork")
      .click()
    const response = await forked
    expect(response.status()).toBe(201)
    const { sessionId: forkId, messageCount } = await response.json()
    expect(messageCount).toBe(MESSAGE_COUNT)

    await expect.poll(() => chatParam(page), { timeout: 30_000 }).toBe(forkId)
    await waitForDeviceHistory(page, forkId)

    // Away and back inside the app. Wait out the 5 s during which the panel
    // makes no request at all, or this would prove nothing.
    const switching = watchHistory(page, forkId)
    await page.getByLabel(`Chat: ${sourceName}`, { exact: true }).click()
    await expect.poll(() => chatParam(page)).toBe(sourceId)
    await page.waitForTimeout(6_000)
    await page.getByLabel(`Chat: ${sourceName} (fork)`, { exact: true }).click()
    await expect.poll(() => chatParam(page)).toBe(forkId)
    await expect(visibleText(page, marker(MESSAGE_COUNT))).toBeVisible()
    await page.waitForTimeout(3_000)
    switching.stop()
    // It did ask the server, and only for what changed.
    expect(switching.deltas.length).toBeGreaterThan(0)
    for (const { body } of await Promise.all(switching.deltas)) expect(body.reset).toBe(false)
    expect(switching.pageReads).toEqual([])

    await reloadFromDevice(page, forkId, MESSAGE_COUNT)
    await loadEarlier(page)

    await postMessage(page, forkId, MESSAGE_COUNT + 1, new Date())
    await reloadFromDevice(page, forkId, MESSAGE_COUNT + 1)
  })
})
