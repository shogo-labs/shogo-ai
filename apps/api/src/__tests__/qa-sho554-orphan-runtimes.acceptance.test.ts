// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-554 QA — a deleted project's runtime is reaped, and the API says "gone".
 *
 * The dev's unit suite injects `loadExistence` and a mocked Prisma, so neither
 * production query path is exercised: `defaultLoadExistence` (the batched
 * `projects`/`workspaces` lookup the reconciler actually runs) and the real
 * `authMiddleware` -> real Prisma lookup behind the LFS route. If either one
 * throws or reads the wrong table, the orphan check silently logs "orphan check
 * skipped" every minute and the leak survives exactly as before — a green unit
 * suite and a no-op fix.
 *
 * So this suite runs against a real SQLite database seeded by the desktop
 * migrations, through the real audit and the real LFS route chain:
 *  - AC-A: a live project/workspace row is never an orphan; a deleted row is.
 *  - AC-A: one sighting destroys nothing, two sightings >=15 min apart destroy
 *    the key through destroyProject, and a live project is never destroyed.
 *  - AC-A: a >=10-key batch where the database knows none of them is refused
 *    (a wrong or empty database must not empty the fleet).
 *  - AC-B: a valid rt_v1 token for a deleted project answers 410 in the LFS
 *    envelope on the batch route, and 410 project_gone on a plain project
 *    route; a live project is not 410.
 *
 * Run: bun --no-env-file --conditions=development test src/__tests__/qa-sho554-orphan-runtimes.acceptance.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { Hono } from 'hono'
import { setupChannelsTestDb, seedWorkspace } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.SHOGO_DATA_DIR = dir
process.env.WORKSPACES_DIR = `${dir}/workspaces`

const { prisma } = await import('../lib/prisma')
const {
  _resetOrphanRepairState,
  auditMetalRuntimes,
  ORPHAN_MIN_BATCH,
  ORPHAN_RESIGHT_GAP_MS,
  findOrphanedRuntimes,
  repairOrphanedRuntimes,
} = await import('../lib/metal-runtime-audit')
type RuntimeAuditReport = import('../lib/metal-runtime-audit').RuntimeAuditReport
const { deriveRuntimeToken } = await import('../lib/runtime-token')
const { authMiddleware } = await import('../middleware/auth')
const { gitLfsRoutes } = await import('../routes/git-lfs')

afterAll(async () => {
  await prisma.$disconnect()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  _resetOrphanRepairState()
})

const row = (projectId: string, host = 'shogo-fc-dal-1', ready = true) => ({
  projectId,
  ready,
  host,
  region: 'us',
})

const orphanKeys = (report: RuntimeAuditReport | null): string[] =>
  (report?.violations ?? []).filter((v) => v.kind === 'orphaned').map((v) => v.key)

/** An LFS app with the real auth middleware, real Prisma and the real router. */
const makeLfsApp = () => {
  const app = new Hono()
  app.use('/api/*', authMiddleware)
  app.get('/api/projects/:projectId/files', (c) => c.json({ ok: true }))
  app.route('/api', gitLfsRoutes({ workspacesDir: `${dir}/workspaces` }))
  return app
}

const batch = (app: Hono, projectId: string, token: string) =>
  app.request(`/api/projects/${projectId}/git/info/lfs/objects/batch`, {
    method: 'POST',
    headers: {
      'content-type': 'application/vnd.git-lfs+json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ operation: 'download', objects: [{ oid: 'a'.repeat(64), size: 42 }] }),
  })

describe('SHO-554 AC-A: the audit finds orphans against the real database', () => {
  test('a live project and a live workspace are not orphans; a deleted id is', async () => {
    const seeded = await seedWorkspace(prisma)
    const missingProject = crypto.randomUUID()
    const missingWorkspace = crypto.randomUUID()

    const report = await auditMetalRuntimes({
      listRuntimes: async () => [
        row(`ws:proj:${seeded.projectId}`),
        row(`ws:proj:${seeded.foreignProjectId}`, 'h2'),
        row(`ws:${seeded.workspaceId}`),
        row(`ws:${seeded.otherWorkspaceId}`, 'h2'),
        row(`ws:proj:${missingProject}`),
        row(`published:${missingProject}`, 'h2'),
        row(`ws:${missingWorkspace}`),
      ],
      region: null,
    })

    // Exactly the missing ids — every live row (project and workspace) is left
    // alone, which is what stops the check from tearing down the fleet.
    expect(orphanKeys(report).sort()).toEqual(
      [`ws:proj:${missingProject}`, `published:${missingProject}`, `ws:${missingWorkspace}`].sort(),
    )
  })

  test('deleting the row turns the SAME key into an orphan (the incident shape)', async () => {
    const seeded = await seedWorkspace(prisma)
    const key = `ws:proj:${seeded.projectId}`
    const list = async () => [row(key)]

    expect(orphanKeys(await auditMetalRuntimes({ listRuntimes: list, region: null }))).toEqual([])

    // A workspace delete cascades the project rows and leaves the VM running —
    // the exact path that leaked 47bc84a1.
    await prisma.workspace.delete({ where: { id: seeded.workspaceId } })

    expect(orphanKeys(await auditMetalRuntimes({ listRuntimes: list, region: null }))).toEqual([key])
  })
})

describe('SHO-554 AC-A: reaping waits for two sightings and never touches a live key', () => {
  test('one sighting destroys nothing, a second 15 min later destroys once', async () => {
    const seeded = await seedWorkspace(prisma)
    const missingProject = crypto.randomUUID()
    const orphan = `ws:proj:${missingProject}`
    const live = `ws:proj:${seeded.projectId}`
    const list = async () => [row(orphan), row(live, 'h2')]
    const clock = { t: 1_000_000 }
    const destroyed: string[] = []
    const deps = { destroyProject: async (key: string) => { destroyed.push(key) }, now: () => clock.t }

    const first = await auditMetalRuntimes({ listRuntimes: list, region: null })
    const firstOut = await repairOrphanedRuntimes(first!, deps)
    expect(destroyed).toEqual([])
    expect(firstOut.find((o) => o.key === orphan)?.outcome).toBe('awaiting_second_sighting')

    // One tick short of the gap is still not enough.
    clock.t += ORPHAN_RESIGHT_GAP_MS - 1
    await repairOrphanedRuntimes((await auditMetalRuntimes({ listRuntimes: list, region: null }))!, deps)
    expect(destroyed).toEqual([])

    clock.t += 1
    const second = await auditMetalRuntimes({ listRuntimes: list, region: null })
    const out = await repairOrphanedRuntimes(second!, deps)
    expect(destroyed).toEqual([orphan])
    expect(out.find((o) => o.key === orphan)?.outcome).toBe('destroyed')
    // The live project's key is never in the repair set at all.
    expect(out.some((o) => o.key === live)).toBe(false)
  })

  test('the cap holds, and the backlog drains on later ticks', async () => {
    const projects = Array.from({ length: 25 }, () => crypto.randomUUID())
    const clock = { t: 2_000_000 }
    const destroyed: string[] = []
    const deps = { destroyProject: async (k: string) => { destroyed.push(k) }, now: () => clock.t, maxDestroys: 20 }

    // 25 random ids against the real DB is the >=10/0-rows shape, so add the one
    // live project: 25 orphans and one live key, which also proves the live key
    // is never destroyed.
    const live = await prisma.project.create({
      data: { name: 'Live', workspaceId: (await prisma.workspace.create({
        data: { name: 'Live', slug: `live-${crypto.randomUUID().slice(0, 8)}`, kind: 'team' },
      })).id },
    })
    const rows = [...projects.map((id) => row(`ws:proj:${id}`)), row(`ws:proj:${live.id}`)]
    const auditish = {
      at: clock.t,
      rows,
      violations: await findOrphanedRuntimes(rows, async () => ({
        projects: new Set([live.id]),
        workspaces: new Set<string>(),
      })),
    } as unknown as RuntimeAuditReport

    await repairOrphanedRuntimes(auditish, deps)
    clock.t += ORPHAN_RESIGHT_GAP_MS
    expect((await repairOrphanedRuntimes(auditish, deps)).filter((o) => o.outcome === 'destroyed')).toHaveLength(20)
    expect(destroyed).toHaveLength(20)
    // The remaining 5 keep their first sighting and go on the next tick.
    expect((await repairOrphanedRuntimes(auditish, deps)).filter((o) => o.outcome === 'destroyed')).toHaveLength(5)
    expect(destroyed).not.toContain(`ws:proj:${live.id}`)
  })

  test('a >=10-key batch the database knows nothing about is refused, and nothing is destroyed', async () => {
    const keys = Array.from({ length: ORPHAN_MIN_BATCH }, () => `ws:proj:${crypto.randomUUID()}`)
    const list = async () => keys.map((k) => row(k))
    const clock = { t: 3_000_000 }
    const destroyed: string[] = []
    const deps = { destroyProject: async (k: string) => { destroyed.push(k) }, now: () => clock.t }

    const report = await auditMetalRuntimes({ listRuntimes: list, region: null })
    expect(orphanKeys(report)).toEqual([])

    clock.t += ORPHAN_RESIGHT_GAP_MS
    await repairOrphanedRuntimes((await auditMetalRuntimes({ listRuntimes: list, region: null }))!, deps)
    expect(destroyed).toEqual([])
  })
})

describe('SHO-554 AC-B: a verified token for a deleted project answers 410', () => {
  test('the batch route answers 410 in the LFS envelope, not 401', async () => {
    const deleted = crypto.randomUUID()
    const res = await batch(makeLfsApp(), deleted, deriveRuntimeToken(deleted))
    expect(res.status).toBe(410)
    expect(res.headers.get('content-type')).toContain('application/vnd.git-lfs+json')
    expect(await res.json()).toEqual({ message: 'project deleted' })
  })

  test('the verify route answers 410 too', async () => {
    const deleted = crypto.randomUUID()
    const token = deriveRuntimeToken(deleted)
    const res = await makeLfsApp().request(
      `/api/projects/${deleted}/git/info/lfs/objects/verify`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/vnd.git-lfs+json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ oid: 'b'.repeat(64), size: 42 }),
      },
    )
    expect(res.status).toBe(410)
  })

  test('a plain project route answers 410 project_gone', async () => {
    const deleted = crypto.randomUUID()
    const res = await makeLfsApp().request(`/api/projects/${deleted}/files`, {
      headers: { authorization: `Bearer ${deriveRuntimeToken(deleted)}` },
    })
    expect(res.status).toBe(410)
    expect(((await res.json()) as any).error.code).toBe('project_gone')
  })

  test('a live project is not 410 (its own token still authenticates)', async () => {
    const seeded = await seedWorkspace(prisma)
    const token = deriveRuntimeToken(seeded.projectId)
    const res = await batch(makeLfsApp(), seeded.projectId, token)
    expect(res.status).not.toBe(410)
    const body = await res.text()
    expect(body).not.toContain('project deleted')
    expect(body).not.toContain('project_gone')

    // A tampered HMAC is a credential failure, never 410.
    const bad = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')
    const badSig = await batch(makeLfsApp(), seeded.projectId, bad)
    expect(badSig.status).toBe(401)

    // The November case: a valid token for project A asking for project B is a
    // scope refusal (authorizeProject hides another project as 404), never 410
    // and never 401. Unchanged by this card — authorizeProject is untouched.
    const cross = await batch(makeLfsApp(), seeded.foreignProjectId, token)
    expect([403, 404]).toContain(cross.status)
  })

  test('a deleted project becomes 410 the moment its row goes', async () => {
    const seeded = await seedWorkspace(prisma)
    const token = deriveRuntimeToken(seeded.projectId)
    const before = await batch(makeLfsApp(), seeded.projectId, token)
    expect(before.status).not.toBe(410)

    await prisma.workspace.delete({ where: { id: seeded.workspaceId } })

    const after = await batch(makeLfsApp(), seeded.projectId, token)
    expect(after.status).toBe(410)
    expect(await after.json()).toEqual({ message: 'project deleted' })
  })
})
