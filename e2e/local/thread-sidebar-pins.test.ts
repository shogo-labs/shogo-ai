// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-704: a team-chat thread pinned to the viewer's own sidebar, on the real
 * stack (no stubs).
 *
 * The RTL test pins the Pinned section's rendering and the header toggle with a
 * mocked hook; `chat-items.integration.test.ts` pins the service. Neither can
 * see the two things the card actually asks for, so this spec does:
 *
 *   AC1 — the header pin puts the thread under **Pinned** at the top of the
 *         Channels panel, titled by the root's first line, `#channel` beneath.
 *   AC2 — the row opens that exact thread (`?thread=<rootId>`), and unpinning
 *         from the row removes it without opening anything.
 *   AC4 (local half) — the pin survives a reload, i.e. it was read back from
 *         the API rather than held in tab state.
 *   AC3 — pinning posts nothing to the channel.
 *
 * Needs the local stack; `E2E_LOCAL_START_STACK=1` boots it.
 *
 *   E2E_LOCAL_START_STACK=1 npx playwright test --config e2e/local/playwright.config.ts thread-sidebar-pins
 */
import { expect, test, type Page } from '@playwright/test'
import { ignoreDevErrorToast, LOCAL_API_BASE } from './helpers'
import { activateTeamWorkspace, api, signIn } from './team-nav-seed'

const WIDE = { width: 1440, height: 900 }

const rail = (page: Page) => page.getByRole('navigation', { name: 'Workspace tabs' })
const channelsTab = (page: Page) => rail(page).getByRole('tab', { name: /^Channels/ })

let workspaceId = ''
let channelId = ''
let channelName = ''
let rootId = ''
let rootText = ''

/** Pin rows carry their thread root, so the row is addressable before it exists. */
const pinRow = (page: Page) => page.getByTestId(`thread-pin:${rootId}`)
const pinToggle = (page: Page) => page.getByTestId('thread-pin-toggle')

async function messageCount(page: Page): Promise<number> {
  const res = await api(page, 'GET', `/api/conversations/${channelId}/messages`)
  return ((res.json?.messages ?? []) as unknown[]).length
}

async function pinsFromApi(page: Page): Promise<Array<{ threadRootId: string; title: string }>> {
  const res = await api(page, 'GET', `/api/workspaces/${workspaceId}/thread-pins`)
  return (res.json?.items ?? []) as Array<{ threadRootId: string; title: string }>
}

/** The Channels rail tab both opens and collapses the panel, so settle it open. */
async function openChannelsPanel(page: Page): Promise<void> {
  await channelsTab(page).click()
  if ((await page.getByTestId('channels-panel').count()) === 0) await channelsTab(page).click()
  await expect(page.getByTestId('channels-panel')).toBeVisible({ timeout: 15_000 })
}

test.describe('SHO-704: a thread pinned to the sidebar', () => {
  test.describe.configure({ mode: 'serial' })
  test.use({ viewport: WIDE })

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000)
    const page = await browser.newPage({ viewport: WIDE })
    await ignoreDevErrorToast(page)
    await signIn(page)
    const suffix = Date.now().toString(36)

    const workspace = await api(page, 'POST', '/api/workspaces', { name: `QA pin ${suffix}`, kind: 'team' })
    workspaceId = workspace.json?.data?.id ?? workspace.json?.id
    expect(workspaceId, JSON.stringify(workspace.json)).toBeTruthy()

    channelName = `pin-${suffix}`
    const channel = await api(page, 'POST', `/api/workspaces/${workspaceId}/conversations`, {
      name: channelName,
      kind: 'public',
    })
    channelId = channel.json?.conversation?.id
    expect(channelId, JSON.stringify(channel.json)).toBeTruthy()

    rootText = `deploy is red on main ${suffix}`
    await api(page, 'POST', `/api/conversations/${channelId}/messages`, { text: rootText })
    // One reply, so the row has a thread to open rather than an empty pane.
    const list = await api(page, 'GET', `/api/conversations/${channelId}/messages`)
    rootId = (list.json?.messages ?? []).find((m: any) => !m.threadRootId && m.text === rootText)?.id
    expect(rootId, 'seeded thread root message').toBeTruthy()
    await api(page, 'POST', `/api/conversations/${channelId}/messages`, {
      text: 'looking now',
      threadRootId: rootId,
    })
    await page.close()
  })

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage()
    // Deleting the workspace wipes its conversations and this spec's pin.
    if (workspaceId) await page.request.delete(`${LOCAL_API_BASE}/api/workspaces/${workspaceId}`).catch(() => {})
    await page.close()
  })

  test('pins from the thread header, survives a reload, opens, and unpins from the row', async ({ page }) => {
    test.setTimeout(240_000)

    await ignoreDevErrorToast(page)
    await signIn(page)
    await activateTeamWorkspace(page, workspaceId)

    await page.goto(`/c/${channelId}?thread=${rootId}`)
    await expect(pinToggle(page)).toBeVisible({ timeout: 60_000 })
    await openChannelsPanel(page)

    // Nothing is pinned yet: no Pinned section, no row.
    await expect(pinRow(page)).toHaveCount(0)
    await expect(page.getByTestId('channels-panel').getByText('Pinned', { exact: true })).toHaveCount(0)
    // Channel timeline rows only; the reply lives in the thread.
    const messagesBefore = await messageCount(page)

    // ── AC1: the header pin puts it under Pinned, first, with title + channel ──
    await pinToggle(page).click()
    await expect(pinRow(page)).toBeVisible({ timeout: 15_000 })
    await expect(pinRow(page)).toContainText(rootText)
    await expect(pinRow(page)).toContainText(`#${channelName}`)
    const pinnedHeader = page.getByTestId('channels-panel').getByText('Pinned', { exact: true })
    await expect(pinnedHeader).toBeVisible()
    // Pinned leads the panel: its header sits above the Channels one.
    const pinnedBox = (await pinnedHeader.boundingBox())!
    const channelsHeader = (await page.getByTestId('channels-panel').getByText('Channels', { exact: true }).boundingBox())!
    expect(pinnedBox.y).toBeLessThan(channelsHeader.y)
    await page.screenshot({ path: test.info().outputPath('pinned-section.png') })

    // Nothing was posted to the channel to carry the pin (AC3).
    expect(await messageCount(page)).toBe(messagesBefore)

    // ── AC4 (local): it is a server row, so a reload brings it back ──────────
    expect((await pinsFromApi(page)).map((p) => p.threadRootId)).toEqual([rootId])

    await page.reload()
    await openChannelsPanel(page)
    await expect(pinRow(page)).toBeVisible({ timeout: 60_000 })
    await expect(pinRow(page)).toContainText(rootText)

    // ── AC2: the row opens that exact thread ─────────────────────────────────
    await page.goto(`/c/${channelId}`)
    await openChannelsPanel(page)
    await expect(pinRow(page)).toBeVisible({ timeout: 30_000 })
    await pinRow(page).click()
    await expect(page).toHaveURL(new RegExp(`thread=${rootId}`), { timeout: 20_000 })
    await expect(pinToggle(page)).toBeVisible()
    await expect(pinToggle(page)).toHaveAttribute('aria-label', 'Unpin from sidebar')

    // ── AC2: unpinning from the row removes it and opens nothing ─────────────
    await page.goto(`/c/${channelId}`)
    await openChannelsPanel(page)
    await expect(pinRow(page)).toBeVisible({ timeout: 30_000 })
    await page.getByTestId(`thread-pin-unpin:${rootId}`).click()

    await expect(pinRow(page)).toHaveCount(0, { timeout: 15_000 })
    // The unpin control sits inside the row's link; it must not navigate.
    await expect(page).not.toHaveURL(/thread=/)
    await expect(page.getByTestId('channels-panel').getByText('Pinned', { exact: true })).toHaveCount(0)
    expect(await pinsFromApi(page)).toEqual([])

    await page.reload()
    await openChannelsPanel(page)
    await expect(pinRow(page)).toHaveCount(0, { timeout: 60_000 })
    expect(await messageCount(page)).toBe(messagesBefore)
  })
})
