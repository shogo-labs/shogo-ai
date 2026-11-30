// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Render the store slides from raw native captures.
 *
 *   bun run store-assets          # every device in slides.json storeOrder
 *   bun run store-assets --ios-6.9 --play-phone
 *   bun run store-assets --smoke  # slide 1 + feature graphic only (check the frame)
 *
 * Input:  captures/<device>/<slide id>.png   (native simulator/emulator
 *         screenshots, written by .github/workflows/store-captures.yml;
 *         `bun run store-assets:seed` + the Maestro flow reproduce them)
 * Output: out/<device>/NN.png in store order, plus out/play/feature-graphic.png
 *
 * A capture the app never produced is a hard error: the whole point of the set
 * is that every phone screen is real, so this never falls back to a drawing.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium, type Browser } from '@playwright/test'

const HERE = dirname(fileURLToPath(import.meta.url))
const FRAMES = pathToFileURL(join(HERE, 'frames.html')).href
const CAPTURES = join(HERE, 'captures')
const OUT = join(HERE, 'out')

interface Device {
  width: number
  height: number
  head: string
  bezel: string
  radius: string
  store: 'ios' | 'play'
  capture: string
}

interface Slide {
  id: string
  kind: 'hero' | 'capture'
  headline: string
  spare?: boolean
  fallback?: string
  screen?: string
  component?: string
}

interface SlidesFile {
  devices: Record<string, Device>
  slides: Slide[]
  storeOrder: Record<'ios' | 'play', string[]>
  featureGraphic: { file: string; width: number; height: number; dir: string }
}

const spec: SlidesFile = JSON.parse(readFileSync(join(HERE, 'slides.json'), 'utf8'))
const byId = new Map(spec.slides.map((s) => [s.id, s]))

/** PNG intrinsic size, straight out of the IHDR chunk. */
export function pngSize(path: string): { width: number; height: number } {
  const buf = readFileSync(path)
  if (buf.toString('latin1', 1, 4) !== 'PNG') throw new Error(`${path} is not a PNG`)
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** Store order for a device, honouring a slide's fallback when its capture is missing. */
export function orderFor(device: string): Slide[] {
  const store = spec.devices[device].store
  const order = [...spec.storeOrder[store]]
  return order.map((id) => {
    const slide = byId.get(id)
    if (!slide) throw new Error(`storeOrder names slide "${id}" which is not in slides`)
    const capture = join(CAPTURES, spec.devices[device].capture, `${id}.png`)
    if (slide.kind === 'capture' && !existsSync(capture) && slide.fallback) {
      const alt = byId.get(slide.fallback)
      if (!alt) throw new Error(`slide "${id}" falls back to unknown "${slide.fallback}"`)
      console.warn(`[store-assets] ${device}: no capture for "${id}", using spare "${alt.id}"`)
      return alt
    }
    return slide
  })
}

async function shoot(
  browser: Browser,
  file: string,
  device: Device,
  query: Record<string, string>,
): Promise<string> {
  const page = await browser.newPage({
    viewport: { width: device.width, height: device.height },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
  })
  try {
    const url = `${FRAMES}?${new URLSearchParams(query).toString()}`
    await page.goto(url, { waitUntil: 'load' })
    await page.evaluate(() => document.fonts.ready)
    await page.evaluate(async () => {
      await Promise.all(
        Array.from(document.images).map((img) => (img.complete ? img.decode().catch(() => {}) : img.decode().catch(() => {}))),
      )
    })
    // layout() runs on load and on fonts.ready; one frame is enough to settle it.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))))
    mkdirSync(dirname(file), { recursive: true })
    await page.screenshot({ path: file, type: 'png' })
  } finally {
    await page.close()
  }
  const { width, height } = pngSize(file)
  if (width !== device.width || height !== device.height) {
    throw new Error(`${file} came out ${width}×${height}, expected ${device.width}×${device.height}`)
  }
  return `${width}×${height}`
}

const FLAGS = new Set(['--smoke'])

/**
 * `--smoke` is the only flag. Every other argument is a device name, with or
 * without `--`: the README documents `--ios-6.9`, and treating a leading `--`
 * as "not a device" silently rendered all three devices instead.
 */
export function parseArgs(argv: string[]): { smoke: boolean; only: string[] } {
  return {
    smoke: argv.includes('--smoke'),
    only: argv.filter((a) => !FLAGS.has(a)).map((a) => a.replace(/^--?/, '')),
  }
}

async function main() {
  const { smoke, only } = parseArgs(process.argv.slice(2))
  const devices = Object.keys(spec.devices).filter((d) => only.length === 0 || only.includes(d))
  if (devices.length === 0) throw new Error(`no such device: ${only.join(', ')}`)

  const browser = await chromium.launch()
  const captured: string[] = []
  try {
    for (const name of devices) {
      const device = spec.devices[name]
      const order = smoke ? orderFor(name).filter((s) => s.kind === 'hero') : orderFor(name)
      const missing = order.filter((s) => s.kind === 'capture' && !existsSync(join(CAPTURES, device.capture, `${s.id}.png`)))
      if (missing.length) {
        throw new Error(
          `[store-assets] ${name}: ${missing.length} capture(s) missing under captures/${device.capture}/ — ` +
            `${missing.map((s) => s.id).join(', ')}.\n` +
            `Native captures come from .github/workflows/store-captures.yml (workflow_dispatch), ` +
            `or run the Maestro flow locally against a booted simulator/emulator.`,
        )
      }

      for (const [index, slide] of order.entries()) {
        const file = join(OUT, name, `${String(index + 1).padStart(2, '0')}.png`)
        let size: string
        if (slide.kind === 'hero') {
          size = await shoot(browser, file, device, { slide: 'hero' })
        } else {
          const capture = join(CAPTURES, device.capture, `${slide.id}.png`)
          const { width, height } = pngSize(capture)
          size = await shoot(browser, file, device, {
            slide: slide.id,
            headline: slide.headline,
            shot: pathToFileURL(capture).href,
            arw: String(width),
            arh: String(height),
            head: device.head,
            bezel: device.bezel,
            radius: device.radius,
          })
        }
        captured.push(`${name}/${String(index + 1).padStart(2, '0')}.png  ${slide.id.padEnd(8)} ${size}`)
      }
    }

    const fg = spec.featureGraphic
    const fgDevice = { width: fg.width, height: fg.height } as Device
    const fgOut = join(OUT, fg.dir, `${fg.file}.png`)
    captured.push(`play/${fg.file}.png  feature-graphic ${await shoot(browser, fgOut, fgDevice, { slide: 'feature' })}`)
  } finally {
    await browser.close()
  }

  console.log(`[store-assets] ${captured.length} slide(s):`)
  for (const line of captured) console.log(`  ${line}`)
  if (existsSync(CAPTURES)) {
    const extra = readdirSync(CAPTURES, { withFileTypes: true }).filter((d) => d.isDirectory())
    console.log(`[store-assets] captures read from ${CAPTURES} (${extra.map((d) => d.name).join(', ')})`)
  }
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
