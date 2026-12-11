// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 — what a person sees when the desktop their workspace runs on goes
 * away.
 *
 * The API suites prove `request-connect` answers `host.presence: 'offline'` with
 * the machine's name, and `remote-workspace/offline-reconnect` proves a send is
 * queued instead of refused. Neither can prove the *studio paints it*: a
 * component that reads the wrong workspace, a banner mounted outside the frame,
 * or a store that never notifies would pass both and still leave a person
 * staring at a workspace that looks perfectly normal while its compute is off.
 * That is the bug this card exists to fix, so it needs one case at the screen.
 *
 * Real processes (`helpers/machine-vm-stack.ts` boots the cloud on Postgres +
 * Redis, a paired desktop, and the studio web build): the desktop is switched
 * off the way a person switches one off, and switched back on at the end so the
 * rest of the suite's files still have a machine.
 *
 *   (cd apps/mobile && bun run build)
 *   CHANNELS_TEST_PG_URL=… TEST_REDIS_URL=… \
 *     npx playwright test --config e2e/machine-vm/playwright.config.ts
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'

interface Seeded {
  projectNames: string[]
  channelId: string
}

interface StackState {
  web: string
  cloud: string
  cookies: string
  machineId: string
  /** The paired desktop's name, as the cloud's `Instance.name` holds it. */
  machineName: string
  machineWorkspaceId: string
  machineWorkspaceName: string
  seeds: { cloud: Seeded; machine: Seeded }
}

let state: StackState

/** The cloud's own view of the machine, the same three states `/instances` renders. */
async function machineStatus(request: APIRequestContext): Promise<string | null> {
  const res = await request.get(`${state.cloud}/api/instances/${state.machineId}`, {
    headers: { cookie: state.cookies, origin: state.cloud },
  })
  return (await res.json().catch(() => ({})))?.status ?? null
}

async function waitForStatus(
  request: APIRequestContext,
  wanted: string[],
  budgetMs: number,
): Promise<string> {
  const deadline = Date.now() + budgetMs
  let last: string | null = null
  while (Date.now() < deadline) {
    last = await machineStatus(request)
    if (last && wanted.includes(last)) return last
    await new Promise((r) => setTimeout(r, 2_000))
  }
  throw new Error(`the machine never read ${wanted.join('/')} (last: ${last})`)
}

async function switchMachine(page: APIRequestContext, action: 'stop' | 'start'): Promise<void> {
  const res = await page.post(`/__stack/machine/${action}`)
  expect(res.status(), await res.text()).toBe(200)
}

test.beforeAll(async ({ request }) => {
  state = await (await request.get('/__stack/state')).json()
})

test.beforeEach(async ({ context }) => {
  const url = new URL(state.web)
  await context.addCookies(
    state.cookies
      .split('; ')
      .filter(Boolean)
      .map((pair) => {
        const [name, ...rest] = pair.split('=')
        return { name, value: rest.join('='), domain: url.hostname, path: '/' }
      }),
  )
})

/** The machine's workspace, opened the way the sidebar opens it. */
async function openMachineWorkspace(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  // Already the workspace in view from an earlier step: the menu button proves it.
  if (await page.getByRole('button', { name: `${state.machineWorkspaceName}, workspace menu` }).isVisible().catch(() => false)) {
    return
  }
  const account = page.getByRole('button', { name: /— open account/ }).first()
  await expect(account, "the studio's sidebar offers the account menu").toBeVisible({ timeout: 120_000 })
  await account.click()
  const row = page.getByTestId(`workspace-row:cloud:${state.machineWorkspaceId}`)
  await expect(row, "the machine's workspace is offered in the switcher").toBeVisible({ timeout: 60_000 })
  await row.click()
  await expect(page.getByRole('button', { name: `${state.machineWorkspaceName}, workspace menu` })).toBeVisible({
    timeout: 60_000,
  })
}

const offlineBanner = (page: Page) => page.getByTestId('hosted-workspace-offline-banner')
const reconnectingLine = (page: Page) => page.getByTestId('hosted-workspace-reconnecting')

/**
 * The banner, on the workspace home and in a project, once the machine's
 * heartbeat has gone stale — and the owner-only line telling them how to run it
 * in the cloud instead.
 */
test('a workspace on an offline desktop says whose machine it runs on, and how to bring it back', async ({
  page,
  request,
}) => {
  test.setTimeout(480_000)

  // The desktop is switched off. Its tunnel closes at once, and the cloud keeps
  // calling it present while the heartbeat is inside the idle window (the
  // "reconnecting" state), so both states are asserted rather than skipped.
  await switchMachine(request, 'stop')
  await waitForStatus(request, ['heartbeat', 'offline'], 60_000)

  await openMachineWorkspace(page)
  await expect(
    reconnectingLine(page),
    'a machine that has only just stopped polling is shown as reconnecting, not as a failure',
  ).toBeVisible({ timeout: 60_000 })
  await expect(reconnectingLine(page)).toContainText(state.machineName)
  await expect(offlineBanner(page), 'no alarm while it is still reconnecting').toBeHidden()

  // 60 s idle poll × 2 is the cloud's staleness window; past it the machine is
  // away, and a workspace opened now has to say so.
  await waitForStatus(request, ['offline'], 200_000)
  await page.reload({ waitUntil: 'domcontentloaded' })

  await expect(offlineBanner(page), 'the workspace home says the machine is away').toBeVisible({
    timeout: 60_000,
  })
  await expect(offlineBanner(page)).toContainText(`Runs on ${state.machineName}`)
  await expect(offlineBanner(page)).toContainText(/offline since/i)
  await expect(offlineBanner(page)).toContainText(/Open Shogo on .* to bring it back/i)
  // This browser is signed in as the account that paired the machine, so it is
  // also offered the move — the line a teammate must not see.
  await expect(offlineBanner(page)).toContainText(/Move to\s+cloud/i)

  // The switcher badge reads the same answer instead of guessing "offline".
  await page.getByRole('button', { name: /— open account/ }).first().click()
  const hostRow = page.getByTestId(`workspace-row-host:cloud:${state.machineWorkspaceId}`)
  await expect(hostRow, 'the switcher row names the host and its state').toContainText(/offline/i, {
    timeout: 30_000,
  })

  // …and in a project, which is where a person actually works.
  await page.goto('/projects', { waitUntil: 'domcontentloaded' })
  await page.getByText(state.seeds.machine.projectNames[0]).first().click()
  await expect(offlineBanner(page), 'the project layout says it too').toBeVisible({ timeout: 60_000 })
  await expect(offlineBanner(page)).toContainText(`Runs on ${state.machineName}`)

  // Back on: the banner goes. The first load is what asks the machine for its
  // tunnel (the same `request-connect` the switcher makes); the second is a
  // workspace opened once it is up again.
  await switchMachine(request, 'start')
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await waitForStatus(request, ['online'], 180_000)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(offlineBanner(page), 'no banner once the machine is back').toBeHidden({ timeout: 90_000 })
  await expect(reconnectingLine(page)).toBeHidden()
})
