// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-617 — Odin's standalone-runtime report.
 *
 * `start()` flips `started` before its background install runs, so an
 * on-demand path (the gateway's boot-time ensure, the `/api/*` proxy, an agent
 * turn) could reach `_startApiServerImpl` while `node_modules` was still being
 * written. `runShogoGenerate()` then failed in 0.0s with
 * `Module not found "./node_modules/@shogo-ai/sdk/bin/cli.mjs"`, and nothing
 * cleared that message when the real generate seeded the outputs: the preview
 * reported `phase: ready` + `apiServerPhase: healthy` with a stale
 * `errors.generate`, which their readiness check treats as fatal.
 *
 * These tests pin the three fixes:
 *   (a) codegen waits for an in-flight install instead of racing it;
 *   (b) a start that finds `server.tsx` + `src/generated/` on disk clears a
 *       stale generate error (it skips codegen, so nothing else would);
 *   (c) the sidecar reaching `healthy` also clears it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pkg } from '@shogo/shared-runtime'
import { PreviewManager } from '../preview-manager'
import { _resetWorkspaceInstallMutex } from '../workspace-defaults'

const realInstallAsync = pkg.installAsync
const STALE = 'Module not found "./node_modules/@shogo-ai/sdk/bin/cli.mjs"'

let dir: string
let finishInstall: (() => void) | null = null

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sho617-generate-'))
  _resetWorkspaceInstallMutex()
  finishInstall = null
  ;(pkg as any).installAsync = () =>
    new Promise<void>((resolve) => {
      finishInstall = resolve
    })
})

afterEach(() => {
  ;(pkg as any).installAsync = realInstallAsync
  _resetWorkspaceInstallMutex()
  rmSync(dir, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * `<dir>/project`: package.json with a `generate` script + prisma schema.
 *
 * The script exits non-zero by default: with no `node_modules` this project
 * cannot generate, and that failure is what a test can observe after the gate
 * releases. Before the fix it arrived instantly (0.0s), during the install.
 * Pass `{ generate: 'true' }` for the cases that need codegen to succeed.
 */
function project(opts: { generate?: string } = {}): string {
  const p = join(dir, 'project')
  mkdirSync(join(p, 'prisma'), { recursive: true })
  writeFileSync(
    join(p, 'package.json'),
    JSON.stringify({ name: 'app', scripts: { generate: opts.generate ?? 'false' } }),
  )
  writeFileSync(join(p, 'prisma/schema.prisma'), 'model User {\n  id Int @id\n}\n')
  return p
}

function mk(): any {
  return new PreviewManager({
    workspaceDir: dir,
    runtimePort: 38971,
    publicUrl: 'https://preview.example/sho617',
    localMode: false,
    apiPort: 38972,
  }) as any
}

/** Count calls to `runShogoGenerate` without replacing it (the gate lives inside). */
function countGenerates(pm: any): { calls: () => number } {
  const real = pm.runShogoGenerate.bind(pm)
  let n = 0
  pm.runShogoGenerate = () => {
    n++
    return real()
  }
  return { calls: () => n }
}

describe('codegen waits for the install', () => {
  it('does not run generate while an install is in flight, then runs it once', async () => {
    project()
    const pm = mk()
    const generates = countGenerates(pm)

    const install = pm.installDepsIfNeeded({})
    await sleep(20)
    expect(pm.depsGate).not.toBeNull()

    const generated = pm.runShogoGenerate()
    await sleep(20)
    // Still parked on the install. Before the fix this reached the spawn (and
    // failed with "Module not found …/cli.mjs") 0.0s in.
    expect(generates.calls()).toBe(1)
    expect(pm.apiPhase).not.toBe('generating')
    expect(pm.lastGenerateError).toBeNull()

    finishInstall!()
    await install
    await generated

    expect(generates.calls()).toBe(1)
    // The gate released and codegen really did try — the honest `exit code 1`
    // from the failing script, not the old "Module not found …/cli.mjs".
    expect(pm.apiLastGenerateError).toBeTruthy()
    expect(pm.apiLastGenerateError).not.toBe(STALE)
  })

  it('an ensureApiServer() call generates nothing until the install settles', async () => {
    project()
    const pm = mk()
    pm.started = true
    pm.apiPhase = 'idle'
    // No crash recovery mid-test: we only care that codegen did not run early.
    pm.maybeRecoverApiServer = () => {}
    const generates = countGenerates(pm)

    const install = pm.installDepsIfNeeded({})
    await sleep(20)

    // Real `startApiServer()` → `_startApiServerImpl()` → the generate branch.
    const ensure = pm.ensureApiServer({ timeoutMs: 600 })
    await sleep(80)
    expect(generates.calls()).toBe(0)
    expect(pm.apiPhase).not.toBe('generating')

    finishInstall!()
    await install
    await ensure

    expect(generates.calls()).toBeGreaterThanOrEqual(1)
  })
})

describe('a start that skips codegen clears a stale generate error', () => {
  it('clears errors.generate when server.tsx + src/generated/index.tsx are already on disk', async () => {
    const p = project()
    writeFileSync(join(p, 'server.tsx'), '// generated\n')
    mkdirSync(join(p, 'src', 'generated'), { recursive: true })
    writeFileSync(join(p, 'src/generated/index.tsx'), '\n')

    const pm = mk()
    const generates = countGenerates(pm)
    pm.apiPhase = 'idle'
    pm.lastGenerateError = STALE
    // No free port → the attempt stops after the generate decision, before it
    // spawns a real sidecar or shells out to lsof.
    pm.isPortFree = async () => false
    pm.waitForPortRelease = async () => {}
    pm.forceKillPort = async () => {}

    await pm.startApiServer()
    if (pm.crashRestartTimer) clearTimeout(pm.crashRestartTimer)

    expect(generates.calls()).toBe(0)
    expect(pm.apiLastGenerateError).toBeNull()
    expect(pm.getStatus().errors.generate).toBeNull()
    // Only the generate error is cleared; the other signals are separate.
    expect(pm.getStatus().errors).toHaveProperty('install')
    expect(pm.getStatus().errors).toHaveProperty('setup')
  })
})

describe('sync() over an already-seeded bundle (Odin’s exact repro)', () => {
  it('regenerates anyway, clears the stale error, and keeps buildError null', async () => {
    // The bundle already ships `server.tsx` + `src/generated/index.tsx`, which
    // is exactly what makes `_startApiServerImpl` skip codegen. `sync()` must
    // not take that short-circuit: it runs `shogo generate` unconditionally,
    // and that is what clears the error the seeded bundle arrived with.
    const p = project({ generate: 'true' })
    writeFileSync(join(p, 'server.tsx'), '// generated\n')
    mkdirSync(join(p, 'src', 'generated'), { recursive: true })
    writeFileSync(join(p, 'src/generated/index.tsx'), '\n')

    const pm = mk()
    const generates = countGenerates(pm)
    pm.lastGenerateError = STALE
    // `sync()` is the unit here: prisma + respawn are covered elsewhere, and a
    // real sidecar spawn in a temp dir only adds 5s of dead health polling.
    pm.runPrismaIfNeeded = async () => {}
    pm.startApiServer = async () => {
      pm.markApiServerHealthy()
      pm.apiListening = true
    }
    pm.startSchemaWatcher = () => {}
    pm.stopSchemaWatcher = () => {}

    const result = await pm.sync()

    expect(generates.calls()).toBe(1)
    expect(result).toEqual({ ok: true, phase: 'healthy' })
    expect(pm.apiLastGenerateError).toBeNull()
    expect(pm.getStatus().errors.generate).toBeNull()
    // `POST /agent/api-server/sync` reports `apiServerStatus().buildError`, so a
    // successful sync must keep returning null there.
    expect((await pm.apiServerStatus()).buildError).toBeNull()
  })
})

describe('the sidecar reaching healthy clears a stale generate error', () => {
  it('drops a generate failure once /health answers', async () => {
    project()
    const pm = mk()
    pm.apiPhase = 'starting'
    pm.lastGenerateError = STALE
    // A bound, listening sidecar whose probe answers — the ensure loop is what
    // flips the phase, so stub the network edge instead of spawning a process.
    pm.apiServerProcess = { killed: false, kill: () => {} }
    pm.apiListening = true
    pm.startApiServer = async () => {}
    pm.probeApiServer = async () => 'ok'

    const result = await pm.ensureApiServer({ timeoutMs: 2000 })

    expect(result.phase).toBe('healthy')
    expect(pm.apiServerPhase).toBe('healthy')
    expect(pm.getStatus().errors.generate).toBeNull()
  })
})
