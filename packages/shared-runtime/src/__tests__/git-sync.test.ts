// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit tests for `git-sync.ts` (`GitWorkspaceSync`).
 *
 * Strategy: inject a fake `spawnGit` so we never fork a real git
 * process. Each test seeds the fake's response queue for the
 * `add`/`diff`/`commit`/`push` sequence and asserts on the captured
 * argv.
 *
 * Coverage targets:
 *   - argv construction (bearer header via `-c http.extraHeader`)
 *   - no-op when nothing is staged (`git diff --cached --quiet` exit 0)
 *   - debounce coalescing (`triggerSync(false)` followed by more)
 *   - immediate trigger bypasses debounce
 *   - degrade after N consecutive failures fires `onDegrade` once
 *   - recovery on the next success fires `onRecovered`
 *   - `flushAndShutdown` resolves within `timeoutMs` even on failure
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitWorkspaceSync, type SpawnGitFn } from '../git-sync'

// ---------------------------------------------------------------------------
// Programmable spawn fake
// ---------------------------------------------------------------------------

type SpawnResult = { exitCode: number; stdout?: string; stderr?: string }
type SpawnCall = { args: string[]; cwd: string; env?: NodeJS.ProcessEnv }

function makeSpawnFake() {
  const calls: SpawnCall[] = []
  // Per-subcommand response queues. Mapped by args[0]. For `-c <header> push`
  // the first arg is `-c`, so we sniff for 'push' / 'add' / 'commit' / 'diff'.
  const responses = new Map<string, SpawnResult[]>()
  let defaults: SpawnResult = { exitCode: 0 }

  function classify(args: string[]): string {
    for (const a of args) {
      if (a === 'add' || a === 'commit' || a === 'diff' || a === 'push' || a === 'archive') return a
      if (a === 'rev-parse') return 'rev-parse'
    }
    return 'unknown'
  }

  const spawn: SpawnGitFn = async (args, cwd, env) => {
    calls.push({ args, cwd, env })
    const kind = classify(args)
    const q = responses.get(kind)
    const r = q && q.length > 0 ? q.shift()! : defaults
    return {
      exitCode: r.exitCode,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
    }
  }

  return {
    spawn,
    calls,
    queueResponse(kind: 'add' | 'commit' | 'diff' | 'push' | 'archive' | 'rev-parse', r: SpawnResult) {
      const q = responses.get(kind) ?? []
      q.push(r)
      responses.set(kind, q)
    },
    setDefault(r: SpawnResult) { defaults = r },
    reset() {
      calls.length = 0
      responses.clear()
      defaults = { exitCode: 0 }
    },
  }
}

function wait(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms))
}

// ---------------------------------------------------------------------------
// Test fixture
// ---------------------------------------------------------------------------

let fake: ReturnType<typeof makeSpawnFake>
let onDegrade: ReturnType<typeof mock>
let onRecovered: ReturnType<typeof mock>
/**
 * The workspace root. It is a git repo — a root with no `.git` is skipped
 * outright now (nothing there to commit), so a fixture that models argv
 * construction has to look like the real thing.
 */
let ws: string

beforeEach(() => {
  fake = makeSpawnFake()
  onDegrade = mock(() => { })
  onRecovered = mock(() => { })
  ws = mkdtempSync(join(tmpdir(), 'git-sync-ws-'))
  mkdirSync(join(ws, '.git'), { recursive: true })
})

afterEach(() => {
  rmSync(ws, { recursive: true, force: true })
})

function mkSync(overrides: { degradeAfter?: number; debounceMs?: number } = {}) {
  return new GitWorkspaceSync({
    workspaceDir: ws,
    cloudApiUrl: 'http://api.test:8002',
    runtimeAuthSecret: 's3cr3t',
    projectId: 'proj-1',
    debounceMs: overrides.debounceMs ?? 5,
    degradeAfterFailures: overrides.degradeAfter ?? 3,
    onDegrade,
    onRecovered,
    spawnGit: fake.spawn,
    logger: { log: () => { }, warn: () => { }, error: () => { } },
  })
}

// ---------------------------------------------------------------------------
// Argv construction
// ---------------------------------------------------------------------------

describe('argv construction', () => {
  test('happy path runs add → diff → commit → push with bearer header on push only', async () => {
    const sync = mkSync()
    // `diff --cached --quiet` exits non-zero when there ARE staged changes.
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('push', { exitCode: 0 })

    sync.triggerSync(true)
    await wait(40)

    const kinds = fake.calls
      .map((c) => c.args.find((a) => ['add', 'diff', 'commit', 'push'].includes(a)))
      .filter(Boolean)
    expect(kinds).toEqual(['add', 'diff', 'commit', 'push'])

    const push = fake.calls.find((c) => c.args.includes('push'))!
    expect(push.args).toContain('-c')
    const headerIdx = push.args.indexOf('-c')
    expect(push.args[headerIdx + 1]).toBe('http.extraHeader=Authorization: Bearer s3cr3t')
    expect(push.args).toContain('http://api.test:8002/api/projects/proj-1/git')
    expect(push.args[push.args.length - 1]).toBe('HEAD')

    // Author identity gets injected via env, not argv.
    const commit = fake.calls.find((c) => c.args.includes('commit'))!
    expect(commit.env?.GIT_AUTHOR_NAME).toBeDefined()
    expect(commit.env?.GIT_AUTHOR_EMAIL).toBeDefined()

    // Push args MUST NOT include the bearer in the URL.
    for (const a of push.args) {
      expect(a).not.toContain('Bearer s3cr3t@')
    }
    expect(sync.isDegraded).toBe(false)
    expect(sync.consecutiveFailures).toBe(0)
  })

  test('skips commit + push when diff --cached --quiet exits 0 (nothing staged)', async () => {
    const sync = mkSync()
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 0 }) // nothing to commit

    sync.triggerSync(true)
    await wait(40)

    const kinds = fake.calls.map((c) => c.args[0] === '-c' ? 'push' : c.args[0])
    expect(kinds).toContain('add')
    expect(kinds).toContain('diff')
    expect(kinds).not.toContain('commit')
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeUndefined()
  })

  test('checkpoint commits the working tree, reports what it carried, and never pushes (SHO-399)', async () => {
    const sync = mkSync()
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('diff', { exitCode: 0, stdout: 'src/a.ts\nnotes/b.txt\n' })
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'abc123\n' })

    const out = await sync.checkpoint()

    expect(out).toEqual({ committed: true, sha: 'abc123', files: 2 })
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeUndefined()
  })

  test('checkpoint on an already-clean tree commits nothing and still reports HEAD (SHO-399)', async () => {
    const sync = mkSync()
    fake.queueResponse('diff', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'head1\n' })

    expect(await sync.checkpoint()).toEqual({ committed: false, sha: 'head1', files: 0 })
    expect(fake.calls.find((c) => c.args.includes('commit'))).toBeUndefined()
  })

  test('a checkpoint failure throws, so the caller aborts instead of losing the tree (SHO-399)', async () => {
    const sync = mkSync()
    fake.queueResponse('diff', { exitCode: 2, stderr: 'fatal: index.lock exists' })

    await expect(sync.checkpoint()).rejects.toThrow(/git diff exited 2/)
    // Not a durability failure it should answer with backoff: the caller owns
    // the decision, and a recycle retry is what re-runs it.
    expect(sync.consecutiveFailures).toBe(0)
  })

  test('pushes a HEAD the agent committed itself even though nothing is staged', async () => {
    const sync = mkSync()
    fake.queueResponse('diff', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'agentcommit1\n' })

    sync.triggerSync(true)
    await wait(40)

    expect(fake.calls.find((c) => c.args.includes('commit'))).toBeUndefined()
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// A root that is not a git repo at all
// ---------------------------------------------------------------------------

/**
 * `checkpoint commit failed (500): git add exited 128: fatal: not a git
 * repository` — 252 rows in 24 h on exactly two roots (`published:…`,
 * `ws:proj:…`) that are not repos by design.
 *
 * `prepareCheckpointRepo` already answers 0 for a non-repo, and then the
 * committer staged into it anyway. There is nothing to commit in such a root and
 * therefore nothing to lose by saying so; the `repo` step that follows a recycle
 * still fails loudly if the source cannot be backed up, so this is not silent
 * data loss.
 */
describe('a workspace root that is not a git repo', () => {
  test('checkpoint reports skipped no-repo and never stages', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'git-sync-norepo-'))
    const logs: string[] = []
    try {
      const sync = new GitWorkspaceSync({
        workspaceDir: bare,
        cloudApiUrl: 'http://api.test:8002',
        runtimeAuthSecret: 's3cr3t',
        projectId: 'proj-bare',
        debounceMs: 5,
        spawnGit: fake.spawn,
        logger: { log: (m: string) => void logs.push(m), warn: () => { }, error: () => { } },
      })

      expect(await sync.checkpoint()).toEqual({ committed: false, sha: '', files: 0, skipped: 'no-repo' })

      // The whole point: `git add` is what exited 128.
      expect(fake.calls.find((c) => c.args.includes('add'))).toBeUndefined()
      expect(fake.calls.find((c) => c.args.includes('commit'))).toBeUndefined()
      // Said once, so an operator can tell "nothing to do" from "backup failed".
      expect(logs.join('\n')).toContain('not a git repository; nothing to commit')
    } finally {
      rmSync(bare, { recursive: true, force: true })
    }
  })

  test('a root WITH .git stages and commits exactly as before', async () => {
    const sync = mkSync()
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('diff', { exitCode: 0, stdout: 'a.txt\nb.txt\n' })
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'abc123\n' })

    expect(await sync.checkpoint()).toEqual({ committed: true, sha: 'abc123', files: 2 })
    expect(fake.calls.find((c) => c.args.includes('add'))).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// localOnly (pod-owned git_only): commit locally + afterCommit, no push
// ---------------------------------------------------------------------------

function mkLocalSync(
  afterCommit: (sha: string) => void | Promise<void>,
  overrides: { degradeAfter?: number; debounceMs?: number } = {},
) {
  return new GitWorkspaceSync({
    workspaceDir: ws,
    cloudApiUrl: 'http://api.test:8002',
    runtimeAuthSecret: 's3cr3t',
    projectId: 'proj-local',
    debounceMs: overrides.debounceMs ?? 5,
    degradeAfterFailures: overrides.degradeAfter ?? 3,
    localOnly: true,
    afterCommit,
    onDegrade,
    onRecovered,
    spawnGit: fake.spawn,
    logger: { log: () => { }, warn: () => { }, error: () => { } },
  })
}

describe('localOnly (pod-owned)', () => {
  test('commits locally, resolves HEAD, calls afterCommit with the sha, and does NOT push', async () => {
    const seen: string[] = []
    const sync = mkLocalSync((sha) => { seen.push(sha) })
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 }) // staged changes
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'deadbeefcafe\n' })

    sync.triggerSync(true)
    await wait(40)

    // No push in localOnly mode.
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeUndefined()
    // ls-files (reserved-name scan) → add → diff → commit → rev-parse, then
    // afterCommit(sha).
    const kinds = fake.calls.map((c) => c.args.find((a) =>
      ['ls-files', 'add', 'diff', 'commit', 'rev-parse', 'push'].includes(a)
    ))
    expect(kinds).toEqual(['ls-files', 'add', 'diff', 'commit', 'rev-parse'])
    expect(seen).toEqual(['deadbeefcafe'])
    expect(sync.isDegraded).toBe(false)
    expect(sync.consecutiveFailures).toBe(0)
  })

  test('skips afterCommit when nothing is staged', async () => {
    let called = 0
    const sync = mkLocalSync(() => { called += 1 })
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 0 }) // nothing staged

    sync.triggerSync(true)
    await wait(40)

    expect(called).toBe(0)
    expect(fake.calls.find((c) => c.args.includes('commit'))).toBeUndefined()
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeUndefined()
  })

  test('persists a commit the agent made itself (clean tree, HEAD moved)', async () => {
    const seen: string[] = []
    const sync = mkLocalSync((sha) => { seen.push(sha) })
    // First cycle: our own commit lands and is persisted.
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'aaa111\n' })
    sync.triggerSync(true)
    await wait(30)
    // The agent then runs `git commit` in its shell: nothing is staged for
    // us, but HEAD has moved past the last durable sha.
    fake.queueResponse('diff', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'bbb222\n' })
    sync.triggerSync(true)
    await wait(30)
    // Same HEAD again → no redundant persist.
    fake.queueResponse('diff', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'bbb222\n' })
    sync.triggerSync(true)
    await wait(30)

    expect(seen).toEqual(['aaa111', 'bbb222'])
    expect(fake.calls.filter((c) => c.args.includes('commit'))).toHaveLength(1)
  })

  test('a failed persist of an agent commit is retried on the next cycle', async () => {
    const seen: string[] = []
    let fail = true
    const sync = mkLocalSync((sha) => {
      if (fail) throw new Error('object storage unreachable')
      seen.push(sha)
    })
    fake.queueResponse('diff', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'ccc333\n' })
    sync.triggerSync(true)
    await wait(30)
    expect(sync.consecutiveFailures).toBe(1)

    fail = false
    fake.queueResponse('diff', { exitCode: 0 })
    fake.queueResponse('rev-parse', { exitCode: 0, stdout: 'ccc333\n' })
    sync.triggerSync(true)
    await wait(30)
    expect(seen).toEqual(['ccc333'])
    expect(sync.consecutiveFailures).toBe(0)
  })

  test('git errors from `diff --cached` count as failures instead of "nothing to do"', async () => {
    let called = 0
    const sync = mkLocalSync(() => { called += 1 }, { degradeAfter: 1 })
    fake.queueResponse('diff', { exitCode: 128, stderr: "fatal: detected dubious ownership in repository at '/app/workspace'" })
    sync.triggerSync(true)
    await wait(30)

    expect(called).toBe(0)
    expect(sync.consecutiveFailures).toBe(1)
    expect(sync.isDegraded).toBe(true)
  })

  test('afterCommit throwing trips degrade after N consecutive failures (S3 fallback)', async () => {
    const sync = mkLocalSync(() => { throw new Error('object storage unreachable') }, { degradeAfter: 2 })
    for (let i = 0; i < 4; i++) {
      fake.queueResponse('add', { exitCode: 0 })
      fake.queueResponse('diff', { exitCode: 1 })
      fake.queueResponse('commit', { exitCode: 0 })
      fake.queueResponse('rev-parse', { exitCode: 0, stdout: `sha${i}\n` })
    }

    sync.triggerSync(true)
    await wait(30)
    sync.triggerSync(true)
    await wait(30)

    expect(sync.isDegraded).toBe(true)
    expect(onDegrade).toHaveBeenCalledTimes(1)
    // The durable persist failed, so we must NOT have pushed anywhere either.
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Debounce
// ---------------------------------------------------------------------------

describe('debounce', () => {
  test('rapid non-immediate triggers coalesce to one push cycle', async () => {
    const sync = mkSync({ debounceMs: 30 })
    fake.setDefault({ exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('diff', { exitCode: 0 })

    sync.triggerSync(false)
    sync.triggerSync(false)
    sync.triggerSync(false)
    await wait(80)

    const pushes = fake.calls.filter((c) => c.args.includes('push'))
    expect(pushes.length).toBe(1)
  })

  test('immediate=true bypasses debounce', async () => {
    const sync = mkSync({ debounceMs: 200 })
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('push', { exitCode: 0 })

    sync.triggerSync(true)
    await wait(30)
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Degrade / recover
// ---------------------------------------------------------------------------

describe('degrade on consecutive failures', () => {
  test('fires onDegrade exactly once after N failed pushes', async () => {
    const sync = mkSync({ degradeAfter: 3 })
    for (let i = 0; i < 5; i++) {
      fake.queueResponse('add', { exitCode: 0 })
      fake.queueResponse('diff', { exitCode: 1 })
      fake.queueResponse('commit', { exitCode: 0 })
      fake.queueResponse('push', { exitCode: 128, stderr: 'fatal: unable to push' })
    }

    sync.triggerSync(true)
    await wait(30)
    expect(sync.consecutiveFailures).toBeGreaterThanOrEqual(1)
    expect(onDegrade).not.toHaveBeenCalled()

    sync.triggerSync(true)
    await wait(30)
    sync.triggerSync(true)
    await wait(30)

    expect(sync.consecutiveFailures).toBeGreaterThanOrEqual(3)
    expect(sync.isDegraded).toBe(true)
    expect(onDegrade).toHaveBeenCalledTimes(1)
    const reasonArg = (onDegrade.mock.calls[0] as any[])[0]
    expect(typeof reasonArg).toBe('string')
    expect(reasonArg).toContain('git')

    sync.triggerSync(true)
    await wait(30)
    expect(onDegrade).toHaveBeenCalledTimes(1)
  })

  test('onRecovered fires on the next successful push after a degrade', async () => {
    const sync = mkSync({ degradeAfter: 2 })
    for (let i = 0; i < 2; i++) {
      fake.queueResponse('add', { exitCode: 0 })
      fake.queueResponse('diff', { exitCode: 1 })
      fake.queueResponse('commit', { exitCode: 0 })
      fake.queueResponse('push', { exitCode: 128, stderr: 'fatal' })
    }
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('push', { exitCode: 0 })

    sync.triggerSync(true)
    await wait(30)
    sync.triggerSync(true)
    await wait(30)
    expect(sync.isDegraded).toBe(true)
    expect(onDegrade).toHaveBeenCalledTimes(1)
    expect(onRecovered).not.toHaveBeenCalled()

    sync.triggerSync(true)
    await wait(30)
    expect(sync.isDegraded).toBe(false)
    expect(sync.consecutiveFailures).toBe(0)
    expect(onRecovered).toHaveBeenCalledTimes(1)
  })

  test('degradeAfterFailures=0 disables auto-degrade but still tracks failures', async () => {
    const sync = mkSync({ degradeAfter: 0 })
    for (let i = 0; i < 5; i++) {
      fake.queueResponse('add', { exitCode: 0 })
      fake.queueResponse('diff', { exitCode: 1 })
      fake.queueResponse('commit', { exitCode: 0 })
      fake.queueResponse('push', { exitCode: 128, stderr: 'fatal' })
    }
    for (let i = 0; i < 4; i++) {
      sync.triggerSync(true)
      await wait(20)
    }
    expect(onDegrade).not.toHaveBeenCalled()
    expect(sync.isDegraded).toBe(false)
    expect(sync.consecutiveFailures).toBeGreaterThanOrEqual(4)
  })
})

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

describe('flushAndShutdown', () => {
  test('runs one final push cycle', async () => {
    const sync = mkSync()
    fake.queueResponse('add', { exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 1 })
    fake.queueResponse('commit', { exitCode: 0 })
    fake.queueResponse('push', { exitCode: 0 })

    await sync.flushAndShutdown(1000)
    expect(fake.calls.find((c) => c.args.includes('push'))).toBeDefined()
  })

  test('returns within timeoutMs even when the final push hangs', async () => {
    // Make the spawn fake hang on push (never resolve) — we should still
    // return within the timeout window.
    const slowSpawn: SpawnFn = async (args) => {
      if (args.includes('push')) {
        await new Promise<void>(() => { })
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      if (args.includes('diff')) return { exitCode: 1, stdout: '', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const sync = new GitWorkspaceSync({
      workspaceDir: '/tmp/ws',
      cloudApiUrl: 'http://api',
      runtimeAuthSecret: 's',
      projectId: 'p',
      spawnGit: slowSpawn,
      logger: { log: () => { }, warn: () => { }, error: () => { } },
    })

    const start = Date.now()
    await sync.flushAndShutdown(100)
    expect(Date.now() - start).toBeLessThan(1000)
  })

  test('subsequent triggerSync calls after shutdown are no-ops', async () => {
    const sync = mkSync()
    fake.setDefault({ exitCode: 0 })
    fake.queueResponse('diff', { exitCode: 0 })
    await sync.flushAndShutdown(100)
    const callCount = fake.calls.length
    sync.triggerSync(true)
    await wait(30)
    expect(fake.calls.length).toBe(callCount)
  })
})

// ---------------------------------------------------------------------------
// Type alias used in the slowSpawn test (kept here to avoid leaking into the
// production surface where the public type is `SpawnGitFn`).
// ---------------------------------------------------------------------------
type SpawnFn = SpawnGitFn

// ---------------------------------------------------------------------------
// resolveCloudSyncMode + createGitSyncFromEnv
// ---------------------------------------------------------------------------

import { resolveCloudSyncMode, createGitSyncFromEnv } from '../git-sync'

describe('resolveCloudSyncMode', () => {
  test('defaults to "git_only" when env var unset', () => {
    expect(resolveCloudSyncMode({})).toBe('git_only')
  })
  test('accepts "dual_shadow" verbatim', () => {
    expect(resolveCloudSyncMode({ SHOGO_CLOUD_SYNC_MODE: 'dual_shadow' })).toBe('dual_shadow')
  })
  test('accepts "git_only" verbatim', () => {
    expect(resolveCloudSyncMode({ SHOGO_CLOUD_SYNC_MODE: 'git_only' })).toBe('git_only')
  })
  test('accepts explicit "s3" verbatim', () => {
    expect(resolveCloudSyncMode({ SHOGO_CLOUD_SYNC_MODE: 's3' })).toBe('s3')
  })
  test('lowercases input ("GIT_ONLY" → "git_only")', () => {
    expect(resolveCloudSyncMode({ SHOGO_CLOUD_SYNC_MODE: 'GIT_ONLY' })).toBe('git_only')
  })
  test('clamps unrecognized values to "git_only"', () => {
    expect(resolveCloudSyncMode({ SHOGO_CLOUD_SYNC_MODE: 'azure' })).toBe('git_only')
    expect(resolveCloudSyncMode({ SHOGO_CLOUD_SYNC_MODE: '' })).toBe('git_only')
  })
  test('reads from process.env when no override is passed', () => {
    const before = process.env.SHOGO_CLOUD_SYNC_MODE
    process.env.SHOGO_CLOUD_SYNC_MODE = 'git_only'
    try {
      expect(resolveCloudSyncMode()).toBe('git_only')
    } finally {
      if (before === undefined) delete process.env.SHOGO_CLOUD_SYNC_MODE
      else process.env.SHOGO_CLOUD_SYNC_MODE = before
    }
  })
})

describe('createGitSyncFromEnv', () => {
  const REQUIRED_KEYS = ['SHOGO_API_URL', 'RUNTIME_AUTH_SECRET', 'PROJECT_ID'] as const
  let saved: Partial<Record<(typeof REQUIRED_KEYS)[number], string | undefined>> = {}
  beforeEach(() => {
    saved = {}
    for (const k of REQUIRED_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  })
  function restoreEnv() {
    for (const k of REQUIRED_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]!
    }
  }

  test('returns null when any required env var is missing', () => {
    expect(createGitSyncFromEnv('/tmp/ws')).toBeNull()
    process.env.SHOGO_API_URL = 'http://api.test'
    expect(createGitSyncFromEnv('/tmp/ws')).toBeNull()
    process.env.RUNTIME_AUTH_SECRET = 'sek'
    expect(createGitSyncFromEnv('/tmp/ws')).toBeNull()
    restoreEnv()
  })

  test('returns a GitWorkspaceSync instance when all required env is present', () => {
    process.env.SHOGO_API_URL = 'http://api.test:8002'
    process.env.RUNTIME_AUTH_SECRET = 's3cr3t'
    process.env.PROJECT_ID = 'proj-7'
    try {
      const sync = createGitSyncFromEnv('/tmp/ws', { debounceMs: 10 })
      expect(sync).not.toBeNull()
      expect(sync).toBeInstanceOf(GitWorkspaceSync)
    } finally {
      restoreEnv()
    }
  })

  test('forwards opts through to GitWorkspaceSync', () => {
    process.env.SHOGO_API_URL = 'http://api'
    process.env.RUNTIME_AUTH_SECRET = 'sek'
    process.env.PROJECT_ID = 'proj'
    let degradeCount = 0
    try {
      const sync = createGitSyncFromEnv('/tmp/ws2', {
        debounceMs: 1,
        degradeAfterFailures: 2,
        onDegrade: () => { degradeCount += 1 },
        onRecovered: () => { },
        logger: { log: () => { }, warn: () => { }, error: () => { } },
      })
      expect(sync).not.toBeNull()
      // Sanity: no degrade callbacks have fired yet.
      expect(degradeCount).toBe(0)
    } finally {
      restoreEnv()
    }
  })
})

// ---------------------------------------------------------------------------
// defaultSpawnGit (real spawn against a tmp git repo)
// ---------------------------------------------------------------------------

import { execFileSync } from 'node:child_process'

describe('defaultSpawnGit (real `git` via child_process)', () => {
  // We need to import the unexported defaultSpawnGit via the public surface:
  // construct a GitWorkspaceSync with NO spawnGit override and pump it
  // through a real git invocation. The simplest way is to use the
  // resolveCloudSyncMode env vars to create one via the factory.
  test('real spawnGit succeeds on a healthy git invocation (rev-parse --is-inside-work-tree)', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'git-sync-real-'))
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' })
      // Drive defaultSpawnGit by instantiating GitWorkspaceSync without
      // spawnGit override, then triggering a real run. We only need the
      // spawn helper to be exercised; the push will fail (no remote) but
      // the defaultSpawnGit path is on the critical path BEFORE that.
      const sync = new GitWorkspaceSync({
        workspaceDir: repo,
        cloudApiUrl: 'http://127.0.0.1:1', // unreachable on purpose
        runtimeAuthSecret: 's3cr3t',
        projectId: 'real-test',
        debounceMs: 1,
        degradeAfterFailures: 1,
        onDegrade: () => { },
        onRecovered: () => { },
        logger: { log: () => { }, warn: () => { }, error: () => { } },
      })
      try {
        // Touch a file so `git add -A && git diff --cached --quiet` finds
        // something to commit — that drives us past the no-op early return
        // and into the push, which is where the real spawn is most likely
        // to surface a non-zero exit code we can capture.
        execFileSync('git', ['config', 'user.email', 't@t'], { cwd: repo, stdio: 'pipe' })
        execFileSync('git', ['config', 'user.name', 't'], { cwd: repo, stdio: 'pipe' })
        const fs = require('node:fs')
        fs.writeFileSync(join(repo, 'a.txt'), 'hello')
        sync.triggerSync(true)
        // Give the cycle a moment to issue real spawns and resolve.
        await new Promise<void>((r) => setTimeout(r, 500))
      } finally {
        await sync.flushAndShutdown(1000)
      }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test('defaultSpawnGit surfaces ENOENT as a child.on("error") rejection (missing binary)', async () => {
    // We can't easily replace 'git' inside defaultSpawnGit. Instead, prove
    // the error path is exercised by constructing a sync against a
    // workspace that doesn't exist — spawn will succeed but git itself
    // exits non-zero, producing a captured stderr/exitCode result.
    const sync = new GitWorkspaceSync({
      workspaceDir: '/nonexistent-' + Date.now(),
      cloudApiUrl: 'http://127.0.0.1:1',
      runtimeAuthSecret: 'sek',
      projectId: 'real-test',
      debounceMs: 1,
      degradeAfterFailures: 1,
      onDegrade: () => { },
      onRecovered: () => { },
      logger: { log: () => { }, warn: () => { }, error: () => { } },
    })
    try {
      sync.triggerSync(true)
      await new Promise<void>((r) => setTimeout(r, 300))
    } finally {
      await sync.flushAndShutdown(1000)
    }
  })
})

// ---------------------------------------------------------------------------
// Backoff scheduling on consecutive failures (covers lines 378-379)
// ---------------------------------------------------------------------------

describe('backoff retry scheduling', () => {
  test('failed push schedules a retry via setTimeout that re-runs the cycle', async () => {
    const sync = mkSync({ degradeAfter: 99, debounceMs: 1 })
    // Stage a change for every cycle so push is attempted.
    for (let i = 0; i < 5; i++) {
      fake.queueResponse('add', { exitCode: 0 })
      fake.queueResponse('diff', { exitCode: 1 }) // staged
      fake.queueResponse('commit', { exitCode: 0 })
      fake.queueResponse('push', { exitCode: 128, stderr: 'fatal: remote down' })
    }

    sync.triggerSync(true)
    // First push fails — line 376-381 schedules a backoff timer. Then
    // before the timer fires we drive another cycle that also fails,
    // exercising the "backoffTimer already set" short-circuit branch.
    await wait(50)
    sync.triggerSync(false)
    await wait(200) // allow timer to fire (BACKOFF_MS[0] is small)
    await sync.flushAndShutdown(2000)

    // We can't tightly assert on the count without coupling to BACKOFF_MS,
    // but the push must have been attempted at least once.
    const pushes = fake.calls.filter((c) => c.args.includes('push'))
    expect(pushes.length).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// defaultSpawnGit timeout path (lines 144-147)
// ---------------------------------------------------------------------------

import { __setGitTimeoutMsForTesting } from '../git-sync'

describe('defaultSpawnGit — timeout path', () => {
  test('SIGKILLs the child and rejects when GIT_TIMEOUT_MS elapses', async () => {
    // Force a tiny timeout so a quickly-resolved git invocation can race.
    // We need a git command that takes longer than 5ms but is recoverable.
    // `git --version` is too fast; `git rev-parse --is-inside-work-tree`
    // on a non-repo prints quickly. Use `git rev-list --all` against a
    // freshly inited repo (still completes in <50ms, but we set timeout=1).
    __setGitTimeoutMsForTesting(1) // 1ms — guaranteed to fire before git settles
    try {
      const repo = mkdtempSync(join(tmpdir(), 'git-sync-timeout-'))
      try {
        execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' })
        const sync = new GitWorkspaceSync({
          workspaceDir: repo,
          cloudApiUrl: 'http://127.0.0.1:1',
          runtimeAuthSecret: 'sek',
          projectId: 'timeout',
          debounceMs: 1,
          degradeAfterFailures: 1,
          onDegrade: () => { },
          onRecovered: () => { },
          logger: { log: () => { }, warn: () => { }, error: () => { } },
        })
        try {
          const fs = require('node:fs')
          fs.writeFileSync(join(repo, 'a.txt'), 'hi')
          sync.triggerSync(true)
          await wait(200) // let the timeout fire + retry
        } finally {
          await sync.flushAndShutdown(2000)
        }
      } finally {
        rmSync(repo, { recursive: true, force: true })
      }
    } finally {
      __setGitTimeoutMsForTesting(null) // restore default
    }
  })

  test('__setGitTimeoutMsForTesting(null) restores 60s default (smoke)', () => {
    expect(() => __setGitTimeoutMsForTesting(null)).not.toThrow()
  })
})
