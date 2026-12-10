// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { deflateSync } from "zlib"
import { expect, test, type Page } from "@playwright/test"
import { openTeamHome } from "./helpers"

/**
 * An image-heavy agent chat opens, paints, and never says "Unavailable"
 * (SHO-620).
 *
 * The unit specs pin the pieces: `agentThumbnailUrl` appends `w=640`,
 * `loadAgentImage` retries a 5xx and queues newest-first, the cache refuses to
 * revoke a held blob. What only a browser can prove is Russell's report — a chat
 * with dozens of agent images that took a long time to open and showed
 * "Unavailable" at the bottom. Its three causes were all client-side:
 *
 *   1. every thumbnail downloaded the multi-MB original instead of a preview,
 *   2. the 40-image LRU revoked blobs still on screen, and
 *   3. one failed load stuck the tile on "Unavailable" with no retry.
 *
 * The fixture is 60 assistant turns each carrying a `![](generated/img-N.png)`
 * workspace image — the shape a `generate_image` reply persists, and more than
 * the 40-entry cache on purpose. Downloads are served here, so a thumbnail that
 * asks for the original shows up in the request log instead of being inferred.
 *
 *   E2E_LOCAL_START_STACK=1 npx playwright test --config e2e/local/playwright.config.ts chat-agent-image-previews
 */

test.use({ video: "off", trace: "off" })

/** Images in the fixture chat — more than the 40-entry cache, on purpose. */
const IMAGE_COUNT = 60
const TAIL_INDEX = IMAGE_COUNT - 1
/** How long a preview takes to arrive, so the transcript lays out first. */
const PREVIEW_DELAY_MS = 25

const TAIL_MARKER = "agent-image-tail-marker"
const CHAT_POST_GLOB = "**/api/{projects,workspaces}/*/chat"
const TURN_GLOB = "**/api/{projects,workspaces}/*/chat/*/turn"
const STREAM_GLOB = "**/api/{projects,workspaces}/*/chat/*/stream*"
const MESSAGES_GLOB = "**/api/chat-messages**"
const DOWNLOAD_GLOB = "**/agent/workspace/download/**"

const imagePath = (index: number) => `generated/img-${index}.png`

function crc32(buffer: Buffer): number {
  let crc = ~0
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return ~crc >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A real greyscale PNG of the given size — true natural pixels, tiny on the wire. */
function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  const scanline = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 0x80)])
  const raw = Buffer.concat(Array.from({ length: height }, () => scanline))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

function sseFrame(event: Record<string, unknown>): string {
  return `data: ${JSON.stringify(event)}\n\n`
}

function completedTurn(messageId: string, text: string): string {
  return [
    sseFrame({ type: "start", messageId }),
    sseFrame({ type: "start-step" }),
    sseFrame({ type: "text-start", id: `${messageId}-t` }),
    sseFrame({ type: "text-delta", id: `${messageId}-t`, delta: text }),
    sseFrame({ type: "text-end", id: `${messageId}-t` }),
    sseFrame({ type: "finish-step" }),
    sseFrame({ type: "finish" }),
  ].join("")
}

function savedRow(
  id: string,
  role: "user" | "assistant",
  parts: unknown[],
  createdAt: number,
): Record<string, unknown> {
  const text = parts.map((part) => (part as { text?: string }).text ?? "").join("\n")
  return {
    id,
    sessionId: "",
    role,
    content: text,
    parts: JSON.stringify(parts),
    createdAt,
    updatedAt: createdAt,
  }
}

/**
 * The fixture: 60 assistant turns, each a markdown workspace image of its own.
 * `data-turn-timing` marks each reply finished — without it the last row reads
 * as a reply still streaming and the panel shows "Rejoining live reply…".
 */
function chatRows(): Array<Record<string, unknown>> {
  const base = Date.now() - IMAGE_COUNT * 60_000
  const rows: Array<Record<string, unknown>> = []
  for (let index = 0; index < IMAGE_COUNT; index++) {
    const tail = index === TAIL_INDEX ? `\n\n${TAIL_MARKER}` : ""
    rows.push(
      savedRow(
        `u${index}`,
        "user",
        [{ type: "text", text: `draw image ${index}` }],
        base + index * 60_000,
      ),
      savedRow(
        `a${index}`,
        "assistant",
        [
          {
            type: "text",
            text: `Here is image ${index}.\n\n![img ${index}](${imagePath(index)})${tail}`,
          },
          {
            type: "data-turn-timing",
            data: { turnId: `t${index}`, completedAt: base + index * 60_000 + 20_000 },
          },
        ],
        base + index * 60_000 + 20_000,
      ),
    )
  }
  return rows
}

interface Download {
  /** Workspace path the thumbnail asked for, e.g. `generated/img-7.png`. */
  path: string
  /** The full query string, so `?w=640` is an assertion and not a hope. */
  search: string
}

interface ImageChatState {
  rows: Array<Record<string, unknown>>
  sessionId: string | null
  /** Every workspace download the page asked for, in order. */
  downloads: Download[]
  /** Per path: how many attempts have been served so far. */
  attempts: Map<string, number>
  /** `img-N` -> the status its first `failures` attempts answer with. */
  failures: Map<string, { failures: number; status: number }>
  /** Paths that answer 404 until this is cleared. */
  notFound: Set<string>
}

async function installImageChat(
  page: Page,
  prepare?: (state: ImageChatState) => void,
): Promise<ImageChatState> {
  const state: ImageChatState = {
    rows: chatRows(),
    sessionId: null,
    downloads: [],
    attempts: new Map(),
    failures: new Map(),
    notFound: new Set(),
  }

  await page.route(DOWNLOAD_GLOB, async (route) => {
    const url = new URL(route.request().url())
    const path = decodeURIComponent(url.pathname.split("/agent/workspace/download/")[1] ?? "")
    state.downloads.push({ path, search: url.search })
    const attempt = (state.attempts.get(path) ?? 0) + 1
    state.attempts.set(path, attempt)

    if (state.notFound.has(path)) {
      await route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
      return
    }
    // A waking host answers 502; the loader is supposed to try again.
    const inject = state.failures.get(path)
    if (inject && attempt <= inject.failures) {
      await route.fulfill({ status: inject.status, contentType: "text/plain", body: "Bad Gateway" })
      return
    }
    await new Promise((resolve) => setTimeout(resolve, PREVIEW_DELAY_MS))
    await route.fulfill({ status: 200, contentType: "image/jpeg", body: png(640, 640) })
  })

  await page.route(CHAT_POST_GLOB, async (route) => {
    if (route.request().method() !== "POST") return route.continue()
    state.sessionId = state.sessionId ?? route.request().headers()["x-chat-session-id"] ?? null
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      headers: { "Cache-Control": "no-cache" },
      body: completedTurn("msg_bootstrap", "Bootstrap done."),
    })
  })

  await page.route(TURN_GLOB, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "completed" }),
    })
  })

  await page.route(STREAM_GLOB, async (route) => {
    await route.fulfill({ status: 204, body: "" })
  })

  await page.route(MESSAGES_GLOB, async (route) => {
    const request = route.request()
    if (request.method() !== "GET") return route.continue()
    const url = new URL(request.url())
    const sessionId = state.sessionId ?? url.searchParams.get("sessionId") ?? "session-under-test"
    const rows = state.rows.map((row) => ({ ...row, sessionId }))

    if (url.pathname.endsWith("/changes")) {
      const newest = rows.reduce((cursor, row) => Math.max(cursor, Number(row.updatedAt)), 0)
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          items: [],
          total: rows.length,
          cursor: new Date(newest).toISOString(),
          reset: false,
        }),
      })
      return
    }

    const newestFirst = [...rows].sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, items: newestFirst, total: rows.length }),
    })
  })

  // Failures are injected before a single tile mounts: a route that answers
  // later would race the load it is meant to fail.
  prepare?.(state)
  return state
}

/** Open the project from the home composer and wait for the fixture transcript. */
async function openImageChat(
  page: Page,
  prepare?: (state: ImageChatState) => void,
): Promise<ImageChatState> {
  const state = await installImageChat(page, prepare)
  await openTeamHome(page)
  const home = page
    .getByTestId("home-composer-input")
    .or(page.getByRole("textbox", { name: "Describe the agent you want to build" }))
  await home.click()
  await home.fill(`Build an image-heavy E2E project (${IMAGE_COUNT} generated images)`)
  await page.keyboard.press("Enter")
  await page.waitForURL(/\/projects\//, { timeout: 60_000 })
  await expect(page.getByText(TAIL_MARKER, { exact: false }).first()).toBeVisible({
    timeout: 90_000,
  })
  return state
}

const previews = (state: ImageChatState) =>
  state.downloads.filter((download) => download.search.includes("w="))
const originals = (state: ImageChatState) =>
  state.downloads.filter((download) => !download.search.includes("w="))

/**
 * How many images the cache holds (`MAX_CACHED_IMAGES` in
 * `apps/mobile/lib/agent-image-source.ts`). The fixture has to load more than
 * this for eviction to happen at all, and that — not the transcript's mount
 * count — is what this spec needs: the panel mounts a span of turns, and how
 * many of the 60 it holds at once is its own business (measured 50 on CI, 60
 * locally, both flips during one run).
 */
const CACHE_ENTRIES = 40

/** The chat has loaded more images than the cache can hold. */
async function waitPastTheCache(state: ImageChatState): Promise<void> {
  await expect
    .poll(() => new Set(previews(state).map((download) => download.path)).size, {
      timeout: 120_000,
      message: `the chat never loaded more than ${CACHE_ENTRIES} images`,
    })
    .toBeGreaterThan(CACHE_ENTRIES)
}

/** Walk the transcript up and back down, the way a reader scrolls a long chat. */
async function walkTheChat(page: Page): Promise<void> {
  for (let step = 0; step < 12; step += 1) {
    await page.mouse.wheel(0, -5_000)
    await page.waitForTimeout(250)
  }
  for (let step = 0; step < 14; step += 1) {
    await page.mouse.wheel(0, 5_000)
    await page.waitForTimeout(250)
  }
  await page.waitForTimeout(1_000)
}

/**
 * Mount every turn in the transcript, then wait until every image has asked for
 * its preview.
 *
 * A chat mounts only the turns its window covers: the panel keeps a span of
 * rows, and an image in a turn outside it is not requested until that turn
 * mounts. In a 60-turn transcript the window is measured while the images are
 * still sizing, so the topmost turns can stay unmounted until something
 * scrolls — measured on CI at 50 of 60 requested and then flat, twice in one
 * run, while the same run reached 60 in 21 s on the retry. Walking the whole
 * chat first is what makes "every image" deterministic instead of dependent on
 * how tall the first layout measured.
 */
async function walkTheChatAndAwaitTheCache(page: Page, state: ImageChatState): Promise<void> {
  await walkTheChat(page)
  await waitPastTheCache(state)
  await page.waitForTimeout(2_000)
}

/** Every mounted thumbnail paints a loaded blob, and none says "Unavailable". */
async function expectEveryTileHealthy(page: Page, when: string): Promise<void> {
  await expect(
    page.getByTestId("chat-media-unavailable"),
    `an image showed "Unavailable" ${when}`,
  ).toHaveCount(0)
  // A tile the scroll just remounted settles a moment later, so wait for its
  // blob rather than sampling one instant and calling a loading tile broken.
  await expect
    .poll(
      async () => {
        const sources = await page
          .getByTestId("chat-media-image")
          .evaluateAll((nodes) =>
            nodes.map((node) => (node as HTMLImageElement).getAttribute("src") ?? ""),
          )
        if (sources.length === 0) return "no thumbnail was mounted"
        return sources
          .filter((src) => !src.startsWith("blob:"))
          .slice(0, 3)
          .join(", ")
      },
      { timeout: 30_000, message: `a mounted thumbnail ${when} never painted a loaded source` },
    )
    .toBe("")
}

test.describe("a chat with 60 agent images", () => {
  test("every image loads, and none goes Unavailable after the whole chat is scrolled", async ({
    page,
  }) => {
    test.setTimeout(300_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    const state = await openImageChat(page)
    await page.waitForTimeout(2_000)
    await expectEveryTileHealthy(page, "while the chat settled")

    // The bug's second cause: with more than 40 loaded, the cache evicted the
    // images still on screen, which left them Unavailable when the turn window
    // remounted them. Scrolling the whole chat up and back is that remount —
    // and it is also what mounts the turns the panel did not open on.
    await walkTheChatAndAwaitTheCache(page, state)
    await expectEveryTileHealthy(page, "after the chat was scrolled up and back")
  })

  test("every thumbnail asks for the 640 px preview, and only the viewer asks for the original", async ({
    page,
  }) => {
    test.setTimeout(300_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    const state = await openImageChat(page)
    await walkTheChatAndAwaitTheCache(page, state)

    const wrongWidth = previews(state).filter((download) => !download.search.includes("w=640"))
    expect(
      wrongWidth,
      `a thumbnail asked for a width other than 640: ${wrongWidth
        .slice(0, 4)
        .map((download) => download.path + download.search)
        .join(", ")}`,
    ).toEqual([])
    expect(
      originals(state).map((download) => download.path),
      "a thumbnail downloaded the full-size original",
    ).toEqual([])

    // More images have loaded than the cache holds, and every one of them got
    // here through a preview request. Not "exactly one request per image":
    // past `CACHE_ENTRIES` a turn that scrolls out and back is legitimately
    // fetched again, so that count is a property of where the window sits, not
    // of the fix.
    const loaded = new Set(previews(state).map((download) => download.path)).size
    expect(loaded, `${loaded} images loaded, which does not even fill the cache`).toBeGreaterThan(
      CACHE_ENTRIES,
    )

    // Opening the viewer is the one thing that asks for the original.
    const last = page.getByTestId("chat-media-image").last()
    await last.scrollIntoViewIfNeeded()
    await last.click()
    await expect
      .poll(() => originals(state).length, { timeout: 30_000, message: "the viewer never fetched the original" })
      .toBeGreaterThan(0)
    const original = originals(state)[0]
    expect(original?.path, `the viewer fetched ${original?.path}`).toBe(imagePath(TAIL_INDEX))
    expect(original?.search, `the viewer asked for a preview: ${original?.path}${original?.search}`).not.toContain(
      "w=",
    )
  })

  test("a 502 twice is retried, and a 404 offers a tap to retry", async ({ page }) => {
    test.setTimeout(300_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    // Two images near the tail: one that answers 502 twice, one that is gone.
    const state = await openImageChat(page, (prepared) => {
      prepared.failures.set(imagePath(IMAGE_COUNT - 2), { failures: 2, status: 502 })
      prepared.notFound.add(imagePath(IMAGE_COUNT - 3))
    })

    const retried = imagePath(IMAGE_COUNT - 2)
    await expect
      .poll(() => state.attempts.get(retried) ?? 0, { timeout: 90_000, message: "the 502 was never retried" })
      .toBeGreaterThanOrEqual(3)
    await page.waitForTimeout(1_500)
    await expect(
      page.getByText(`Image unavailable: img ${IMAGE_COUNT - 2}`),
      "an image that answered 502 twice was given up on",
    ).toHaveCount(0)

    // The 404: shown right away with a tap to retry, and one tap asks again.
    const missing = imagePath(IMAGE_COUNT - 3)
    const retry = page.getByText(`Image unavailable: img ${IMAGE_COUNT - 3} — tap to retry`)
    await expect(retry).toBeVisible({ timeout: 60_000 })
    const attemptsBefore = state.attempts.get(missing) ?? 0
    state.notFound.delete(missing)
    await retry.click()
    await expect
      .poll(() => state.attempts.get(missing) ?? 0, { timeout: 30_000, message: "tapping retry did not ask again" })
      .toBeGreaterThan(attemptsBefore)
    await expect(retry).toHaveCount(0, { timeout: 30_000 })
  })
})
