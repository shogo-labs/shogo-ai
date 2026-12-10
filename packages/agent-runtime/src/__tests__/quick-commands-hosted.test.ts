// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-684 item 3 — a host-supplied App database owns its schema, so the
 * schema-mutating quick commands must refuse instead of pushing to it.
 *
 *   bun test packages/agent-runtime/src/__tests__/quick-commands-hosted.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildQuickCommands } from '../quick-commands'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sho684-quick-'))
  mkdirSync(join(dir, 'prisma'), { recursive: true })
  writeFileSync(join(dir, 'prisma', 'schema.prisma'), 'model User {\n  id Int @id\n}\n')
  // A single-project runtime is the absence of WORKSPACE_RUNTIME; the test
  // runner itself may be inside one.
  delete process.env.WORKSPACE_RUNTIME
})

const savedHosted = process.env.SHOGO_HOSTED_APP_DATABASE_URL
const savedWorkspace = process.env.WORKSPACE_RUNTIME

afterEach(() => {
  if (savedHosted === undefined) delete process.env.SHOGO_HOSTED_APP_DATABASE_URL
  else process.env.SHOGO_HOSTED_APP_DATABASE_URL = savedHosted
  if (savedWorkspace === undefined) delete process.env.WORKSPACE_RUNTIME
  else process.env.WORKSPACE_RUNTIME = savedWorkspace
  rmSync(dir, { recursive: true, force: true })
})

function byId(id: string) {
  return buildQuickCommands(dir).find((c) => c.id === id)!
}

describe('quick commands with a hosted App database', () => {
  it('refuses db push / migrate / reset without running them', () => {
    process.env.SHOGO_HOSTED_APP_DATABASE_URL = 'postgres://app_rt@pg/odin?schema=app_42'
    for (const id of ['prisma-push', 'prisma-migrate', 'prisma-reset']) {
      const cmd = byId(id)
      expect(cmd.command).not.toContain('prisma db push')
      expect(cmd.command).not.toContain('prisma migrate')
      // The chip explains why instead of silently doing nothing.
      expect(cmd.command).toContain('host owns this database schema')
      expect(cmd.description).toContain('host owns this database schema')
    }
    // Codegen is not a schema write — it still runs.
    expect(byId('prisma-generate').command).toBe('bun x --bun prisma generate')
  })

  it('leaves the commands untouched when no host database is set', () => {
    delete process.env.SHOGO_HOSTED_APP_DATABASE_URL
    expect(byId('prisma-push').command).toBe('bun x --bun prisma db push')
    expect(byId('prisma-reset').command).toBe('bun x --bun prisma db push --force-reset')
    expect(byId('prisma-migrate').command).toBe('bun x --bun prisma migrate dev --name auto')
  })

  it('ignores the hosted URL in a workspace runtime', () => {
    process.env.SHOGO_HOSTED_APP_DATABASE_URL = 'postgres://app_rt@pg/odin?schema=app_42'
    process.env.WORKSPACE_RUNTIME = 'true'
    expect(byId('prisma-push').command).toBe('bun x --bun prisma db push')
  })
})
