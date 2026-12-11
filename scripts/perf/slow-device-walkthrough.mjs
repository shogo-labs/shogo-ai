#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Slow-device walkthrough (SHO-705).
 *
 *   node scripts/perf/slow-device-walkthrough.mjs --web apps/mobile/dist --api http://127.0.0.1:8002
 *
 * Serves an exported web build same-origin (brotli, immutable caching for
 * `/_expo/`) and proxies `/api` + `/ws` to a local-mode API, then walks the
 * app the way a slow machine does: cold load of a channel, warm reload, the
 * channel's board tab, switching channels. Chromium runs at `--cpu` × CPU with
 * DevTools' Slow 4G profile, and each step reports
 *
 *   - time to its ready marker (the message list, the board's first column)
 *   - long tasks (count + worst), DOM nodes, API requests and bytes
 *   - the biggest JS and API responses
 *
 * `--budget` exits non-zero when a step breaks the board budget (≤ 4,000 DOM
 * nodes, ≤ 5 s to the board), the boot budget (≤ 25 API requests before the
 * message list) or the switch budget (no long task > 250 ms on a channel
 * switch, AC8 — skipped when the workspace has only one channel), so it can be
 * used as a gate.
 *
 * `--seed 500` creates a board with that many cards (mostly Done) through the
 * API first, which is what makes the board tab's payload visible. It takes
 * about a minute: the API creates cards one at a time.
 *
 * `--active-workspace <id>` pins the workspace the shell treats as current (a
 * desktop install remembers it; local mode boots into the personal one, whose
 * chat may be off and whose sidebar then lists nothing), and
 * `--other-channel <id> --other-channel-name <name>` names the channel the AC8
 * switch step clicks. Without them that step is skipped, never invented: the
 * harness does not mutate the database it measures.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import path from 'node:path'
import zlib, { brotliCompressSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')

const MIME = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.map': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
}

const PROFILE = { offline: false, latency: 562.5, downloadThroughput: (1.6 * 1024 * 1024 / 8) * 0.9, uploadThroughput: (750 * 1024 / 8) * 0.9 }
const BOARD_NODE_BUDGET = 4_000
const BOARD_READY_BUDGET_MS = 5_000
const BOOT_REQUEST_BUDGET = 25
/** AC8: a channel switch must not block input for a quarter of a second. */
const SWITCH_LONG_TASK_BUDGET_MS = 250

function argOf(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const flag = (name) => process.argv.includes(name)

/** The exported build, served same-origin with what a CDN would do to it. */
function serveWeb(root, api) {
  const brotli = new Map()
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) {
      const headers = { ...req.headers, host: `${api.host}:${api.port}` }
      delete headers.origin
      const proxied = httpRequest({ ...api, path: req.url, method: req.method, headers }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers)
        r.pipe(res)
      })
      proxied.on('error', (err) => res.writeHead(502).end(String(err)))
      req.pipe(proxied)
      return
    }
    let file = path.join(root, decodeURIComponent(url.pathname))
    let isFile = false
    try {
      isFile = statSync(file).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) {
      if (path.extname(url.pathname)) {
        res.writeHead(404).end('not found')
        return
      }
      file = path.join(root, 'index.html')
    }
    const ext = path.extname(file)
    const headers = {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'cache-control': file.includes(`${path.sep}_expo${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
    }
    if (['.js', '.css', '.html', '.json'].includes(ext) && /br/.test(req.headers['accept-encoding'] ?? '')) {
      let body = brotli.get(file)
      if (!body) {
        body = brotliCompressSync(readFileSync(file), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })
        brotli.set(file, body)
      }
      res.writeHead(200, { ...headers, 'content-encoding': 'br', 'content-length': body.length })
      res.end(body)
      return
    }
    res.writeHead(200, headers)
    createReadStream(file).pipe(res)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }))
  })
}

async function loadChromium() {
  for (const specifier of ['@playwright/test', 'playwright']) {
    try {
      const module = await import(specifier)
      return module.chromium
    } catch {
      // try the next one
    }
  }
  throw new Error('slow-device-walkthrough: playwright is not installed')
}

/**
 * The first channel that has a board (and the board); failing that, the first
 * channel of the first workspace, so `--seed` has somewhere to create one.
 */
async function discover(page, origin) {
  const json = async (url) => (await page.request.get(`${origin}${url}`)).json()
  const listed = await json('/api/workspaces')
  const workspaces = listed.workspaces ?? listed.items ?? []
  /**
   * Another channel to switch to (AC8). The board's conversation can live in a
   * different workspace than the board does, so every workspace is searched and
   * the channel's own workspace is only a preference.
   */
  const sibling = async (exceptId, preferWorkspaceId) => {
    const found = []
    for (const workspace of workspaces) {
      const listed = await json(`/api/workspaces/${workspace.id}/conversations`).catch(() => ({}))
      for (const channel of listed.conversations ?? listed.items ?? []) {
        if (channel.id === exceptId) continue
        if (channel.archivedAt) continue
        if (channel.kind !== 'public' && channel.kind !== 'private') continue
        found.push({ id: channel.id, name: channel.name ?? 'channel', workspaceId: workspace.id })
      }
    }
    return found.find((channel) => channel.workspaceId === preferWorkspaceId) ?? found[0] ?? null
  }
  for (const workspace of workspaces) {
    const boards = (await json(`/api/workspaces/${workspace.id}/boards`).catch(() => ({}))).boards ?? []
    const withChannel = boards.find((board) => board.conversationId)
    if (withChannel) {
      return {
        workspaceId: workspace.id,
        channelId: withChannel.conversationId,
        board: withChannel,
        otherChannel: await sibling(withChannel.conversationId, workspace.id),
      }
    }
  }
  for (const workspace of workspaces) {
    const listed = await json(`/api/workspaces/${workspace.id}/conversations`).catch(() => ({}))
    const channels = (listed.conversations ?? listed.items ?? []).filter(
      (channel) => (channel.kind === 'public' || channel.kind === 'private') && !channel.archivedAt,
    )
    if (channels[0]) {
      return {
        workspaceId: workspace.id,
        channelId: channels[0].id,
        board: null,
        otherChannel: channels[1] ? { id: channels[1].id, name: channels[1].name ?? 'channel' } : null,
      }
    }
  }
  return null
}

async function seed(page, origin, workspaceId, channelId, cards) {
  const created = await page.request.post(`${origin}/api/workspaces/${workspaceId}/boards`, {
    data: { conversationId: channelId, name: `Slow-device ${cards}`, itemType: 'task' },
  })
  const board = (await created.json()).board
  const done = board.columns.find((column) => column.category === 'done')
  const batch = 20
  for (let start = 1; start <= cards; start += batch) {
    await Promise.all(
      Array.from({ length: Math.min(batch, cards - start + 1) }, (_, i) =>
        page.request.post(`${origin}/api/boards/${board.id}/items`, {
          data: {
            title: `Seeded card ${start + i}`,
            column: done.id,
            description: `What happened on card ${start + i}. `.repeat(70),
          },
        }),
      ),
    )
  }
  return board
}

async function step(page, cdp, name, run, ready) {
  const requests = []
  const pending = new Map()
  const onSent = (event) =>
    pending.set(event.requestId, {
      url: event.request.url,
      method: event.request.method,
      start: event.timestamp,
      // Wall-clock offset from this step's start, so a request can be compared
      // with `readyMs`: the boot budget counts what was asked for *before* the
      // message list painted, not the two seconds of tail this step watches to
      // let the page settle (SHO-705).
      at: Date.now() - started,
    })
  const onDone = (event) => {
    const request = pending.get(event.requestId)
    if (!request) return
    request.end = event.timestamp
    request.bytes = event.encodedDataLength
    requests.push(request)
    pending.delete(event.requestId)
  }
  const onFailed = (event) => {
    const request = pending.get(event.requestId)
    if (request) {
      request.failed = event.errorText
      requests.push(request)
      pending.delete(event.requestId)
    }
  }
  cdp.on('Network.requestWillBeSent', onSent)
  cdp.on('Network.loadingFinished', onDone)
  cdp.on('Network.loadingFailed', onFailed)
  await page.evaluate(() => {
    globalThis.__slow = { longTasks: [], events: [] }
    try {
      // No `buffered`: long tasks are delivered per step, so the number each
      // step reports is the one that happened during it, not a replay of the
      // page's whole lifetime (which made every later step inherit the board's).
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) globalThis.__slow.longTasks.push({ at: Math.round(entry.startTime), ms: Math.round(entry.duration) })
      }).observe({ type: 'longtask' })
    } catch {}
  }).catch(() => {})

  const started = Date.now()
  let ok = true
  let error
  try {
    await run()
    if (ready) await page.waitForFunction(ready, null, { timeout: 90_000, polling: 250 })
  } catch (err) {
    ok = false
    error = String(err).slice(0, 200)
  }
  const readyMs = Date.now() - started
  await page.waitForTimeout(2_000)
  const trace = await page.evaluate(() => globalThis.__slow ?? { longTasks: [] }).catch(() => ({ longTasks: [] }))
  const metrics = (await cdp.send('Performance.getMetrics')).metrics
  const metric = (name) => metrics.find((entry) => entry.name === name)?.value ?? 0
  cdp.off('Network.requestWillBeSent', onSent)
  cdp.off('Network.loadingFinished', onDone)
  cdp.off('Network.loadingFailed', onFailed)

  const api = requests.filter((request) => request.url.includes('/api/'))
  const js = requests.filter((request) => /\.js(\?|$)/.test(request.url))
  // Grouped on the real path: one channel's feed and the sidebar's are the same
  // shape but different work, and only an exact repeat is a duplicate.
  const byPath = {}
  for (const request of api) {
    // Keyed on the full URL (path + query): one key per resource actually asked
    // for, so `/agent-tasks?workspaceId=a` and `…=b` are not read as a repeat.
    const parsed = new URL(request.url)
    const route = `${request.method} ${parsed.pathname}${parsed.search}`
    byPath[route] = (byPath[route] ?? 0) + 1
  }
  const biggest = (list) =>
    list
      .filter((request) => request.bytes)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 3)
      .map((request) => ({ url: new URL(request.url).pathname.slice(0, 60), kb: Math.round(request.bytes / 1024) }))
  const longTasks = trace.longTasks ?? []
  return {
    name,
    ok,
    error,
    readyMs,
    apiRequests: api.length,
    // What the boot budget is about: requests started before the ready marker.
    prePaintApiRequests: api.filter((request) => (request.at ?? 0) <= readyMs).length,
    apiKb: Math.round(api.reduce((sum, request) => sum + (request.bytes ?? 0), 0) / 1024),
    jsFiles: js.length,
    jsKb: Math.round(js.reduce((sum, request) => sum + (request.bytes ?? 0), 0) / 1024),
    domNodes: Math.round(metric('Nodes')),
    worstLongTaskMs: Math.max(0, ...longTasks.map((task) => task.ms)),
    duplicates: Object.entries(byPath).filter(([, count]) => count > 1).map(([route, count]) => `${route} ×${count}`),
    paths: Object.keys(byPath),
    biggestApi: biggest(api),
    biggestJs: biggest(js),
  }
}

async function main() {
  const webDir = path.resolve(argOf('--web', path.join(REPO_ROOT, 'apps', 'mobile', 'dist')))
  if (!existsSync(path.join(webDir, 'index.html'))) {
    throw new Error(`no web build at ${webDir}: build one first with \`bun run --cwd apps/mobile build\``)
  }
  const apiUrl = new URL(argOf('--api', `http://127.0.0.1:${process.env.E2E_LOCAL_API_PORT ?? 8002}`))
  const cpu = Number(argOf('--cpu', '6'))
  const seedCount = Number(argOf('--seed', '0'))
  const budget = flag('--budget')
  const chromium = await loadChromium()
  const { server, origin } = await serveWeb(webDir, { host: apiUrl.hostname, port: Number(apiUrl.port || 80) })
  const browser = await chromium.launch()
  const results = []
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    // A desktop install remembers which workspace it was in; local mode boots
    // into the personal one, whose chat may be off, so a run that needs the
    // sidebar's channel list pins the workspace with data in it.
    const activeWorkspace = argOf('--active-workspace')
    if (activeWorkspace) {
      await context.addInitScript((id) => {
        try {
          localStorage.setItem('shogo:active-workspace-id', id)
          localStorage.setItem('shogo:active-workspace-kind', 'team')
        } catch {}
      }, activeWorkspace)
    }
    await cdp.send('Network.enable')
    await cdp.send('Performance.enable')
    await cdp.send('Network.emulateNetworkConditions', PROFILE)
    if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })

    // Local mode signs the browser in on its first load; the same call through
    // `page.request` makes the session exist before discovery, without paying
    // for a full app boot.
    await page.request.post(`${origin}/api/local/auto-sign-in`).catch(() => {})
    const target = await discover(page, origin)
    if (!target) throw new Error('no channel with a board: create a board in a channel first, or pass --seed')
    let boardName = target.board?.name
    if (seedCount > 0) boardName = (await seed(page, origin, target.workspaceId, target.channelId, seedCount)).name
    if (!boardName) throw new Error('no board in this workspace: pass --seed <cards> to create one')
    const channelId = target.channelId
    console.log(
      `walkthrough target · channel ${channelId}` +
        (target.otherChannel ? ` · switch to "${target.otherChannel.name}"` : ' · no second channel to switch to'),
    )

    const messageReady = `!!document.querySelector('textarea')`
    const boardReady = `[...document.querySelectorAll('div,span')].some((el) => el.childElementCount === 0 && el.textContent.trim() === ${JSON.stringify(boardName)} && el.getBoundingClientRect().top < 80)`

    results.push(await step(page, cdp, 'cold-load-channel', () => page.goto(`${origin}/c/${channelId}`, { waitUntil: 'commit' }), messageReady))
    results.push(await step(page, cdp, 'warm-reload-channel', () => page.reload({ waitUntil: 'commit' }), messageReady))
    results.push(await step(page, cdp, 'click-board-tab', () => page.getByText(boardName, { exact: true }).first().click({ timeout: 60_000 }), boardReady))
    const cardCount = () => page.evaluate(() => document.querySelectorAll('[data-testid^="board-card-"]').length)
    const before = await cardCount()
    const more = page.locator('[data-testid^="board-column-more-"], [data-testid^="board-list-more-"]').first()
    if (await more.count()) {
      results.push(await step(page, cdp, 'board-show-more', () => more.click({ timeout: 30_000 }), `document.querySelectorAll('[data-testid^="board-card-"]').length > ${before}`))
      const after = await cardCount()
      console.log(`show more · cards mounted ${before} → ${after}`)
    }
    results.push(await step(page, cdp, 'click-messages-tab', () => page.getByText('Messages', { exact: true }).first().click({ timeout: 60_000 }), messageReady))

    // AC8: switching channels the way a person does it — the Messages list names
    // every channel in the workspace, and a click there is a client-side route
    // change with the whole timeline to mount. `--other-channel <id>` and
    // `--other-channel-name <name>` point it at an existing channel; without
    // them the step is skipped rather than inventing one (the harness must not
    // mutate the database it is measuring).
    const otherId = argOf('--other-channel')
    const otherName = argOf('--other-channel-name')
    if (otherId && otherName) {
      const other = { id: otherId, name: otherName }
      const row = page.getByText(other.name, { exact: true }).first()
      if (!(await row.count())) console.log(`switch target "${other.name}" is not on the Messages list`)
      results.push(
        await step(
          page,
          cdp,
          'switch-channel',
          () => row.click({ timeout: 60_000 }),
          `location.pathname.endsWith('/c/${other.id}') && !!document.querySelector('textarea')`,
        ),
      )
    } else if (target.otherChannel) {
      const other = target.otherChannel
      const row = page.locator(`[aria-label*="${other.name}"]`).first()
      results.push(
        await step(
          page,
          cdp,
          'switch-channel',
          () => row.click({ timeout: 60_000 }),
          `location.pathname.endsWith('/c/${other.id}') && !!document.querySelector('textarea')`,
        ),
      )
    } else {
      console.log(
        'switch-channel skipped · this workspace has one channel; pass --other-channel <id> --other-channel-name <name> to measure a switch',
      )
    }

    await context.close()
  } finally {
    await browser.close()
    server.close()
  }

  console.log(`slow device · ${cpu}× CPU · Slow 4G · ${results.length} steps`)
  for (const result of results) {
    console.log(
      `${result.name.padEnd(22)} ${String(result.readyMs).padStart(6)} ms · ` +
        `${String(result.apiRequests).padStart(3)} api (${result.prePaintApiRequests} before ready, ${result.apiKb} KB) · ` +
        `dom ${result.domNodes} · worst task ${result.worstLongTaskMs} ms` +
        (result.ok ? '' : ` · FAILED: ${result.error}`),
    )
    if (result.duplicates.length) console.log(`  duplicates: ${result.duplicates.slice(0, 6).join(', ')}`)
    if (flag('--paths')) for (const route of result.paths) console.log(`    ${route}`)
    if (result.biggestApi.length) console.log(`  api: ${result.biggestApi.map((entry) => `${entry.url} ${entry.kb} KB`).join(' · ')}`)
  }
  const boardStep = results.find((result) => result.name === 'click-board-tab')
  const coldStep = results.find((result) => result.name === 'cold-load-channel')
  const switchStep = results.find((result) => result.name === 'switch-channel')
  const overBudget = [
    boardStep && boardStep.domNodes > BOARD_NODE_BUDGET ? `board mounted ${boardStep.domNodes} DOM nodes (budget ${BOARD_NODE_BUDGET})` : null,
    boardStep && boardStep.readyMs > BOARD_READY_BUDGET_MS ? `board ready in ${boardStep.readyMs} ms (budget ${BOARD_READY_BUDGET_MS})` : null,
    coldStep && coldStep.prePaintApiRequests > BOOT_REQUEST_BUDGET
      ? `cold boot made ${coldStep.prePaintApiRequests} API calls before the message list (budget ${BOOT_REQUEST_BUDGET})`
      : null,
    switchStep && switchStep.worstLongTaskMs > SWITCH_LONG_TASK_BUDGET_MS
      ? `channel switch blocked for ${switchStep.worstLongTaskMs} ms (budget ${SWITCH_LONG_TASK_BUDGET_MS})`
      : null,
  ].filter(Boolean)
  if (budget && overBudget.length) {
    console.error(`over budget: ${overBudget.join('; ')}`)
    process.exitCode = 1
  }
}

await main()
