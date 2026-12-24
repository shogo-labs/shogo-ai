// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { expect, test, type Page } from "@playwright/test"
import { snapshotReplay } from "../shared/live-turn-replay"
import { waitForProjectRuntimeReady } from "./helpers"

/**
 * Leave the app mid-stream and come back (SHO-674, AC1).
 *
 * When a phone is backgrounded mid-turn the socket goes half-open: the POST's
 * body stays open, no bytes arrive and no error is raised, so `useChat` still
 * reports `streaming` and the panel keeps the partial reply it had when the
 * person left. Returning to the foreground used to do nothing about that —
 * `attachToLiveTurnIfAny` and `repaintIfBehindPersistedTail` both return early
 * while `isStreaming` — so the rest of the reply appeared minutes later (after
 * the 180 s stall window plus another full window) or never
 * (SHOGO-IOS-10 `elapsedMs 297363` / `probeAnswered false`, SHOGO-IOS-18 /
 * ANDROID-22, ANDROID-2C `chat-stall-recovery-gave-up`).
 *
 * The transport is stalled in the page — a `fetch` whose body stops mid-reply
 * and stays open, because a `route.fulfill` body cannot stay open after its
 * bytes. `document.visibilityState` is then flipped to `hidden` and back, which
 * is the `visibilitychange` pair both the native `AppState` handler and the web
 * one share. `/turn` answers `active`, and the panel has to drop the dead body,
 * reattach and stream the rest in — the partial text on screen exactly once,
 * and no Retry banner over a turn that is still running.
 *
 *   npx playwright test --config e2e/local/playwright.config.ts chat-foreground-resume
 */

test.use({ video: "off", trace: "off" })

const PARTIAL = "foreground-partial-marker"
const TAIL = "foreground-resume-tail-marker"
const TURN_ID = "turn_foreground"
const SEQ_BEFORE_BACKGROUND = 7
const SEQ_AT_END = 9
/** The card's budget: reattach within 10 s of coming back. */
const REATTACH_BUDGET_MS = 10_000
const NO_BANNER = "Runtime unreachable — tap retry"

/** The API origin: `page.request` resolves against the Expo dev server, which answers HTML. */
const API = process.env.E2E_API_URL || "http://localhost:8002"

interface PageState {
  /** The stalled POST has emitted its frames and gone quiet. */
  stalled: boolean
  /** `/stream` requests served after the turn went live. */
  resumeUrls: string[]
}

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`

/** The turn as the runtime's buffer holds it: the half it wrote, then the rest. */
function wholeTurnBody(): string {
  return [
    frame({ type: "start", messageId: "msg_foreground" }),
    frame({ type: "data-turn-start", data: { turnId: TURN_ID, startedAt: Date.now() } }),
    frame({ type: "start-step" }),
    frame({ type: "text-start", id: "t_foreground" }),
    frame({ type: "text-delta", id: "t_foreground", delta: `${PARTIAL} ` }),
    frame({ type: "data-turn-seq", data: { turnId: TURN_ID, seq: SEQ_BEFORE_BACKGROUND } }),
    frame({ type: "text-delta", id: "t_foreground", delta: `${TAIL}` }),
    frame({ type: "data-turn-seq", data: { turnId: TURN_ID, seq: SEQ_AT_END } }),
    frame({ type: "text-end", id: "t_foreground" }),
    frame({ type: "finish-step" }),
    frame({ type: "data-turn-complete", data: { turnId: TURN_ID, status: "completed", lastSeq: SEQ_AT_END } }),
    frame({ type: "finish" }),
  ].join("")
}

/**
 * Replace the chat POST with a body we control: a turn start, a seq and part of
 * the reply, and then nothing while the response stays open — the half-open
 * socket a backgrounded phone leaves behind.
 */
async function installStalledTurn(page: Page): Promise<void> {
  await page.addInitScript(
    ({ turnId, partial, seq }) => {
      const state: PageState = { stalled: false, resumeUrls: [] }
      ;(window as unknown as { __qa674: PageState }).__qa674 = state

      const original = window.fetch.bind(window)
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const method = (init?.method ?? (input as Request).method ?? "GET").toUpperCase()
        if (method !== "POST" || !/\/api\/(projects|workspaces)\/[^/]+\/chat$/.test(url)) {
          return original(input as RequestInfo, init)
        }
        const encoder = new TextEncoder()
        const writeTo = (controller: ReadableStreamDefaultController<Uint8Array>, event: unknown) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
          } catch {
            /* the client went away */
          }
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            writeTo(controller, { type: "start", messageId: "msg_foreground" })
            writeTo(controller, { type: "data-turn-start", data: { turnId, startedAt: Date.now() } })
            writeTo(controller, { type: "start-step" })
            writeTo(controller, { type: "text-start", id: "t_foreground" })
            writeTo(controller, { type: "text-delta", id: "t_foreground", delta: `${partial} ` })
            writeTo(controller, { type: "data-turn-seq", data: { turnId, seq } })
            // …and then nothing, with the body still open.
            state.stalled = true
          },
          cancel() {
            // The panel called `stop()` on the dead body.
          },
        })
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        })
      }
    },
    { turnId: TURN_ID, partial: PARTIAL, seq: SEQ_BEFORE_BACKGROUND },
  )
}

/**
 * Take the page out of the foreground and bring it back, the way a phone does.
 *
 * `document.visibilityState` is the signal both handlers read, and a headless
 * Chromium page cannot be backgrounded for real, so it is overridden for the
 * duration — the panel sees the same `visibilitychange` pair it would on a
 * device.
 */
async function backgroundThenReturn(page: Page, awayMs = 1_500): Promise<void> {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" })
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.waitForTimeout(awayMs)
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" })
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false })
    document.dispatchEvent(new Event("visibilitychange"))
  })
}

async function onScreenCount(page: Page, needle: string): Promise<number> {
  return page.evaluate((n) => {
    const text = document.body?.innerText ?? ""
    let count = 0
    let from = text.indexOf(n)
    while (from !== -1) {
      count += 1
      from = text.indexOf(n, from + n.length)
    }
    return count
  }, needle)
}

test("returning to the foreground mid-stream reattaches and streams the rest of the reply", async ({ page }) => {
  test.setTimeout(180_000)

  const foregroundResumes: string[] = []
  page.on("console", (msg) => {
    const text = msg.text()
    if (text.includes("[ChatPanel] foreground resume:")) foregroundResumes.push(text)
  })

  await installStalledTurn(page)

  // `/turn` is the runtime's answer. It holds no turn until the send has
  // stalled — a chat that already believes a turn is running queues the new
  // message instead of sending it — and from then on the turn is `active`.
  let turnLive = false
  await page.route("**/api/{projects,workspaces}/*/chat/*/turn", async (route) => {
    if (!turnLive) {
      await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ status: "unknown" }) })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "active", turnId: TURN_ID, lastSeq: SEQ_BEFORE_BACKGROUND }),
    })
  })

  // The reattach: what the runtime serves a client asking for `?snapshot=1` —
  // the turn so far, so the half on screen is replaced rather than duplicated.
  const resumeUrls: string[] = []
  const resume = await snapshotReplay({ body: wholeTurnBody(), lastSeq: SEQ_AT_END })
  await page.route("**/api/{projects,workspaces}/*/chat/*/stream*", async (route) => {
    if (!turnLive) {
      await route.fulfill({ status: 204, body: "" })
      return
    }
    resumeUrls.push(route.request().url())
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      headers: {
        "Cache-Control": "no-cache",
        "X-Turn-Id": TURN_ID,
        "X-Turn-Status": "active",
        "Access-Control-Expose-Headers": "X-Turn-Id, X-Last-Seq, X-Turn-Status",
      },
      body: resume.body,
    })
  })

  // Sign in, create one project, open its chat.
  await page.goto("/")
  expect((await page.request.post(`${API}/api/local/auto-sign-in`)).ok()).toBe(true)
  const workspaces = await (await page.request.get(`${API}/api/workspaces`)).json()
  const workspaceList: Array<{ id: string; kind?: string }> = workspaces?.items ?? workspaces?.data ?? []
  const workspace = workspaceList.find((w) => w.kind !== "personal") ?? workspaceList[0]
  expect(workspace?.id, "the local stack has no workspace").toBeTruthy()
  const created = await (
    await page.request.post(`${API}/api/projects`, {
      data: {
        name: `foreground resume ${Date.now()}`,
        workspaceId: workspace.id,
        tier: "starter",
        status: "draft",
        accessLevel: "anyone",
      },
    })
  ).json()
  const projectId: string = created?.data?.id ?? created?.id
  expect(projectId, "project create failed").toBeTruthy()

  await page.goto(`/projects/${encodeURIComponent(projectId)}`)
  await waitForProjectRuntimeReady(page)
  const composer = page.getByTestId("project-composer-input").filter({ visible: true }).first()
  await expect(composer).toBeVisible({ timeout: 120_000 })

  // Send, and let the stalled body paint its half of the reply.
  await composer.click()
  await composer.fill("Stream a long answer, then let me leave and come back")
  await page.keyboard.press("Enter")
  await expect(page.getByText(PARTIAL, { exact: false }).first()).toBeVisible({ timeout: 60_000 })
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __qa674: PageState }).__qa674.stalled), {
      timeout: 30_000,
    })
    .toBe(true)
  turnLive = true

  // Leave mid-stream and come back: the body is open, silent, and still
  // `streaming` as far as `useChat` is concerned.
  await backgroundThenReturn(page)

  const returnedAt = Date.now()
  await expect(
    page.getByText(TAIL, { exact: false }).first(),
    "the rest of the reply did not arrive after returning to the foreground",
  ).toBeVisible({ timeout: REATTACH_BUDGET_MS })
  console.log(`[foreground-resume] tail on screen ${Date.now() - returnedAt}ms after the return`)

  // It reattached…
  await expect.poll(() => resumeUrls.length, { timeout: 5_000 }).toBeGreaterThan(0)
  // …with no Retry banner over a turn that is still running, and no second copy
  // of the text it had already shown.
  await expect(page.getByText(NO_BANNER, { exact: false })).toHaveCount(0)
  expect(await onScreenCount(page, PARTIAL), "the partial reply is on screen more than once").toBe(1)

  // The decision was `reattached`, not some fallback path.
  expect(
    foregroundResumes.some((line) => line.includes("reattached")),
    `ChatPanel did not report a reattach:\n${foregroundResumes.join("\n")}`,
  ).toBe(true)
})
