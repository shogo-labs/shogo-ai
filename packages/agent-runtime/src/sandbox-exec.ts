// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Docker Sandbox Execution
 *
 * Wraps shell commands in ephemeral Docker containers for isolation.
 * Non-main sessions run commands inside a sandboxed container with:
 * - Workspace directory mounted read-write
 * - No network by default
 * - Resource limits (memory, CPU)
 * - Automatic container cleanup (--rm)
 */

import { execSync, spawn, spawnSync, type ChildProcess } from '@shogo/shared-runtime/child-process'
import { readFileSync, existsSync } from 'fs'
import { join, isAbsolute, resolve, sep } from 'path'
import { randomBytes } from 'crypto'
import type { SandboxConfig } from './types'
import { prependRgToPath } from './rg-resolve'
import { trackExecProcess } from './exec-memory-guard'
import { containChild, type Containment, type ProcessMember } from './process-tree'
import { runtimeHostedAppDatabaseUrl } from './hosted-app-database'

// ---------------------------------------------------------------------------
// Windows shell resolution — use Git Bash when available so Unix commands
// (head, tail, grep, find, cat, wc, xargs, pipes …) work transparently.
// ---------------------------------------------------------------------------

let _resolvedShell: string | undefined | false = false // false = not yet resolved

function resolveShell(): string | undefined {
  if (_resolvedShell !== false) return _resolvedShell || undefined

  if (process.platform !== 'win32') {
    _resolvedShell = undefined
    return undefined
  }

  const candidates = [
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      _resolvedShell = candidate
      return candidate
    }
  }

  // Last resort: check PATH
  try {
    const result = execSync('where.exe bash', { encoding: 'utf-8', timeout: 5_000, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
    const firstLine = result.split('\n')[0]?.trim()
    if (firstLine && existsSync(firstLine)) {
      _resolvedShell = firstLine
      return firstLine
    }
  } catch {}

  _resolvedShell = undefined
  return undefined
}

// ---------------------------------------------------------------------------
// Shell capability: can this shell report a pipeline's own status?
// ---------------------------------------------------------------------------
// SHO-141 (#1634): `cmd | tail -25` used to report the exit code of `tail`, so
// a failure anywhere to the left of the last `|` was invisible and the task was
// reported as a success. `set -o pipefail` makes the shell return the leftmost
// non-zero status instead. Not every shell has it (cmd.exe, dash, busybox ash),
// so the capability is probed once per shell and the answer is carried all the
// way to the agent: a command whose pipeline status is unverifiable says so
// rather than printing a number that belongs to the last stage.

/** A shell to run `command` under, and whether it can report a pipeline's status. */
export interface ShellChoice {
  /** Absolute path to the shell binary, or `null` for the platform default (`spawn(…, { shell: true })`). */
  shell: string | null
  /** The shell accepts `set -o pipefail`, so a pipeline reports its leftmost failure. */
  pipefail: boolean
  /** How the shell is named in a result that has to say the status is unavailable. */
  label: string
}

export interface ShellProbeOptions {
  platform?: NodeJS.Platform
  /** Ordered shell paths to try. `null` means "the platform default shell". */
  candidates?: Array<string | null>
  /** Injectable capability probe (tests run it without the real shells). */
  probe?: (shell: string) => boolean
}

const _pipefailCapability = new Map<string, boolean>()

/** Does `shell` accept `set -o pipefail`? Cached: this spawns a process. */
function shellHasPipefail(shell: string): boolean {
  const cached = _pipefailCapability.get(shell)
  if (cached !== undefined) return cached
  let ok = false
  try {
    const res = spawnSync(shell, ['-c', 'set -o pipefail'], {
      timeout: 5_000,
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    ok = res.status === 0
  } catch {
    ok = false
  }
  _pipefailCapability.set(shell, ok)
  return ok
}

function shellLabelFor(shell: string | null, platform: NodeJS.Platform): string {
  if (!shell) return platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const base = shell.split(/[\\/]/).pop() || shell
  return base.toLowerCase().includes('bash') ? 'bash' : base
}

function defaultShellCandidates(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    const git = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
    ]
    const fromPath = resolveShell()
    return fromPath ? [fromPath, ...git] : git
  }
  // POSIX: prefer a shell that can do pipefail over /bin/sh (dash has no
  // pipefail on Debian/Ubuntu and silently keeps the masked 0).
  return ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/bin/zsh', '/usr/bin/zsh', '/bin/sh']
}

/**
 * Pick the shell for a command: the first candidate that exists and accepts
 * `set -o pipefail`, else the platform default (which may not).
 */
export function chooseShell(opts: ShellProbeOptions = {}): ShellChoice {
  const platform = opts.platform ?? process.platform
  const probe = opts.probe ?? shellHasPipefail
  const candidates = opts.candidates ?? defaultShellCandidates(platform)

  for (const candidate of candidates) {
    if (!candidate) break
    if (!existsSync(candidate)) continue
    if (probe(candidate)) {
      return { shell: candidate, pipefail: true, label: shellLabelFor(candidate, platform) }
    }
  }

  // No capable shell. An explicit last candidate wins as the runner; otherwise
  // the platform default (`/bin/sh` or cmd.exe) runs it without pipefail.
  const explicit = candidates.filter((c): c is string => !!c && existsSync(c))
  const fallback = explicit[explicit.length - 1] ?? null
  return {
    shell: fallback,
    pipefail: false,
    label: shellLabelFor(fallback, platform),
  }
}

let _shellChoice: ShellChoice | undefined

/** The cached shell decision for this process. */
function resolvedShellChoice(): ShellChoice {
  if (!_shellChoice) _shellChoice = chooseShell()
  return _shellChoice
}

/**
 * The command to hand the shell: prefixed with `set -o pipefail;` when the
 * shell supports it, untouched when it does not.
 */
export function applyPipefail(command: string, pipefail: boolean): string {
  if (!pipefail) return command
  // `set -o pipefail` only applies to the shell that reads it, so it has to be
  // part of the same `-c` string as the command.
  return `set -o pipefail; ${command}`
}

/** The `bash -c` command the sandbox container runs. bash always has pipefail. */
export function sandboxShellCommand(command: string): string {
  return applyPipefail(command, true)
}

/**
 * True when `command` contains a pipeline (`|`, not `||`). Quoted spans are
 * skipped so `echo 'a | b'` is not mistaken for one.
 */
export function commandHasPipeline(command: string): boolean {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch !== '|') continue
    if (command[i + 1] === '|' || command[i - 1] === '|') { i++; continue }
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// `bunx` → `bun x` shim for Windows
// ---------------------------------------------------------------------------
// Defense-in-depth for `bunx` not being on PATH on Windows.
//
// Primary fix: `apps/desktop/scripts/download-bun.mjs` now extracts
// `bunx.exe` alongside `bun.exe` so Shogo Desktop's bundled bun
// directory (which is prepended to PATH in `local-server.ts`) resolves
// `bunx` natively. This shim is the safety net for:
//   - Older Shogo Desktop installs where the bundle predates that fix
//   - Custom Windows bun installs (manual unzip / pre-1.2 builds) that
//     ship `bun.exe` without the `bunx.exe` companion
//   - User-written commands typed into the agent that say `bunx ...`
//
// Without this shim, a `'bunx' is not recognized` error trips the very
// first time the agent runs `bunx shogo generate`, `bunx prisma db push`,
// `bunx tsc --noEmit`, `bunx shadcn add ...`, etc. — and the failure
// mode is cryptic because the message comes from cmd.exe, not bun.
//
// `bun x …` is bun's built-in equivalent and only requires `bun` on
// PATH, so we transparently rewrite leading-position `bunx <args>`
// (and bare `bunx`) to `bun x <args>`. The rewrite is scoped to
// commands that *start* with `bunx ` and to occurrences after a shell
// separator (`&&`, `||`, `;`, `|`, newline) so we don't accidentally
// clobber argument substrings like `grep bunx README.md` or
// `echo "ran bunx"`.
//
// The rewrite is a no-op on macOS / Linux (where bunx normally exists
// as a symlink to bun) and on Windows when the command doesn't
// reference bunx — keeping the hot path zero-cost.

const BUNX_REWRITE_RE = /(^|[\r\n;&|]\s*)bunx(\s|$)/g

export function rewriteBunxOnWindows(command: string): string {
  if (process.platform !== 'win32') return command
  if (!command.includes('bunx')) return command
  return command.replace(BUNX_REWRITE_RE, (_, lead: string, trail: string) => `${lead}bun x${trail}`)
}

// ---------------------------------------------------------------------------
// `>nul` redirections on Windows (SHO-180 / #1686)
// ---------------------------------------------------------------------------
// The tool description tells the model to avoid cmd habits, but `2>nul` is
// written often enough that it matters: under Git Bash — the shell `exec` uses
// on Windows — `nul` is not the DOS device, so the command silently creates a
// real file called `nul` in the cwd. That file can never be indexed by git on
// Windows, which stopped the workspace's backup sync for three days.
//
// Rewrite a bare `nul` *redirection target* to `/dev/null` (which Git Bash
// provides) before spawning. Only the target is touched: a command or argument
// merely containing `nul` — `echo nul`, `git add nul`, `nul.txt` — is left
// alone, and so is anything inside single or double quotes.

/** `[n]>` / `>>` / `&>` followed by a bare `nul`, ending a word. */
const NUL_TARGET_RE = /(?:[0-9]|&)?>>?\s*nul(?=$|[\s;&|)<>])/iy

/**
 * Point bare `nul` redirection targets at `/dev/null`. A no-op unless the
 * command will run under a POSIX shell (Git Bash) on Windows: cmd.exe and
 * PowerShell already treat `nul` as the null device.
 */
export function rewriteNulRedirectsOnWindows(
  command: string,
  opts: { platform?: NodeJS.Platform; shellLabel?: string } = {},
): string {
  const platform = opts.platform ?? process.platform
  if (platform !== 'win32') return command
  if (!/(?:^|[^a-z0-9_.-])nul(?:$|[^a-z0-9_.-])/i.test(command)) return command
  if (!(opts.shellLabel ?? '').toLowerCase().includes('bash')) return command

  let out = ''
  let quote: '"' | "'" | null = null
  let i = 0
  while (i < command.length) {
    const ch = command[i]
    if (quote) {
      out += ch
      if (ch === '\\' && quote === '"') {
        out += command[i + 1] ?? ''
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      i++
      continue
    }
    // A redirection operator only starts a target at a word boundary.
    if ((ch === '>' || ch === '&' || /[0-9]/.test(ch)) && (i === 0 || /[\s;&|(]/.test(command[i - 1]))) {
      NUL_TARGET_RE.lastIndex = i
      const m = NUL_TARGET_RE.exec(command)
      if (m) {
        out += `${m[0].slice(0, -3)}/dev/null`
        i += m[0].length
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

// Project-scoped env vars that are safe for the agent to read.
//
// RUNTIME_AUTH_SECRET is only in this list for the *single-project* runtime,
// where it is that project's own `rt_v1_` token: derived per project (HMAC of
// projectId + signing secret), so reading it grants nothing beyond the project
// the agent already runs in. On a workspace runtime the same variable is the
// **workspace** token (`wrt_v1_…`), valid for every project in the workspace —
// it must never reach agent-spawned code, and `buildExecEnv()` replaces it with
// the cwd project's token or drops it (SHO-228).
const PROJECT_SCOPED_SAFE = new Set([
  'RUNTIME_AUTH_SECRET',
  'WEBHOOK_TOKEN',
  // HMAC(projectId + AI_PROXY_SECRET): project-scoped, and it grants nothing
  // beyond the spend this agent already has through its own tools. Kept
  // visible so `exec` children (e.g. `bunx shogo 3d generate`) can call the AI
  // proxy. AI_PROXY_SECRET — the signing key — stays redacted below.
  'AI_PROXY_TOKEN',
])

// Env vars that must never leak to agent-spawned child processes.
// Patterns are matched case-insensitively against env var names.
// Defense-in-depth: even if purgeSecretsFromEnv() already removed them from
// process.env, this list catches anything that was re-injected or missed.
const REDACTED_ENV_PATTERNS = [
  /^BETTER_AUTH_SECRET$/i,
  /^AI_PROXY_SECRET$/i,
  /^PREVIEW_TOKEN_SECRET$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^OPENAI_API_KEY$/i,
  /^STRIPE_SECRET_KEY$/i,
  /^STRIPE_WEBHOOK_SECRET$/i,
  /^GH_APP_CLIENT_SECRET$/i,
  /^GH_APP_PRIVATE_KEY$/i,
  /^GH_APP_WEBHOOK_SECRET$/i,
  /^COMPOSIO_API_KEY$/i,
  /^SERPER_API_KEY$/i,
  /^GOOGLE_CLIENT_SECRET$/i,
  /^AWS_SECRET_ACCESS_KEY$/i,
  /^DATABASE_URL$/i,
  /^PROJECTS_DATABASE_URL$/i,
  /SECRET/i,
  /PRIVATE_KEY/i,
  /INGESTION_KEY/i,
  /_TOKEN$/i,
  /API_KEY$/i,
]

function isRedacted(key: string): boolean {
  if (PROJECT_SCOPED_SAFE.has(key)) return false
  return REDACTED_ENV_PATTERNS.some((p) => p.test(key))
}

/**
 * DATABASE_URL / PROJECTS_DATABASE_URL are redacted because in production they
 * are Postgres/MySQL connection strings carrying credentials. The local
 * sandbox/preview database, however, is a plain sqlite file URL
 * (`file:.../dev.db`) — not a secret — and the agent legitimately needs it to
 * run `prisma db push` / `shogo generate` directly (otherwise the push is
 * skipped and the schema never reaches the DB). Treat ONLY file:-scheme values
 * as non-secret; anything else (postgres://, mysql://, libsql://, …) stays
 * redacted. Value-aware, so a stray real credential is never let through.
 */
function isNonSecretDbUrl(key: string, value: string | undefined): boolean {
  if (!/^(DATABASE_URL|PROJECTS_DATABASE_URL)$/i.test(key)) return false
  return typeof value === 'string' && /^file:/i.test(value.trim())
}

// Keys to capture into JS variables then delete from process.env.
// After purgeSecretsFromEnv() runs, these are no longer visible to
// child processes, `env`, `printenv`, or `echo $VAR`.
const PURGE_KEYS = [
  'BETTER_AUTH_SECRET',
  'AI_PROXY_SECRET',
  'PREVIEW_TOKEN_SECRET',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'GH_APP_CLIENT_SECRET',
  'GH_APP_PRIVATE_KEY',
  'GH_APP_WEBHOOK_SECRET',
  'COMPOSIO_API_KEY',
  'SERPER_API_KEY',
  'GOOGLE_CLIENT_SECRET',
  'AWS_SECRET_ACCESS_KEY',
  'DATABASE_URL',
  'PROJECTS_DATABASE_URL',
  'SIGNOZ_INGESTION_KEY',
]

const capturedSecrets = new Map<string, string>()

/**
 * Capture secrets into memory then delete them from process.env.
 * Call once at startup, after all modules that read env directly have loaded.
 * Captured values are retrievable via getCapturedSecret().
 */
export function purgeSecretsFromEnv(): void {
  for (const key of PURGE_KEYS) {
    const val = process.env[key]
    // Keep non-secret sqlite file: DB URLs visible (see isNonSecretDbUrl) so
    // the agent can run prisma against the local preview DB.
    if (val !== undefined && !isNonSecretDbUrl(key, val)) {
      capturedSecrets.set(key, val)
      delete process.env[key]
    }
  }
  // Also purge any remaining env vars that match the broad patterns
  for (const key of Object.keys(process.env)) {
    if (isRedacted(key) && !isNonSecretDbUrl(key, process.env[key])) {
      if (!capturedSecrets.has(key) && process.env[key] !== undefined) {
        capturedSecrets.set(key, process.env[key]!)
      }
      delete process.env[key]
    }
  }
}

/** Retrieve a secret that was captured before purging. */
export function getCapturedSecret(key: string): string | undefined {
  return capturedSecrets.get(key)
}

// Database connection strings that must NEVER be inherited by an agent shell,
// regardless of scheme. The agent only ever sees a project-scoped DATABASE_URL
// injected explicitly by buildExecEnv() — pinned to the project's own sqlite
// (or, in a hosted App runtime, the host-supplied app database) — so a
// `prisma migrate reset` / `db push` it runs can't reach the desktop app
// database (SHOGO_APP_DATABASE_URL), a host-supplied app database in raw form
// (SHOGO_HOSTED_APP_DATABASE_URL), a provisioned project DB
// (PROJECTS_DATABASE_URL), or whatever the parent process happened to carry as
// DATABASE_URL. This closes the env-bleed that let an agent re-schema the main
// Shogo DB. The old "pass file: URLs through because they're not secret"
// exception is exactly what made that possible, so it is gone here.
const INHERITED_DB_ENV_KEYS = new Set([
  'DATABASE_URL',
  'PROJECTS_DATABASE_URL',
  'SHOGO_APP_DATABASE_URL',
  'SHOGO_HOSTED_APP_DATABASE_URL',
])

export function getSanitizedEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (INHERITED_DB_ENV_KEYS.has(key.toUpperCase())) continue
    if (!isRedacted(key)) {
      clean[key] = value
    }
  }
  return clean
}

/**
 * Resolve the one DATABASE_URL an agent shell is allowed to see. It is ALWAYS
 * scoped to the project's own working directory:
 *
 *   - default: `file:<workspaceDir>/prisma/dev.db` (matches PreviewManager's
 *     per-subfolder sqlite default in `resolveSidecarDatabaseUrl`).
 *   - a DATABASE_URL the user saved in the workspace `.env` is honored ONLY
 *     when it is a non-file URL (their own remote DB — their choice) or a
 *     `file:` URL that resolves INSIDE the workspace. A `file:` URL pointing
 *     outside the workspace is refused and replaced with the project default.
 *
 * `containerWorkspace` (e.g. `/workspace`) re-bases the path for docker-sandbox
 * runs where the host workspace dir is bind-mounted at a fixed container path.
 *
 * `hostedUrl` is a host-supplied App database (see {@link runtimeHostedAppDatabaseUrl}).
 * When set it wins: the agent works against the same database as the App it is
 * building. It is a remote URL, so `containerWorkspace` rebasing does not apply.
 */
export function projectScopedDatabaseUrl(
  workspaceDir: string,
  workspaceEnvUrl: string | undefined,
  containerWorkspace?: string,
  hostedUrl?: string | null,
): string {
  const rootForDefault = containerWorkspace ?? resolve(workspaceDir)
  const projectDefault = `file:${join(rootForDefault, 'prisma', 'dev.db')}`
  if (hostedUrl) return hostedUrl
  const raw = workspaceEnvUrl?.trim()
  if (!raw) return projectDefault
  // A non-file scheme (postgres://, mysql://, libsql://, …) is a remote DB the
  // user explicitly configured for THIS project — leave it untouched.
  if (!/^file:/i.test(raw)) return raw
  // A file: URL is only allowed when it resolves inside the workspace root.
  const filePath = raw.replace(/^file:(\/\/)?/i, '')
  const hostRoot = resolve(workspaceDir)
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceDir, filePath)
  if (abs === hostRoot || abs.startsWith(hostRoot + sep)) {
    if (!containerWorkspace) return `file:${abs}`
    const rel = abs.slice(hostRoot.length + 1)
    return `file:${join(containerWorkspace, rel)}`
  }
  // Out-of-workspace file: target (e.g. the desktop app DB) — refuse it.
  return projectDefault
}

/**
 * Build the environment for an agent-spawned shell command. Starts from the
 * sanitized parent env (which already excludes every inherited DB URL),
 * overlays the workspace `.env`, then pins a single project-scoped
 * `DATABASE_URL`. This is the only place an agent shell gets a database URL.
 *
 * `unsetEnv` removes vars the caller knows must not be inherited (a workspace
 * runtime passes `RUNTIME_AUTH_SECRET` so the workspace token never reaches the
 * child), and is applied *before* `extraEnv` is overlaid. The `wrt_v1_` check
 * below is the same rule as a backstop, for callers that cannot resolve a
 * project token themselves.
 */
export function buildExecEnv(
  workspaceDir: string,
  opts: {
    containerWorkspace?: string
    extraEnv?: Record<string, string>
    unsetEnv?: string[]
  } = {},
): NodeJS.ProcessEnv {
  const base = stripRuntimeVars(getSanitizedEnv())
  const workspaceEnv = loadWorkspaceEnv(workspaceDir)
  const merged: NodeJS.ProcessEnv = { ...base, ...workspaceEnv }
  delete merged.PROJECTS_DATABASE_URL
  // The host-supplied URL is injected below (in a single-project runtime) as
  // DATABASE_URL; its raw credential must never reach the child under its own
  // name, not even via a stray workspace .env line.
  delete merged.SHOGO_HOSTED_APP_DATABASE_URL
  // A workspace token is valid for every project in the workspace, so no child
  // process may hold one. Callers that know their project overlay its own
  // token below; this catches every path that does not.
  if (isWorkspaceToken(merged.RUNTIME_AUTH_SECRET)) {
    delete merged.RUNTIME_AUTH_SECRET
  }
  for (const key of opts.unsetEnv ?? []) delete merged[key]
  // PORT is stripped above, but commands still need the runtime's own port
  // to curl the preview API (`localhost:$RUNTIME_PORT/api/...`). Same value
  // project processes get (see resolveProjectProcessEnv in preview-manager).
  merged.RUNTIME_PORT = runtimePort()
  merged.DATABASE_URL = projectScopedDatabaseUrl(
    workspaceDir,
    workspaceEnv.DATABASE_URL,
    opts.containerWorkspace,
    runtimeHostedAppDatabaseUrl(),
  )
  if (opts.extraEnv) {
    for (const [key, value] of Object.entries(opts.extraEnv)) {
      if (value) merged[key] = value
    }
  }
  prependRgToPath(merged)
  return merged
}

/** The agent runtime's HTTP port (server.ts binds `PORT`, default 8080). */
export function runtimePort(env: NodeJS.ProcessEnv = process.env): string {
  return env.PORT || env.RUNTIME_PORT || '8080'
}

function appendDockerEnv(dockerArgs: string[], env: Record<string, string> | undefined): void {
  if (!env) return
  for (const [key, value] of Object.entries(env)) {
    if (!key || !value) continue
    dockerArgs.push('-e', `${key}=${value}`)
  }
}

/**
 * Load user-provided env vars from the workspace .env file.
 * These are intentionally merged AFTER getSanitizedEnv() so that
 * tokens the user explicitly saved (e.g. GITHUB_TOKEN) are available
 * to CLI tools even though the redaction patterns would normally strip them.
 */
export function loadWorkspaceEnv(workspaceDir: string): Record<string, string> {
  const envPath = join(workspaceDir, '.env')
  if (!existsSync(envPath)) return {}
  try {
    const content = readFileSync(envPath, 'utf-8')
    const vars: Record<string, string> = {}
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx < 0) continue
      const key = trimmed.slice(0, eqIdx).trim()
      let val = trimmed.slice(eqIdx + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      if (key) vars[key] = val
    }
    return vars
  } catch {
    return {}
  }
}

// Probe `docker` once per process. The previous heuristic
// (SANDBOX_EXEC_ENABLED || KUBERNETES_SERVICE_HOST) blindly assumed a
// docker binary was on PATH, which is false on the agent-runtime pod
// itself: it ships Bun + Node, not Docker. When the probe fails we
// disable sandboxing so the exec tool falls back to in-process exec
// instead of returning the cryptic `/bin/sh: 1: docker: not found`.
let _dockerAvailable: boolean | undefined
function isDockerAvailable(): boolean {
  if (_dockerAvailable !== undefined) return _dockerAvailable
  try {
    execSync('docker version --format "{{.Server.Version}}"', {
      timeout: 2_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    _dockerAvailable = true
  } catch {
    _dockerAvailable = false
    if (process.env.SANDBOX_EXEC_ENABLED === 'true' || process.env.KUBERNETES_SERVICE_HOST) {
      console.warn(
        '[sandbox-exec] SANDBOX_EXEC_ENABLED/KUBERNETES_SERVICE_HOST set but `docker` not on PATH. ' +
          'Falling back to in-process exec. Set SANDBOX_EXEC_ENABLED=false to silence this warning.',
      )
    }
  }
  return _dockerAvailable
}

/**
 * Whether Docker sandboxing was *requested* (independent of whether Docker
 * itself is actually available — see `isDockerAvailable()`).
 *
 * `SANDBOX_EXEC_ENABLED` is normally populated from the super-admin
 * `runtime.sandbox_exec_enabled` platform setting (see
 * apps/api/src/lib/sandbox-exec-setting.ts), which the API injects as a
 * literal 'true'/'false' when it spawns this runtime. An explicit value
 * always wins — including 'false' — so an admin (or a raw env override) can
 * force native exec even when `KUBERNETES_SERVICE_HOST` is present. Only
 * when the var is completely unset do we fall back to the K8s-presence
 * heuristic.
 */
export function isSandboxRequested(): boolean {
  const explicit = process.env.SANDBOX_EXEC_ENABLED
  if (explicit === 'true' || explicit === 'false') return explicit === 'true'
  return !!process.env.KUBERNETES_SERVICE_HOST
}

function defaultSandboxConfig(): SandboxConfig {
  const requested = isSandboxRequested()
  return {
    enabled: requested && isDockerAvailable(),
    mode: 'non-main',
    image: process.env.SANDBOX_IMAGE || 'ubuntu:22.04',
    networkEnabled: false,
    memoryLimit: '256m',
    cpuLimit: '0.5',
  }
}

export interface SandboxExecOptions {
  command: string
  workspaceDir: string
  timeout?: number
  sandboxConfig?: Partial<SandboxConfig>
  sessionId?: string
  mainSessionIds?: string[]
  /**
   * Merged last, so these win over the workspace `.env`. Used for the
   * GitHub App installation token (`GH_TOKEN`), bot git identity, and the
   * cwd project's own `RUNTIME_AUTH_SECRET` / `PROJECT_ID` on a workspace
   * runtime.
   */
  extraEnv?: Record<string, string>
  /**
   * Vars the child must not inherit at all. Deleted from the built env before
   * `extraEnv` is overlaid, so a caller can clear an inherited value and then
   * set its own.
   */
  unsetEnv?: string[]
  /**
   * Override the shell choice for this run (tests drive the cmd.exe /
   * pipefail-less path with it; production uses the cached probe).
   */
  shell?: ShellProbeOptions
}

export interface SandboxExecResult {
  stdout: string
  stderr: string
  exitCode: number
  sandboxed: boolean
}

// Internal runtime env vars that must not leak to agent-spawned child
// processes.  PORT / VITE_PORT are set by RuntimeManager for the agent
// server itself; if they leak, user servers try to bind the same port
// → EADDRINUSE.
//
// API_PORT / RUNTIME_BASE_PORT / VITE_RUNTIME_BASE / BETTER_AUTH_URL /
// API_URL are the *desktop app's* own server identity
// (apps/desktop/src/local-server.ts). Leaking API_PORT is how a Shogo
// desktop API got SIGKILLed from userland (SHO-26): `bun dev:all` reads
// API_PORT (scripts/dev-all.ts) and its port-clearing step runs
// `lsof -ti:<port> | xargs kill -9`, so an agent shell that inherited
// 39100 killed the running desktop app's API instead of the leftover
// dev stack on 8002. `scripts/watch-api.ts` reads the same var and would
// spawn a second API onto the app's port → EADDRINUSE.
//
// Workspace .env values are merged *after* stripping so explicit user
// overrides still take effect.
export const RUNTIME_ONLY_VARS = [
  'PORT',
  'VITE_PORT',
  'API_PORT',
  'RUNTIME_BASE_PORT',
  'VITE_RUNTIME_BASE',
  'BETTER_AUTH_URL',
  'API_URL',
]

export function stripRuntimeVars(env: Record<string, string | undefined>): typeof env {
  for (const key of RUNTIME_ONLY_VARS) delete env[key]
  return env
}

/**
 * True for a workspace runtime token (`wrt_v1_<workspaceId>_<hmac>`), which is
 * valid for every project in the workspace and therefore may never be handed to
 * project or third-party code. A project token is `rt_v1_<projectId>_<hmac>`.
 */
export function isWorkspaceToken(value: string | undefined): boolean {
  return typeof value === 'string' && value.startsWith('wrt_v1_')
}

export function shouldSandbox(opts: SandboxExecOptions): boolean {
  const config = { ...defaultSandboxConfig(), ...opts.sandboxConfig }
  if (!config.enabled) return false

  if (config.mode === 'all') return true

  if (config.mode === 'non-main' && opts.sessionId) {
    const mainIds = opts.mainSessionIds || []
    return !mainIds.includes(opts.sessionId)
  }

  return false
}

export function sandboxExec(opts: SandboxExecOptions): SandboxExecResult {
  const useSandbox = shouldSandbox(opts)

  if (!useSandbox) {
    return nativeExec(opts)
  }

  const config = { ...defaultSandboxConfig(), ...opts.sandboxConfig }

  const dockerArgs = [
    'docker', 'run', '--rm',
    '-v', `${opts.workspaceDir}:/workspace`,
    '-w', '/workspace',
    '--memory', config.memoryLimit,
    '--cpus', config.cpuLimit,
    '--pids-limit', '256',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
  ]

  if (!config.networkEnabled) {
    dockerArgs.push('--network', 'none')
  }

  const workspaceEnv = loadWorkspaceEnv(opts.workspaceDir)
  for (const [key, val] of Object.entries(workspaceEnv)) {
    // DATABASE_URL is injected below, clamped to the project (container path).
    if (/^(DATABASE_URL|PROJECTS_DATABASE_URL)$/i.test(key)) continue
    if (key === 'RUNTIME_AUTH_SECRET' && isWorkspaceToken(val)) continue
    dockerArgs.push('-e', `${key}=${val}`)
  }
  dockerArgs.push(
    '-e',
    `DATABASE_URL=${projectScopedDatabaseUrl(
      opts.workspaceDir,
      workspaceEnv.DATABASE_URL,
      '/workspace',
      runtimeHostedAppDatabaseUrl(),
    )}`,
  )
  appendDockerEnv(dockerArgs, opts.extraEnv)

  dockerArgs.push(config.image, 'bash', '-c', opts.command)

  try {
    const stdout = execSync(dockerArgs.join(' '), {
      timeout: opts.timeout || 300_000,
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024,
      env: stripRuntimeVars(getSanitizedEnv()),
    })
    return { stdout: stdout.trim(), stderr: '', exitCode: 0, sandboxed: true }
  } catch (err: any) {
    return {
      stdout: err.stdout?.trim() || '',
      stderr: err.stderr?.trim() || '',
      exitCode: err.status ?? 1,
      sandboxed: true,
    }
  }
}

function nativeExec(opts: SandboxExecOptions): SandboxExecResult {
  const shell = resolveShell()
  const finalCommand = rewriteNulRedirectsOnWindows(rewriteBunxOnWindows(opts.command), {
    shellLabel: shell ? (shell.split(/[\\/]/).pop() || shell) : '',
  })
  try {
    const stdout = execSync(finalCommand, {
      cwd: opts.workspaceDir,
      timeout: opts.timeout || 300_000,
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024,
      env: buildExecEnv(opts.workspaceDir, { extraEnv: opts.extraEnv, unsetEnv: opts.unsetEnv }),
      ...(shell ? { shell } : {}),
    })
    return { stdout: stdout.trim(), stderr: '', exitCode: 0, sandboxed: false }
  } catch (err: any) {
    return {
      stdout: err.stdout?.trim() || '',
      stderr: err.stderr?.trim() || '',
      exitCode: err.status ?? 1,
      sandboxed: false,
    }
  }
}

// ===========================================================================
// Async / soft-timeout exec primitive
// ---------------------------------------------------------------------------
// `sandboxExecAsync` is the spawn-based counterpart of `sandboxExec`. It
// returns a `CommandHandle` so callers can race a soft timeout against
// completion without killing the underlying process. Output is accumulated
// in bounded ring buffers so a runaway log producer can't OOM the runtime.
// ===========================================================================

/** Per-stream buffer cap. When exceeded we keep head + tail and drop the middle. */
const MAX_STREAM_BUFFER_BYTES = 64 * 1024
const MAX_RECENT_OUTPUT_BYTES = 256 * 1024

/**
 * Bounded text buffer that keeps the head and tail of a stream when it
 * grows beyond `maxBytes`. The middle is collapsed into a marker so the
 * caller can still see start-of-run banners and end-of-run errors.
 */
class BoundedBuffer {
  private head = ''
  private tail = ''
  private droppedBytes = 0
  private readonly headSize: number
  private readonly tailSize: number

  constructor(maxBytes: number = MAX_STREAM_BUFFER_BYTES) {
    this.headSize = Math.floor(maxBytes * 0.5)
    this.tailSize = maxBytes - this.headSize
  }

  push(chunk: string): void {
    if (!chunk) return
    if (this.head.length < this.headSize) {
      const room = this.headSize - this.head.length
      if (chunk.length <= room) {
        this.head += chunk
        return
      }
      this.head += chunk.slice(0, room)
      chunk = chunk.slice(room)
    }
    this.tail += chunk
    if (this.tail.length > this.tailSize) {
      const overflow = this.tail.length - this.tailSize
      this.droppedBytes += overflow
      this.tail = this.tail.slice(overflow)
    }
  }

  toString(): string {
    if (this.droppedBytes === 0) return this.head + this.tail
    return `${this.head}\n\n... [${this.droppedBytes} bytes dropped from middle] ...\n\n${this.tail}`
  }
}

/** Rolling interleaved output window used by readiness-pattern waits. */
class RecentOutputBuffer {
  private value = ''

  push(chunk: string): void {
    if (!chunk) return
    this.value += chunk
    if (this.value.length > MAX_RECENT_OUTPUT_BYTES) {
      this.value = this.value.slice(-MAX_RECENT_OUTPUT_BYTES)
    }
  }

  toString(): string {
    return this.value
  }
}

/** What a finished shell command reports. */
export interface ShellExitResult {
  exitCode: number
  stdout: string
  stderr: string
  killed: boolean
  killReason?: string
  /**
   * False when the command was a pipeline and its shell cannot report a
   * pipeline's status, so `exitCode` is the LAST stage's, not the command's.
   */
  exitCodeReliable?: boolean
  /** Set with `exitCodeReliable: false`: the number came from the final stage. */
  pipelineStatus?: 'last-stage'
  /** The shell that ran it, for the "status unavailable" message. */
  shellLabel?: string
  /**
   * The OS refused to start the process at all (`posix_spawn EAGAIN` when the
   * process table is full). There is no exit code because nothing ran — and
   * `done` resolves with this set instead of hanging forever (SHO-509).
   */
  spawnError?: string
}

export interface CommandHandle {
  /** Native pid for non-sandboxed runs, the docker CLI pid otherwise. */
  pid: number | undefined
  /** Sandbox container name when sandboxed (use `docker kill <name>` to terminate). */
  containerName?: string
  sandboxed: boolean
  /** Snapshot accumulated stdout so far (truncated head/tail when very large). */
  stdout: () => string
  /** Snapshot accumulated stderr so far. */
  stderr: () => string
  /**
   * Interleaved rolling output window. Unlike stdout/stderr snapshots, this
   * retains recent output that may have fallen out of the bounded head/tail
   * buffers, so readiness markers printed during a noisy startup are still
   * observable by exec_wait.
   */
  recentOutput: () => string
  /**
   * Resolves once the child process has exited (cleanly or killed).
   * `killReason` is set when Shogo stopped it (e.g. out of memory).
   */
  done: Promise<ShellExitResult>
  /** Send a termination signal. SIGTERM is graceful, SIGKILL is forceful. */
  kill: (signal?: 'SIGTERM' | 'SIGKILL') => void
  /**
   * Kill the whole tree, wait for it, and report what is still alive (SHO-144).
   *
   * `kill()` only *sends* a signal; this is the call that can say whether the
   * job actually stopped. Absent on handles that own no OS process of their own
   * (a restored snapshot, a remote task).
   */
  killTree?: (opts?: { graceMs?: number }) => Promise<{ survivors: ProcessMember[] }>
  /** True once the child has exited. */
  exited: () => boolean
  startedAt: number
  /** Subscribe to raw output chunks as they arrive. Returns an unsubscribe function. */
  onData?: (listener: (chunk: string, stream: 'stdout' | 'stderr') => void) => () => void
}

export type SandboxExecAsyncOptions = SandboxExecOptions

/**
 * Spawn a command and return a CommandHandle. Output is captured into bounded
 * buffers; the returned `done` promise resolves when the child exits.
 *
 * The caller is responsible for racing `done` against any soft timeout it
 * wants to expose to the agent — this primitive never returns "still running".
 */
export function sandboxExecAsync(opts: SandboxExecAsyncOptions): CommandHandle {
  const useSandbox = shouldSandbox(opts)
  const startedAt = Date.now()

  const stdoutBuf = new BoundedBuffer()
  const stderrBuf = new BoundedBuffer()
  const recentOutputBuf = new RecentOutputBuffer()

  let child: ChildProcess
  let ownGroup = false
  let containerName: string | undefined
  /** How the runner shell is named in a result that cannot report a status. */
  let shellLabel = 'bash'
  /** The runner applies `set -o pipefail`, so a pipeline reports its own status. */
  let pipefailApplied = true

  if (useSandbox) {
    const config = { ...defaultSandboxConfig(), ...opts.sandboxConfig }
    containerName = `shogo-exec-${randomBytes(6).toString('hex')}`

    const dockerArgs = [
      'run', '--rm',
      '--name', containerName,
      '-v', `${opts.workspaceDir}:/workspace`,
      '-w', '/workspace',
      '--memory', config.memoryLimit,
      '--cpus', config.cpuLimit,
      '--pids-limit', '256',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
    ]
    if (!config.networkEnabled) {
      dockerArgs.push('--network', 'none')
    }
    const workspaceEnv = loadWorkspaceEnv(opts.workspaceDir)
    for (const [key, val] of Object.entries(workspaceEnv)) {
      // DATABASE_URL is injected below, clamped to the project (container path).
      if (/^(DATABASE_URL|PROJECTS_DATABASE_URL)$/i.test(key)) continue
      if (key === 'RUNTIME_AUTH_SECRET' && isWorkspaceToken(val)) continue
      dockerArgs.push('-e', `${key}=${val}`)
    }
    dockerArgs.push(
      '-e',
      `DATABASE_URL=${projectScopedDatabaseUrl(
        opts.workspaceDir,
        workspaceEnv.DATABASE_URL,
        '/workspace',
        runtimeHostedAppDatabaseUrl(),
      )}`,
    )
    appendDockerEnv(dockerArgs, opts.extraEnv)
    dockerArgs.push(config.image, 'bash', '-c', sandboxShellCommand(opts.command))

    child = spawn('docker', dockerArgs, {
      env: stripRuntimeVars(getSanitizedEnv()),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } else {
    const choice = opts.shell ? chooseShell(opts.shell) : resolvedShellChoice()
    const env = buildExecEnv(opts.workspaceDir, {
      extraEnv: opts.extraEnv,
      unsetEnv: opts.unsetEnv,
    })
    const finalCommand = applyPipefail(
      rewriteNulRedirectsOnWindows(rewriteBunxOnWindows(opts.command), { shellLabel: choice.label }),
      choice.pipefail,
    )

    ownGroup = process.platform !== 'win32'
    if (choice.shell) {
      child = spawn(choice.shell, ['-c', finalCommand], {
        cwd: opts.workspaceDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: ownGroup,
      })
    } else {
      child = spawn(finalCommand, {
        cwd: opts.workspaceDir,
        env,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: ownGroup,
      })
    }
    shellLabel = choice.label
    pipefailApplied = choice.pipefail
  }

  // Containment (SHO-144): whatever this tree starts has to be killable and,
  // just as important, verifiable. Docker keeps its own container teardown.
  const containment: Containment | null = !useSandbox && child.pid
    ? containChild(child, { label: 'exec', workspaceDir: opts.workspaceDir })
    : null

  let killed = false
  let killReason: string | undefined
  let exited = false
  /** Set when the OS refused the spawn: `done` resolves with it, nothing ran. */
  let spawnError: string | undefined
  /** Assigned where `done` is built, below the error handler that needs it. */
  let resolveDone: ((result: ShellExitResult) => void) | undefined

  const dataListeners = new Set<(chunk: string, stream: 'stdout' | 'stderr') => void>()
  const emitData = (chunk: string, stream: 'stdout' | 'stderr') => {
    for (const listener of dataListeners) {
      try { listener(chunk, stream) } catch { /* listener errors never affect the child */ }
    }
  }

  child.stdout?.setEncoding('utf-8')
  child.stderr?.setEncoding('utf-8')
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuf.push(chunk)
    recentOutputBuf.push(chunk)
    emitData(chunk, 'stdout')
  })
  child.stderr?.on('data', (chunk: string) => {
    stderrBuf.push(chunk)
    recentOutputBuf.push(chunk)
    emitData(chunk, 'stderr')
  })

  const untrack = !useSandbox && child.pid
    ? trackExecProcess({
        pid: child.pid,
        killForMemory: (note) => {
          if (exited) return
          killReason = note
          const text = `\n${note}\n`
          stderrBuf.push(text)
          recentOutputBuf.push(text)
          emitData(text, 'stderr')
          sendKill('SIGKILL')
        },
      })
    : () => {}

  // Suppress unhandled-error events; we surface failures via the `done`
  // promise's exitCode field instead of throwing.
  child.on('error', (err) => {
    untrack()
    stderrBuf.push(`\n[shogo] spawn error: ${err.message}\n`)
    // A refused spawn (`EAGAIN` at the fork limit) leaves `child.pid`
    // undefined and never emits 'exit', so without this the promise hung
    // forever and the caller waited on a process that does not exist
    // (SHO-509). A child that did spawn still reports through 'exit', so
    // only the pid-less case resolves here.
    if (child.pid === undefined && !exited) {
      spawnError = err.message
      exited = true
      containment?.dispose()
      resolveDone?.({
        exitCode: 1,
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        killed: false,
        spawnError: err.message,
      })
    }
  })

  function sendKill(signal: 'SIGTERM' | 'SIGKILL'): void {
    killed = true
    // The contained tree is the authority on how to reach every process in it:
    // a process group on POSIX, a job object plus `taskkill /T` on Windows.
    // A forceful kill starts the verified sweep here and does not wait for it;
    // callers that must know the outcome use `killTree()` (SHO-144).
    if (containment) {
      // Windows has no SIGTERM: `child.kill` is a TerminateProcess on the shell
      // and nothing else, so even the graceful step has to go through the tree
      // (`taskkill /T` while the parent chain is intact, then the job object).
      if (signal === 'SIGKILL' || process.platform === 'win32') {
        void containment.killTree({ graceMs: signal === 'SIGKILL' ? 0 : 2_000 })
        // POSIX only: the sweep signals the group, so a leader whose group
        // snapshot comes back empty would otherwise never see this signal.
        // On Windows the direct kill has to wait until after `taskkill /T` has
        // walked the parent chain, which `killTree` does itself.
        if (process.platform !== 'win32') {
          try { child.kill(signal) } catch { /* already gone */ }
        }
        return
      }
      try {
        if (ownGroup && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch {
        try { child.kill(signal) } catch { /* already gone */ }
      }
      return
    }
    try {
      // The shell's children (`bun run dev` → `bun server.ts`) share its
      // process group; signalling only the shell would orphan them.
      if (ownGroup && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      try { child.kill(signal) } catch { /* already gone */ }
    }

    // For sandboxed runs the SIGTERM to the docker CLI may not always
    // propagate to the container — issue an explicit `docker kill` as
    // belt-and-suspenders when the caller asks for a forceful kill.
    if (useSandbox && containerName && signal === 'SIGKILL') {
      try {
        execSync(`docker kill ${containerName}`, {
          timeout: 5_000,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch { /* container may already be gone */ }
    }
  }

  function gracefulKill(): void {
    if (exited) return
    sendKill('SIGTERM')
    // Escalate after 2s grace period.
    const escalate = setTimeout(() => {
      if (!exited) sendKill('SIGKILL')
    }, 2_000)
    ;(escalate as any)?.unref?.()
  }

  const done = new Promise<ShellExitResult>((resolve) => {
    resolveDone = resolve
    child.on('exit', (code, signal) => {
      exited = true
      untrack()
      containment?.dispose()
      const exitCode = typeof code === 'number'
        ? code
        : (signal ? 128 + (signalNumber(signal) ?? 0) : 1)
      // A pipeline run by a shell without pipefail reports its LAST stage, not
      // the command: the number must never be presented as the command's.
      const pipelineMasked = !!opts.command && commandHasPipeline(opts.command) && !pipefailApplied
      resolve({
        exitCode,
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        killed,
        ...(killReason ? { killReason } : {}),
        ...(spawnError ? { spawnError } : {}),
        ...(pipelineMasked ? { exitCodeReliable: false, pipelineStatus: 'last-stage' as const, shellLabel } : {}),
      })
    })
  })

  return {
    pid: child.pid,
    containerName,
    sandboxed: useSandbox,
    stdout: () => stdoutBuf.toString(),
    stderr: () => stderrBuf.toString(),
    recentOutput: () => recentOutputBuf.toString(),
    done,
    kill: (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
      if (signal === 'SIGTERM') {
        gracefulKill()
      } else {
        sendKill('SIGKILL')
      }
    },
    ...(containment
      ? { killTree: (opts?: { graceMs?: number }) => containment.killTree(opts ?? {}) }
      : {}),
    exited: () => exited,
    startedAt,
    onData: (listener) => {
      dataListeners.add(listener)
      return () => { dataListeners.delete(listener) }
    },
  }
}

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6,
  SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12,
  SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15,
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
  return SIGNAL_NUMBERS[signal]
}
