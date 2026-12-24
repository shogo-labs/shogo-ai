// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-628: the buddy is the rendered 3D set, everywhere it shows.
 *
 * Two things the unit tests cannot see, both driven through the real web app:
 *
 *  - **A busy channel plays no animations.** Every list row is the preset's
 *    static head crop (`avatar.webp`), so opening a channel with a dozen agent
 *    authors must put zero loop files (`idle.webp`, `busy.webp`, …) on the page.
 *    This is the AC-4 gate: the buddy used to be a canvas per row, and the
 *    replacement must not become a dozen animated WebPs per row.
 *  - **The customiser is a 13-preset picker that persists.** An agent's
 *    profile ("Customize look") offers the 13 presets, picking one saves
 *    `{ preset }` on the agent, a reload comes back on the same buddy, and the
 *    channel's rows then wear that preset's head crop (AC-7, AC-2).
 *
 * The channel's agent rows are seeded straight into the stack's database
 * (`buddy-seed-messages.ts`), so the spec covers rendering without paying for
 * a dozen scripted agent runs.
 *
 * Locally:
 *   E2E_LOCAL_START_STACK=1 npx playwright test \
 *     --config e2e/local/playwright.config.ts --project=chromium buddy-presets
 */
import { execFileSync } from "child_process"
import { resolve } from "path"
import { expect, test, type Page } from "@playwright/test"
import { BUDDY_PRESET_IDS, BUDDY_PRESET_LABELS, BUDDY_ANIMS } from "../../packages/shared-app/src/buddy-assets"
import { LOCAL_API_BASE, openTeamHome } from "./helpers"
import { api, signInByApi } from "./team-nav-seed"

const REPO = resolve(__dirname, "../..")
const DATABASE_URL =
  process.env.E2E_LOCAL_DATABASE_URL ||
  `file:${resolve(REPO, process.env.E2E_LOCAL_DB || "test-results/e2e-local.db")}`

/** Every loop file name, so a stray one anywhere on the page is a failure. */
const LOOP_FILES = BUDDY_ANIMS.map((anim) => `${anim}.webp`)

const suffix = Date.now().toString(36)

/** Image sources currently in the document, so a failure says what was painted. */
async function imageSources(page: Page, selector: string): Promise<string[]> {
  return page
    .locator(`${selector} img`)
    .evaluateAll((nodes) => nodes.map((node) => (node as HTMLImageElement).currentSrc || (node as HTMLImageElement).src))
}

function seedAgentRows(workspaceId: string, conversationId: string, projectIds: string[]): number {
  const out = execFileSync(
    "bun",
    ["--no-env-file", resolve(__dirname, "buddy-seed-messages.ts"), workspaceId, conversationId, ...projectIds],
    { cwd: REPO, env: { ...process.env, DATABASE_URL }, encoding: "utf8" },
  )
  return JSON.parse(out.trim().split("\n").pop()!).count as number
}

test.describe("the buddy is the rendered 3D set", () => {
  test.describe.configure({ mode: "serial" })

  let page: Page
  let workspaceId: string
  let channelId: string
  const projectIds: string[] = []
  const agentNames = Array.from({ length: 12 }, (_, i) => `BuddyAgent${i + 1}${suffix}`)

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000)
    page = await browser.newPage()
    await page.setViewportSize({ width: 1440, height: 900 })
    await signInByApi(page)
    await openTeamHome(page)

    const workspaces = await api(page, "GET", "/api/workspaces")
    const rows = (workspaces.json?.items ?? workspaces.json?.data?.items ?? []) as Array<{ id: string; kind?: string }>
    workspaceId = rows.find((w) => w.kind !== "personal")?.id ?? ""
    expect(workspaceId, JSON.stringify(workspaces.json)).toBeTruthy()

    const session = await (await page.request.get(`${LOCAL_API_BASE}/api/auth/get-session`)).json().catch(() => null)
    for (const name of agentNames) {
      const created = await api(page, "POST", "/api/projects", {
        name,
        workspaceId,
        createdBy: session?.user?.id,
        tier: "starter",
        status: "draft",
        accessLevel: "anyone",
        schemas: [],
      })
      const id = created.json?.data?.id ?? created.json?.id
      expect(id, JSON.stringify(created.json)).toBeTruthy()
      projectIds.push(id)
    }

    const channel = await api(page, "POST", `/api/workspaces/${workspaceId}/conversations`, {
      name: `buddy-presets-${suffix}`,
      kind: "public",
    })
    channelId = channel.json?.conversation?.id
    expect(channelId, JSON.stringify(channel.json)).toBeTruthy()

    expect(seedAgentRows(workspaceId, channelId, projectIds)).toBe(projectIds.length)
  })

  test.afterAll(async () => {
    for (const id of projectIds) await page.request.delete(`${LOCAL_API_BASE}/api/projects/${id}`).catch(() => {})
    await page?.close()
  })

  test("a channel of agent authors shows static head crops and plays no loops", async () => {
    await page.goto(`/c/${channelId}`)
    // Every seeded row is on screen before anything is asserted about images.
    for (const name of agentNames) {
      await expect(page.getByText(name, { exact: false }).first()).toBeVisible({ timeout: 30_000 })
    }

    const avatars = page.locator('[data-testid="buddy-avatar"]')
    await expect(avatars).toHaveCount(agentNames.length)

    // A list row is always the head crop: no row plays a loop, at any state.
    const sources = await imageSources(page, '[data-testid="buddy-avatar"]')
    expect(sources.length, `avatar sources: ${sources.join(", ")}`).toBe(agentNames.length)
    for (const src of sources) expect(src, `avatar source ${src}`).toContain("avatar.webp")

    // Nothing on the page is a rendered loop while the channel is open.
    const all = await imageSources(page, "body")
    const loops = all.filter((src) => LOOP_FILES.some((file) => src.includes(`/${file}`)))
    expect(loops, `loops painted in a channel: ${loops.join(", ")}`).toEqual([])
  })

  test("the customiser picks one of the 13 presets, saves it, and every render site follows", async () => {
    const agentKey = `p:${projectIds[0]}`
    await page.goto(`/agents/${encodeURIComponent(agentKey)}`)
    await page.getByRole("button", { name: "Customize look" }).click({ timeout: 30_000 })

    const tiles = page.getByLabel("Buddies").getByRole("button")
    await expect(tiles).toHaveCount(BUDDY_PRESET_IDS.length)
    // The picker offers the whole set, in the order the package ships it.
    expect(await tiles.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")))).toEqual(
      BUDDY_PRESET_IDS.map((preset) => BUDDY_PRESET_LABELS[preset]),
    )

    // An agent nobody has customised already shows the preset generated from its
    // id, and picking the preset it is already on saves nothing — so pick another
    // one.
    const current = await page.getByLabel("Buddies").locator("[aria-selected='true']").getAttribute("aria-label")
    const [preset, label] = BUDDY_PRESET_IDS.map((id) => [id, BUDDY_PRESET_LABELS[id]] as const).find(
      ([, presetLabel]) => presetLabel !== current,
    )!
    await page.getByRole("button", { name: label, exact: true }).click()

    // The pick is stored as a preset id server-side, not only in the app cache.
    await expect
      .poll(
        async () => {
          const res = await api(page, "GET", `/api/workspaces/${workspaceId}/mentionables`)
          const agent = (res.json?.agents ?? []).find((row: any) => row.key === agentKey)
          return agent?.buddyLook?.preset ?? null
        },
        { timeout: 15_000 },
      )
      .toBe(preset)

    // A reload reads it back from the agent's card, so the picker comes up on the
    // same buddy (the sheet opens on the id-seeded preset until that read lands).
    await page.reload()
    await page.getByRole("button", { name: "Customize look" }).click({ timeout: 30_000 })
    await expect(page.getByLabel("Buddies").getByRole("button")).toHaveCount(BUDDY_PRESET_IDS.length)
    // The selected tile plays the idle loop; every other tile is its still.
    await expect
      .poll(async () => (await imageSources(page, "[aria-label='Buddies'] [aria-selected='true']")).join(","), { timeout: 30_000 })
      .toContain(`${preset}/idle.webp`)
    const otherLabel = BUDDY_PRESET_LABELS[preset === "classic" ? "kitty" : "classic"]
    const otherPreset = preset === "classic" ? "kitty" : "classic"
    const other = await imageSources(page, `[aria-label='${otherLabel}']`)
    expect(other.some((src) => src.includes(`${otherPreset}/still.webp`)), `unselected tile painted ${other.join(", ")}`).toBe(
      true,
    )

    // And the channel's list rows wear the new head crop, still without animating.
    await page.goto(`/c/${channelId}`)
    await expect
      .poll(
        async () =>
          (await imageSources(page, '[data-testid="buddy-avatar"]')).filter((src) => src.includes(`${preset}/avatar.webp`)).length,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0)
    const all = await imageSources(page, "body")
    const loops = all.filter((src) => LOOP_FILES.some((file) => src.includes(`/${file}`)))
    expect(loops, `loops painted in a channel: ${loops.join(", ")}`).toEqual([])
  })

  /**
   * SHO-739: the newest preset is the one whose assets and picker row are new, and
   * the generic case above deliberately picks "whichever preset is not current" —
   * so nothing pinned `tilak` end to end. This does: its tile saves the id
   * server-side, a reload comes back on it, and the channel row wears its head crop
   * while still painting no loop.
   */
  test("the newest preset, tilak, saves for an agent and follows through to the channel", async () => {
    const preset = "tilak"
    const label = BUDDY_PRESET_LABELS[preset]
    const agentKey = `p:${projectIds[projectIds.length - 1]}`
    await page.goto(`/agents/${encodeURIComponent(agentKey)}`)
    await page.getByRole("button", { name: "Customize look" }).click({ timeout: 30_000 })

    // Picking the preset it is already on saves nothing, so move it off first.
    const current = await page.getByLabel("Buddies").locator("[aria-selected='true']").getAttribute("aria-label")
    if (current === label) {
      await page.getByRole("button", { name: BUDDY_PRESET_LABELS.classic, exact: true }).click()
      await expect
        .poll(
          async () => {
            const res = await api(page, "GET", `/api/workspaces/${workspaceId}/mentionables`)
            const agent = (res.json?.agents ?? []).find((row: any) => row.key === agentKey)
            return agent?.buddyLook?.preset ?? null
          },
          { timeout: 15_000 },
        )
        .toBe("classic")
    }

    await page.getByRole("button", { name: label, exact: true }).click()

    // Stored as the preset id server-side, not only in the app cache.
    await expect
      .poll(
        async () => {
          const res = await api(page, "GET", `/api/workspaces/${workspaceId}/mentionables`)
          const agent = (res.json?.agents ?? []).find((row: any) => row.key === agentKey)
          return agent?.buddyLook?.preset ?? null
        },
        { timeout: 15_000 },
      )
      .toBe(preset)

    // A reload reads it back from the agent's card, and the selected tile plays
    // tilak's own idle loop rather than a neighbour's.
    await page.reload()
    await page.getByRole("button", { name: "Customize look" }).click({ timeout: 30_000 })
    await expect
      .poll(async () => (await imageSources(page, "[aria-label='Buddies'] [aria-selected='true']")).join(","), {
        timeout: 30_000,
      })
      .toContain(`${preset}/idle.webp`)

    // And the channel's row wears tilak's head crop, still without animating.
    await page.goto(`/c/${channelId}`)
    await expect
      .poll(
        async () =>
          (await imageSources(page, '[data-testid="buddy-avatar"]')).filter((src) => src.includes(`${preset}/avatar.webp`))
            .length,
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0)
    const all = await imageSources(page, "body")
    expect(
      all.filter((src) => LOOP_FILES.some((file) => src.includes(`/${file}`))),
      `loops painted in a channel: ${all.join(", ")}`,
    ).toEqual([])
  })

  test("the header buddy is decorative, never a control inside the profile button", async () => {
    // The companion header is one button ("… profile and settings") and the
    // buddy sits in it. An interactive buddy is a real `<button>` on web, so a
    // poke control there nests a button in a button: invalid HTML, a React
    // error in the log box, and — because that box covers the bottom of a phone
    // screen — a tap that never lands on the tab underneath it.
    await page.goto("/")

    const profile = page.getByLabel(/profile and settings$/).first()
    await expect(profile).toBeVisible({ timeout: 60_000 })
    await expect(profile.locator("img").first(), "the header buddy painted no image").toBeVisible({
      timeout: 60_000,
    })
    expect(
      await profile.locator("button").count(),
      "a buddy control is nested inside the profile button",
    ).toBe(0)
  })
})
