// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The store set has hard limits: a wrong pixel size or an eleventh slot is a
 * rejection at upload, not a style note. These tests check the spec in
 * slides.json and, when the PNGs are present, the files themselves.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from './render'
import { SLIDE_SEEDS } from './seed'
import { WEB_ONLY_UI, viewportFor } from './capture'

const HERE = dirname(fileURLToPath(import.meta.url))

interface Device {
  width: number
  height: number
  scale: number
  statusBar: number
  store: 'ios' | 'play'
  capture: string
  head: string
  bezel: string
  radius: string
}
interface Slide {
  id: string
  kind: 'hero' | 'capture'
  headline: string
  spare?: boolean
  screen?: string
  component?: string
  /** How the capture flow reaches a screen that has no seeded chat. */
  open?: string
  /** The seeded chat a slide with no chat of its own opens over. */
  chat?: string
  /** Text the capture asserts before it shoots. */
  expect?: string[]
  note?: string
}
interface SlidesFile {
  devices: Record<string, Device>
  slides: Slide[]
  storeOrder: Record<'ios' | 'play', string[]>
  blocked: Array<{ id: string; reason: string }>
  featureGraphic: { file: string; width: number; height: number; dir: string }
}

const spec: SlidesFile = JSON.parse(readFileSync(join(HERE, 'slides.json'), 'utf8'))
const byId = new Map(spec.slides.map((s) => [s.id, s]))

/** App Store Connect / Play console limits, per device slot. */
const STORE_SLOTS: Record<string, { width: number; height: number; max: number }> = {
  'ios-6.9': { width: 1290, height: 2796, max: 10 },
  'ipad-13': { width: 2064, height: 2752, max: 10 },
  'play-phone': { width: 1080, height: 1920, max: 8 },
}

function pngSize(path: string): { width: number; height: number } {
  const buf = readFileSync(path)
  if (buf.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${path} is not a PNG`)
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

describe('store-assets spec', () => {
  test('every device renders at the size its store requires', () => {
    expect(Object.keys(spec.devices).sort()).toEqual(Object.keys(STORE_SLOTS).sort())
    for (const [name, device] of Object.entries(spec.devices)) {
      const slot = STORE_SLOTS[name]
      expect({ name, width: device.width, height: device.height }).toEqual({ name, width: slot.width, height: slot.height })
      // A capture's own size differs from the canvas (1290×2796 phone inside a
      // 1290×2796 slide), so the capture folder name is the only thing tied to
      // the simulator, not the canvas.
      expect(device.capture).toBe(name)
      expect(device.store === 'ios' || device.store === 'play').toBe(true)
    }
  })

  test('each store gets no more slides than it accepts, in the approved order', () => {
    for (const [store, order] of Object.entries(spec.storeOrder)) {
      const max = store === 'ios' ? 10 : 8
      expect(order.length).toBeGreaterThan(0)
      expect(order.length).toBeLessThanOrEqual(max)
      expect(new Set(order).size).toBe(order.length)
      for (const id of order) expect(byId.has(id)).toBe(true)
      for (const id of order) expect(byId.get(id)!.spare).toBeUndefined()
    }
  })

  test('both stores open on the buddy hero', () => {
    expect(byId.get(spec.storeOrder.ios[0])!.kind).toBe('hero')
    expect(byId.get(spec.storeOrder.play[0])!.kind).toBe('hero')
  })

  test('every non-hero slide says which real screen a capture shows', () => {
    for (const slide of spec.slides) {
      if (slide.kind === 'hero') continue
      expect({ id: slide.id, screen: !!slide.screen }).toEqual({ id: slide.id, screen: true })
      expect({ id: slide.id, component: !!slide.component }).toEqual({ id: slide.id, component: true })
      expect(slide.component).toMatch(/^(apps\/mobile\/)?(components|app)\//)
    }
  })

  test('spares are marked as such and stay out of the order', () => {
    const inOrder = new Set([...spec.storeOrder.ios, ...spec.storeOrder.play])
    for (const slide of spec.slides) {
      if (!slide.spare) continue
      expect({ id: slide.id, inOrder: inOrder.has(slide.id) }).toEqual({ id: slide.id, inOrder: false })
      expect(slide.headline.trim().length).toBeGreaterThan(0)
    }
  })

  test('a slide held out of the set says why, and is not in the order', () => {
    // Nothing is dropped silently: the reason is what the next re-shoot needs.
    for (const hold of spec.blocked) {
      expect({ id: hold.id, known: byId.has(hold.id) }).toEqual({ id: hold.id, known: true })
      expect(hold.reason.length).toBeGreaterThan(40)
      for (const order of Object.values(spec.storeOrder)) expect(order).not.toContain(hold.id)
    }
  })

  test('the feature graphic is Play’s 1024×500', () => {
    expect(spec.featureGraphic.width).toBe(1024)
    expect(spec.featureGraphic.height).toBe(500)
    expect(spec.featureGraphic.dir).toBe('play')
  })

  test('every slide in the store order is reachable by the capture run', () => {
    // A slide whose screen the seed cannot produce is the bug QA found on the
    // first round (build named a preview pane, trip a generate-image widget):
    // the capture run then shoots something other than what the README claims.
    // A screen with no chat behind it has to say how the flow opens it instead.
    const seedSrc = readFileSync(join(HERE, 'seed.ts'), 'utf8')
    const seeded = new Set([...seedSrc.matchAll(/^ {4}id: '([a-z]+)',$/gm)].map((m) => m[1]))
    expect(seeded.size).toBeGreaterThan(0)
    for (const order of Object.values(spec.storeOrder)) {
      for (const id of order) {
        const slide = byId.get(id)!
        if (slide.kind === 'hero') continue
        const reachable = seeded.has(id) ? true : (slide.open ?? '').length > 20 && (!slide.chat || seeded.has(slide.chat))
        expect({ id, reachable }).toEqual({ id, reachable: true })
      }
    }
  })

  test('the documented device flags pick those devices, not all of them', () => {
    // README: `bun run store-assets --ios-6.9 --play-phone`. A leading `--` used
    // to read as "not a device name", so the run quietly rendered every device.
    expect(parseArgs(['--ios-6.9', '--play-phone'])).toEqual({ smoke: false, only: ['ios-6.9', 'play-phone'] })
    expect(parseArgs(['ios-6.9'])).toEqual({ smoke: false, only: ['ios-6.9'] })
    expect(parseArgs(['--smoke'])).toEqual({ smoke: true, only: [] })
    expect(parseArgs([])).toEqual({ smoke: false, only: [] })
  })

  test('each device captures the screen minus its status bar, in whole pixels', () => {
    // The capture is a browser viewport; the frame draws the status bar in the
    // gap. A fractional viewport is rounded by the browser and the render then
    // comes out a pixel off at the store's exact size, so both halves of the
    // split have to land on whole pixels.
    for (const [name, device] of Object.entries(spec.devices)) {
      expect({ name, statusBar: device.statusBar > 0 }).toEqual({ name, statusBar: true })
      expect({ name, barFits: device.statusBar < device.height / 4 }).toEqual({ name, barFits: true })
      expect({ name, scaled: device.scale >= 2 }).toEqual({ name, scaled: true })
      expect({ name, width: device.width % device.scale }).toEqual({ name, width: 0 })
      expect({ name, height: device.height % device.scale }).toEqual({ name, height: 0 })
      const viewport = viewportFor(device)
      expect({ name, ...viewport }).toEqual({
        name,
        width: device.width / device.scale,
        height: (device.height - device.statusBar) / device.scale,
      })
      expect({ name, whole: Number.isInteger(viewport.width) && Number.isInteger(viewport.height) }).toEqual({
        name,
        whole: true,
      })
    }
  })

  test('every slide in the order is asserted before it is shot', () => {
    // A capture run that shoots whatever is on screen lands on the previous
    // chat, a loading skeleton or the home screen, and nothing notices. Every
    // slide states the text that proves its own screen is up.
    for (const order of Object.values(spec.storeOrder)) {
      for (const id of order) {
        const slide = byId.get(id)!
        if (slide.kind === 'hero') {
          expect({ id, hasExpect: slide.expect }).toEqual({ id, hasExpect: undefined })
          continue
        }
        expect({ id, asserted: (slide.expect ?? []).length }).not.toEqual({ id, asserted: 0 })
      }
    }
  })

  test('the capture run refuses web-only UI', () => {
    // Apple 2.3.3 / Play: the screenshots must show the app. A react-native-web
    // build carries a few things the native app does not (EZ voice mode, install
    // banners), so capture.ts fails the slide when one is on screen.
    expect(WEB_ONLY_UI.length).toBeGreaterThan(2)
    expect(WEB_ONLY_UI).toContain('Tap to talk')
    expect(WEB_ONLY_UI.some((needle) => /Install/i.test(needle))).toBe(true)
    const src = readFileSync(join(HERE, 'capture.ts'), 'utf8')
    expect(src).toContain('assertNoWebOnlyUi(page, where)')
  })

  test('one capture path: the Maestro flow is gone', () => {
    // Two capture sources drifted apart once already (a slider flow that no
    // agent machine could run, plus a renderer). Web is the only one now.
    expect(existsSync(join(HERE, '..', '.maestro', 'store-captures.yaml'))).toBe(false)
    const workflow = readFileSync(join(HERE, '..', '..', '..', '.github', 'workflows', 'store-captures.yml'), 'utf8')
    expect(workflow).toContain('capture.ts')
    // `ubuntu-latest` is 26.04 now, and Playwright 1.58 ships no deps script for
    // it: `playwright install --with-deps` exits 1 and the job never captures.
    expect(workflow).toContain('ubuntu-24.04')
    expect(workflow).not.toContain('ubuntu-latest')
    expect(workflow.toLowerCase()).not.toContain('maestro')
    expect(workflow.toLowerCase()).not.toContain('macos-')
    // A workflow that only runs on `workflow_dispatch` cannot be exercised
    // before it reaches the default branch, so the paths-filtered PR run is
    // what proves it works. Without this it merges unproven.
    expect(workflow).toContain('pull_request:')
    const readme = readFileSync(join(HERE, 'README.md'), 'utf8')
    expect(readme).toContain('store-assets:capture')
    expect(readme.toLowerCase()).not.toContain('maestro')
  })
})

describe('rendered store assets', () => {
  for (const [name, slot] of Object.entries(STORE_SLOTS)) {
    const dir = join(HERE, 'captures', name)

    // The captures are committed, so this one always runs: a capture at the
    // wrong size means the browser viewport was wrong and every slide from it is
    // off by the same pixels at upload.
    test(`${name}: every capture is the screen minus the status bar`, () => {
      const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.png')) : []
      expect(files.length).toBeGreaterThan(0)
      const expected = { width: slot.width, height: slot.height - spec.devices[name].statusBar }
      for (const file of files.sort()) {
        expect({ file, ...pngSize(join(dir, file)) }).toEqual({ file, ...expected })
      }
    })
  }

  for (const [name, slot] of Object.entries(STORE_SLOTS)) {
    const dir = join(HERE, 'out', name)
    const captureDir = join(HERE, 'captures', name)
    const expected = spec.storeOrder[spec.devices[name].store]
    const hasCaptures =
      existsSync(captureDir) && readdirSync(captureDir).some((f) => f.endsWith('.png'))

    // Skipped, not passed, while the captures do not exist: a test that returns
    // early reports success and hides the fact that nothing was rendered.
    test.skipIf(!hasCaptures)(`${name}: out/ is a complete set at ${slot.width}×${slot.height}`, () => {
      // Captures on disk mean the render was due, so a missing set is a failure.
      expect({ device: name, rendered: existsSync(dir) }).toEqual({ device: name, rendered: true })
      const files = readdirSync(dir).filter((f) => f.endsWith('.png')).sort()
      expect(files).toEqual(expected.map((_, i) => `${String(i + 1).padStart(2, '0')}.png`))
      expect(files.length).toBeLessThanOrEqual(slot.max)
      for (const file of files) {
        expect({ file, ...pngSize(join(dir, file)) }).toEqual({ file, width: slot.width, height: slot.height })
      }
    })
  }

  for (const [name, slot] of Object.entries(STORE_SLOTS)) {
    test(`${name}: the committed hero render is ${slot.width}×${slot.height}`, () => {
      // Slide 1 needs no capture either, so like the feature graphic it is
      // checked on every checkout — the whole per-device set above only runs
      // once captures land, and a wrong or missing hero PNG would sit in the
      // repo unchecked until then.
      const file = join(HERE, 'out', name, '01.png')
      expect({ file: `${name}/01.png`, exists: existsSync(file) }).toEqual({ file: `${name}/01.png`, exists: true })
      expect(pngSize(file)).toEqual({ width: slot.width, height: slot.height })
    })
  }

  test('play: the feature graphic is 1024×500', () => {
    // No capture feeds this one, so it is rendered on every checkout: a missing
    // or wrong-sized feature graphic is a real failure, never a skip.
    const file = join(HERE, 'out', spec.featureGraphic.dir, `${spec.featureGraphic.file}.png`)
    expect(existsSync(file)).toBe(true)
    expect(pngSize(file)).toEqual({ width: 1024, height: 500 })
  })

  for (const [name, slot] of Object.entries(STORE_SLOTS)) {
    test(`${name}: the contact sheet carries the whole set`, () => {
      // The strip is what the card thread and the reviewer look at, and it is
      // rendered by the same run as `out/` — a sheet that lags the slides is how
      // a stale slide gets approved as if it were current.
      const file = join(HERE, 'contact', `${name}.png`)
      expect({ file: `contact/${name}.png`, exists: existsSync(file) }).toEqual({ file: `contact/${name}.png`, exists: true })
      const { width, height } = pngSize(file)
      // One row of portrait slides: wider than a single slide, far shorter than
      // one. A single tile means the run stopped before it rendered the set.
      expect({ name, widerThanOneSlide: width > slot.width }).toEqual({ name, widerThanOneSlide: true })
      expect({ name, shorterThanOneSlide: height < slot.height }).toEqual({ name, shorterThanOneSlide: true })
    })
  }

  test('the hero art is the matted cut-out, not a full-page render', () => {
    // Slide 1 composites this PNG on the slide's own background, which is how
    // the studio floor shadow and light halo stay out of the frame: only a
    // transparent cut-out can do that, and only the cut-out is small enough to
    // keep the 30 MB PNG set out of the repo.
    const hero = join(HERE, 'assets', 'buddy-hero.png')
    expect(existsSync(hero)).toBe(true)
    const buf = readFileSync(hero)
    expect(buf.length).toBeLessThan(1_500_000)
    const { width, height } = pngSize(hero)
    expect(height).toBeGreaterThanOrEqual(1200)
    // A standing buddy: taller than it is wide.
    expect(height).toBeGreaterThan(width * 1.5)
  })
})

describe('the seeded replies agree with themselves', () => {
  // A store screenshot is a claim about the product, and a reply that says
  // "moved the dentist to Thu 4:00" above a table reading "Dentist 4:30" is a
  // self-contradiction a reviewer sees in one second (QA, SHO-645 round 2).
  // These hold every seeded reply's prose to its own table and to the tool call
  // that produced it, so the whole class cannot come back one slide at a time.
  interface Part {
    type: string
    toolName?: string
    input?: Record<string, unknown>
  }
  const assistantReplies = SLIDE_SEEDS.flatMap((slide) =>
    slide.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => ({ slide: slide.id, text: message.text, parts: message.parts as Part[] | undefined })),
  )

  const LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  const FULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
  /** `Thursday 10:00` and `Thu 4:30` both name a day and a time. */
  const dayTime = /(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\d{1,2}:\d{2})/g
  const labelOf = (day: string): string => {
    const full = FULL.findIndex((name) => name.toLowerCase() === day.toLowerCase())
    if (full >= 0) return LABELS[full]
    return LABELS.find((label) => label.toLowerCase() === day.slice(0, 3).toLowerCase()) ?? day
  }
  const timeOf = (when: Date): string => {
    const hours = when.getUTCHours() % 12
    return `${hours === 0 ? 12 : hours}:${String(when.getUTCMinutes()).padStart(2, '0')}`
  }
  /** The `| Day | … |` rows of a reply, keyed by day. */
  const rowsByDay = (text: string): Map<string, string> => {
    const rows = new Map<string, string>()
    for (const line of text.split('\n')) {
      if (!line.startsWith('|')) continue
      const cells = line.split('|').map((cell) => cell.trim())
      if (cells.length < 3 || !LABELS.includes(cells[1])) continue
      rows.set(cells[1], cells.slice(2).join(' · '))
    }
    return rows
  }

  test('a day and time a reply promises is the one in its own table', () => {
    for (const reply of assistantReplies) {
      const rows = rowsByDay(reply.text)
      if (rows.size === 0) continue
      const prose = reply.text.split('\n').filter((line) => !line.startsWith('|')).join(' ')
      for (const [, day, time] of prose.matchAll(dayTime)) {
        const label = labelOf(day)
        // A time the prose only reports (a call booked elsewhere) is still a
        // schedule claim if that day has a row.
        const row = rows.get(label)
        if (!row) continue
        expect({ slide: reply.slide, day: label, time, row }).toEqual({
          slide: reply.slide,
          day: label,
          time,
          row: expect.stringContaining(time),
        })
      }
    }
  })

  test('the calendar call behind a reply lands on the day and time the reply names', () => {
    for (const reply of assistantReplies) {
      const calls = (reply.parts ?? []).filter(
        (part) => part.type === 'dynamic-tool' && part.toolName?.includes('googlecalendar__') && part.input?.start,
      )
      for (const call of calls) {
        const iso = String(call.input?.start)
        const when = new Date(iso)
        const label = LABELS[(when.getUTCDay() + 6) % 7]
        const named = [...reply.text.matchAll(dayTime)].map(([, day, time]) => ({ day: labelOf(day), time }))
        expect({ slide: reply.slide, call: call.toolName, iso, named }).toEqual({
          slide: reply.slide,
          call: call.toolName,
          iso,
          named: expect.arrayContaining([{ day: label, time: timeOf(when) }]),
        })
      }
    }
  })

  test('an event a reply says it moved appears in exactly one day', () => {
    for (const reply of assistantReplies) {
      const rows = rowsByDay(reply.text)
      if (rows.size === 0) continue
      for (const [, event] of reply.text.matchAll(/I moved the ([\w ]{2,30}?) to /g)) {
        const days = [...rows].filter(([, cells]) => cells.toLowerCase().includes(event.toLowerCase()))
        const found = { slide: reply.slide, event, days: days.map(([day]) => day) }
        // The old slot must be gone from the table, or the screenshot shows the
        // same meeting twice and the "moved" sentence reads as a lie.
        expect(found).toEqual({ slide: reply.slide, event, days: [expect.any(String)] })
      }
    }
  })

  test('a time the prose gives for no day is one the table still shows', () => {
    // The loose half of the first test: a bare `H:MM` left in prose after the
    // `Day H:MM` pairs are read out is a claim the table has to back, so a typo
    // cannot hide behind a day label that has no row.
    for (const reply of assistantReplies) {
      const rows = rowsByDay(reply.text)
      if (rows.size === 0) continue
      const table = [...rows.values()].join(' ')
      const prose = reply.text
        .split('\n')
        .filter((line) => !line.startsWith('|'))
        .join(' ')
        .replace(dayTime, '')
      for (const [time] of prose.matchAll(/\b(\d{1,2}:\d{2})\b/g)) {
        expect({ slide: reply.slide, time, shown: table.includes(time) }).toEqual({
          slide: reply.slide,
          time,
          shown: true,
        })
      }
    }
  })
})

describe('the documented run builds the app the capture needs', () => {
  const REPO = join(HERE, '..', '..', '..')
  const scripts = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).scripts as Record<string, string>

  test('store-assets:web exports in local mode against the seeded API', () => {
    // Two ways this silently shipped a hub-less bundle: `bun --cwd … run build`
    // prints the script list and exits 0 without building, and a plain
    // `expo export` has no API URL to sign in against, so every deep link lands
    // on an empty shell. Both are caught here rather than in a 45-minute CI run.
    const script = scripts['store-assets:web'] ?? ''
    expect(script).toContain('EXPO_PUBLIC_LOCAL_MODE=true')
    expect(script).toContain('EXPO_PUBLIC_API_URL')
    expect(script).toMatch(/bun run web:build$/)
  })

  test('store-captures.sh kills its throwaway API even when a shot fails', () => {
    // A run that dies before the tail-end kill leaves a listener holding the
    // seeded database, and the next run's `db push` then collides with it.
    const script = readFileSync(join(REPO, 'scripts', 'ci', 'store-captures.sh'), 'utf8')
    expect(script).toContain('trap cleanup EXIT')
    const cleanup = script.slice(script.indexOf('cleanup()'), script.indexOf('trap cleanup EXIT'))
    expect(cleanup).toContain('api.pid')
    expect(cleanup).toContain('kill')
  })
})
