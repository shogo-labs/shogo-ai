// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-695: moving into an existing cloud workspace, on the real path.
 *
 * Reproduced on Russell's desktop (2.7.2) against production (2.7.3): the
 * destination picker listed his 21 cloud workspaces, and the move then failed
 * for every one of them. Three separate reasons, all caught here:
 *
 *  §A  the desktop's credential is a **device key** minted in workspace A, and
 *      `computeAccess` pinned every apiKey to its own workspace, so
 *      `/targets/describe` and `/receive/*` refused B with 403 `workspace:move`
 *      — the picker offered destinations the move could not enter;
 *  §B  the target's tier number is an **allowance** (SHO-423), and the move used
 *      it as a hard cap, so nothing that already held more than 1 GiB (Shogo AI
 *      4.76 GB, Odin AI 2.1 TB) could receive anything;
 *  §C  `.git/` was ignored for every project, so a managed project — the only
 *      kind whose history has no remote — arrived without its commits.
 *
 * The principal here is the real one the cloud sees (`via: 'apiKey'`,
 * `apiKeyKind: 'device'`, the key's workspace), not a session: a session
 * principal is exactly the shape that hid this bug for three cards.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir: dbDir } = setupChannelsTestDb()
// The gate only blocks in `enforce`; `shadow` (the rollout default) records the
// charge and allows the write. Testing the enforceable rule needs the real mode.
process.env.STORAGE_BILLING_MODE = 'enforce'

// `lib/prisma` builds its SQLite client while SHOGO_LOCAL_MODE is set; the
// cloud branches below need it cleared afterwards (the SHO-682 pattern).
const { Hono } = await import('hono')
const { prisma } = await import('../lib/prisma')
const { workspaceMoveRoutes } = await import('../routes/workspace-moves')
const { loadAccess } = await import('../lib/authz')
const { buildMovePlan } = await import('../services/workspace-move/plan')
const { INSTANCE_SIZES } = await import('../config/instance-sizes')
const { deriveMoveId } = await import('../services/workspace-move/ids')
delete process.env.SHOGO_LOCAL_MODE

const ME = 'u-sho695'
const KEY_WORKSPACE = 'ws-sho695-keyhome'
const SOURCE = 'ws-sho695-source'
const TARGET = 'ws-sho695-target'
const MEMBER_OF = 'ws-sho695-member'
const STRANGER = 'ws-sho695-stranger'
const BROKE = 'ws-sho695-broke'
const MICRO = INSTANCE_SIZES.micro.storageLimitBytes
const GB = 1024 ** 3
/** Shogo AI's real usage the day the card was filed: 4.76 GiB on a 1 GiB tier. */
const TARGET_USED = Math.round(4.76 * GB)

const app = new Hono()
app.use('*', async (c, next) => {
  const via = c.req.header('x-qa-via') ?? 'session'
  const userId = c.req.header('x-qa-user') ?? ME
  if (via === 'apiKey') {
    c.set('auth', {
      userId,
      isAuthenticated: true,
      via: 'apiKey',
      workspaceId: c.req.header('x-qa-key-workspace') ?? KEY_WORKSPACE,
      apiKeyKind: c.req.header('x-qa-key-kind') ?? 'device',
    } as any)
  } else {
    c.set('auth', { userId, isAuthenticated: true, via: 'session' } as any)
  }
  await next()
})
app.route('/api/workspace-moves', workspaceMoveRoutes())
const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })

interface Who {
  user?: string
  via?: 'session' | 'apiKey'
  keyWorkspace?: string
  keyKind?: 'device' | 'user'
}

const call = async (path: string, who: Who, body?: unknown) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (who.via) headers['x-qa-via'] = who.via
  if (who.user) headers['x-qa-user'] = who.user
  if (who.keyWorkspace) headers['x-qa-key-workspace'] = who.keyWorkspace
  if (who.keyKind) headers['x-qa-key-kind'] = who.keyKind
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
}

/** The desktop's credential: a device key minted in A. */
const deviceKey = (workspaceId = KEY_WORKSPACE, user = ME): Who => ({
  user,
  via: 'apiKey',
  keyWorkspace: workspaceId,
  keyKind: 'device',
})

const desktop = (): Who => ({ user: ME, via: 'session' })

/** The same credential as a resolved principal, for `loadAccess` directly. */
const devicePrincipal = () => ({
  userId: ME,
  via: 'apiKey' as const,
  workspaceId: KEY_WORKSPACE,
  apiKeyKind: 'device',
})

const spendableWallet = (workspaceId: string) =>
  prisma.usageWallet.create({
    data: {
      workspaceId,
      anniversaryDay: 1,
      lastDailyReset: new Date(),
      lastMonthlyReset: new Date(),
      fiveHourWindowStart: new Date(),
      fiveHourUsedUsd: 0,
      weeklyWindowStart: new Date(),
      weeklyUsedUsd: 0,
    } as any,
  })

const exhaustedWallet = (workspaceId: string) =>
  prisma.usageWallet.create({
    data: {
      workspaceId,
      anniversaryDay: 1,
      lastDailyReset: new Date(),
      lastMonthlyReset: new Date(),
      overageEnabled: false,
      fiveHourWindowStart: new Date(),
      fiveHourUsedUsd: 100_000,
      weeklyWindowStart: new Date(),
      weeklyUsedUsd: 100_000,
    } as any,
  })

const workspacesRoot = mkdtempSync(join(tmpdir(), 'sho695-ws-'))
let sourceProjectDir = ''
let linkedDir = ''
let commitsMade = 0

beforeAll(async () => {
  process.env.WORKSPACES_DIR = workspacesRoot
  await prisma.user.create({ data: { id: ME, email: 'sho695@example.com', name: 'Russell' } as any })
  await prisma.user.create({ data: { id: 'u-sho695-member', email: 'sho695-member@example.com', name: 'M' } as any })
  await prisma.user.create({ data: { id: 'u-sho695-stranger', email: 'sho695-stranger@example.com', name: 'S' } as any })
  for (const [id, name, size] of [
    [KEY_WORKSPACE, 'Odin AI', 'micro'],
    [SOURCE, 'Local User Personal', 'micro'],
    [TARGET, 'Shogo AI', 'micro'],
    [MEMBER_OF, 'Shogo Learn', 'micro'],
    [STRANGER, 'Someone Else', 'micro'],
    [BROKE, 'Unpaid', 'micro'],
  ] as const) {
    await prisma.workspace.create({ data: { id, name, slug: id, kind: 'team', instanceSize: size } as any })
  }
  await prisma.member.create({ data: { userId: ME, workspaceId: KEY_WORKSPACE, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: ME, workspaceId: SOURCE, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: ME, workspaceId: TARGET, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: 'u-sho695-member', workspaceId: MEMBER_OF, role: 'member' } as any })
  await prisma.member.create({ data: { userId: 'u-sho695-stranger', workspaceId: STRANGER, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: ME, workspaceId: BROKE, role: 'owner' } as any })

  // A real cloud workspace is already past its 1 GiB tier: Shogo AI holds
  // 4.76 GiB, Odin AI 2.1 TB. The first can pay the overage, the second's bill
  // is beyond what its wallet can absorb.
  await prisma.storageUsage.create({
    data: {
      workspaceId: TARGET,
      totalBytes: BigInt(TARGET_USED),
      // `totalBytes` is what the plan shows; `billableBytes` is what the bucket
      // gate counts against the allowance (SHO-423).
      billableBytes: BigInt(TARGET_USED),
      lastCalculatedAt: new Date(),
    } as any,
  })
  await prisma.storageUsage.create({
    data: {
      workspaceId: BROKE,
      totalBytes: BigInt(Math.round(2.1 * 1024 * GB)),
      billableBytes: BigInt(Math.round(2.1 * 1024 * GB)),
      lastCalculatedAt: new Date(),
    } as any,
  })
  await spendableWallet(TARGET)
  await exhaustedWallet(BROKE)
  // The move lands a project the target already has a namesake of.
  await prisma.project.create({ data: { id: 'p-sho695-existing', workspaceId: TARGET, name: 'Shogo Learn' } as any })

  sourceProjectDir = join(workspacesRoot, 'p-sho695-source')
  mkdirSync(join(sourceProjectDir, 'src'), { recursive: true })
  writeFileSync(join(sourceProjectDir, 'src', 'index.ts'), 'export const answer = 42\n')
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: sourceProjectDir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'Shogo Agent', GIT_AUTHOR_EMAIL: 'agent@shogo.ai', GIT_COMMITTER_NAME: 'Shogo Agent', GIT_COMMITTER_EMAIL: 'agent@shogo.ai' } })
  git('init', '-b', 'main')
  for (const step of ['first', 'second', 'third']) {
    writeFileSync(join(sourceProjectDir, 'src', `${step}.ts`), `export const step = '${step}'\n`)
    git('add', '-A')
    git('commit', '-m', `feat: ${step}`)
    commitsMade += 1
  }
  await prisma.project.create({ data: { id: 'p-sho695-source', workspaceId: SOURCE, name: 'Shogo Learn' } as any })
  // A second project that IS folder-linked, with a local repo and no remote:
  // today it is copied, so its commits stay behind — and now the plan says so.
  linkedDir = mkdtempSync(join(tmpdir(), 'sho695-linked-'))
  mkdirSync(linkedDir, { recursive: true })
  writeFileSync(join(linkedDir, 'README.md'), '# linked, no remote\n')
  const gitLinked = (...args: string[]) =>
    execFileSync('git', args, { cwd: linkedDir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'Shogo Agent', GIT_AUTHOR_EMAIL: 'agent@shogo.ai', GIT_COMMITTER_NAME: 'Shogo Agent', GIT_COMMITTER_EMAIL: 'agent@shogo.ai' } })
  gitLinked('init', '-b', 'main')
  gitLinked('add', '-A')
  gitLinked('commit', '-m', 'feat: linked only')
  await prisma.project.create({ data: { id: 'p-sho695-linked', workspaceId: SOURCE, name: 'Linked' } as any })
  await prisma.projectFolder.create({ data: { id: 'pf-sho695-linked', projectId: 'p-sho695-linked', path: linkedDir } as any })
})

afterAll(async () => {
  server.stop(true)
  await prisma.$disconnect()
  rmSync(workspacesRoot, { recursive: true, force: true })
  rmSync(dbDir, { recursive: true, force: true })
  // This suite clears `SHOGO_LOCAL_MODE` to exercise the cloud branches; another
  // file in the same process must not inherit that (the SHO-682 suite's rule).
  process.env.SHOGO_LOCAL_MODE = 'true'
  delete process.env.STORAGE_BILLING_MODE
  delete process.env.WORKSPACES_DIR
})

describe('SHO-695 §A: a device key may land a move in a workspace its user administers', () => {
  test('the key minted in A describes B — the 403 that made every destination unusable', async () => {
    const res = await call('/api/workspace-moves/targets/describe', deviceKey(), { workspaceId: TARGET })
    expect(res.status).toBe(200)
    expect(res.json.workspaceId).toBe(TARGET)
    expect(res.json.projectNames).toContain('Shogo Learn')
  })

  test('the same key still gets 403 on a workspace its user is only a member of', async () => {
    expect((await call('/api/workspace-moves/targets/describe', deviceKey(), { workspaceId: MEMBER_OF })).status).toBe(403)
    expect((await call('/api/workspace-moves/targets/describe', deviceKey(), { workspaceId: STRANGER })).status).toBe(403)
  })

  test('a manually-created user key stays pinned to its own workspace', async () => {
    const res = await call('/api/workspace-moves/targets/describe', { ...deviceKey(), keyKind: 'user' }, { workspaceId: TARGET })
    expect(res.status).toBe(403)
  })

  test('no other action widens: the key keeps only workspace:move on the target', async () => {
    const pinned = await loadAccess(devicePrincipal(), { workspaceId: TARGET })
    expect(pinned.permissions.size).toBe(0)

    const moved = await loadAccess(devicePrincipal(), { workspaceId: TARGET }, undefined, {
      deviceKeyCrossWorkspaceAction: 'workspace:move',
    })
    expect([...moved.permissions]).toEqual(['workspace:move'])
    // An owner role there must not become a lease on anything else.
    expect(moved.permissions.has('workspace:delete')).toBe(false)
    expect(moved.permissions.has('workspace:export')).toBe(false)
    expect(moved.workspaceRole).toBe('owner')
  })

  test('/receive/init attaches to B for the device key, and refuses a member', async () => {
    const attached = await call('/api/workspace-moves/receive/init', deviceKey(), {
      name: 'shogo learn',
      sourceWorkspaceId: SOURCE,
      targetWorkspaceId: TARGET,
    })
    expect(attached.status).toBe(201)
    expect(attached.json.workspaceId).toBe(TARGET)

    const member = await call('/api/workspace-moves/receive/init', deviceKey(), {
      name: 'shogo learn',
      sourceWorkspaceId: SOURCE,
      targetWorkspaceId: MEMBER_OF,
    })
    expect(member.status).toBe(403)
  })
})

describe('SHO-695 §A: the widening reaches the receiving side only', () => {
  // Security review of the first cut: the exception sat in the single
  // `authorize()` every route uses, and `workspace:move` is also what `/serve/*`
  // and `/:moveId/*` ask for — so a device key taken from one laptop could
  // stream, read and edit every workspace its user administers. A desktop →
  // cloud move only calls the *destination* for `/targets/describe` and
  // `/receive/*`; the source side runs on the desktop's own local API. These
  // are the routes that must stay pinned.
  test('/serve/* — the reading side — is closed to the key in B', async () => {
    const records = await call('/api/workspace-moves/serve/records', deviceKey(), {
      workspaceId: TARGET,
      moveId: 'move-sho695',
      targetWorkspaceId: KEY_WORKSPACE,
      selection: { mode: 'all' },
    })
    expect(records.status).toBe(403)

    const raw = await call(
      `/api/workspace-moves/serve/files/raw?workspaceId=${TARGET}&projectId=p-sho695-existing&path=.env`,
      deviceKey(),
    )
    expect(raw.status).toBe(403)

    const manifest = await call('/api/workspace-moves/serve/files/manifest', deviceKey(), {
      workspaceId: TARGET,
      projectId: 'p-sho695-existing',
    })
    expect(manifest.status).toBe(403)

    const servePlan = await call('/api/workspace-moves/serve/plan', deviceKey(), {
      workspaceId: TARGET,
      selection: { mode: 'all' },
    })
    expect(servePlan.status).toBe(403)
  })

  test('/serve/moved and /serve/enabled cannot change state in B', async () => {
    const moved = await call('/api/workspace-moves/serve/moved', deviceKey(), {
      workspaceId: TARGET,
      targetWorkspaceId: KEY_WORKSPACE,
      projectIds: ['p-sho695-existing'],
    })
    expect(moved.status).toBe(403)

    const enabled = await call('/api/workspace-moves/serve/enabled', deviceKey(), {
      workspaceId: TARGET,
      kind: 'project',
      ids: ['p-sho695-existing'],
      enabled: false,
    })
    expect(enabled.status).toBe(403)

    // The 403 is the assertion, but the effect it guards is the point.
    const project = await prisma.project.findUnique({ where: { id: 'p-sho695-existing' } })
    expect((project as any)?.movedToWorkspaceId ?? null).toBeNull()
  })

  test('the driver routes of B stay closed to it too', async () => {
    expect((await call(`/api/workspace-moves/options?workspaceId=${TARGET}`, deviceKey())).status).toBe(403)
    expect((await call(`/api/workspace-moves?workspaceId=${TARGET}`, deviceKey())).status).toBe(403)
    expect(
      (
        await call('/api/workspace-moves/plan', deviceKey(), {
          workspaceId: TARGET,
          direction: 'desktop_to_cloud',
          selection: { mode: 'all' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await call('/api/workspace-moves', deviceKey(), {
          workspaceId: TARGET,
          direction: 'desktop_to_cloud',
          selection: { mode: 'all' },
        })
      ).status,
    ).toBe(403)
  })

  test('and it still works on its own workspace — the exception did not turn into a lockout', async () => {
    const options = await call(`/api/workspace-moves/options?workspaceId=${KEY_WORKSPACE}`, deviceKey())
    expect(options.status).toBe(200)
    const pinned = await call('/api/workspace-moves/serve/plan', deviceKey(), {
      workspaceId: KEY_WORKSPACE,
      selection: { mode: 'all' },
    })
    expect(pinned.status).toBe(200)
  })
})

describe('SHO-695 §B: the tier number is an allowance, not a wall', () => {
  test('a target past its allowance but able to pay is described with no hard cap', async () => {
    const res = await call('/api/workspace-moves/targets/describe', deviceKey(), { workspaceId: TARGET, neededBytes: 36 * 1024 * 1024 })
    expect(res.status).toBe(200)
    expect(res.json.allowanceBytes).toBe(MICRO)
    expect(res.json.usedBytes).toBe(TARGET_USED)
    // Old desktops read `null` as "no cap", which is what lets a cloud-side fix
    // unblock a desktop that is already installed.
    expect(res.json.limitBytes).toBeNull()
    expect(res.json.storageRefusal).toBeNull()
  })

  test('the plan shows the billable overage and stays startable', async () => {
    const planned = await call('/api/workspace-moves/plan', desktop(), {
      workspaceId: SOURCE,
      direction: 'desktop_to_cloud',
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-source'] },
      targetWorkspaceId: TARGET,
    })
    expect(planned.status).toBe(200)
    const quota = planned.json.plan.quota
    expect(quota.ok).toBe(true)
    expect(quota.limitBytes).toBeNull()
    expect(quota.allowanceBytes).toBe(MICRO)
    expect(quota.overageBytes).toBeGreaterThan(0)
    expect(quota.storageRefusal).toBeNull()
    const wording = computedWarnings(planned.json.plan).join(' ')
    expect(wording).toMatch(/billed as storage/i)

    const started = await call('/api/workspace-moves', desktop(), {
      workspaceId: SOURCE,
      direction: 'desktop_to_cloud',
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-source'] },
      targetWorkspaceId: TARGET,
    })
    expect(started.status).toBe(201)
    await prisma.workspaceMove.update({ where: { id: started.json.move.id }, data: { status: 'cancelled' } as any })
  })

  test('a target that cannot pay gets the bucket’s 402 and its Billing link, not “over quota”', async () => {
    const described = await call('/api/workspace-moves/targets/describe', deviceKey(), { workspaceId: BROKE })
    expect(described.status).toBe(200)
    expect(described.json.limitBytes).toBe(MICRO)
    expect(described.json.storageRefusal?.reason).toBeTruthy()
    expect(described.json.storageRefusal?.billingUrl).toContain('/billing')

    const refused = await call('/api/workspace-moves', desktop(), {
      workspaceId: SOURCE,
      direction: 'desktop_to_cloud',
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-source'] },
      targetWorkspaceId: BROKE,
    })
    expect(refused.status).toBe(402)
    expect(refused.json.error.code).toBe('bucket_payment_required')
    expect(refused.json.error.billingUrl).toContain('/billing')
    // Never the generic quota refusal: they are different problems.
    expect(JSON.stringify(refused.json)).not.toMatch(/workspace_move_over_quota/)
  })

  test('/receive/init enforces the same gate, so a modified client cannot skip it', async () => {
    const refused = await call('/api/workspace-moves/receive/init', deviceKey(), {
      name: 'shogo learn',
      sourceWorkspaceId: SOURCE,
      targetWorkspaceId: BROKE,
      neededBytes: 36 * 1024 * 1024,
    })
    expect(refused.status).toBe(402)
    expect(refused.json.error.code).toBe('bucket_payment_required')
  })

  // QA addition (SHO-695): the third enforcement point the card claimed but the
  // dev's suite did not cover. `/receive/files/flush` hands the staged bytes to
  // the store the runtime reads, so a client that skipped the plan — or an older
  // desktop whose plan predates this rule — must be refused here before a single
  // byte reaches the bucket. Driven through the real `flushTargetProject` with
  // Kubernetes mode on, so it is the path the cloud actually takes.
  test('/receive/files/flush refuses a write the target cannot pay for, before it reaches the store', async () => {
    const { flushTargetProject } = await import('../services/workspace-move/receive')
    const projectId = 'p-sho695-flush'
    const stagingDir = join(workspacesRoot, projectId)
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, 'payload.txt'), 'x'.repeat(4096))
    const previous = process.env.KUBERNETES_SERVICE_HOST
    process.env.KUBERNETES_SERVICE_HOST = '1'
    try {
      await expect(flushTargetProject(projectId, BROKE, workspacesRoot)).rejects.toMatchObject({
        status: 402,
        code: 'bucket_payment_required',
      })
    } finally {
      if (previous === undefined) delete process.env.KUBERNETES_SERVICE_HOST
      else process.env.KUBERNETES_SERVICE_HOST = previous
      rmSync(stagingDir, { recursive: true, force: true })
    }
  })
})

describe('SHO-695 §C: a managed project’s history travels', () => {
  test('its repo is part of the plan and of the file manifest', async () => {
    const planned = await call('/api/workspace-moves/plan', desktop(), {
      workspaceId: SOURCE,
      direction: 'desktop_to_cloud',
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-source'] },
      targetWorkspaceId: TARGET,
    })
    expect(planned.status).toBe(200)
    const project = planned.json.plan.projects.find((row: any) => row.id === 'p-sho695-source')
    expect(project.history).toEqual({ commits: commitsMade, travels: true })

    const manifest = await call('/api/workspace-moves/serve/files/manifest', desktop(), {
      workspaceId: SOURCE,
      projectId: 'p-sho695-source',
    })
    expect(manifest.status).toBe(200)
    const paths = (manifest.json.entries as Array<{ path: string }>).map((entry) => entry.path)
    expect(paths).toContain('.git/HEAD')
    expect(paths.some((path) => path.startsWith('.git/objects/'))).toBe(true)
  })

  test('a folder-linked project with no remote keeps today’s copy, and its commits are named as staying', async () => {
    // Managed project with no repo at all: nothing to carry, so nothing claimed.
    const bare = join(workspacesRoot, 'p-sho695-bare')
    mkdirSync(bare, { recursive: true })
    writeFileSync(join(bare, 'README.md'), '# no repo here\n')
    await prisma.project.create({ data: { id: 'p-sho695-bare', workspaceId: SOURCE, name: 'Bare' } as any })
    const planned = await buildMovePlan({
      workspaceId: SOURCE,
      requesterId: ME,
      isOwner: true,
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-bare'] } as any,
      direction: 'desktop_to_cloud',
      targetKind: 'cloud',
      targetName: 'Shogo AI',
      db: prisma,
    })
    const project = planned.plan.projects.find((row) => row.id === 'p-sho695-bare')
    expect(project?.history).toBeUndefined()

    // Folder-linked with a local repo and no remote: copied, not re-cloned, so
    // its commit is left behind — said in the plan, never dropped silently.
    const linked = await buildMovePlan({
      workspaceId: SOURCE,
      requesterId: ME,
      isOwner: true,
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-linked'] } as any,
      direction: 'desktop_to_cloud',
      targetKind: 'cloud',
      targetName: 'Shogo AI',
      db: prisma,
    })
    expect(linked.plan.projects.find((row) => row.id === 'p-sho695-linked')?.history).toBeUndefined()
    expect(linked.plan.warnings.join(' ')).toMatch(/1 commit\(s\) in its local repository will not travel/)
  })

  test('a cloud source says out loud that a managed project’s history stays behind', async () => {
    const planned = await buildMovePlan({
      workspaceId: SOURCE,
      requesterId: ME,
      isOwner: true,
      selection: { mode: 'all' } as any,
      direction: 'cloud_to_desktop',
      db: prisma,
      remote: {
        planRows: async () => ({
          rows: {
            Workspace: [{ id: SOURCE, name: 'Shogo Learn', kind: 'team' }],
            Project: [{ id: 'p-sho695-cloud', name: 'Shogo Learn' }],
          },
        }),
        fileManifest: async () => ({ projectId: 'p-sho695-cloud', entries: [], ignored: { files: 0, bytes: 0 } }),
      } as any,
    })
    const project = planned.plan.projects.find((row) => row.id === 'p-sho695-cloud')
    expect(project?.history).toEqual({ commits: 0, travels: false })
    expect(planned.plan.warnings.join(' ')).toMatch(/commit history and checkpoints stay at the source/)
  })
})

/** The plan's own numbers plus the quota wording it would print. */
function computedWarnings(plan: any): string[] {
  return plan.warnings ?? []
}

describe('SHO-695: the picker’s project rename still applies', () => {
  test('a namesake at the target lands as “Name (2)”', async () => {
    const planned = await call('/api/workspace-moves/plan', desktop(), {
      workspaceId: SOURCE,
      direction: 'desktop_to_cloud',
      selection: { mode: 'selected', conversationIds: [], projectIds: ['p-sho695-source'] },
      targetWorkspaceId: TARGET,
    })
    expect(planned.status).toBe(200)
    const project = planned.json.plan.projects.find((row: any) => row.id === 'p-sho695-source')
    expect(project.targetName).toBe('Shogo Learn (2)')
    expect(deriveMoveId('move-1', 'p-sho695-source')).toBeTruthy()
  })
})
