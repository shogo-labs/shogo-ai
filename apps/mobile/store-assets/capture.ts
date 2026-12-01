// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Capture the store slides from the app's own web build.
 *
 *   bun run store-assets:web        # expo export --platform web (once per UI change)
 *   bun run store-assets:seed       # writes the demo chats + prints seed.json
 *   bun run store-assets:capture    # this file → captures/<device>/<slide>.png
 *   bun run store-assets            # render.ts → out/<device>/NN.png
 *
 * Why web: the native capture path needed Xcode or an Android SDK plus a
 * simulator, so no agent machine could shoot the set and `workflow_dispatch`
 * 404s until a workflow is on `main`. `expo export --platform web` is the same
 * components rendering through react-native-web, and it runs anywhere a
 * Chromium runs — so the whole set is reproducible on an ubuntu runner.
 *
 * Each device's viewport is the store's screen size minus the status bar, and
 * frames.html draws a plain status bar in that gap. Nothing else is added: the
 * pixels inside the phone are the app's own.
 *
 * A slide whose text never appears is an error, never a silent shot of the
 * previous screen: Apple 2.3.3 wants the listing to show the real app.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type BrowserContext, type Page } from '@playwright/test'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..', '..')
const DIST = process.env.STORE_WEB_DIST ?? join(HERE, '..', 'dist')
const CAPTURES = join(HERE, 'captures')
const SEED_FILE = process.env.STORE_SEED_OUT ?? join(ROOT, 'test-results', 'store-captures', 'seed.json')
const API = (process.env.STORE_SEED_API ?? 'http://localhost:8002').replace(/\/$/, '')
const PORT = Number(process.env.STORE_CAPTURE_PORT ?? 8010)

interface Device {
  width: number
  height: number
  scale: number
  statusBar: number
  store: 'ios' | 'play'
  capture: string
}

interface Slide {
  id: string
  kind: 'hero' | 'capture'
  headline: string
  spare?: boolean
  expect?: string[]
  /** `top` scrolls the transcript to its start; the default is where the app lands. */
  scroll?: 'top'
  open?: string
  /** The seeded chat a slide with no chat of its own is opened over (buddy). */
  chat?: string
  /** Expand the folded "Worked for …" row, so the slide shows its tool rows. */
  expand?: boolean
}

interface SlidesFile {
  devices: Record<string, Device>
  slides: Slide[]
  storeOrder: Record<'ios' | 'play', string[]>
}

interface Seed {
  api: string
  workspaceId: string
  chats: Record<string, string>
  /** Storage entries the app writes on first run, keyed exactly as it writes them. */
  browserState?: Record<string, string>
}

const spec: SlidesFile = JSON.parse(readFileSync(join(HERE, 'slides.json'), 'utf8'))
const byId = new Map(spec.slides.map((s) => [s.id, s]))

/**
 * Text that only a web build can show. A store screenshot has to look like the
 * app on a phone, so any of these on screen means the capture is not shippable:
 * EZ voice mode is a web-only overlay (EzModeChatPanel.web.tsx), and the rest
 * are browser/desktop affordances the native app does not have.
 */
export const WEB_ONLY_UI = [
  'Tap to talk',
  'Exit EZ Mode',
  'Peek at technical chat',
  'Install Shogo Desktop',
  'Download for Mac',
  'Download for Windows',
  'Add to home screen',
]

/** The composer placeholder, which only the chat screen shows. */
const CHAT_READY = 'Message'

export const viewportFor = (device: Device): { width: number; height: number } => ({
  width: device.width / device.scale,
  height: (device.height - device.statusBar) / device.scale,
})
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

/**
 * Serve the exported SPA the way the container does: the same index.html for
 * every route (single-page output), with the deploy-time API URL injected into
 * `window.__SHOGO_ENV__` exactly as apps/mobile/docker/shogo-runtime-env.sh does
 * at container start — the build bakes no URL, and the API port is not always
 * 8002 on the machine running this.
 */
function serveDist(): { stop: () => void; origin: string } {
  const index = readFileSync(join(DIST, 'index.html'), 'utf8').replace(
    '</head>',
    `<script>window.__SHOGO_ENV__=${JSON.stringify({ appEnv: 'development', apiUrl: API })};</script></head>`,
  )
  const server = Bun.serve({
    port: PORT,
    fetch(req) {
      const path = join(DIST, decodeURIComponent(new URL(req.url).pathname))
      if (existsSync(path) && statSync(path).isFile()) {
        const body = basename(path) === 'index.html' ? index : readFileSync(path)
        return new Response(body, {
          headers: { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' },
        })
      }
      return new Response(index, { headers: { 'content-type': TYPES['.html'] } })
    },
  })
  return { stop: () => server.stop(true), origin: `http://localhost:${PORT}` }
}

/**
 * Wait for the slide's own text. The rotating composer placeholder is not a
 * readiness signal (it cycles "Ask Shogo…", "Message", …), so the proof that the
 * chat is up is the transcript this slide is supposed to show.
 */
async function waitForChat(page: Page, expect: string[], where: string): Promise<void> {
  if (expect.length === 0) return
  try {
    await page.waitForFunction(
      (text) => {
        const body = document.body.innerText
        return text.every((t) => body.includes(t))
      },
      expect,
      { timeout: 30_000 },
    )
  } catch {
    const body = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 400)
    throw new Error(`${where}: the chat never showed ${JSON.stringify(expect)}.\n  on screen: ${body}`)
  }
}

async function shoot(page: Page, file: string): Promise<void> {
  // A seeded transcript fades in on its own Animated timeline (~0.4 s) and the
  // first frame after the text appears catches it half-transparent — the whole
  // chat reads grey. Settle before shooting; the page is static after this.
  await page.waitForTimeout(900)
  await page.evaluate(() => document.fonts?.ready)
  await page.evaluate(async () => {
    await Promise.all(Array.from(document.images).map((img) => img.decode().catch(() => {})))
  })
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))),
  )
  mkdirSync(dirname(file), { recursive: true })
  await page.screenshot({ path: file, type: 'png' })
}

/** Scroll the transcript (the app's own scroll container) to its first message. */
async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scroller = [...document.querySelectorAll<HTMLElement>('div')].find((el) => {
      const style = getComputedStyle(el)
      return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 40
    })
    scroller?.scrollTo({ top: 0 })
  })
  await page.waitForTimeout(250)
}

/**
 * Open the buddy sheet the way a person does: the header buddy → "Change
 * avatar". The phone header has one pressable with that label; a wide layout has
 * two (the sidebar avatar carries the same label), and the header is the wide
 * one, so the widest match is the header — the sidebar menu has no "Change
 * avatar" and would fail the wait below. The sheet's title exists only inside
 * the sheet, so a click that misses fails instead of photographing the chat.
 */
async function openBuddySheet(page: Page): Promise<void> {
  const candidates = page.locator('[aria-label*="profile and settings" i]')
  const count = await candidates.count()
  if (!count) throw new Error('buddy: no header buddy button ("… profile and settings")')
  let header = 0
  let widest = 0
  for (let i = 0; i < count; i++) {
    const box = await candidates.nth(i).boundingBox()
    if (box && box.width > widest) {
      widest = box.width
      header = i
    }
  }
  await candidates.nth(header).click({ force: true })
  await page.getByText('Change avatar', { exact: false }).first().click({ timeout: 10_000 })
  await page.waitForFunction(() => document.body.innerText.includes('Dress up your Shogo'), undefined, {
    timeout: 15_000,
  })
}

/**
 * Open the folded work log, so a slide that sells "it did the work" shows the
 * rows. Integration calls fold twice ("Worked for 38s" → "Used 2 integration
 * tools" → the rows), so the second group is opened when it is there. Each click
 * has to change what is on screen — an expand that silently misses would ship the
 * folded row the slide claims is open.
 */
async function expandWorkLog(page: Page, where: string): Promise<void> {
  const textLength = () => page.evaluate(() => document.body.innerText.length)
  const openOnce = async (name: RegExp) => {
    const toggle = page.getByText(name).first()
    if (!(await toggle.count())) return false
    const before = await textLength()
    // Not `force`: the row animates in, and a forced click lands on the position
    // it had before the animation — the expand silently missed that way.
    await toggle.click({ timeout: 10_000 })
    await page
      .waitForFunction((n) => document.body.innerText.length > n, before, { timeout: 5_000 })
      .catch(() => undefined)
    return (await textLength()) > before
  }

  if (!(await openOnce(/^Worked for /))) throw new Error(`${where}: the "Worked for …" row did not open`)
  await openOnce(/^Used \d+ integration tool/)
}

/** Any web-only affordance on screen makes the shot unusable. */
async function assertNoWebOnlyUi(page: Page, where: string): Promise<void> {
  const body = await page.evaluate(() => document.body.innerText)
  const found = WEB_ONLY_UI.filter((needle) => body.includes(needle))
  if (found.length) {
    throw new Error(`${where}: web-only UI on screen (${found.join(', ')}) — points the capture at native UI, not at this`)
  }
}

async function captureDevice(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  origin: string,
  name: string,
  device: Device,
  seed: Seed,
): Promise<string[]> {
  const store = device.store
  const order = spec.storeOrder[store].map((id) => {
    const slide = byId.get(id)
    if (!slide) throw new Error(`storeOrder names slide "${id}" which is not in slides`)
    return slide
  })

  const context: BrowserContext = await browser.newContext({
    viewport: viewportFor(device),
    deviceScaleFactor: device.scale,
    colorScheme: 'dark',
    hasTouch: true,
    isMobile: true,
  })
  // First-run state, written where the app writes it (AsyncStorage is
  // localStorage on web): no saved browser profile, no clicks through setup.
  await context.addInitScript((state: Record<string, string>) => {
    for (const [key, value] of Object.entries(state)) localStorage.setItem(key, value)
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style')
      // A browser scrollbar is not part of the app, and it is 5 px of the frame.
      style.textContent = '::-webkit-scrollbar{display:none!important}html{scrollbar-width:none!important}'
      document.head.appendChild(style)
    })
  }, seed.browserState ?? {})

  const shot: string[] = []
  try {
    const page = await context.newPage()
    await page.setViewportSize(viewportFor(device))
    // Sign in before following a deep link. Local mode signs a fresh browser in
    // from the shell, but a cold load of /agent races it: /api/workspaces 401s
    // once, that failure sticks, and the slide renders the empty shell with only
    // the clock in it. Landing on "/" first — and waiting until the shell has
    // listed its workspaces — is what a real browser does on any visit after the
    // first, so the deep link is what actually opens the chat.
    const workspacesListed = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/workspaces' && res.status() === 200,
      { timeout: 90_000 },
    )
    await page.goto(`${origin}/`, { waitUntil: 'load' })
    await page.waitForFunction(
      async (apiUrl: string) => {
        const res = await fetch(`${apiUrl}/api/auth/get-session`, { credentials: 'include' })
        const body = await res.json().catch(() => null)
        return Boolean(body?.session ?? body?.user)
      },
      API,
      { timeout: 60_000 },
    )
    await workspacesListed
    for (const slide of order) {
      if (slide.kind === 'hero') continue
      const where = `${name}/${slide.id}`
      const chat = seed.chats[slide.id] ?? seed.chats[slide.chat ?? '']
      if (!chat) throw new Error(`${where}: no seeded chat and no documented way to open the screen`)
      const url = `${origin}/agent?chatSessionId=${chat}&workspace=${seed.workspaceId}`
      // A slide reached by a click waits for the chat it opens over first, then
      // clicks; the sheet's own text proves the click worked.
      const host = slide.chat ? byId.get(slide.chat) : undefined
      const open = async () => {
        await page.goto(url, { waitUntil: 'load' })
        if (host) await waitForChat(page, host.expect ?? [], where)
      }
      try {
        await open()
      } catch {
        // The first load of a route can still land before the app has a session in
        // hand; by now it does, so one reload settles it. A second failure is real.
        await open()
      }
      if (slide.id === 'buddy') await openBuddySheet(page)
      await waitForChat(page, slide.expect ?? [], where)
      if (slide.expand) await expandWorkLog(page, where)
      if (slide.scroll === 'top') await scrollToTop(page)
      await assertNoWebOnlyUi(page, where)
      await shoot(page, join(CAPTURES, device.capture, `${slide.id}.png`))
      shot.push(`${name}/${slide.id}.png`)
    }
    await page.close()
  } finally {
    await context.close()
  }
  return shot
}

export function parseArgs(argv: string[]): { only: string[] } {
  return { only: argv.map((a) => a.replace(/^--?/, '')) }
}

async function main() {
  if (!existsSync(join(DIST, 'index.html'))) {
    throw new Error(`no web build at ${DIST} — run \`bun run store-assets:web\` first`)
  }
  if (!existsSync(SEED_FILE)) {
    throw new Error(`no seed at ${SEED_FILE} — run \`bun run store-assets:seed\` against a local-mode stack first`)
  }
  const seed: Seed = JSON.parse(readFileSync(SEED_FILE, 'utf8'))
  const { only } = parseArgs(process.argv.slice(2))
  const devices = Object.keys(spec.devices).filter((d) => only.length === 0 || only.includes(d))
  if (devices.length === 0) throw new Error(`no such device: ${only.join(', ')}`)
  if (seed.api.replace(/\/$/, '') !== API) {
    console.warn(`[store-assets:capture] seed was written against ${seed.api}, capturing against ${API}`)
  }

  const server = serveDist()
  const browser = await chromium.launch()
  const done: string[] = []
  try {
    for (const name of devices) {
      const shot = await captureDevice(browser, server.origin, name, spec.devices[name], seed)
      done.push(...shot.map((f) => `  ${f}`))
      console.log(`[store-assets:capture] ${name}: ${shot.length} slide(s)`)
    }
  } finally {
    await browser.close()
    server.stop()
  }
  console.log(`[store-assets:capture] ${done.length} capture(s) in ${CAPTURES}:`)
  for (const line of done) console.log(line)
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(`[store-assets:capture] ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  })
}
