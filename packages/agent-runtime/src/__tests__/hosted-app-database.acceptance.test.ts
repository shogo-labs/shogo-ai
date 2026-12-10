// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-684 acceptance — the host-supplied App database, end to end.
 *
 * PR #2415 gives one single-project runtime a database the host owns
 * (`SHOGO_HOSTED_APP_DATABASE_URL`) and promises four things that must hold
 * *together*, on the same env:
 *
 *   AC1. The desktop's own `SHOGO_APP_DATABASE_URL` (its `shogo.db`, inherited
 *        by every runtime) is never mistaken for a host database.
 *   AC2. Codegen never pushes a schema to the host database — including the
 *        SDK-CLI fallback used when a project has no `scripts/generate.ts`.
 *   AC3. The agent shell works against that same database, and the
 *        schema-mutating chips refuse.
 *   AC4. Every report (sync result, system prompt) says "regenerated but not
 *        pushed".
 *
 * The unit suites pin each surface individually; this file pins that they
 * agree, so a later change cannot leave the sidecar on one database and the
 * agent on another.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { execFileSync } from 'child_process'

/** Swapped per test for a fake `bun` that records the env codegen receives. */
let bunBinary = 'bun'

// `runShogoGenerate()` spawns `pkg.bunBinary`, and `sync()`'s prisma steps are
// not what these tests are about — stub both so a temp project never runs real
// prisma against a real database.
import { mock } from 'bun:test'
mock.module('@shogo/shared-runtime', () => ({
  pkg: {
    get bunBinary() {
      return bunBinary
    },
    prismaGenerateAsync: async () => {},
    prismaDbPushAsync: async () => {},
  },
  resolveBinInvocation: (_cwd: string, _bin: string) => null,
}))

import { PreviewManager, resolveApiServerEnv } from '../preview-manager'
import { buildExecEnv } from '../sandbox-exec'
import { buildQuickCommands } from '../quick-commands'
import { HOSTED_APP_DATABASE_URL_ENV, HOST_OWNS_SCHEMA_NOTE } from '../hosted-app-database'
import { AgentGateway } from '../gateway'

const HOSTED_URL = 'postgres://app_rt:secret@pg.internal:5432/odin?schema=app_42'
const DESKTOP_SHOGO_DB = 'file:/Users/me/Library/Application Support/Shogo/data/shogo.db'

let dir: string
const managers: PreviewManager[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sho684-acceptance-'))
  bunBinary = 'bun'
  // These tests describe a single-project runtime. The test runner may itself
  // be inside a workspace runtime (this agent's shell is), where a host
  // database is deliberately ignored — clear it so every surface below answers
  // the single-project question.
  delete process.env.WORKSPACE_RUNTIME
  delete process.env.WORKSPACE_DATABASE_URLS
})

afterEach(() => {
  for (const m of managers) {
    try {
      m.stop()
    } catch {}
  }
  managers.length = 0
  delete process.env[HOSTED_APP_DATABASE_URL_ENV]
  delete process.env.SHOGO_APP_DATABASE_URL
  delete process.env.WORKSPACE_RUNTIME
  delete process.env.WORKSPACE_DATABASE_URLS
  rmSync(dir, { recursive: true, force: true })
})

/** `project/` under the workspace dir: package.json, schema, plus `files`. */
function project(files: Record<string, string> = {}): string {
  const p = join(dir, 'project')
  mkdirSync(join(p, 'prisma'), { recursive: true })
  writeFileSync(join(p, 'package.json'), JSON.stringify({ name: 'app', ...JSON.parse(files['package.json'] ?? '{}') }))
  writeFileSync(join(p, 'prisma/schema.prisma'), 'model User {\n  id Int @id\n}\n')
  for (const [name, body] of Object.entries(files)) {
    if (name === 'package.json') continue
    const target = join(p, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body)
  }
  return p
}

function mk(): PreviewManager {
  const m = new PreviewManager({
    workspaceDir: dir,
    runtimePort: 38311,
    publicUrl: 'https://preview.example/sho684',
    localMode: false,
    apiPort: 38312,
  })
  ;(m as any).killApiServer = async () => {}
  managers.push(m)
  return m
}

/** Replace `pkg.bunBinary` with a script that records `DATABASE_URL` + the flag. */
function fakeBun(envFile: string): void {
  const path = join(dir, 'fake-bun.sh')
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$DATABASE_URL" "\${SHOGO_SKIP_DB_PUSH:-unset}" > '${envFile}'\n`,
    'utf-8',
  )
  chmodSync(path, 0o755)
  bunBinary = path
}

function chip(id: string, cwd: string): string {
  return buildQuickCommands(cwd).find((c) => c.id === id)!.command
}

describe('SHO-684 · one hosted URL drives every surface', () => {
  it('hands the sidecar, the agent shell and codegen the same URL, and says the schema was not pushed', async () => {
    const cwd = project({
      'package.json': JSON.stringify({ scripts: { generate: 'bun scripts/generate.ts' } }),
      'scripts/generate.ts': `if (process.env.SHOGO_SKIP_DB_PUSH !== '1') await Bun.spawn(['bun', 'run', 'db:push']).exited\n`,
    })
    const envFile = join(dir, 'generate-env.txt')
    fakeBun(envFile)
    process.env[HOSTED_APP_DATABASE_URL_ENV] = HOSTED_URL

    // 1. The API sidecar serves the App on the host database.
    const sidecar = resolveApiServerEnv({ parentEnv: process.env, portStr: '4321', cwd })
    expect(sidecar.DATABASE_URL).toBe(HOSTED_URL)

    // 2. The agent shell works against the same database, never the raw credential.
    const shell = buildExecEnv(cwd)
    expect(shell.DATABASE_URL).toBe(HOSTED_URL)
    expect(shell[HOSTED_APP_DATABASE_URL_ENV]).toBeUndefined()

    // 3. Codegen runs with the host URL and the no-push flag.
    expect(await (mk() as any).runShogoGenerate()).toBe(true)
    expect(readFileSync(envFile, 'utf-8').trim().split('\n')).toEqual([HOSTED_URL, '1'])

    // 4. The schema chips refuse instead of pushing to the host database.
    for (const id of ['prisma-push', 'prisma-migrate', 'prisma-reset']) {
      expect(chip(id, cwd)).not.toContain('prisma db push')
      expect(chip(id, cwd)).toContain('host owns this database schema')
    }

    // 5. Every report says regenerated-but-not-pushed, with the shared wording.
    const sync = await mk().sync()
    expect(sync.schemaPushed).toBe(false)
    expect(sync.schemaNote).toBe(HOST_OWNS_SCHEMA_NOTE)
  })
})

describe('SHO-684 · AC1 — the desktop SHOGO_APP_DATABASE_URL is never a host database', () => {
  it('leaves the sidecar, the shell, codegen, the chips and the sync result exactly as on main', async () => {
    const cwd = project({
      'package.json': JSON.stringify({ scripts: { generate: 'bun scripts/generate.ts' } }),
      'scripts/generate.ts': `console.log('legacy codegen')\n`,
    })
    const envFile = join(dir, 'generate-env.txt')
    fakeBun(envFile)
    // The desktop sets this in every agent runtime it starts.
    process.env.SHOGO_APP_DATABASE_URL = DESKTOP_SHOGO_DB

    const sqlite = `file:${join(cwd, 'prisma', 'dev.db')}`
    expect(resolveApiServerEnv({ parentEnv: process.env, portStr: '4321', cwd }).DATABASE_URL).toBe(sqlite)
    expect(buildExecEnv(cwd).DATABASE_URL).toBe(sqlite)
    expect(await (mk() as any).runShogoGenerate()).toBe(true)
    expect(readFileSync(envFile, 'utf-8').trim().split('\n')).toEqual([sqlite, 'unset'])

    // Nothing refuses, because nothing is host-owned.
    expect(chip('prisma-push', cwd)).toBe('bun x --bun prisma db push')
    expect(chip('prisma-reset', cwd)).toBe('bun x --bun prisma db push --force-reset')

    const sync = await mk().sync()
    expect(sync.schemaPushed).toBeUndefined()
    expect(sync.schemaNote).toBeUndefined()
  })
})

describe('SHO-684 · AC2/AC3 — a workspace runtime never adopts the host database', () => {
  it('keeps each project on its WORKSPACE_DATABASE_URLS entry and the shell on sqlite', () => {
    const cwd = project()
    process.env[HOSTED_APP_DATABASE_URL_ENV] = HOSTED_URL
    process.env.WORKSPACE_RUNTIME = 'true'
    process.env.WORKSPACE_DATABASE_URLS = JSON.stringify({ 'proj-a': 'postgres://proj/a' })

    const sidecar = resolveApiServerEnv({ parentEnv: process.env, portStr: '4321', cwd, projectId: 'proj-a' })
    expect(sidecar.DATABASE_URL).toBe('postgres://proj/a')
    expect(buildExecEnv(cwd).DATABASE_URL).toBe(`file:${cwd}/prisma/dev.db`)
    expect(chip('prisma-push', cwd)).toBe('bun x --bun prisma db push')
  })
})

// The SDK-CLI fallback is the one codegen path that pushes without any
// `scripts/generate.ts`: a project with a schema but no script gets
// `bun x --bun prisma db push --accept-data-loss`. It is handed the host URL,
// so only the CLI's own flag check keeps the push off the host database.
const cliPath = join(import.meta.dir, '../../../sdk/bin/cli.mjs')

describe.skipIf(process.platform === 'win32')('SHO-684 · AC2 — the SDK-CLI fallback honours the no-push flag', () => {
  function cliProject(): string {
    const p = join(dir, 'no-script-project')
    mkdirSync(join(p, 'prisma'), { recursive: true })
    writeFileSync(join(p, 'prisma/schema.prisma'), 'model User {\n  id Int @id\n}\n')
    return p
  }

  function fakeCli(): string[] {
    const bin = join(dir, 'fake-bin')
    mkdirSync(bin, { recursive: true })
    const marker = join(dir, 'cli-spawns.txt')
    writeFileSync(join(bin, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\nexit 0\n`, 'utf-8')
    chmodSync(join(bin, 'bun'), 0o755)
    return [bin, marker]
  }

  function runCli(cwd: string, env: Record<string, string>, bin: string): void {
    execFileSync(process.execPath, [cliPath, 'generate'], {
      cwd,
      env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      encoding: 'utf-8',
      stdio: 'pipe',
    })
  }

  it('skips prisma db push when SHOGO_SKIP_DB_PUSH=1', () => {
    const cwd = cliProject()
    const [bin, marker] = fakeCli()
    runCli(cwd, { DATABASE_URL: HOSTED_URL, SHOGO_SKIP_DB_PUSH: '1' }, bin)

    const spawns = existsSync(marker) ? readFileSync(marker, 'utf-8') : ''
    expect(spawns).toContain('x --bun prisma generate') // codegen still ran
    expect(spawns).not.toContain('db push')
  })

  it('does push without the flag — the guard, not something else, is what protects the host database', () => {
    const cwd = cliProject()
    const [bin, marker] = fakeCli()
    runCli(cwd, { DATABASE_URL: HOSTED_URL }, bin)

    expect(readFileSync(marker, 'utf-8')).toContain('db push --accept-data-loss')
  })
})

describe('SHO-684 · AC4 — the system prompt matches the runtime', () => {
  function promptFor(hostOwnsSchema: boolean): string {
    const pm = {
      apiServerPhase: 'healthy',
      apiLastGenerateError: null,
      apiServerUrl: 'http://localhost:3001',
      getActiveRoutes: () => ['users'],
      getSchemaModels: () => ['User'],
      hostOwnsSchema,
    }
    return (AgentGateway.prototype as any).buildSkillServerPromptSection.call({
      config: { shellEnabled: true },
      resolveApiServerTarget: () => pm,
    })
  }

  it('says a schema edit is regenerated but NOT pushed when the host owns the database', () => {
    const prompt = promptFor(true)
    expect(prompt).toContain('Does not run `prisma db push`')
    expect(prompt).toContain('regenerated but NOT pushed')
    expect(prompt).toContain('does not manage your database schema')
    expect(prompt).not.toContain('2. Runs `prisma db push`')
  })

  it('still promises the push when no host database is set (unchanged)', () => {
    const prompt = promptFor(false)
    expect(prompt).toContain('2. Runs `prisma db push`')
    expect(prompt).not.toContain('Does not run `prisma db push`')
  })
})
