// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Preview Manager — Manages dev bundlers (Vite, Metro/Expo) for app mode.
 *
 * Lazily started when the agent switches to "app" mode. Handles:
 *   - Stack-aware dev bundler (vite build --watch OR expo + metro)
 *   - Static file serving from project/dist/
 *   - Dependency installation (bun install)
 *   - Prisma client generation (Vite stacks only)
 *   - Restart/rebuild on demand
 *
 * The bundler is selected from the project's `.tech-stack` marker file:
 * stack.json's `runtime.devServer` field decides between strategies. A
 * missing or unrecognised value falls back to Vite for backwards compat.
 */

import { spawn, execSync, type ChildProcess } from '@shogo/shared-runtime/child-process'
import { createHash } from 'crypto'
import { join } from 'path'
import { homedir } from 'os'
import { existsSync, writeFileSync, readFileSync, readdirSync, readlinkSync, realpathSync, mkdirSync, appendFileSync, unlinkSync, rmSync, watch, type FSWatcher } from 'fs'
import {
  BUILD_OUTPUT_MANIFEST,
  buildOutputManifestPluginSource,
  consumeBuildOutputChange,
  pruneStaleBuildOutput,
} from './build-output-prune'
import { consumeBuildInputChange, fingerprintBuildInputs } from './build-input-fingerprint'
import { recordBuildEntry } from './runtime-log-dispatcher'
import { scheduleLogWrite } from './runtime-log-writer'
import { emitLogToSink } from '@shogo-ai/sdk/logger'
import {
  killViteWatchFromPidfile,
  removeViteWatchPidfile,
  writeViteWatchPidfile,
} from '@shogo-ai/sdk/vite-watch'
import { containChild, type Containment } from './process-tree'
import { sanitizeRuntimeLineForSignoz } from './signoz-safe-log'
import { checkServerTsxDrift, healServerTsxDrift, captureServerCustomRegions, reapplyServerCustomRegions } from './server-tsx-drift'
import { emitsServerEntry } from './shogo-app-project'
import { enforceSchemaHeader, headerIsDowngraded, enforcePrismaConfig, configIsDowngraded, databaseUrlGuard } from '@shogo-ai/sdk/generators'
import {
  commitBuildOutputAsync,
  cleanupStagingOutput,
  DEFAULT_STAGING_DIR,
} from './build-output-commit'

/**
 * Whether to forward runtime build/console log lines to the OTEL log sink for
 * SigNoz export. Desktop local-server.ts always labels its child runtime with
 * `OTEL_SERVICE_NAME=shogo-desktop-runtime`; use that service identity rather
 * than a feature switch so Desktop export is always on while cloud/metal
 * runtimes are not flooded with every raw vite-watch build line.
 */
const FORWARD_RUNTIME_LOGS_TO_SIGNOZ = process.env.OTEL_SERVICE_NAME === 'shogo-desktop-runtime'

/** Separate artifact directory used by publish builds in workspace runtimes. */
export const PUBLISH_STAGING_DIR = 'dist.publish.staging'

/**
 * Whether this process is running a per-commit published image (SHO-308 §2).
 *
 * Such an image was built from a commit's artifact and carries `node_modules`,
 * the generated Prisma client and the root-based `dist/` already, so the boot
 * path must not install, generate or rebuild — only start `server.tsx`. The
 * flag is set by the generated Dockerfile (`published-dockerfile.ts`), so it is
 * true in a published pod and false everywhere else, including the editing
 * runtime of the same project.
 */
export function isPrebuiltPublishedImage(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.SHOGO_PREBUILT_IMAGE || '').trim().toLowerCase() === 'true'
}

/**
 * What a published pod's boot has to do for itself.
 *
 * Split out from the two call sites (source hydration in the runtime's
 * `initializePublished`, and install/generate/build in `backgroundSetup`) so the
 * contract is one testable function: an image carries source, deps, the Prisma
 * client and `dist/`, so neither of them may redo that work. Everything else a
 * published pod does — the writable-state overlay, the `server.tsx` process —
 * still happens either way.
 */
export function publishedBootPlan(env: NodeJS.ProcessEnv = process.env): {
  fromImage: boolean
  hydrateSource: boolean
  installDeps: boolean
  watchFiles: boolean
  /**
   * Whether boot has to put real LFS bytes back on disk.
   *
   * False for an image-booted pod: its `dist/` (and the source tree) carry LFS
   * pointer text, and the runtime streams each object from
   * `<projectId>/lfs/objects` on request (`serveDistResponse` → `openLfsObjectStream`).
   * Materializing would copy every media byte onto the pod's 2 Gi volume on
   * every cold start and every replica — the cost that made a 1.76 GB project
   * unservable (SHO-485 §1c).
   *
   * True on the legacy source-hydrate path, which runs a Vite build that needs
   * the real bytes.
   */
  materializeLfs: boolean
} {
  const fromImage = isPrebuiltPublishedImage(env)
  return {
    fromImage,
    hydrateSource: !fromImage,
    installDeps: !fromImage,
    watchFiles: !fromImage,
    materializeLfs: !fromImage,
  }
}

/**
 * Whether the source this pod hydrated is the source the publish shipped
 * (SHO-736 §C).
 *
 * The publish stamps the sha of the source it wrote on the pod
 * (`SHOGO_PUBLISHED_COMMIT_SHA`). Without a check, a pod that hydrated an older
 * copy served it happily — three revisions in a row did, while every deployment
 * row named the new commit. So the pod compares what it got against the stamp
 * and refuses to report ready when they differ; the revision never becomes
 * Ready, the publish's readiness wait fails, and the previous revision keeps
 * serving.
 *
 * `expected` unset is a pod rolled by an API that predates the stamp: warn (the
 * named reason stays visible) and serve, exactly as before.
 */
export function publishedSourceVerdict(input: {
  /** `SHOGO_PUBLISHED_COMMIT_SHA` — the sha of the source this publish wrote. */
  expected: string | null
  /** The restored repo's HEAD, or the archive's stamp. Null when unknown. */
  actual: string | null
  /** Which path the source came from, for the message. */
  source: 'git' | 's3'
}): { ok: boolean; reason: string | null } {
  const expected = (input.expected ?? '').trim()
  if (!expected) {
    return {
      ok: true,
      reason:
        `[agent-runtime] Published mode: no SHOGO_PUBLISHED_COMMIT_SHA for this pod (rolled by an older API) — ` +
        `serving the ${input.source === 'git' ? 'restored repo' : 'S3 archive'} without verifying it is the published commit`,
    }
  }
  const actual = (input.actual ?? '').trim()
  if (!actual) {
    return {
      ok: false,
      reason:
        `[agent-runtime] Published mode: PUBLISHED_SOURCE_UNVERIFIED — this pod was rolled for ${expected.slice(0, 12)} ` +
        `but the ${input.source === 'git' ? 'restored repo reports no HEAD' : 'S3 archive carries no source stamp'}, ` +
        `so it cannot prove it is serving the published source`,
    }
  }
  if (actual !== expected) {
    return {
      ok: false,
      reason:
        `[agent-runtime] Published mode: PUBLISHED_SOURCE_STALE — this pod was rolled for ${expected.slice(0, 12)} ` +
        `but hydrated ${actual.slice(0, 12)} from the ${input.source === 'git' ? 'repo store' : 'S3 archive'}; ` +
        `refusing to report ready rather than serve a different commit`,
    }
  }
  return { ok: true, reason: null }
}

/**
 * Which source a published pod boots from, and why.
 *
 * The `published/<subdomain>` tag is authoritative: a publish writes it from the
 * commit it ships BEFORE the revision rolls, so the pod that revision creates
 * checks out exactly that commit. The S3 project archive is a fallback for a pod
 * that cannot restore the repo — and a *silent* fallback is how a republish kept
 * serving the previous commit for hours (SHO-707 §A). The decision is therefore a
 * value, `warning` is the reason logged when the fallback is taken, and hydration
 * is reported as `'none'` (with a warning) when neither path has source.
 */
export function publishedSourcePlan(input: {
  subdomain: string
  /** A per-commit image carries the source; nothing to hydrate. */
  fromImage: boolean
  repoConfigured: boolean
  repoRestored: boolean
  /** Why the git restore threw, when it did. */
  gitError?: string | null
  /** Whether an S3 archive can be downloaded at all (bucket env present). */
  archiveAvailable: boolean
}): { hydrate: 'none' | 'git' | 's3'; tag: string | null; warning: string | null } {
  if (input.fromImage) return { hydrate: 'none', tag: null, warning: null }

  const tag = `published/${input.subdomain}`
  if (input.repoConfigured && input.repoRestored) return { hydrate: 'git', tag, warning: null }

  const why = !input.repoConfigured
    ? 'no repo store is configured for this pod'
    : input.gitError
      ? `the git restore failed: ${input.gitError}`
      : 'the repo store returned no repo to restore'

  if (input.archiveAvailable) {
    return {
      hydrate: 's3',
      tag,
      warning:
        `[agent-runtime] Published mode: falling back to the S3 project archive for subdomain=${input.subdomain} — ` +
        `${why} — this boot serves the archived source, NOT the ${tag} tag (SHO-707 §A)`,
    }
  }
  return {
    hydrate: 'none',
    tag,
    warning:
      `[agent-runtime] Published mode: NO source hydrated for subdomain=${input.subdomain} — ${why}, ` +
      `and no archive bucket is configured — the published app will not serve correctly`,
  }
}

/**
 * What a Metro/Expo boot has to do for itself.
 *
 * A published pod is not a preview. The publish flow already exported the web
 * bundle on the editing runtime — with a warm cache, at publish time — and
 * uploaded it to the bucket the `*.shogo.one` Worker serves every non-`/api/*`
 * request from, so this pod only has to answer `/api/*`. Re-exporting here cost
 * ~2 GB on a 1 GiB instance and the OOM kill landed *before* `server.tsx`
 * started, which left readiness at 503 and every `/api/*` at 404 while the
 * bundle being built was never served anyway (SHO-587).
 *
 * `SHOGO_PUBLISHED_WEB=artifact` is the signal that such an artifact exists. It
 * is set by `buildPublishedProjectEnv` (metal) and
 * `createPublishedServerService` (Knative), i.e. on every server-backed
 * publish, and a publish with no files fails before the site goes live. A
 * per-commit image counts too: its root-based `dist/` is baked in
 * ({@link publishedBootPlan}'s `fromImage`).
 *
 * Without the signal — a VM booted by an API that predates it — the export
 * still runs, but after the API, so a failed or OOM-killed export can no longer
 * hold `/api/*` hostage. The editing preview keeps its own order: it serves the
 * canvas out of `dist/`, so there the export has to come first.
 */
export function publishedMetroBootPlan(env: NodeJS.ProcessEnv = process.env): {
  /** This process serves a published app (`SHOGO_PUBLISHED_MODE`). */
  published: boolean
  /** Boot has to run `expo export --platform web` itself. */
  exportWeb: boolean
  /** Boot has to install deps and run prisma — an image-booted pod skips both. */
  installDeps: boolean
  /** `server.tsx` comes up before any export, so an export failure cannot 404 the API. */
  apiFirst: boolean
} {
  const published = (env.SHOGO_PUBLISHED_MODE || '').trim().toLowerCase() === 'true'
  if (!published) {
    return { published: false, exportWeb: true, installDeps: true, apiFirst: false }
  }
  const bootPlan = publishedBootPlan(env)
  const webArtifact = (env.SHOGO_PUBLISHED_WEB || '').trim().toLowerCase() === 'artifact'
  return {
    published: true,
    exportWeb: !webArtifact && !bootPlan.fromImage,
    installDeps: bootPlan.installDeps,
    apiFirst: true,
  }
}

/**
 * Matches the "disk is full" build failure mode (09-21 prod pain point:
 * a workspace `emptyDir` reported "14GB/14GB"). vite/esbuild/bun all
 * surface this the same way in stderr regardless of which step hit it.
 */
const ENOSPC_PATTERN = /ENOSPC|no space left on device/i

/**
 * Best-effort emergency disk reclaim when a build fails with ENOSPC.
 * Deletes only rebuildable caches — never source, `dist/`, or the
 * database — so a follow-up install/build just re-populates them from
 * scratch (slower, but correct). Each candidate is removed independently;
 * a missing path or a permissions failure on one never blocks the others.
 * Returns the paths that existed and were actually removed, so the
 * caller can name them in the operator-facing error message.
 */
function bestEffortReclaimDiskSpace(cwd: string): string[] {
  const candidates = [
    join(cwd, 'node_modules', '.vite'),
    join(cwd, DEFAULT_STAGING_DIR),
    join(homedir(), '.bun', 'install', 'cache'),
    join(homedir(), '.npm', '_cacache'),
  ]
  const removed: string[] = []
  for (const dir of candidates) {
    try {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true })
        removed.push(dir)
      }
    } catch {
      /* best-effort — a failed reclaim of one path shouldn't block the rest */
    }
  }
  return removed
}

/**
 * Ask the API to grow the workspace drive after a build failed with ENOSPC
 * (SHO-697). Best-effort and bounded: it waits at most 20 s, and any failure
 * falls back to the reclaim + "free space" message. `null` means nothing
 * happened (off metal, no drive, or a refused grow).
 */
async function tryAutoGrowOnEnospc(): Promise<{ grew: boolean; fromGiB: number; toGiB: number } | null> {
  try {
    const [{ requestDiskAutoGrow }, { readWorkspaceDriveUsage }] = await Promise.all([
      import('./disk-auto-grow-client'),
      import('./workspace-drive'),
    ])
    const usage = await readWorkspaceDriveUsage()
    if (!usage) return null
    return await requestDiskAutoGrow({ usage, enospc: true, waitMs: 20_000 })
  } catch {
    return null
  }
}

/** Derive the project id from a `<root>/.shogo/logs/build.log` path (best-effort). */
function projectIdFromLogPath(logPath: string): string | undefined {
  const m = logPath.replace(/\\/g, '/').match(/([^/]+)\/\.shogo\/logs\/[^/]+$/)
  return m?.[1]
}

/**
 * Append a line to the on-disk runtime build log *and* dispatch it
 * through the runtime-log dispatcher so the Output tab and Monitor pull
 * from the same source. `stream === 'stderr'` upgrades the level to
 * `'error'` so the unseen-error red dot turns on for build failures.
 *
 * The build log lives at `<workspace>/.shogo/logs/build.log` (see
 * `runtime-log-paths.ts`); callers must `ensureRuntimeLogDir()` before
 * the first append so the directory exists.
 *
 * Exported for unit testing — see `__tests__/preview-manager.test.ts`.
 */
export function emitBuildLine(
  buildLogPath: string,
  prefix: string,
  line: string,
  stream: 'stdout' | 'stderr' = 'stdout',
): void {
  if (!line) return
  // Async batched write — see `runtime-log-writer.ts` for rationale.
  // On Windows the previous `appendFileSync` here did a mkdir + open + write +
  // close PER LINE; with Defender that's 5–30ms per write, which during a
  // vite-watch initial build (thousands of lines) saturated the event loop
  // and made the agent-runtime's /health endpoint unreachable.
  scheduleLogWrite(buildLogPath, `${prefix} ${line}\n`)
  recordBuildEntry(`${prefix} ${line}`, stream === 'stderr' ? 'error' : 'info')
  // Forward a copy to SigNoz for desktop-local runtimes. No-op unless the OTEL sink is
  // installed; the line is already on disk above, so this only adds the export.
  if (FORWARD_RUNTIME_LOGS_TO_SIGNOZ) {
    const safe = sanitizeRuntimeLineForSignoz(`${prefix} ${line}`, 'build.log')
    if (safe) {
      const projectId = projectIdFromLogPath(buildLogPath)
      emitLogToSink({
        level: stream === 'stderr' ? 'error' : 'info',
        msg: safe.msg,
        service: 'shogo-agent-runtime',
        'log.source': 'build.log',
        'log.stream': stream,
        'log.category': safe.category,
        'log.redacted': safe.redacted ? 'true' : 'false',
        ...(projectId ? { 'project.id': projectId } : {}),
      })
    }
  }
}
import { createServer } from 'net'
import { pkg, resolveBinInvocation } from '@shogo/shared-runtime'
import { appSchemaSql, type AppSchemaSqlResult, type RunMigrateDiff } from './app-schema-sql'
import { fetchAppRuntimeToken } from './app-runtime-token'
import { resolveProjectProcessEnv } from './project-process-env'
import {
  hostedAppDatabaseUrl,
  HOST_OWNS_SCHEMA_NOTE,
} from './hosted-app-database'
import {
  previewBuildLogPath,
  previewConsoleLogPath,
  ensureRuntimeLogDir,
} from './runtime-log-paths'
import {
  STATIC_BUILD_CONFIG_FILE,
  matchServerRoute,
  readStaticBuildConfig,
  resolveStaticBuildPlan,
  runStaticBuild,
  touchesStaticServerSource,
  watchStaticSources,
  type StaticServerConfig,
} from './static-build'
import {
  loadTechStackMeta,
  computePackageJsonHash,
  readInstallMarker,
  writeInstallMarker,
  readInstallPlatformMarker,
  writeInstallPlatformMarker,
  INSTALL_PLATFORM_TAG,
  findMissingTopLevelDeps,
  migrateLegacyShogoSdkPin,
  runWorkspaceInstall,
  inFlightWorkspaceInstall,
  resolveWorkspaceTechStackId,
} from './workspace-defaults'

/**
 * Re-exported for the modules and tests that have always imported the rule
 * from here; the implementation lives in `project-process-env.ts` so every
 * spawn site can share it without importing this module.
 */
export { resolveProjectProcessEnv } from './project-process-env'

const LOG_PREFIX = 'preview-manager'
/** Matches CanvasBuildManager's debounce so an agent's burst of edits coalesces into one export. */
const WEB_REBUILD_DEBOUNCE_MS = 500

/** Expo's `experiments.baseUrl` is conventionally stored without a trailing slash. */
export function normalizeExpoBasePath(basePath: string): string {
  const normalized = basePath.trim().replace(/^\/+|\/+$/g, '')
  return normalized ? `/${normalized}` : ''
}

/**
 * Temporarily add the workspace preview prefix to an Expo app.json.
 *
 * Expo Router uses `experiments.baseUrl` when generating both the static
 * document and the client-side linking config. Workspace previews already
 * pass `basePath` to Vite, but Expo's exporter has no CLI base-path flag, so
 * its config must carry the prefix during export.
 *
 * Dynamic app.config files are intentionally left alone: evaluating or
 * wrapping arbitrary user config is unsafe. The export still receives
 * EXPO_BASE_URL, which lets projects that opt into an env-driven config use
 * the same path.
 */
export function patchExpoAppJsonForBasePath(
  cwd: string,
  basePath: string,
): () => void {
  const appJsonPath = join(cwd, 'app.json')
  const dynamicConfig = ['app.config.js', 'app.config.cjs', 'app.config.mjs', 'app.config.ts']
    .find((name) => existsSync(join(cwd, name)))
  if (dynamicConfig) {
    console.warn(
      `[${LOG_PREFIX}] Expo workspace base path requires app.json; ` +
        `leaving dynamic ${dynamicConfig} unchanged`,
    )
    return () => {}
  }
  if (!existsSync(appJsonPath)) return () => {}

  const normalizedBasePath = normalizeExpoBasePath(basePath)
  if (!normalizedBasePath) return () => {}

  const original = readFileSync(appJsonPath, 'utf8')
  try {
    const parsed = JSON.parse(original) as Record<string, any>
    const expo = parsed.expo && typeof parsed.expo === 'object' ? parsed.expo : {}
    const experiments =
      expo.experiments && typeof expo.experiments === 'object' ? expo.experiments : {}
    const patched = {
      ...parsed,
      expo: {
        ...expo,
        experiments: {
          ...experiments,
          baseUrl: normalizedBasePath,
        },
      },
    }
    writeFileSync(appJsonPath, `${JSON.stringify(patched, null, 2)}\n`, 'utf8')
  } catch (err: any) {
    console.warn(`[${LOG_PREFIX}] Could not apply Expo base path: ${err?.message ?? err}`)
    return () => {}
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    try {
      writeFileSync(appJsonPath, original, 'utf8')
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] Could not restore Expo app.json: ${err?.message ?? err}`)
    }
  }
}

/**
 * Describes one `vite build --watch` process discovered by the stale-watcher
 * reaper. `pgid` is what we actually kill — the spawn in {@link PreviewManager.startBuildWatch}
 * uses `detached: true` so every vite-watch is its own process-group leader
 * (pgid == pid), and a single `process.kill(-pgid, SIGTERM)` cascades to
 * rollup workers and any other grandchildren in one shot.
 */
export interface StaleViteWatcherInfo {
  pid: number
  pgid: number
  command: string
}

/**
 * Reap orphaned `vite build --watch` processes from prior agent-runtime
 * incarnations that targeted this workspace.
 *
 * Why this exists: {@link PreviewManager.startBuildWatch} spawns vite as
 * its own process-group leader (`detached: true`) so the manager's
 * {@link PreviewManager['killBuildWatchProcessGroup']} can take down vite
 * + its rollup workers with one signal. The cost is that vite no longer
 * lives in the agent-runtime's PGID — and any teardown path that
 * forcibly kills the agent-runtime without going through
 * `PreviewManager.stop()` leaves vite stranded with `PPID=1`. The known
 * triggers in practice:
 *
 *   - macOS jetsam SIGKILL of the bun parent under memory pressure
 *     (the WorkerRuntimeManager's `killProcessGroup` only signals the
 *     agent-runtime's PGID, which doesn't contain vite).
 *   - `WorkerRuntimeManager.stop()`'s 5s `waitForExit` budget elapsing
 *     before agent-runtime's 30s `gracefulShutdown` drain completes,
 *     leading to a SIGKILL race that skips
 *     `previewManager.stop() -> killBuildWatchProcessGroup`.
 *   - Hot reload of the bundled agent-runtime during desktop dev.
 *
 * Without a reaper these orphans accumulate without bound — every
 * incarnation adds one — and each one holds ~1-2GB RSS open for
 * filesystem watchers and rollup native bindings. A single desktop
 * session observed 15+ orphans totalling 27GB before being noticed.
 *
 * The reaper runs at the only point where a new vite-watch is about to
 * enter this workspace, so any pre-existing match by definition belongs
 * to a previous incarnation. We match on:
 *
 *   - argv contains this workspace's Vite entrypoint or `.bin/vite` shim —
 *     both are emitted depending on whether system node is available.
 *     We check both the supplied path and its realpath because workspace
 *     roots can be exposed through `.workspace-roots` symlinks.
 *   - argv contains `build --watch` — the canonical watch-mode argv
 *     emitted by {@link PreviewManager.startBuildWatch}.
 *
 * Best-effort: failure to detect (missing `ps`/`Get-CimInstance`, EPERM
 * scanning the process table, malformed output) logs a warning and
 * returns 0 instead of throwing. The worst-case fallout of a missed
 * reap is exactly one extra leaked watcher — strictly no worse than
 * not having the reaper at all.
 *
 * Exported for unit testing — see
 * `__tests__/preview-manager.lifecycle.test.ts`.
 */
export function reapStaleViteWatchers(
  workspaceDir: string,
  opts: {
    /**
     * Returns the raw process-table output to parse. Default uses
     * `ps -A -o pid=,pgid=,command=` on POSIX and PowerShell's
     * `Get-CimInstance Win32_Process` (JSON) on Windows. Test override
     * lets the caller feed deterministic fixtures without touching the
     * real process table.
     */
    listProcesses?: () => string
    /**
     * Sends `signal` to the given process group leader. Default is
     * `process.kill(-pgid, signal)` on POSIX and `taskkill /F /T /PID
     * <pgid>` on Windows. Test override records calls for assertions.
     */
    killGroup?: (pgid: number, signal: NodeJS.Signals) => void
    /** Override `process.pid` for tests. */
    selfPid?: number
    /** Override `process.platform` for tests. */
    platform?: NodeJS.Platform
    logger?: Pick<Console, 'log' | 'warn'>
  } = {},
): StaleViteWatcherInfo[] {
  const logger = opts.logger ?? console
  const platform = opts.platform ?? process.platform
  const selfPid = opts.selfPid ?? process.pid
  const isWindows = platform === 'win32'

  // Tying the command to this workspace's Vite install (rather than just
  // "any bun running vite.js build --watch") keeps the reaper from
  // mis-attributing an unrelated vite-watch in another workspace. The
  // `.bin/vite` form is used when system node is available; the direct
  // `vite/bin/vite.js` form is used by the bundled-bun fallback.
  const roots = [workspaceDir]
  try {
    const realWorkspaceDir = realpathSync(workspaceDir)
    if (!roots.includes(realWorkspaceDir)) roots.push(realWorkspaceDir)
  } catch {
    // The workspace may have disappeared during teardown; retain the
    // original path so a process-table match can still be attempted.
  }
  const viteBinFragments = roots.flatMap((root) => [
    join(root, 'node_modules', 'vite', 'bin', 'vite.js'),
    join(root, 'node_modules', '.bin', 'vite'),
    join(root, 'node_modules', '.bin', 'vite.cmd'),
    join(root, 'node_modules', '.bin', 'vite.CMD'),
  ])

  let raw = ''
  try {
    raw = opts.listProcesses
      ? opts.listProcesses()
      : isWindows
        ? execSync(
            'powershell -NoProfile -Command "Get-CimInstance Win32_Process | ' +
              'Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"',
            { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] },
          )
        : execSync('ps -A -o pid=,pgid=,command=', {
            encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe'],
          })
  } catch (err: any) {
    logger.warn(
      `[${LOG_PREFIX}] reapStaleViteWatchers: process table scan failed (${err?.message ?? err}) — ` +
        `skipping orphan reap (worst case: one extra leaked vite-watch this restart)`,
    )
    return []
  }

  const matches = isWindows
    ? parseWindowsCimJson(raw, viteBinFragments, selfPid)
    : parsePosixPs(raw, viteBinFragments, selfPid)

  if (matches.length === 0) return []

  logger.log(
    `[${LOG_PREFIX}] reapStaleViteWatchers: found ${matches.length} orphan vite-watch ` +
      `process(es) from prior incarnation(s); reaping pgid(s)=${matches.map((m) => m.pgid).join(',')}`,
  )

  const killGroup =
    opts.killGroup ??
    (isWindows
      ? (pgid: number) => {
          try {
            execSync(`taskkill /F /T /PID ${pgid}`, { stdio: ['pipe', 'pipe', 'pipe'] })
          } catch {
            // Already dead / permission denied — best-effort, no log
            // (we already announced the reap above).
          }
        }
      : (pgid: number, signal: NodeJS.Signals) => {
          try {
            process.kill(-pgid, signal)
          } catch {
            // ESRCH = group already empty (process exited between our
            // ps scan and the kill). Happy path.
          }
        })

  // SIGTERM each match. We wrap every call in try/catch even though
  // the default `killGroup` already swallows its own errors — an
  // injected override (tests; or any future callsite) must not be
  // able to short-circuit the loop by throwing on one PGID. One
  // stale group's kill failing should never block reaping the rest.
  // ESRCH (group exited between our scan and kill) is the common
  // happy-path throw on POSIX; we don't log it because we already
  // announced the reap above.
  for (const m of matches) {
    try {
      killGroup(m.pgid, 'SIGTERM')
    } catch {
      /* swallow — see comment above */
    }
  }

  return matches
}

/**
 * Parse `ps -A -o pid=,pgid=,command=` output and select rows that
 * represent an orphaned vite-watch for {@link workspaceDir}. The leading
 * `=` in each `-o` selector suppresses the header row so every line is
 * a tuple — but `ps` still right-pads the numeric columns, so we split
 * on whitespace and recover the command as the slice from index 2
 * onward (preserving any spaces inside the path, e.g. macOS's
 * `Application Support`).
 */
function parsePosixPs(
  output: string,
  viteBinFragments: string[],
  selfPid: number,
): StaleViteWatcherInfo[] {
  const out: StaleViteWatcherInfo[] = []
  for (const line of output.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 3) continue
    const pid = Number(parts[0])
    const pgid = Number(parts[1])
    if (!Number.isFinite(pid) || !Number.isFinite(pgid)) continue
    if (pid === selfPid) continue
    const command = parts.slice(2).join(' ')
    if (!viteBinFragments.some((fragment) => command.includes(fragment))) continue
    if (!command.includes('build --watch')) continue
    out.push({ pid, pgid, command })
  }
  return out
}

/**
 * Parse PowerShell's `Get-CimInstance Win32_Process | ConvertTo-Json`
 * output. Windows has no PGID concept; we treat each matching ProcessId
 * as its own "group" because the kill path on Windows is `taskkill /T`,
 * which walks the process tree from a single PID regardless of how the
 * tree was originally formed.
 *
 * `ConvertTo-Json` collapses a single-element result to an object
 * instead of a one-element array, so we coerce both shapes.
 */
function parseWindowsCimJson(
  output: string,
  viteBinFragments: string[],
  selfPid: number,
): StaleViteWatcherInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(output.trim() || '[]')
  } catch {
    return []
  }
  const arr = Array.isArray(parsed) ? parsed : [parsed]
  const out: StaleViteWatcherInfo[] = []
  // Windows-style separators inside `viteBinFragment` won't match the
  // CIM CommandLine string on a path that was passed with forward
  // slashes (or vice versa). Normalize both sides to forward-slash so
  // a workspace under `C:\Users\...` matches a CommandLine spelled
  // `C:/Users/...` and the reverse.
  const needles = viteBinFragments.map((fragment) => fragment.replace(/\\/g, '/'))
  for (const row of arr as Array<Record<string, unknown>>) {
    if (!row || typeof row !== 'object') continue
    const pidRaw = row.ProcessId
    const cmdRaw = row.CommandLine
    if (typeof pidRaw !== 'number' || typeof cmdRaw !== 'string') continue
    if (pidRaw === selfPid) continue
    const command = cmdRaw.replace(/\\/g, '/')
    if (!needles.some((needle) => command.includes(needle))) continue
    if (!command.includes('build --watch')) continue
    out.push({ pid: pidRaw, pgid: pidRaw, command: cmdRaw })
  }
  return out
}

// The agent runtime serves the built `project/dist/` at the **root** of its own
// HTTP port (see server.ts `app.get('*', ...)`). So the "preview URL" is literally
// the runtime's own port — not 5173, not 3001. Those constants historically here
// were either dead (5173: nothing listens on it) or referred to the template API
// sidecar (3001), which is a different thing.

export interface PreviewManagerConfig {
  /**
   * Workspace root for this project. The bundler's actual cwd (where
   * package.json lives) is derived from this via {@link PreviewManager.bundlerCwd}:
   *   - Legacy Vite layout: `<workspaceDir>/project/`
   *   - Expo / RN / etc.: `<workspaceDir>/`
   *
   * Callers should pass the workspace dir, not the bundler cwd. Historically
   * this field was named `projectDir` and was assumed to always be
   * `<workspaceDir>/project/`; that assumption broke once Expo support shipped.
   */
  workspaceDir: string
  /** Port of the agent runtime itself — this IS the preview port (runtime serves dist/ at root). */
  runtimePort: number
  /**
   * Public / externally-reachable URL of the running preview (e.g. in k8s this is the
   * `preview--{id}.{env}.shogo.ai` subdomain). Falls back to the localhost internal
   * URL when unset (local dev).
   */
  publicUrl?: string
  /** Clear agent `consoleLogs` buffer when `.shogo/logs/console.log` is reset (preview start). */
  onConsoleLogReset?: () => void
  /**
   * Forward a single line of Metro/Expo bundler output to the runtime's
   * console log buffer. Same downstream destination as the
   * `/console-log/append` endpoint that apps/api hits for Vite output —
   * this just routes Metro lines to the same place without going over
   * HTTP, so the studio's "Server" tab shows them live.
   *
   * If unset, Metro output only lands in `.shogo/logs/build.log` on disk.
   */
  onLogLine?: (line: string, stream: 'stdout' | 'stderr') => void
  /**
   * Fires once per successful `vite build --watch` rebuild — invoked
   * when we see vite's `built in N ms` line on stdout. Wired by
   * `AgentGateway` to `CanvasFileWatcher.broadcastReload()` so the
   * canvas iframe gets the "Update available" toast that used to be
   * driven by `CanvasBuildManager.onBuildComplete`.
   *
   * Why this lives on PreviewManager: vite-watch *is* the canvas
   * builder for vite stacks now — see `canvas-build-manager.ts`'s
   * file-level docstring on the Windows EPERM race. Without this
   * callback, vite-watch rebuilds land silently and users have to
   * notice on their own that the iframe content changed.
   *
   * Only invoked by the watch-mode build (`startBuildWatch`); the
   * one-shot seed (`runViteOneShotBuild`) doesn't fire it because no
   * SSE subscribers are connected during that early-boot window. For
   * Metro/Expo stacks vite-watch never runs and the callback stays
   * silent — those stacks are still driven by CanvasBuildManager.
   */
  onBuildComplete?: (info?: { outputChanged: boolean }) => void
  /**
   * Local mode (developer machine, Shogo Desktop) versus cloud (Knative pod).
   * In local mode we can spawn `expo start --tunnel` to expose Metro to a real
   * phone via Expo's tunnel infrastructure; in cloud mode we ship only the web
   * preview (`expo export -p web`) and surface a "device preview not yet
   * available in cloud" indicator. Defaults to auto-detecting via
   * `KUBERNETES_SERVICE_HOST` / `SHOGO_RUNTIME_MODE`.
   */
  localMode?: boolean
  /**
   * Explicit API sidecar (`server.tsx`) port for this manager. When unset
   * the port is resolved from `API_SERVER_PORT` / `SKILL_SERVER_PORT` env
   * (the process-global single-project contract).
   *
   * Workspace runtimes run **multiple** PreviewManagers in one process —
   * one per attached project — so they cannot share the single env-derived
   * port. Each per-project manager is constructed with a distinct `apiPort`
   * so their `server.tsx` sidecars don't collide and the path-prefixed
   * `/p/<projectId>/api/*` proxy can route to the right one.
   */
  apiPort?: number
  /**
   * Public base path the built app is served under. Single-project
   * runtimes serve `dist/` at `/` (base unset → vite default `/`).
   * Workspace runtimes serve each project under `/p/<projectId>/`, so
   * the bundle must be built with that base or every absolute asset URL
   * (`/assets/app.js`) would 404 against the runtime root instead of the
   * project's prefix. When set, it is passed to `vite build` as
   * `--base <basePath>` and to Expo Router through `experiments.baseUrl`.
   * Must start and end with `/` (e.g. `/p/abc/`).
   */
  basePath?: string
  /**
   * The attached project id this manager serves, in a workspace runtime.
   * Used to select that project's isolated `DATABASE_URL` from the
   * `WORKSPACE_DATABASE_URLS` env map (cloud per-project DB sidecars). Unset
   * for single-project runtimes, which fall back to the per-cwd sqlite file.
   */
  projectId?: string
  /**
   * How long one `shogo generate` run gets before its entire process tree is
   * killed. Defaults to {@link GENERATE_TIMEOUT_MS} (120 s). Exists so tests can
   * drive the timeout without waiting two minutes.
   */
  generateTimeoutMs?: number
}

// API sidecar port (Hono `server.tsx`) — NOT the app URL. The app is served
// by the runtime itself on `runtimePort`, and this sidecar is proxied at
// `/api/*`.
//
// This is the *single* backend for any app the agent builds: editing the
// project's root `prisma/schema.prisma` triggers regenerate + restart of
// this server. There is no longer a parallel "skill server" on a different
// port; PreviewManager owns the whole pipeline. See migrations/skill-server-to-root.ts
// for the one-shot migration that retires `.shogo/server/` on workspace boot.
//
// Port resolution preserves the dynamic-port contract from the retired
// skill-server shim: callers that already wire a per-instance port via
// `SKILL_SERVER_PORT` (local-worker, VM harness, ...) keep working without
// changes. Precedence:
//   1. `API_SERVER_PORT` — preferred new name; pinned by the docker
//      eval-worker (`-e API_SERVER_PORT=<container>`).
//   2. `SKILL_SERVER_PORT` — legacy alias still emitted by local-worker
//      and rolled-back binaries; mirrors the pre-merge behaviour.
//   3. `3001` — runtime template default (matches package.json scripts
//      and SDK examples) when nothing is provided.
// Resolved per-instance so multiple managers in the same process (eg.
// tests) can vary the env without import-time leakage.
const DEFAULT_API_SERVER_PORT = 3001
function resolveApiServerPort(): number {
  const candidates = [process.env.API_SERVER_PORT, process.env.SKILL_SERVER_PORT]
  for (const raw of candidates) {
    if (!raw) continue
    const n = parseInt(raw, 10)
    if (Number.isFinite(n) && n > 0) return n
  }
  return DEFAULT_API_SERVER_PORT
}

/**
 * Parse the socket inode(s) LISTENing on `port` from the contents of a Linux
 * `/proc/net/tcp` (or `/proc/net/tcp6`) table.
 *
 * The kernel encodes each row's `local_address` as `HEXIP:HEXPORT` and the
 * connection state as a 2-char hex code (column index 3), where `0A` is
 * `TCP_LISTEN`. The socket inode is column index 9. We return the decimal
 * inodes so the caller can map them back to owning PIDs via `/proc/<pid>/fd`.
 *
 * This is the dependency-free backbone of {@link PreviewManager.forceKillPort}
 * on the production runtime image, which ships neither `lsof` nor `fuser`.
 *
 * Exported for unit testing.
 */
export function parseListeningInodesForPort(procNetTcp: string, port: number): Set<string> {
  const inodes = new Set<string>()
  // /proc/net/tcp renders the port as an upper-case, zero-padded 4-char hex.
  const wantHexPort = port.toString(16).toUpperCase().padStart(4, '0')
  for (const line of procNetTcp.split('\n')) {
    const cols = line.trim().split(/\s+/)
    // Skip the `sl local_address ...` header and any short/malformed row.
    if (cols.length < 10 || cols[0] === 'sl') continue
    if (cols[3] !== '0A') continue // not TCP_LISTEN
    const local = cols[1]
    const colon = local.lastIndexOf(':')
    if (colon === -1) continue
    if (local.slice(colon + 1).toUpperCase() !== wantHexPort) continue
    const inode = cols[9]
    if (inode && inode !== '0') inodes.add(inode)
  }
  return inodes
}

/**
 * Resolve the PID(s) holding a LISTEN socket on `port` purely from `/proc`.
 * Reads `/proc/net/tcp{,6}` for the socket inode(s) on the port, then scans
 * every `/proc/<pid>/fd/*` symlink for a matching `socket:[<inode>]`.
 *
 * Linux-only and best-effort: any failure (non-Linux, EPERM scanning another
 * user's fds, tables absent) yields an empty list rather than throwing.
 */
function findPidsHoldingPortViaProc(port: number): number[] {
  if (process.platform !== 'linux') return []
  const pids = new Set<number>()
  try {
    const inodes = new Set<string>()
    for (const tbl of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try {
        for (const ino of parseListeningInodesForPort(readFileSync(tbl, 'utf-8'), port)) {
          inodes.add(ino)
        }
      } catch {
        // Table absent (e.g. IPv6 disabled) — try the next one.
      }
    }
    if (inodes.size === 0) return []

    const targets = new Set<string>()
    for (const ino of inodes) targets.add(`socket:[${ino}]`)

    let procDirs: string[]
    try {
      procDirs = readdirSync('/proc')
    } catch {
      return []
    }
    for (const entry of procDirs) {
      if (!/^\d+$/.test(entry)) continue
      let fds: string[]
      try {
        fds = readdirSync(`/proc/${entry}/fd`)
      } catch {
        // Process exited between readdir(/proc) and here, or not ours to read.
        continue
      }
      for (const fd of fds) {
        let link: string
        try {
          link = readlinkSync(`/proc/${entry}/fd/${fd}`)
        } catch {
          continue
        }
        if (targets.has(link)) {
          pids.add(Number(entry))
          break
        }
      }
    }
  } catch {
    // Best-effort — waitForPortRelease still gives the kernel time to clean up.
  }
  return [...pids]
}

const SCHEMA_DEBOUNCE_MS = 1500
const HEALTH_CHECK_RETRIES = 10
const HEALTH_CHECK_INTERVAL_MS = 500

// `ensureApiServer()` budgets. Sized for a cold generate + `prisma db push` +
// spawn on a workspace runtime, which routinely takes 10-30 s the first time.
const ENSURE_API_SERVER_TIMEOUT_MS = 45_000
const ENSURE_POLL_INTERVAL_MS = 100

/**
 * How long one `shogo generate` run gets before its whole process tree is
 * killed. A cold generate is ~1-30 s; anything past two minutes is wedged.
 * Per-manager override: {@link PreviewManagerConfig.generateTimeoutMs}.
 */
const GENERATE_TIMEOUT_MS = 120_000

/**
 * How long `runShogoGenerate` waits after the timeout kill for the child's
 * `close` before settling anyway. The group is already dead by then; a
 * grandchild that escaped the group can keep the stdio pipes open forever, and
 * that must not hold the caller (and `maybeRecoverApiServer`) hostage.
 */
const GENERATE_KILL_SETTLE_MS = 5_000

/**
 * Paths the SDK-generated `server.tsx` serves for runtime introspection (see
 * `generateServer` in packages/sdk). Outside the API base path so user routes
 * can't collide, and never exposed publicly — only the runtime proxies it.
 */
export const API_HEALTH_PATH = '/__shogo/health'
export const API_ROUTES_PATH = '/__shogo/routes'

/**
 * Normalise a `/__shogo/routes` payload — `{ method, path }` entries or bare
 * path strings — into the API-relative, slash-free paths
 * {@link PreviewManager.getActiveRoutes} returns (`/api/users` → `users`),
 * de-duplicated and in the server's own order.
 */
export function normalizeRouteList(entries: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const raw = typeof entry === 'string' ? entry : (entry as { path?: unknown } | null)?.path
    if (typeof raw !== 'string') continue
    const path = raw.replace(/^\/api\//, '').replace(/^\//, '').replace(/\/$/, '')
    if (!path || seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

// Matches vite's per-rebuild summary line in `--watch` mode:
//   "built in 1234ms."
//   "built in 2.96s"
// Both forms appear in the wild; the unit varies depending on whether
// vite formatted using its ms or seconds branch. Anchored on the
// distinctive `built in <number>` prefix so we don't false-positive on
// user app output. ANSI-color sequences are stripped by .trim() but
// the escape codes themselves can still appear in the chunk, so we
// don't anchor at the start of the line.
const BUILT_IN_MS_PATTERN = /built in \d/

// Crash-recovery tunables. Mirrors the pre-merge skill-server shim's
// behaviour: exponential backoff capped at 30s, give up after 5 attempts
// in a row. The crash counter resets to 0 on every successful health
// probe so steady-state edits-while-running don't accumulate budget.
const CRASH_BACKOFF_BASE_MS = 1000
const CRASH_BACKOFF_MAX_MS = 30_000
const MAX_CRASH_RESTARTS = 5
/**
 * Gap between on-demand recovery attempts. A crash-looping sidecar behind a
 * busy proxy would otherwise spawn once per request, which is how "preview
 * recovery" leaked process trees (SHO-509). The first attempt after a crash is
 * immediate; each further attempt while the API stays `crashed` waits longer
 * (30s, 60s, 2m, … capped at 10 min), so a permanently broken `server.tsx`
 * costs a handful of spawns an hour instead of one every five seconds. A
 * healthy start clears the count.
 */
const RECOVERY_BACKOFF_BASE_MS = 30_000
const RECOVERY_BACKOFF_MAX_MS = 10 * 60_000

// `custom-routes.ts` is the agent-editable surface for non-CRUD routes
// — see `templates/runtime-template/custom-routes.ts`. Saves trigger a
// fast restart (no shogo generate, no `prisma db push`) so the server
// reloads with the new routes in well under a second. Debounce avoids
// a flurry of restarts when an editor saves several times in quick
// succession (file-watch APIs frequently emit duplicate events on the
// same write).
const CUSTOM_ROUTES_DEBOUNCE_MS = 500

// Default starting port for Metro when running via `expo start --tunnel`.
// Expo's historic default is 8081, but during `bun dev:all` the studio's own
// dev server frequently sits on 8081 already — so we probe upward from this
// base until we find a free port. The tunnel URL Expo prints is what users
// scan with Expo Go; we never proxy raw Metro traffic ourselves.
const METRO_PORT_BASE = 8081
const METRO_PORT_RANGE = 50

/**
 * Probe a port range and return the first available port. Uses an ephemeral
 * `net.Server` listen on `0.0.0.0` to test, since Expo Metro listens on the
 * same. Returns `null` if no port in [base, base+range) is free — caller
 * should fall back to letting Expo pick one (CLI default behaviour).
 *
 * Synchronous-style check via a Promise: each probe takes <2ms when the port
 * is free, so the total cost across the whole range is bounded.
 */
async function pickFreePort(
  base: number = METRO_PORT_BASE,
  range: number = METRO_PORT_RANGE,
): Promise<number | null> {
  for (let port = base; port < base + range; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer()
      server.once('error', () => resolve(false))
      server.once('listening', () => {
        server.close(() => resolve(true))
      })
      server.listen(port, '0.0.0.0')
    })
    if (free) return port
  }
  return null
}

export type DevServerKind = 'vite' | 'metro' | 'none' | 'compose' | 'static-build'

/**
 * Where the device-preview Metro tunnel lives.
 *  - `cloud-todo`: cloud pod, no Metro spawn yet. Studio renders an
 *    "on-device preview not yet supported in cloud" message.
 *  - `local-tunnel`: local agent-runtime spawned `expo start --tunnel`;
 *    the captured `exp://...exp.direct/...` URL is the QR target.
 *  - `local-tunnel-unavailable`: local agent-runtime in a Metro stack, but
 *    the `@expo/ngrok` dependency is missing from node_modules so we
 *    can't actually open a tunnel. Studio surfaces the install hint.
 *  - `not-applicable`: the project isn't a Metro stack.
 */
export type DeviceMode =
  | 'cloud-todo'
  | 'local-tunnel'
  | 'local-tunnel-unavailable'
  | 'not-applicable'

export function detectLocalMode(): boolean {
  if (process.env.SHOGO_RUNTIME_MODE === 'local') return true
  if (process.env.SHOGO_RUNTIME_MODE === 'cloud') return false
  // K8s pods set KUBERNETES_SERVICE_HOST; absence implies local dev.
  return !process.env.KUBERNETES_SERVICE_HOST
}

/**
 * Build the env passed to the spawned `bun run server.tsx` API sidecar.
 *
 * Three things go in beyond `parentEnv`:
 *
 *   1. `PORT` / `API_SERVER_PORT` / `SKILL_SERVER_PORT` — the canonical
 *      Bun.serve input plus two legacy aliases the SDK template scripts
 *      and rolled-back binaries still consult. Always overridden so the
 *      sidecar binds to the port `PreviewManager` chose, not whatever
 *      the parent had.
 *   2. `DATABASE_URL` — pinned to the workspace's local sqlite file so
 *      Prisma in the sidecar talks to the same db the runtime's other
 *      tools (db studio, generate, etc.) do, unless the host supplies the
 *      app's database (see {@link hostAppDatabaseUrl}).
 *   3. `SHOGO_API_URL` (local-mode default only) — when the parent
 *      process declared `SHOGO_LOCAL_MODE=true` but didn't itself
 *      export `SHOGO_API_URL`, inject `http://localhost:8002` so the
 *      `@shogo-ai/sdk` voice/chat client in the sidecar reaches the
 *      local Shogo API instead of falling back to `api.shogo.ai`.
 *      In cloud, `SHOGO_LOCAL_MODE` is unset and the warm-pool
 *      launcher already pins `SHOGO_API_URL` on the parent, so this
 *      branch is a no-op. An explicit override on the parent always
 *      wins.
 *
 * Exported for direct unit testing (mocking `spawn` to capture env is
 * fiddly and slow; this is the small pure surface that actually matters).
 */
export function resolveApiServerEnv(input: {
  parentEnv: NodeJS.ProcessEnv
  portStr: string
  cwd: string
  /**
   * Workspace runtimes pass the project id this sidecar serves so we can
   * select its isolated DB from `WORKSPACE_DATABASE_URLS` (a JSON map
   * projectId→DATABASE_URL set by the API when each attached project gets a
   * provisioned cloud DB). Falls back to the per-cwd sqlite file when the
   * map is absent or has no entry — which is the local/desktop default and
   * the single-project behaviour (projectId unset).
   */
  projectId?: string
  /**
   * In a workspace runtime, this project's own runtime token. It replaces the
   * inherited workspace token, which must never reach user code; without one
   * the sidecar gets no RUNTIME_AUTH_SECRET at all.
   */
  appRuntimeToken?: string | null
}): Record<string, string> {
  const { parentEnv, portStr, cwd, projectId, appRuntimeToken } = input
  const out = resolveProjectProcessEnv({ parentEnv, projectId, appRuntimeToken })
  out.PORT = portStr
  out.API_SERVER_PORT = portStr
  out.SKILL_SERVER_PORT = portStr
  out.DATABASE_URL = resolveSidecarDatabaseUrl(parentEnv, cwd, projectId)
  return out
}

/**
 * The app database a host supplies to a single-project runtime
 * (`SHOGO_HOSTED_APP_DATABASE_URL`), or null.
 *
 * The host owns that database's schema: the runtime hands the URL to the API
 * sidecar and to `shogo generate`, and never pushes a schema to it. The
 * pod's own `DATABASE_URL` is not used for this because in the agent
 * sandbox it is a platform secret, not the app's database, and the desktop's
 * `SHOGO_APP_DATABASE_URL` is its own `shogo.db`.
 */
export function hostAppDatabaseUrl(env: NodeJS.ProcessEnv): string | null {
  return hostedAppDatabaseUrl(env)
}

/**
 * True when the codegen a project runs can be trusted not to push when a
 * host-owned database is set.
 *
 * A `scripts/generate.ts` copied from the current template honours
 * `SHOGO_SKIP_DB_PUSH`, and so does the SDK CLI's own schema-only fallback. A
 * script from before the flag existed runs `bun run db:push` (and a
 * `prisma migrate dev` fallback) unconditionally — it is the only case that
 * cannot be handed the host URL.
 */
function generateScriptHonoursSkipDbPush(cwd: string): boolean {
  const scriptPath = join(cwd, 'scripts', 'generate.ts')
  if (!existsSync(scriptPath)) return true
  try {
    return readFileSync(scriptPath, 'utf-8').includes('SHOGO_SKIP_DB_PUSH')
  } catch {
    return false
  }
}

/**
 * Resolve the `DATABASE_URL` for a project's API sidecar. Prefers a
 * per-project entry in the `WORKSPACE_DATABASE_URLS` env map (cloud
 * provisioned DBs in workspace mode), or the host-supplied app database in
 * a single-project runtime; otherwise pins the local sqlite file inside the
 * project's own working directory (per-subfolder isolation).
 */
function resolveSidecarDatabaseUrl(
  parentEnv: NodeJS.ProcessEnv,
  cwd: string,
  projectId?: string,
): string {
  const sqliteDefault = `file:${join(cwd, 'prisma', 'dev.db')}`
  if (!projectId) return hostAppDatabaseUrl(parentEnv) ?? sqliteDefault
  const raw = parentEnv.WORKSPACE_DATABASE_URLS
  if (!raw) return sqliteDefault
  try {
    const map = JSON.parse(raw)
    const url = map?.[projectId]
    return typeof url === 'string' && url.length > 0 ? url : sqliteDefault
  } catch {
    // Malformed map — fall back to sqlite rather than break the sidecar.
    return sqliteDefault
  }
}

export type PreviewPhase =
  | 'idle'
  | 'installing'
  | 'generating-prisma'
  | 'pushing-db'
  | 'building'
  | 'starting-api'
  | 'ready'
  // Terminal setup failure (install/generate/build/API spawn threw before the
  // preview ever reached 'ready'). Surfaced so the client shows an error instead
  // of an indefinite "loading preview" spinner. A later sync()/schema edit can
  // still recover the project out of this state.
  | 'failed'

export type ApiServerPhase = 'idle' | 'generating' | 'starting' | 'healthy' | 'restarting' | 'crashed' | 'stopped'

/** Shared return shape for {@link PreviewManager.start} and {@link PreviewManager.restart}. */
export type PreviewStartResult = { mode: string; port: number | null; timings: Record<string, number> }

/**
 * Where {@link PreviewManager.fetchActiveRoutes} got its answer from.
 *
 * `server` — asked the running sidecar (`GET /__shogo/routes`, see the SDK
 * server generator). Authoritative: it lists custom routes too.
 * `generated-files` — regex over the SDK-generated route files. Only used when
 * the sidecar isn't healthy or predates `/__shogo/routes`.
 */
export type ApiRoutesSource = 'server' | 'generated-files'

/** Phase reported by {@link PreviewManager.ensureApiServer}: `none` = no API server for this project. */
export type EnsureApiServerPhase = ApiServerPhase | 'none'

export interface EnsureApiServerResult {
  phase: EnsureApiServerPhase
  port: number | null
  /** When the sidecar last answered a health probe, or null if it never has. */
  reloadedAt: number | null
  routes: string[]
  routesSource: ApiRoutesSource
  /** Last generate/setup/sidecar error, when there is one. */
  buildError: string | null
}

export interface EnsureApiServerOptions {
  /** Budget for the whole ensure — spawning, generating and becoming ready. */
  timeoutMs?: number
}

/**
 * How the gateway reaches the `PreviewManager`s a runtime owns.
 *
 * A single-project runtime has exactly one; a workspace runtime has one per
 * attached project, and the agent may be working in any of them — so a tool
 * acting on `<projectB>/custom-routes.ts` must sync project B, not the anchor
 * (`server.ts` builds this from its mount table).
 */
export interface ApiServerHost {
  /** Manager for a project id, folder name or file path inside it; the anchor when omitted. */
  resolve(ref?: string): PreviewManager | null
  /** Every project on this runtime that can have an API server. */
  all(): PreviewManager[]
}

type PublishBuildResult = {
  ok: boolean
  /**
   * Machine-readable failure reason, carried through `/agent/publish-build` to
   * `publishStatus`'s error code so a client can tell an out-of-memory build
   * from a broken one and say something useful.
   */
  code?: PublishBuildCode
  error?: string
}

export type PublishBuildCode = 'build_oom' | 'build_failed'

/**
 * What one `expo export --platform web` run did.
 *
 * `void` used to be the answer, which is why a cold export that died on a small
 * instance reached the user as "did not produce index.html": the exit signal and
 * everything Metro wrote to stderr were dropped. The publish path turns this
 * into a `build_oom` / `build_failed` code plus a message with the real cause;
 * the preview path ignores it exactly as before.
 */
export type ExpoExportResult = {
  /** The export exited 0 and its `index.html` is on disk. */
  ok: boolean
  exitCode: number | null
  signal: string | null
  /** Last lines of the run's stderr (its stdout when it wrote no stderr). */
  stderrTail: string
  /**
   * The run really ran out of memory — the kernel's counter moved, or V8 said it
   * exhausted its heap. A kill signal alone is not enough (see
   * {@link expoExportRanOutOfMemory}).
   */
  oom: boolean
}

/** How many trailing output lines an export keeps for its failure message. */
const EXPO_OUTPUT_TAIL_LINES = 40

/** Lines node/V8 print when a build exhausts its own heap. */
const OOM_OUTPUT_PATTERN = /heap out of memory|reached heap limit|out of memory/i

/**
 * How many times this cgroup OOM-killed a process, or `null` when the kernel
 * does not report it (cgroup v1, macOS, Windows).
 *
 * A build killed by the OOM killer dies on SIGKILL with nothing on stderr, so
 * the counter moving is the only positive evidence of *why* it died — the exit
 * status alone is indistinguishable from an operator kill. Read before and
 * after a build and compare.
 */
function readCgroupOomKillCount(): number | null {
  if (process.platform !== 'linux') return null
  try {
    const text = readFileSync('/sys/fs/cgroup/memory.events', 'utf8')
    for (const line of text.split('\n')) {
      const [name, value] = line.trim().split(/\s+/)
      if (name === 'oom_kill') {
        const count = Number(value)
        return Number.isFinite(count) ? count : null
      }
    }
  } catch {
    /* no cgroup v2 memory accounting on this host */
  }
  return null
}

/**
 * Whether an `expo export` run actually died of memory pressure.
 *
 * A kill signal on its own is not evidence. Samsara's export exited 7 from
 * `EACCES: permission denied, mkdir '/app/.expo'` — telemetry writing into a
 * root-owned `HOME` — with the cgroup's `oom_kill` still at 0, on a 4 GiB
 * instance that was only close to its limit (SHO-587). Reporting that as an
 * out-of-memory build sends whoever reads it after the wrong thing, so only the
 * kernel's own counter moving or V8 saying it exhausted its heap decides it.
 */
export function expoExportRanOutOfMemory(input: {
  /** `oom_kill` delta across the run, or `null` where the kernel doesn't report it. */
  oomKillDelta: number | null
  /** The run's stderr (or stdout when it wrote no stderr). */
  output: string
}): boolean {
  if (input.oomKillDelta !== null && input.oomKillDelta > 0) return true
  return OOM_OUTPUT_PATTERN.test(input.output)
}

/**
 * One line naming why a publish export failed, for `publishError`'s detail.
 *
 * It reaches the desktop panel and the agent, so it has to carry the cause
 * rather than point at a build log neither of them can read.
 */
function describeExpoExportFailure(result: ExpoExportResult): string {
  if (result.exitCode === 0) return `expo export exited 0 but produced no web bundle`
  const how =
    result.exitCode !== null
      ? `expo export failed (exit ${result.exitCode})`
      : result.signal
        ? `expo export was killed (${result.signal})`
        : 'expo export could not start'
  const tail = result.stderrTail.trim()
    ? result.stderrTail.trim().split('\n').slice(-12).join('\n')
    : ''
  if (result.oom) {
    return tail ? `${how} — out of memory: ${tail}` : `${how} — the process ran out of memory`
  }
  return tail ? `${how}: ${tail}` : how
}

type OneShotBuildOptions = {
  /** Public base for the generated bundle. Published apps always use `/`. */
  basePath?: string | null
  /** Staging directory to write without replacing the live preview build. */
  stagingDir?: string
  /** Promote the staging directory into the live preview `dist/`. */
  promote?: boolean
}

export class PreviewManager {
  private workspaceDir: string
  private runtimePort: number
  private publicUrl?: string
  private basePath?: string
  private workspaceProjectId?: string
  private onConsoleLogReset?: () => void
  private onBuildComplete?: (info?: { outputChanged: boolean }) => void
  private buildWatchProcess: ChildProcess | null = null
  private apiServerProcess: ChildProcess | null = null
  /**
   * Containment for the two detached children this manager owns (SHO-144).
   * Each one records its group in the workspace's child ledger, so a runtime
   * that dies without running `stop()` still leaves a reaper a trail.
   */
  private buildWatchContainment: Containment | null = null
  private apiContainment: Containment | null = null
  /**
   * True once the spawned `server.tsx` process has been observed to bind
   * its port (either the in-process `/health` poll returned 2xx OR the
   * best-effort "process up, /health silent" fallback fired in
   * `startApiServer`). Distinct from `apiPhase === 'healthy'` because
   * phase advances synchronously while `apiListening` only flips once
   * we have positive evidence that fetch() will reach the server.
   *
   * Gates the public `apiServerPort` getter so the `/api/*` proxy in
   * `server.ts` doesn't race the spawn → bind gap: previously
   * `apiServerProcess` was assigned the moment `spawn()` returned,
   * which meant `apiServerPort` reported a port before Bun.serve had
   * actually listened. The SPA's first fetch then landed in that gap
   * and the proxy returned a hard 502.
   *
   * Reset to `false` on every exit / kill / restart so a crashed
   * server doesn't keep advertising a listening port.
   */
  private apiListening = false
  private metroProcess: ChildProcess | null = null
  private metroUrl: string | null = null
  private metroPort: number | null = null
  private schemaWatcher: FSWatcher | null = null
  private schemaTimer: ReturnType<typeof setTimeout> | null = null
  // SHA-1 of the last `prisma/schema.prisma` content we acted on. Used by
  // the watcher to drop spurious wakes (Windows fs.watch fires
  // FILE_NOTIFY_CHANGE_ATTRIBUTES on read-only opens by `prisma generate`,
  // `prisma db push`, the gateway's per-turn `getSchemaModels()`, etc. —
  // none of which actually mutate the file). Without this guard each
  // wake kicked off a 4 s regen + restart loop that re-armed itself
  // because the spawned generators reopen the file.
  private lastSchemaHash: string | null = null
  private customRoutesWatcher: FSWatcher | null = null
  private customRoutesTimer: ReturnType<typeof setTimeout> | null = null
  private apiPhase: ApiServerPhase = 'idle'
  // Disambiguates "this project has no API sidecar" from "the sidecar
  // hasn't come up yet" for `getStatus().apiReady`. `null` until
  // `startApiServer()` decides; `true` once it commits to spawning
  // `server.tsx`; `false` when it returns without a sidecar to run.
  // Without this, `apiPhase === 'idle'` is ambiguous (no-server vs.
  // not-started-yet), which would let the client load the UI during the
  // window before the sidecar is spawned.
  private hasApiServer: boolean | null = null
  /** `true` once the "API sidecar skipped: …" line has been logged (once per manager). */
  private apiSidecarSkipLogged = false
  /** Timeout for one `shogo generate` run, whole process tree killed after it. */
  private readonly generateTimeoutMs: number
  private regenerating = false
  /**
   * `true` when a person deliberately stopped this project (`POST
   * /preview/stop` or `/p/:id/preview/stop`). {@link ensureApiServer} honours
   * it — an on-demand start (a schedule turn, an `/api/*` request) must not
   * undo an explicit stop. Cleared by any start (`start()`/`restart()`).
   *
   * A `stopped` phase left behind by {@link quiesceApiServer} is NOT this: it
   * is restartable on demand.
   */
  private stoppedByUser = false
  /** Shared in-flight {@link ensureApiServer} call so concurrent callers join one. */
  private ensureInFlight: Promise<EnsureApiServerResult> | null = null
  /** Last stderr lines from the sidecar — surfaced as `buildError` when it can't start. */
  private lastApiStderr: string | null = null
  /** When the sidecar last answered a health probe, or null. */
  private apiReloadedAt: number | null = null
  // Latches true once the preview has reached `ready` at least once. Lets the
  // readiness gate keep reporting `running` during an in-place schema regen
  // (which transiently moves `_phase` off 'ready') without falsely reporting
  // ready during the very first cold-boot build.
  private everReady = false
  private pendingSchemaChange = false
  // In-flight pool pre-warm (see `prewarm()`). Memoized so repeated calls
  // join the same run, and awaited at the top of `backgroundSetup()` so an
  // assign that lands mid-prewarm reuses its artifacts instead of racing a
  // second prisma generate / codegen against it.
  private prewarmPromise: Promise<void> | null = null
  // When true, the schema watcher defers regen instead of acting on a
  // change. Used by `shogo push` (SDK) to run prisma generate + db push
  // itself without racing a concurrent watcher-driven restart (the classic
  // EADDRINUSE source). Resumed via resumeWatchers(), which flushes any
  // change that landed while paused.
  private watchersPaused = false
  // `static-build` stacks: stop function for the source watcher, the build in
  // flight (joined by concurrent triggers), and whether a change landed
  // during it so it runs once more.
  private staticWatchStop: (() => void) | null = null
  private staticBuildInFlight: Promise<boolean> | null = null
  private staticBuildDirty = false
  // The `server` block of a static-build project's `shogo.preview.json`: it
  // runs the project's own HTTP server beside the static build. `null` means
  // the project is static-only (every stack but `custom`, or no `server` key).
  // Cached and refreshed by `start()` and the source watcher — the runtime's
  // route matching reads it on the request path.
  private staticServer: StaticServerConfig | null = null
  private staticServerLoaded = false
  private staticNotFoundDoc: string | null = null
  // A watched change touched `shogo.preview.json` or `server/**`, so the
  // running server is stale even though the static build already finished.
  private staticServerStale = false
  // Set by `quiesceApiServer()` so `rehydrateApiServer()` restarts only what
  // quiesce stopped and resumes only watchers quiesce (not `shogo push`) paused.
  private quiescedApi = false
  private quiescePausedWatchers = false
  private lastGenerateError: string | null = null
  // Surfaced via getStatus() so external observers (the API's import
  // bootstrap bridge, debug UIs, etc.) can tell "install/prisma succeeded"
  // apart from "install/prisma threw but phase marched forward anyway".
  // The previous behaviour swallowed errors silently — the bridge would
  // report every step as `ok` once the pod reached `ready` even when the
  // project was fundamentally broken. See SHOG-592 review notes.
  private lastInstallError: string | null = null
  // Reason the cold-boot setup terminally failed (install/generate/build/API
  // spawn threw before the preview ever became ready). Non-null iff `_phase ===
  // 'failed'`. Surfaced via getStatus().errors.setup so the client can render a
  // real error instead of spinning on "loading preview" forever.
  private lastSetupError: string | null = null
  /**
   * Crash-recovery state.
   *
   *   `intentionalStop` — `true` while `stop()` / `restartApiServerOnly()` /
   *      `sync()` are tearing the API server down on purpose. The exit
   *      handler consults this so a deliberate SIGTERM doesn't trip the
   *      backoff/restart loop.
   *   `crashCount` — number of consecutive unexpected exits. Resets to 0
   *      when a fresh process passes its health check, so a long-running
   *      server that crashes once doesn't immediately use up its budget.
   *   `crashRestartTimer` — pending `handleCrash()` setTimeout handle so
   *      `stop()` can cancel it instead of leaking a delayed respawn.
   */
  private intentionalStop = false
  private crashCount = 0
  private crashRestartTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * When the last on-demand recovery was kicked off. Repeated `/api/*` requests
   * against a crash-looping sidecar would each spawn a fresh process — the
   * "preview recovery" leak in SHO-509 — so a second attempt inside the
   * cooldown is refused and the caller keeps its 503.
   */
  private lastRecoveryAttemptAt = 0
  /**
   * Consecutive on-demand recoveries since the API last came up healthy. Drives
   * the growing cooldown in {@link recoveryCooldownMs} and is reset on every
   * healthy start, so a server that recovers cleanly gets the fast path again.
   */
  private recoveryAttempts = 0
  /**
   * `true` if `@expo/ngrok` was found at the time the last Metro tunnel
   * spawn was attempted. `null` means we haven't tried yet (no metro
   * stack, or `start()` hasn't been called) and should report the
   * starting/unavailable state purely from disk on each `getDevicePreview`.
   */
  private metroNgrokAvailable: boolean | null = null
  private localMode: boolean
  private onLogLine?: (line: string, stream: 'stdout' | 'stderr') => void
  private started = false
  private _phase: PreviewPhase = 'idle'
  /**
   * Single-flight guard for the `start()`/`restart()` lifecycle body.
   *
   * Without it, a cold boot can see 3+ independent triggers call into
   * `start()`/`restart()` concurrently — `initializeEssentials()`'s
   * auto-start, `scheduleHydrateRebuild()`'s post-hydrate restart, and
   * `onRefreshEnv`'s env-change restart all raced in staging on
   * project `a0bea431-...` (2026-09). Each racer's `startApiServer()`
   * saw the other's freshly-spawned sidecar as a "stale" port squatter
   * and SIGKILLed it, tripping `handleCrash()` and burning through
   * `MAX_CRASH_RESTARTS` — a genuine "never loads" outcome, not just a
   * slow one.
   *
   * `lifecycleInFlight` holds the promise for whichever `start()`/
   * `restart()` call is currently running its body; concurrent callers
   * await that same promise instead of spawning their own. `lifecyclePending`
   * records that at least one more `restart()` was requested while the
   * in-flight one was running — since the caller who lost the race may
   * need the *fresh* rebuild it asked for (e.g. the hydrate-restart case,
   * where silently dropping the request would leave the project serving
   * stale content), exactly one trailing-edge follow-up run is scheduled
   * once the in-flight run finishes.
   */
  private lifecycleInFlight: Promise<PreviewStartResult> | null = null
  private lifecyclePending = false
  /**
   * A publish build writes a root-based artifact to `dist.publish.staging`.
   * Coalesce overlapping requests for the same project so two publishing
   * workers cannot delete or overwrite that temporary directory midway through
   * an upload. This is deliberately separate from the Canvas lifecycle: its
   * output directory is separate, so a publish never replaces `dist/`.
   */
  private publishBuildInFlight: Promise<PublishBuildResult> | null = null
  /**
   * In-flight Expo exports keyed by their output mode. Calls requesting the
   * exact same mode share a promise, while different modes are serialized by
   * `expoExportQueue`. A preview export and a publish export cannot share a
   * promise because they write different staging directories and only the
   * preview export promotes its output into `dist/`.
   */
  private expoExportInFlight = new Map<string, Promise<ExpoExportResult>>()
  private expoExportQueue: Promise<void> = Promise.resolve()
  /** Debounce timer + trailing-edge state for {@link requestWebRebuild}. */
  private webRebuildTimer: ReturnType<typeof setTimeout> | null = null
  private webRebuildRunning = false
  private webRebuildPending = false
  /**
   * Digest of the tree each bundler cwd was last successfully exported from,
   * recorded when an export lands and read by {@link requestWebRebuild}'s
   * gate.
   *
   * A workspace preview has to write the preview prefix into the user's
   * `app.json` (Expo's exporter has no base-path flag) and restore it
   * afterwards (`patchExpoAppJsonForBasePath`). Both writes hit a
   * `BUILDABLE_PREFIXES` file, so the file watcher reports them like a user
   * edit and every finished export immediately queued the next one
   * (SHO-332). The value stored is the digest taken *before* the export
   * started, and the restore puts `app.json` back byte-identical, so the
   * watcher's echo matches it while a real edit — including one that lands
   * while the export is running — does not. Kept in memory rather than in
   * `.shogo/build-input-fingerprint`: that file belongs to the "Update
   * available" toast (`consumeBuildInputChange`), and a fresh manager (a
   * restart) must export whatever it finds.
   */
  private lastExpoExportInputs = new Map<string, string | null>()
  /**
   * Reentrancy guard for `startApiServer()`, mirroring `expoExportInFlight`
   * above. `startApiServer()` is reachable from many independent entry
   * points — `backgroundSetup()`/`backgroundSetupMetro()` (via `start()`/
   * `restart()`'s `lifecycleInFlight` gate), `sync()`, the schema-change
   * handler, `restartApiServerOnly()`, `handleCrash()`'s retry, and
   * `maybeRecoverApiServer()`. The `lifecycleInFlight` gate on `start()`/
   * `restart()` only coalesces calls that overlap the (near-instant)
   * synchronous portion of those methods; it does NOT stop one of these
   * *other* entry points from calling `startApiServer()` while a
   * previously-triggered spawn is still mid-flight (reaping the port,
   * spawning `server.tsx`, and polling `/health` for up to
   * `HEALTH_CHECK_RETRIES * HEALTH_CHECK_INTERVAL_MS`).
   *
   * Without this guard, two overlapping `startApiServer()` calls each ran
   * their own `reapStaleApiSidecars()` / force-kill-port / spawn sequence,
   * so each one's freshly-spawned sidecar looked like a "stale" squatter to
   * the other and got SIGKILLed — the exact crash-loop observed in staging
   * on project `a0bea431-...` (2026-09). This guard keeps the spawn
   * attempt strictly serial; concurrent callers await the same in-flight
   * promise instead of racing their own.
   */
  private apiServerStartInFlight: Promise<void> | null = null
  /**
   * Bumped by {@link stop} every time it runs. `_startApiServerImpl()`
   * snapshots this at entry and re-checks it before spawning (and before
   * any early-return that mutates `apiPhase`/`hasApiServer`) so a start
   * attempt that was already in flight when `stop()` fires (e.g. the
   * hydrate-triggered `restart()` that follows nearly every cold boot —
   * see `runLifecycle`) quietly bails instead of clobbering the *next*
   * attempt's state or double-spawning a sidecar on the same port once it
   * resumes from its `await`. Without this, `stop()` nulling
   * `apiServerProcess` without invalidating the in-flight promise left
   * `startApiServer()` coalescing new calls onto a doomed attempt for up
   * to `HEALTH_CHECK_RETRIES * HEALTH_CHECK_INTERVAL_MS` (~5s) — long
   * enough to span the routine post-hydrate restart on effectively every
   * project, so the sidecar never came back up. Root cause of the
   * 2026-09-21 "every project shows Project Ready" staging regression.
   */
  private apiServerGeneration = 0
  /**
   * Port the spawned project API server (`server.tsx`) binds to. Resolved
   * once in the constructor — subsequent `process.env` mutations don't
   * hot-swap the bound port mid-flight.
   */
  private readonly apiPort: number

  /**
   * Promise that resolves after the first `installDepsIfNeeded()` call
   * settles (success OR caught failure). Created up-front so callers can
   * await it before `start()` is invoked.
   *
   * The canvas build manager awaits this before spawning `vite build`,
   * which closes a race that broke every VM-isolated session:
   *
   *   1. Pool-assign fires `pm.start()` in the background (fire-and-forget
   *      at server.ts:3660), then immediately calls `startGateway()`.
   *   2. The gateway constructs `CanvasBuildManager` and runs
   *      `runBuild()` while bun-install is still extracting packages.
   *   3. On a macOS host, the workspace's `node_modules` was populated by
   *      the host's `ensureWorkspaceDeps` and is 9p-mounted into the linux
   *      guest. The host install (Darwin arm64) installed
   *      `@rollup/rollup-darwin-arm64` and SKIPPED
   *      `@rollup/rollup-linux-arm64-gnu` (rollup ships its natives as
   *      optionalDependencies filtered by `os`/`cpu`). Vite-config-loader
   *      → rollup → `requireWithFriendlyError` → `Cannot find module
   *      @rollup/rollup-linux-arm64-gnu`. The error propagates out of
   *      vite as `undefined`, which is what shows up in main.log:
   *
   *        [CanvasBuildManager] Build error: failed to load config from
   *          /host-workspaces/<projectId>/vite.config.ts
   *        error during build: undefined
   *
   *   4. The in-guest `bun install` triggered by step 1 WOULD have
   *      installed the linux-arm64 rollup native (bun honors `os`/`cpu`
   *      relative to the running platform, not the lockfile's), but the
   *      build had already failed and torn down dist.staging/ by the
   *      time it finished — visible in main.log as a missing
   *      "Dependencies installed" line preceding the canvas error.
   *
   * Awaiting depsReady before the build closes the race. The promise is
   * best-effort: any throw inside `installDepsIfNeeded` is caught and
   * the promise still resolves (we'd rather attempt a build and report
   * the real error than hang the build forever).
   */
  private depsReadyResolve: (() => void) | null = null
  private depsReadyPromise: Promise<void>
  /**
   * `true` once `installDepsIfNeeded` has settled at least once. Used by
   * `depsReady` getter callers to distinguish "still pending" from
   * "already done" without re-awaiting a resolved promise.
   */
  private _depsSettled = false
  /**
   * The `installDepsIfNeeded()` call currently running, if any. `depsSettled`
   * only flips once an install has *finished*; this is the promise a codegen
   * caller waits on when the install is still running (SHO-617).
   */
  private depsGate: Promise<void> | null = null

  constructor(config: PreviewManagerConfig) {
    this.workspaceDir = config.workspaceDir
    this.runtimePort = config.runtimePort
    this.publicUrl = config.publicUrl
    this.onConsoleLogReset = config.onConsoleLogReset
    this.onBuildComplete = config.onBuildComplete
    this.onLogLine = config.onLogLine
    this.localMode = config.localMode ?? detectLocalMode()
    this.apiPort = config.apiPort ?? resolveApiServerPort()
    this.basePath = config.basePath
    this.workspaceProjectId = config.projectId
    this.generateTimeoutMs = config.generateTimeoutMs ?? GENERATE_TIMEOUT_MS
    this.depsReadyPromise = new Promise<void>((resolve) => {
      this.depsReadyResolve = resolve
    })
  }

  /**
   * Wire (or rewire) the rebuild-complete callback at runtime. Used by
   * AgentGateway, which has access to the CanvasFileWatcher singleton
   * but is constructed *after* PreviewManager (server.ts creates pm at
   * boot, gateway later via attachPreviewManager). Idempotent — calling
   * again replaces the previous subscriber.
   */
  setOnBuildComplete(cb: ((info?: { outputChanged: boolean }) => void) | undefined): void {
    this.onBuildComplete = cb
  }

  /**
   * Resolves once `installDepsIfNeeded()` has run to completion (or has
   * given up and logged the failure). Idempotent and safe to await from
   * multiple callers; safe to await before `start()` has been invoked.
   *
   * Note: this does NOT signal that the API server is up or that
   * `dist/` exists. It is strictly an "install has stopped touching
   * node_modules" gate. The build manager uses it to ensure platform-
   * specific native bindings are present before invoking vite/rollup.
   */
  get depsReady(): Promise<void> {
    return this.depsReadyPromise
  }

  /**
   * True once depsReady has resolved at least once. Read-only mirror of
   * the resolved-state of `depsReadyPromise` for sync callers.
   */
  get depsSettled(): boolean {
    return this._depsSettled
  }

  /**
   * Best-effort log forwarding — never throws, never blocks. Called from
   * the Metro/Expo stdout+stderr pumps so `.shogo/logs/build.log` and the
   * runtime's live console buffer stay in sync.
   */
  private forwardLogLine(line: string, stream: 'stdout' | 'stderr'): void {
    if (!this.onLogLine || !line) return
    try {
      this.onLogLine(line, stream)
    } catch {
      // Listener crashes must never take down the bundler. Drop silently.
    }
  }

  /**
   * Read the project's resolved tech-stack id and map it through
   * stack.json's `runtime.devServer`. Defaults to `vite` when the
   * field is missing — preserves the historic default for the
   * `react-app` / `threejs-game` / `phaser-game` stacks.
   *
   * Resolution goes through `resolveWorkspaceTechStackId` so a
   * poisoned `react-app` marker on an imported Expo workspace still
   * selects Metro. The marker is always at the workspace root.
   */
  private resolveDevServer(): DevServerKind {
    try {
      const stackId = resolveWorkspaceTechStackId(this.workspaceDir)
      if (!stackId) return 'vite'
      const meta = loadTechStackMeta(stackId)
      const decl = meta?.runtime?.devServer
      if (decl === 'metro' || decl === 'vite' || decl === 'none' || decl === 'compose' || decl === 'static-build') return decl
      return 'vite'
    } catch {
      return 'vite'
    }
  }

  /** Resolve the platform-specific Vite shim for one-shot builds. */
  private resolveViteBin(cwd: string): string | undefined {
    const binDir = join(cwd, 'node_modules', '.bin')
    const candidates = process.platform === 'win32'
      ? [join(binDir, 'vite.CMD'), join(binDir, 'vite.cmd'), join(binDir, 'vite.exe')]
      : [join(binDir, 'vite')]
    return candidates.find((p) => existsSync(p))
  }

  /**
   * Single source of truth for "where does the bundler run?". Mirrored in
   * `runtime-log-paths.ts::resolveBundlerCwd` for non-PreviewManager
   * callers (gateway log readers etc.) — keep them in sync.
   *
   * Resolution:
   *   1. `<workspaceDir>/project/package.json` → legacy Vite layout.
   *   2. `<workspaceDir>/package.json` → Expo / RN / anything seeded at
   *      the workspace root.
   *   3. Otherwise → fall back to `<workspaceDir>/project/`. The bundler
   *      will fail later when no package.json exists; resolveBundlerCwd
   *      itself does not signal that — see `start()` for the bail.
   */
  private resolveBundlerCwd(): string {
    const legacy = join(this.workspaceDir, 'project')
    if (existsSync(join(legacy, 'package.json'))) return legacy
    if (existsSync(join(this.workspaceDir, 'package.json'))) return this.workspaceDir
    if (existsSync(join(this.workspaceDir, STATIC_BUILD_CONFIG_FILE))) return this.workspaceDir
    return legacy
  }

  /**
   * Static builds watch and build at a folder that exists now: an empty
   * project (sources arrive later, e.g. a GitHub import) has no legacy
   * `project/` dir, so it is the workspace root.
   */
  private staticBuildCwd(): string {
    const cwd = this.resolveBundlerCwd()
    return existsSync(cwd) ? cwd : this.workspaceDir
  }

  /**
   * Re-read `shogo.preview.json`'s `server` block and the build's `404.html`.
   * Cheap enough to run at start and after each build; the request path reads
   * the cached values instead.
   */
  private refreshStaticServerConfig(): StaticServerConfig | null {
    const staticBuild = this.resolveDevServer() === 'static-build'
    const cwd = this.staticBuildCwd()
    const config = staticBuild ? readStaticBuildConfig(cwd) : null
    this.staticServer = config && !('error' in config) ? config.server ?? null : null
    this.staticNotFoundDoc =
      staticBuild && existsSync(join(cwd, 'dist', '404.html')) ? '404.html' : null
    this.staticServerLoaded = true
    return this.staticServer
  }

  /**
   * The project's own HTTP server, when its `shogo.preview.json` declares one.
   * `null` for every other project — including a static build without a
   * `server` block, which stays byte-for-byte today's behaviour.
   */
  get customServer(): StaticServerConfig | null {
    if (!this.staticServerLoaded) this.refreshStaticServerConfig()
    return this.staticServer
  }

  /** Whether the project's declared routes reach its own server (not the CDN/static). */
  get hasCustomServer(): boolean {
    return this.customServer !== null
  }

  /** Does this path belong to the project's own server? */
  matchesCustomServerRoute(pathname: string): boolean {
    const server = this.customServer
    return !!server && matchServerRoute(server.routes, pathname)
  }

  /**
   * The build's own 404 page (`404.html`) for a static-build project that ships
   * one. The static serve answers a missing document with it instead of the SPA
   * index fallback, which an Astro/Eleventy site does not have.
   */
  get staticNotFoundDocument(): string | null {
    if (!this.staticServerLoaded) this.refreshStaticServerConfig()
    return this.staticNotFoundDoc
  }

  /**
   * Would codegen in this project write `server.tsx`? When it would not, this
   * folder is not a Shogo app project: the monorepo root, an agent checkout of
   * it, any repo whose `shogo.config.json` generates no server. Nothing here
   * needs an API sidecar, and running codegen against it rewrites tracked files
   * (or, before SHO-616, resolved `bun x shogo` to the global worker and ran a
   * paid agent turn).
   */
  private isShogoAppProject(): boolean {
    return emitsServerEntry(this.bundlerCwd)
  }

  /**
   * Record that this project has no API sidecar, and say so once per manager.
   * Leaving `apiPhase` at `idle` (never `crashed`) is what keeps
   * `maybeRecoverApiServer()` from re-running codegen on every `/api` request,
   * and `hasApiServer=false` is what makes `ensureApiServer()` report `none`.
   */
  private skipApiSidecar(): void {
    this.apiPhase = 'idle'
    this.hasApiServer = false
    if (this.apiSidecarSkipLogged) return
    this.apiSidecarSkipLogged = true
    console.log(`[${LOG_PREFIX}] API sidecar skipped: shogo.config.json emits no server entry`)
  }

  /**
   * Public read-only view of where the bundler runs. Stable across
   * `start()` calls (recomputed each time, not cached, so changes on disk
   * — e.g. a fresh Expo seed — are picked up automatically).
   */
  get bundlerCwd(): string {
    return this.resolveBundlerCwd()
  }

  /**
   * URL the runtime exposes for device clients (Expo Go) when Metro is up.
   * Only populated in local mode after `expo start --tunnel` prints its
   * `exp://...exp.direct/...` URL. Cloud mode never sets this.
   */
  get metroDeviceUrl(): string | null {
    return this.metroUrl
  }

  /** Whether this PreviewManager will attempt to spawn `expo start --tunnel`. */
  get isLocalMode(): boolean {
    return this.localMode
  }

  /** URL the agent can hit from inside the pod / local machine. */
  get internalUrl(): string {
    return `http://localhost:${this.runtimePort}/`
  }

  /** URL the end user (or a QA subagent's browser) should navigate to. */
  get externalUrl(): string {
    return this.publicUrl && this.publicUrl.length > 0 ? this.publicUrl : this.internalUrl
  }

  /**
   * User-facing external URL, or `null` when none is known. Unlike
   * {@link externalUrl}, this NEVER falls back to `localhost` in cloud — a
   * cloud pod's localhost is unreachable by the user, so handing it out is the
   * "shared a localhost URL from a cloud pod" bug. Local dev (no public URL but
   * `localMode`) still returns the localhost URL, since that IS the user's URL.
   */
  get externalUrlOrNull(): string | null {
    if (this.publicUrl && this.publicUrl.length > 0) return this.publicUrl
    return this.localMode ? this.internalUrl : null
  }

  get isStarted(): boolean {
    return this.started
  }

  get isRunning(): boolean {
    return this.buildWatchProcess !== null && !this.buildWatchProcess.killed
  }

  /**
   * Port the project's API sidecar (`server.tsx`) is currently
   * listening on, or `null` if it isn't accepting connections.
   *
   * Returns the port only when (a) a process has been spawned and (b)
   * we have positive evidence (`apiListening`) that the process has
   * actually bound the port. Returning the port the moment `spawn()`
   * resolved — the pre-2026-05-25 behaviour — created a window where
   * `/api/*` proxy callers would attempt to fetch a port Bun.serve
   * hadn't bound yet and got ECONNREFUSED → hard 502.
   *
   * The `/api/*` proxy in `server.ts` pairs this with a short polling
   * grace window when `apiServerPhase ∈ {starting,restarting,
   * generating}` so transient `null` here doesn't immediately error
   * out the SPA's first fetch on a fresh project.
   */
  get apiServerPort(): number | null {
    if (!this.apiServerProcess || this.apiServerProcess.killed) return null
    return this.apiListening ? this.apiPort : null
  }

  /**
   * Phase of the project's API sidecar (root `server.tsx`). Keeps the name
   * and shape of the retired shim's `phase` getter so callers (gateway
   * prompts, eval runtime checks) render a single signal regardless of which
   * pipeline produced the server.
   */
  get apiServerPhase(): ApiServerPhase {
    return this.apiPhase
  }

  /** Project id this manager serves in a workspace runtime, or null (single-project). */
  get projectId(): string | null {
    return this.workspaceProjectId ?? null
  }

  /** Directory this manager serves (the project's own folder in a workspace runtime). */
  get projectDir(): string {
    return this.workspaceDir
  }

  /** Last error from `bun run generate` (or its fallback), or null on success. */
  get apiLastGenerateError(): string | null {
    return this.lastGenerateError
  }

  /**
   * Flip the sidecar to `healthy` and drop any earlier generate failure. A
   * sidecar that answered its health check is running generated code that
   * works, so a `lastGenerateError` from before it came up is stale — and
   * readiness probes that treat any non-empty `errors.generate` as fatal would
   * wedge on it forever (Odin's v2.6.8 report, SHO-617). `lastSetupError` and
   * `lastApiStderr` are separate signals and stay put.
   */
  private markApiServerHealthy(): void {
    this.apiPhase = 'healthy'
    this.lastGenerateError = null
  }

  /**
   * URL the agent uses to talk to the API sidecar from inside the pod
   * (i.e. for tools like `web`). The sidecar listens on
   * `localhost:<apiPort>`; the runtime then proxies `/api/*` to
   * the same port — both are valid origins.
   */
  get apiServerUrl(): string {
    return `http://localhost:${this.apiPort}`
  }

  /** Quick health check against `<apiServerUrl>/health`. */
  async isApiHealthy(): Promise<boolean> {
    const port = this.apiServerPort
    if (!port) return false
    return (await this.probeApiServer(port)) !== 'down'
  }

  /**
   * List of API route paths currently registered, derived from the
   * SDK-generated `src/generated/routes/index.{ts,tsx}` (or fallback
   * locations the SDK has used historically).  Returns [] when no
   * routes have been generated yet.
   */
  getActiveRoutes(): string[] {
    const cwd = this.bundlerCwd
    const candidates = [
      join(cwd, 'src', 'generated', 'routes', 'index.tsx'),
      join(cwd, 'src', 'generated', 'routes', 'index.ts'),
      join(cwd, 'src', 'generated', 'index.tsx'),
      join(cwd, 'src', 'generated', 'index.ts'),
    ]
    const found = candidates.find(existsSync)
    if (!found) return []
    try {
      const content = readFileSync(found, 'utf-8')
      const paths: string[] = []
      for (const m of content.matchAll(/app\.route\(\s*["']\/([^"']+)["']/g)) {
        paths.push(m[1])
      }
      // The SDK's createAllRoutes also exports a manifest — fall back
      // to scanning for `routesByModel` style entries if the regex
      // produced nothing.
      if (paths.length === 0) {
        for (const m of content.matchAll(/createRoutes['"]?\s*:\s*\(\)\s*=>\s*create(\w+)Routes/g)) {
          paths.push(m[1].toLowerCase() + 's')
        }
      }
      return paths
    } catch {
      return []
    }
  }

  /**
   * The route table the RUNNING server actually registered, asked of the
   * server itself (`GET /__shogo/routes`, mounted by the SDK's `server.tsx`
   * generator after custom routes).
   *
   * {@link getActiveRoutes} guesses this by regexing the generated route
   * files: it never sees `custom-routes.ts` and returns `[]` whenever the
   * generated layout differs, which is what made `server_sync` report empty
   * routes to agents. This asks the process instead, and only falls back to
   * the regex when the sidecar isn't healthy or predates `/__shogo/routes`
   * (`routesSource: 'generated-files'`, so callers can say so).
   *
   * Paths are returned in {@link getActiveRoutes}'s shape — relative to the
   * API base path, no leading slash (`api/users` → `users`).
   */
  async fetchActiveRoutes(timeoutMs = 2000): Promise<{ routes: string[]; routesSource: ApiRoutesSource }> {
    const customServer = this.customServer
    if (customServer) return { routes: [...customServer.routes], routesSource: 'server' }
    const port = this.apiServerPort
    if (port != null) {
      try {
        const resp = await fetch(`http://127.0.0.1:${port}${API_ROUTES_PATH}`, {
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (resp.ok) {
          const body = (await resp.json().catch(() => null)) as { routes?: unknown } | null
          if (Array.isArray(body?.routes)) {
            const routes = normalizeRouteList(body.routes)
            if (routes.length > 0) return { routes, routesSource: 'server' }
          }
        }
      } catch {
        // Server not answering — fall through to the file-based list.
      }
    }
    return { routes: this.getActiveRoutes(), routesSource: 'generated-files' }
  }


  /**
   * SHA-1 hex digest of `prisma/schema.prisma`'s raw bytes. Returns
   * `null` when the file is missing or unreadable. Used by the schema
   * watcher to distinguish real edits from spurious `change` events
   * (NTFS attribute-change notifications fired when other processes
   * open the file read-only — see `lastSchemaHash` field comment).
   */
  private computeSchemaHash(): string | null {
    const schemaPath = join(this.bundlerCwd, 'prisma', 'schema.prisma')
    if (!existsSync(schemaPath)) return null
    try {
      return createHash('sha1').update(readFileSync(schemaPath)).digest('hex')
    } catch {
      return null
    }
  }

  /** List of model names parsed from root `prisma/schema.prisma`. */
  getSchemaModels(): string[] {
    const schemaPath = join(this.bundlerCwd, 'prisma', 'schema.prisma')
    if (!existsSync(schemaPath)) return []
    try {
      const content = readFileSync(schemaPath, 'utf-8')
      const models: string[] = []
      for (const m of content.matchAll(/^model\s+(\w+)\s*\{/gm)) {
        models.push(m[1])
      }
      return models
    } catch {
      return []
    }
  }

  /**
   * Force a full regenerate + restart cycle and block until the API
   * server is healthy with the latest schema.  Called by the eval
   * harness and the agent's `server_sync` tool to eliminate timing
   * races with the file watcher.
   */
  async sync(): Promise<{
    ok: boolean
    phase: ApiServerPhase
    error?: string
    /** Set only when a host owns the database: the schema was regenerated but NOT pushed. */
    schemaPushed?: boolean
    schemaNote?: string
  }> {
    const cwd = this.bundlerCwd
    if (!this.isShogoAppProject()) {
      this.skipApiSidecar()
      return {
        ok: false,
        phase: this.apiPhase,
        error: 'not a Shogo app project (shogo.config.json emits no server)',
      }
    }
    const schemaPath = join(cwd, 'prisma', 'schema.prisma')
    if (!existsSync(schemaPath)) {
      return { ok: false, phase: this.apiPhase, error: 'prisma/schema.prisma not found' }
    }

    this.stopSchemaWatcher()
    if (this.schemaTimer) {
      clearTimeout(this.schemaTimer)
      this.schemaTimer = null
    }
    this.pendingSchemaChange = false

    console.log(`[${LOG_PREFIX}] sync() — stopping API server, regenerating, then restarting...`)
    this.regenerating = true
    const wasStarted = this.started
    let ok = false
    try {
      await this.killApiServer()

      ok = await this.runShogoGenerate()
      if (ok) {
        const timings: Record<string, number> = {}
        await this.runPrismaIfNeeded(timings)
        await this.startApiServer()
      }
    } finally {
      // See handleSchemaChange: restore the 'ready' phase clobbered by
      // runPrismaIfNeeded so the metal preview readiness probe doesn't wedge the
      // preview on "loading" after a sync()/schema regen.
      if (wasStarted) this._phase = 'ready'
      this.regenerating = false
      this.startSchemaWatcher()
    }

    const hostedSchema = this.hostOwnsSchema ? { schemaPushed: false, schemaNote: HOST_OWNS_SCHEMA_NOTE } : {}
    return ok
      ? { ok: this.apiPhase === 'healthy', phase: this.apiPhase, ...hostedSchema }
      : {
          ok: false,
          phase: this.apiPhase,
          error: this.lastGenerateError ?? 'generation failed',
          ...hostedSchema,
        }
  }

  /**
   * Run code generation at the project root. Picks up new models from
   * `prisma/schema.prisma` and regenerates `src/generated/`,
   * `server.tsx`, etc.
   *
   * Strategy:
   *   1. If `package.json` declares a `generate` script, run
   *      `bun run generate`. The runtime template ships such a script
   *      that points directly at the SDK CLI's source file and is the
   *      canonical surface for project-specific tweaks (e.g. running
   *      `db:push` afterwards, pausing the watcher around the writes,
   *      etc.).
   *   2. Otherwise, if the SDK is installed in `node_modules/`, run
   *      `bun ./node_modules/@shogo-ai/sdk/bin/cli.mjs generate`
   *      directly. This bypasses `node_modules/.bin/shogo` so we don't
   *      need a working bin shim — pre-warmed templates and partial
   *      installs can leave node_modules in place without bin shims.
   *
   * There is deliberately no third path. `bun x shogo generate` used to be
   * one, and it was a trap: two packages publish a `shogo` bin
   * (`@shogo-ai/sdk` and `@shogo-ai/worker`), so without a project-local
   * `.bin/shogo` it resolved to whatever `shogo` was on PATH — on a developer
   * machine the Homebrew `@shogo-ai/worker`, whose default command is `chat`.
   * "generate" then arrived as a *prompt*, and every `/api` recovery retry ran
   * another paid one-shot agent turn in the project directory (SHO-616). With
   * no script and no local CLI there is nothing to run: say so and stop.
   *
   * All paths read the workspace's `shogo.config.json` (when it
   * exists), so generated `server.tsx` ends up with the right
   * `customRoutesPath`, `dynamicCrudImport`, and `bunServe` settings
   * regardless of which entry point was used.
   *
   * Returns false on any failure; the error message is exposed via
   * `apiLastGenerateError` for the caller to surface to the agent.
   */
  /**
   * Guard the protected `prisma/schema.prisma` header against a stray
   * `write_file` that downgrades it — most damagingly an agent rewriting the
   * whole schema from a Prisma-5/6 memory and re-introducing
   * `url = env("DATABASE_URL")` in the datasource (a hard `P1012` error on
   * Prisma 7) or the legacy `prisma-client-js` generator. Runs immediately
   * before the schema is consumed by `shogo generate` / `prisma db push`, so a
   * downgrade never reaches Prisma. The agent's models are preserved; only the
   * generator/datasource header is restored (and re-wrapped in SHOGO:CUSTOM
   * markers). No-op when the header is already Prisma-7-correct.
   */
  private healSchemaHeader(): boolean {
    const schemaPath = join(this.bundlerCwd, 'prisma', 'schema.prisma')
    if (!existsSync(schemaPath)) return false
    let schema: string
    try {
      schema = readFileSync(schemaPath, 'utf-8')
    } catch {
      return false
    }
    if (!headerIsDowngraded(schema)) return false

    let repaired: string
    try {
      repaired = enforceSchemaHeader(schema)
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] schema-header guard failed: ${err?.message ?? err}`)
      return false
    }
    if (repaired === schema) return false

    try {
      writeFileSync(schemaPath, repaired, 'utf-8')
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] schema-header guard write failed: ${err?.message ?? err}`)
      return false
    }
    // Keep the watcher from treating our own corrective write as a new edit.
    this.lastSchemaHash = createHash('sha1').update(repaired, 'utf-8').digest('hex')
    console.warn(
      `[${LOG_PREFIX}] Restored protected prisma/schema.prisma header ` +
        `(stripped datasource url / legacy generator provider that would break Prisma 7).`,
    )
    return true
  }

  /**
   * Sibling of {@link healSchemaHeader} for `prisma.config.ts`. When a stray
   * write dropped the Prisma-7-required `datasource.url` (e.g. moved it under a
   * `migrate`/`async url()` resolver — the shape weaker models produce), restore
   * the canonical config so `prisma db push` / `generate` can resolve the
   * datasource URL. `prisma.config.ts` isn't watched, so no hash bookkeeping is
   * needed; the heal is idempotent and only writes when the config is broken.
   */
  private healPrismaConfig(): boolean {
    const configPath = join(this.bundlerCwd, 'prisma.config.ts')
    if (!existsSync(configPath)) return false
    let config: string
    try {
      config = readFileSync(configPath, 'utf-8')
    } catch {
      return false
    }
    if (!configIsDowngraded(config)) return false

    let repaired: string
    try {
      repaired = enforcePrismaConfig(config)
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] prisma-config guard failed: ${err?.message ?? err}`)
      return false
    }
    if (repaired === config) return false

    try {
      writeFileSync(configPath, repaired, 'utf-8')
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] prisma-config guard write failed: ${err?.message ?? err}`)
      return false
    }
    console.warn(
      `[${LOG_PREFIX}] Restored prisma.config.ts datasource.url ` +
        `(agent wrote a config without datasource.url; prisma db push would fail).`,
    )
    return true
  }

  /**
   * Codegen needs `node_modules` (the SDK CLI, prisma, the generated client).
   * On a fresh pod `start()` flips `started` before its background install
   * finishes, so any on-demand path that reaches codegen first — the gateway's
   * startup ensure, the `/api/*` proxy, an agent turn — used to spawn
   * `shogo generate` against an empty `node_modules` and fail instantly with
   * `Module not found "./node_modules/@shogo-ai/sdk/bin/cli.mjs"`. The message
   * then stuck on `/preview/status` long after the preview was healthy while a
   * second, concurrent generate seeded the real outputs (SHO-617).
   *
   * Waiting here, at the single entry point every generate call site funnels
   * through, fixes all of them at once. Resolves immediately when nothing is
   * installing; a failed install still settles the gate, so we surface the real
   * generate error instead of hanging. A published boot installs nothing, so
   * its gate is never set and this returns at once.
   */
  private async awaitDepsBeforeGenerate(): Promise<void> {
    if (this.depsSettled) return
    const gate = this.depsGate
    if (!gate) return
    console.log(`[${LOG_PREFIX}] Dependency install in flight — waiting for it to finish before running shogo generate`)
    await gate.catch(() => {})
  }

  private async runShogoGenerate(): Promise<boolean> {
    const cwd = this.bundlerCwd
    await this.awaitDepsBeforeGenerate()
    // Protect the generator+datasource header before the codegen pipeline
    // (which runs `prisma generate`) reads the schema.
    this.healSchemaHeader()
    this.healPrismaConfig()
    const pkgJsonPath = join(cwd, 'package.json')
    if (!existsSync(pkgJsonPath)) return false

    this.apiPhase = 'generating'
    this.lastGenerateError = null
    const start = Date.now()

    // Prefer the project's own `generate` script when one exists. The
    // runtime template ships `"generate": "bun ./node_modules/@shogo-ai/sdk/bin/cli.mjs generate"`,
    // so both paths converge on the SDK CLI's published entry file; the
    // indirection lets user-customised projects splice extra steps into
    // the pipeline without us having to teach PreviewManager about every
    // variation.
    let useBunRun = false
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as {
        scripts?: Record<string, string>
      }
      const gen = pkgJson.scripts?.generate?.trim()
      if (gen) {
        useBunRun = true
      }
    } catch {
      // Malformed package.json — fall through to the path-based CLI.
    }

    // Fallback resolution. We prefer the file-path form over
    // `node_modules/.bin/shogo` because pre-warmed templates and partial
    // installs can leave node_modules in place without bin shims.
    const sdkCliPath = join(cwd, 'node_modules', '@shogo-ai', 'sdk', 'bin', 'cli.mjs')
    const hasSdkCli = existsSync(sdkCliPath)

    // Resolution order, in priority:
    //   1. project's `generate` script
    //   2. project-local node_modules CLI
    // Nothing else: `bun x shogo` resolves to whichever `shogo` bin is on PATH,
    // which on a developer machine is the global @shogo-ai/worker — whose
    // default `chat` command would run "generate" as a paid agent prompt.
    let args: string[]
    let cmdLabel: string
    if (useBunRun) {
      args = ['run', 'generate']
      cmdLabel = 'bun run generate'
    } else if (hasSdkCli) {
      args = [sdkCliPath, 'generate']
      cmdLabel = 'bun ./node_modules/@shogo-ai/sdk/bin/cli.mjs generate'
    } else {
      this.lastGenerateError =
        'Shogo SDK CLI not installed (node_modules/@shogo-ai/sdk/bin/cli.mjs missing, no "generate" script) — run bun install'
      console.error(`[${LOG_PREFIX}] ${this.lastGenerateError}`)
      this.apiPhase = 'crashed'
      return false
    }
    console.log(`[${LOG_PREFIX}] Running ${cmdLabel} at ${cwd}...`)

    // Preserve any SHOGO:CUSTOM regions in server.tsx (e.g. custom tenant
    // middleware) across this regeneration. Captured before the overwrite,
    // re-applied after a successful generate. No-op when there are none.
    const preservedRegions = captureServerCustomRegions(cwd)
    const hostDatabaseUrl = this.hostDatabaseUrl()
    // A host-supplied database is never pushed to by the runtime. A
    // `scripts/generate.ts` that honours SHOGO_SKIP_DB_PUSH can safely be
    // handed the host URL; one copied from before the flag existed ignores it
    // and runs `bun run db:push` (with a `prisma migrate dev` fallback)
    // unconditionally, so it gets the throwaway local sqlite instead. Codegen
    // reads `prisma/schema.prisma`, not the database, so the generated output
    // is identical either way — only the push target differs.
    const generateDatabaseUrl =
      hostDatabaseUrl && generateScriptHonoursSkipDbPush(cwd)
        ? hostDatabaseUrl
        : `file:${join(cwd, 'prisma', 'dev.db')}`
    const generateEnv = await this.projectProcessEnv({
      DATABASE_URL: generateDatabaseUrl,
      ...(hostDatabaseUrl ? { SHOGO_SKIP_DB_PUSH: '1' } : {}),
      // Hint to non-TTY child processes (Prisma's spinner library,
      // chalk, etc.) so they don't waste cycles on TTY queries.
      CI: '1',
    })

    const generateOk = await new Promise<boolean>((resolveResult) => {
      // Use async spawn rather than execSync. The runtime's startup path
      // already drives a vite watcher, an LSP server, and the agent
      // gateway concurrently — blocking the event loop with execSync
      // starves their stdio pipes and frequently deadlocks generate's
      // own child processes (notably `prisma generate`, which speaks to
      // the parent through pipes). spawn + 'ignore' for stdin sidesteps
      // both issues and matches the manual CLI invocation shape.
      const proc = spawn(pkg.bunBinary, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: generateEnv,
        // Own process group on POSIX so one signal reaches the whole tree —
        // `prisma generate` (and anything else the CLI forks) inherits the
        // stdio pipes and outlives the leader; killing only `bun` left them
        // holding `close` open for minutes (SHO-616). On Windows `detached`
        // would open a new console window, so containment uses a job object
        // plus `taskkill /T` instead.
        detached: process.platform !== 'win32',
      })

      let stdout = ''
      let stderr = ''
      proc.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
      proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })

      let settled = false
      let timedOut = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let settleTimer: ReturnType<typeof setTimeout> | null = null
      const settle = (ok: boolean) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (settleTimer) clearTimeout(settleTimer)
        resolveResult(ok)
      }

      const containment = containChild(proc, { label: 'shogo-generate' })

      timer = setTimeout(() => {
        timedOut = true
        const elapsed = ((Date.now() - start) / 1000).toFixed(0)
        this.lastGenerateError = `${cmdLabel} timed out after ${elapsed}s`
        console.error(`[${LOG_PREFIX}] ${cmdLabel} timed out after ${elapsed}s — killing the process tree`)
        this.apiPhase = 'crashed'
        void containment.killTree({ graceMs: 0 }).catch(() => {})
        // `close` waits for every holder of the stdio pipes, and a grandchild
        // that escaped the group can hold them forever. Stop waiting shortly
        // after the kill instead of wedging the caller for minutes.
        settleTimer = setTimeout(() => settle(false), GENERATE_KILL_SETTLE_MS)
      }, this.generateTimeoutMs)

      proc.on('error', (err) => {
        const elapsed = ((Date.now() - start) / 1000).toFixed(1)
        this.lastGenerateError = err.message
        console.error(`[${LOG_PREFIX}] ${cmdLabel} spawn error after ${elapsed}s: ${err.message}`)
        this.apiPhase = 'crashed'
        settle(false)
      })

      proc.on('close', (code) => {
        if (settled) return
        const elapsed = ((Date.now() - start) / 1000).toFixed(1)
        if (code === 0 && !timedOut) {
          console.log(`[${LOG_PREFIX}] ${cmdLabel} complete (${elapsed}s)`)
          if (stdout.trim()) console.log(`[${LOG_PREFIX}] generate stdout: ${stdout.trim().slice(0, 500)}`)
          settle(true)
        } else {
          if (!timedOut) {
            this.lastGenerateError = stderr.trim().slice(0, 500) || stdout.trim().slice(0, 500) || `exit code ${code}`
            console.error(`[${LOG_PREFIX}] ${cmdLabel} failed after ${elapsed}s (exit=${code})`)
          }
          if (stdout.trim()) console.error(`[${LOG_PREFIX}] generate stdout: ${stdout.trim().slice(0, 500)}`)
          if (stderr.trim()) console.error(`[${LOG_PREFIX}] generate stderr: ${stderr.trim().slice(0, 500)}`)
          this.apiPhase = 'crashed'
          settle(false)
        }
      })
    })

    if (generateOk) reapplyServerCustomRegions(preservedRegions)
    return generateOk
  }

  /**
   * Watch `prisma/schema.prisma` for changes. When the agent edits the
   * schema, debounce briefly, then run `shogo generate` and restart the
   * API server.
   *
   * Uses `fs.watch` on the parent directory because `prisma/` may not
   * exist when the watcher first starts (older workspaces, fresh
   * clones). The handler ignores events for unrelated files.
   *
   * Guards against spurious events with a content-hash check (see
   * `lastSchemaHash`): on Windows, NTFS fires FILE_NOTIFY_CHANGE_*
   * notifications when other processes (the gateway's per-turn
   * `getSchemaModels()`, `prisma generate` / `prisma db push`
   * subprocesses kicked off by an earlier regen) merely open the file
   * for read. Without the hash check each spurious wake re-armed the
   * full kill-server → generate → restart cycle.
   */
  private startSchemaWatcher(): void {
    // Codegen here writes no `server.tsx`, so there is no sidecar a schema edit
    // could restart — and watching would only arm a regen cycle that rewrites
    // this repo's tracked files.
    if (!this.isShogoAppProject()) {
      this.skipApiSidecar()
      return
    }
    const cwd = this.bundlerCwd
    const prismaDir = join(cwd, 'prisma')
    if (!existsSync(prismaDir)) {
      try {
        mkdirSync(prismaDir, { recursive: true })
      } catch {
        return
      }
    }

    if (this.schemaWatcher) return

    // Seed the baseline so the first post-boot wake compares against
    // the on-disk state instead of `null` (which would always count as
    // "changed" and trigger a regen).
    this.lastSchemaHash = this.computeSchemaHash()

    try {
      this.schemaWatcher = watch(prismaDir, (_event, filename) => {
        if (filename !== 'schema.prisma') return
        if (this.regenerating || this.watchersPaused) {
          // Defer: resumeWatchers() (or the end of regen) will flush it.
          this.pendingSchemaChange = true
          return
        }

        if (this.schemaTimer) clearTimeout(this.schemaTimer)
        this.schemaTimer = setTimeout(() => {
          this.schemaTimer = null
          const hash = this.computeSchemaHash()
          if (hash !== null && hash === this.lastSchemaHash) {
            // Spurious wake — file metadata moved but contents didn't.
            // Don't log on the happy path; this fires every turn on
            // Windows and would drown out real signal.
            return
          }
          this.lastSchemaHash = hash
          void this.handleSchemaChange()
        }, SCHEMA_DEBOUNCE_MS)
      })
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] Failed to watch ${prismaDir}: ${err.message}`)
    }
  }

  private stopSchemaWatcher(): void {
    if (this.schemaWatcher) {
      this.schemaWatcher.close()
      this.schemaWatcher = null
    }
  }

  /**
   * Pause watcher-driven regeneration/restart. Used by `shogo push` so an
   * external prisma generate + db push doesn't race a concurrent
   * watcher-triggered restart (which leaks the API port → EADDRINUSE).
   */
  pauseWatchers(): void {
    this.watchersPaused = true
    if (this.schemaTimer) {
      clearTimeout(this.schemaTimer)
      this.schemaTimer = null
    }
  }

  /**
   * Resume watcher-driven regeneration. If a schema change landed while
   * paused, flush it now (re-baselining first so an unchanged file is a
   * no-op).
   */
  resumeWatchers(): void {
    if (!this.watchersPaused) return
    this.watchersPaused = false
    if (this.pendingSchemaChange && !this.regenerating) {
      this.pendingSchemaChange = false
      this.lastSchemaHash = this.computeSchemaHash()
      void this.handleSchemaChange()
    }
  }

  private async handleSchemaChange(): Promise<void> {
    const cwd = this.bundlerCwd
    const schemaPath = join(cwd, 'prisma', 'schema.prisma')
    if (!existsSync(schemaPath)) return

    const content = readFileSync(schemaPath, 'utf-8')
    if (!/^model\s+\w+/m.test(content)) {
      console.log(`[${LOG_PREFIX}] schema.prisma changed but has no models yet, skipping...`)
      return
    }

    // Pin the baseline to the bytes we're about to act on. Any further
    // events that report the same content (Prisma subprocess re-opens,
    // gateway prompt-context reads) will be filtered by the watcher's
    // hash compare instead of re-arming the regen loop.
    this.lastSchemaHash = createHash('sha1').update(content, 'utf-8').digest('hex')

    console.log(`[${LOG_PREFIX}] schema.prisma changed, regenerating...`)
    this.regenerating = true
    this.pendingSchemaChange = false
    const wasStarted = this.started
    try {
      await this.killApiServer()

      const ok = await this.runShogoGenerate()
      if (ok) {
        const timings: Record<string, number> = {}
        await this.runPrismaIfNeeded(timings)
        await this.startApiServer()
      }
    } finally {
      // An in-place regen only bounces the API sidecar + re-pushes the DB; the
      // bundler/static server stayed up. `runPrismaIfNeeded` clobbered `_phase`
      // to 'generating-prisma'/'pushing-db', so restore 'ready' here — otherwise
      // the preview readiness gate (running === _phase==='ready') wedges the
      // preview on "loading" forever after an agent schema edit. Restore even on
      // a generate failure: the last-good dist keeps serving (API errors surface
      // via apiServerPhase/errors) rather than an infinite loading spinner.
      if (wasStarted) this._phase = 'ready'
      this.regenerating = false
    }

    if (this.pendingSchemaChange) {
      console.log(`[${LOG_PREFIX}] Schema changed during regeneration, re-running...`)
      await this.handleSchemaChange()
    }
  }

  private async killApiServer(): Promise<void> {
    // Mark every shutdown initiated through this method as intentional
    // so the exit handler doesn't trigger crash recovery. Callers that
    // want to relax that (none currently) can flip the flag back after.
    this.intentionalStop = true
    // Stop publishing a listening port immediately — `restartApiServerOnly()`
    // and `sync()` await us before respawning, and we don't want any
    // /api/* request that lands in that gap to be told "still healthy
    // on port X" when X is about to be torn down.
    this.apiListening = false
    if (this.crashRestartTimer) {
      clearTimeout(this.crashRestartTimer)
      this.crashRestartTimer = null
    }
    const proc = this.apiServerProcess
    if (!proc || proc.killed) {
      this.apiServerProcess = null
      return
    }

    return new Promise<void>((resolve) => {
      const force = setTimeout(() => {
        this.killApiServerProcessGroup(proc, 'SIGKILL')
        resolve()
      }, 5000)

      proc.once('exit', () => {
        clearTimeout(force)
        resolve()
      })

      this.killApiServerProcessGroup(proc, 'SIGTERM')
      this.apiServerProcess = null
    })
  }

  /**
   * Signal the API sidecar and (on POSIX) every process in its group. The
   * group is established at spawn via `detached: true` in `startApiServer()`,
   * so a single `process.kill(-pid, …)` reaches any children `server.tsx`
   * spawned — preventing them from stranding as orphans that squat the API
   * port. Mirrors {@link killBuildWatchProcessGroup}. Falls back to signalling
   * the leader directly on Windows, when the OS already reaped it (`!proc.pid`),
   * or when the group signal raises (typically ESRCH — group already empty).
   */
  private killApiServerProcessGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
    // Containment knows where the whole tree is: the process group on POSIX,
    // the job object on Windows. The direct signal stays as the fast path for
    // the leader (and for a `proc` with no pid, which the lifecycle unit test
    // wires), but the tree kill is what reaches the grandchildren.
    const containment = this.apiContainment
    if (process.platform !== 'win32' && proc.pid) {
      try {
        process.kill(-proc.pid, signal)
      } catch {
        try { proc.kill(signal) } catch { /* already gone */ }
      }
    } else {
      try { proc.kill(signal) } catch { /* already gone */ }
    }
    if (signal === 'SIGKILL') void containment?.killTree({ graceMs: 0 })
  }

  /**
   * Start the preview server. Thin wrapper around {@link runLifecycle} —
   * see that method and {@link lifecycleInFlight} for the single-flight
   * coalescing guarantee. See {@link _runLifecycleOnce} for the actual
   * start/restart body and its "always returns immediately" contract.
   */
  async start(): Promise<PreviewStartResult> {
    return this.runLifecycle('start')
  }

  /**
   * Restart: stop, reinstall, rebuild. Thin wrapper around
   * {@link runLifecycle} — see that method and {@link lifecycleInFlight}
   * for the single-flight coalescing guarantee.
   */
  async restart(): Promise<PreviewStartResult> {
    return this.runLifecycle('restart')
  }

  /**
   * Build a publishable artifact without changing the live canvas preview.
   *
   * Workspace previews intentionally compile with `/p/<projectId>/` so their
   * assets resolve through the multiplexed runtime. Published apps are
   * uploaded to the root of their own hostname, so reusing that preview build
   * produces a bundle whose script/style/API URLs can never resolve there.
   * Keep the two build products separate: the canvas stays path-prefixed while
   * the publisher receives a root-based artifact from `dist.publish.staging`.
   */
  async buildForPublish(): Promise<PublishBuildResult> {
    if (this.publishBuildInFlight) {
      console.log(`[${LOG_PREFIX}] publish build already running — awaiting in-flight build`)
      return this.publishBuildInFlight
    }
    this.publishBuildInFlight = this._buildForPublish().finally(() => {
      this.publishBuildInFlight = null
    })
    return this.publishBuildInFlight
  }

  private async _buildForPublish(): Promise<PublishBuildResult> {
    if (this.resolveDevServer() === 'static-build') {
      const cwd = this.staticBuildCwd()
      if (existsSync(join(cwd, 'package.json'))) await this.installDepsIfNeeded({}, cwd)
      const plan = resolveStaticBuildPlan(cwd, { stagingDir: PUBLISH_STAGING_DIR, basePath: '/' })
      if ('error' in plan) return { ok: false, code: 'build_failed', error: plan.error }
      cleanupStagingOutput(cwd, PUBLISH_STAGING_DIR)
      const result = await runStaticBuild(cwd, plan, {
        stagingDir: PUBLISH_STAGING_DIR,
        basePath: '/',
        env: await this.projectProcessEnv({ NODE_ENV: 'production' }),
      })
      return result.ok ? { ok: true } : { ok: false, code: 'build_failed', error: result.error }
    }
    const cwd = this.bundlerCwd
    if (!existsSync(join(cwd, 'package.json'))) {
      return { ok: false, code: 'build_failed', error: `No package.json found in ${cwd}` }
    }

    const timings: Record<string, number> = {}
    try {
      await this.installDepsIfNeeded(timings, cwd)
      await this.runPrismaIfNeeded(timings)

      const devServer = this.resolveDevServer()
      if (devServer === 'vite') {
        const viteBin = this.resolveViteBin(cwd)
        if (!viteBin) return { ok: false, code: 'build_failed', error: 'Vite is not installed in the project' }
        const buildLogPath = previewBuildLogPath(this.workspaceDir)
        const isWindows = process.platform === 'win32'
        const ok = await this.runViteOneShotBuild(viteBin, cwd, buildLogPath, isWindows, {
          basePath: '/',
          stagingDir: PUBLISH_STAGING_DIR,
          promote: false,
        })
        return ok
          ? { ok: true }
          : { ok: false, code: 'build_failed', error: 'Vite publish build failed; inspect the runtime build log' }
      }

      if (devServer === 'metro') {
        const exportResult = await this.runExpoExportWeb(timings, cwd, {
          basePath: '/',
          stagingDir: PUBLISH_STAGING_DIR,
          promote: false,
        })
        if (exportResult.ok) return { ok: true }
        return {
          ok: false,
          code: exportResult.oom ? 'build_oom' : 'build_failed',
          error: describeExpoExportFailure(exportResult),
        }
      }

      return {
        ok: false,
        code: 'build_failed',
        error: `Cannot create a publish artifact for devServer=${devServer}`,
      }
    } catch (err: any) {
      return { ok: false, code: 'build_failed', error: err?.message ?? String(err) }
    }
  }

  /**
   * Single-flight gate for {@link start} / {@link restart}. At most one
   * `_runLifecycleOnce()` body runs at a time; a caller that arrives while
   * one is already in flight joins that same promise instead of triggering
   * its own `backgroundSetup()`/`startApiServer()` call (the concurrency
   * bug — see {@link lifecycleInFlight} doc). If any joiner's call was a
   * `restart()` (i.e. it specifically needed a fresh rebuild, not just to
   * observe the in-flight one), `lifecyclePending` records that and exactly
   * one trailing-edge `restart()` runs immediately after the in-flight one
   * settles.
   */
  private async runLifecycle(kind: 'start' | 'restart'): Promise<PreviewStartResult> {
    if (this.lifecycleInFlight) {
      if (kind === 'restart') this.lifecyclePending = true
      return this.lifecycleInFlight
    }
    // `_runLifecycleOnce` returns as soon as background setup is kicked off,
    // so the in-flight gate above only covers that first instant. Clients
    // poll `/preview/start` until `running`; without this a later start
    // would run a duplicate install/prisma/build/API pipeline alongside the
    // first one.
    if (kind === 'start' && this.started && this._phase !== 'failed') {
      return { mode: 'already-started', port: this.runtimePort, timings: {} }
    }
    this.lifecycleInFlight = this._runLifecycleOnce(kind).finally(() => {
      const pending = this.lifecyclePending
      this.lifecyclePending = false
      this.lifecycleInFlight = null
      if (pending) void this.runLifecycle('restart')
    })
    return this.lifecycleInFlight
  }

  /**
   * Start (or restart) the preview server. ALWAYS returns immediately and
   * runs the expensive work (install deps, prisma generate, vite build
   * watch, api server) in `backgroundSetup`.
   *
   * Why always background? The previous behavior was:
   *   - prebuilt-dist branch: backgroundSetup (fast)
   *   - cold path: awaited `runSetupTasks` (~3-5s)
   *   - Metro path: awaited `runSetupTasksMetro` (slower still)
   *
   * pm.start() is invoked from inside `initializeEssentials` (server.ts)
   * which is in turn awaited by /pool/assign. The "cold path" branch
   * blocked /pool/assign for the entire setup window — measured 4.7s in
   * staging on 2026-05-11, dominated by execSync'd prisma generate/db
   * push. Returning fast and reporting progress via _phase keeps the
   * warm-pool assignment path tight regardless of whether the workspace
   * shipped a prebuilt dist/.
   *
   * Callers that need to wait for readiness should poll `getStatus()`
   * for `_phase === 'ready'`.
   *
   * Optimizations preserved from the old fast path:
   * - Skips `bun install` when node_modules/ already exists.
   * - Skips `prisma generate` when the generated client already exists.
   * - Marks _phase = 'ready' immediately when dist/ is prebuilt so the
   *   preview iframe can render while background work continues.
   *
   * Only ever invoked through {@link runLifecycle} — never call directly,
   * or the single-flight guarantee above is bypassed.
   */
  private async _runLifecycleOnce(kind: 'start' | 'restart'): Promise<PreviewStartResult> {
    // Any explicit start (including a restart) clears a deliberate stop, so a
    // later quiesce/stop cycle starts from a clean slate.
    this.stoppedByUser = false
    if (kind === 'restart') {
      this.stop()
    }

    // One-shot migration: delete the legacy `<workspace>/.build.log` and
    // `.console.log` (and their per-bundler-cwd siblings) if they're
    // hanging around from a pre-2026-05 runtime. The new canonical
    // location is `<workspace>/.shogo/logs/{build,console}.log`. Leaving
    // the old files in place is actively harmful on Windows: they sit
    // next to `index.html` and `vite.config.ts`, so every leftover write
    // (if anything else still appends) would re-arm the chokidar
    // rebuild-loop the move was meant to defeat. Cheap, idempotent, no
    // log noise on the happy path.
    this.cleanupLegacyRuntimeLogs()

    // Fresh preview session — align console buffer with an empty on-disk log (matches build refresh UX).
    this.clearRuntimeConsoleLog()

    // A fresh start clears any prior terminal-failure marker so a re-run isn't
    // wedged in 'failed' from a previous attempt.
    this.lastSetupError = null

    const timings: Record<string, number> = {}
    const bundlerCwd = this.resolveBundlerCwd()
    const devServer = this.resolveDevServer()

    // `compose` stacks (docker-compose.yml driven, e.g. a Python/Postgres
    // backend) have no `package.json` / node_modules pipeline at all — the
    // agent brings the stack up itself via `docker compose up` (permitted by
    // the docker-class permission-engine allowlist), not PreviewManager. We
    // deliberately do NOT lifecycle-manage the compose stack here (no
    // readiness polling against `docker compose ps`, no log streaming, no
    // quiesce/resume hooks) — that requires validation against a real
    // dockerd-capable guest this repo's tests cannot exercise. Marking
    // `ready` immediately just stops this kind from silently falling through
    // to the `vite` default below (the pre-existing bug for unknown
    // `runtime.devServer` values).
    if (devServer === 'compose') {
      console.log(`[${LOG_PREFIX}] Stack declares devServer=compose — PreviewManager does not manage it; the agent runs \`docker compose\` directly`)
      this._phase = 'ready'
      this.started = true
      // No `server.tsx` sidecar is ever spawned on this path — tell clients
      // there's nothing to wait on (`getStatus().apiReady`), otherwise the
      // canvas gate sits on "Starting API server..." until its fallback timer.
      this.hasApiServer = false
      return { mode: 'compose-unmanaged', port: this.runtimePort, timings }
    }

    if (devServer === 'static-build') {
      const staticCwd = this.staticBuildCwd()
      this._phase = existsSync(join(staticCwd, 'dist', 'index.html')) ? 'ready' : 'building'
      this.started = true
      // A `server` block means the project runs its own HTTP server beside the
      // build, for the routes it declares — so this project DOES have a sidecar.
      // The sidecar starts once the first build has produced `dist/` (the learn
      // server serves `dist/` itself), see `backgroundSetupStaticBuild`.
      const customServer = this.refreshStaticServerConfig()
      this.hasApiServer = customServer !== null
      if (customServer) {
        console.log(
          `[${LOG_PREFIX}] Static build with its own server: \`${customServer.command}\` for ${customServer.routes.join(', ')}`,
        )
      }
      this.backgroundSetupStaticBuild(timings, staticCwd).catch((err: any) => {
        console.error(`[${LOG_PREFIX}] Background static build setup failed:`, err?.message ?? err)
        this.markSetupFailed(err, { force: true })
      })
      return { mode: customServer ? 'static-build+server (background)' : 'static-build (background)', port: this.runtimePort, timings }
    }

    if (!existsSync(join(bundlerCwd, 'package.json'))) {
      console.log(`[${LOG_PREFIX}] No package.json in ${bundlerCwd} — skipping preview start`)
      return { mode: 'no-project', port: null, timings }
    }

    if (devServer === 'none') {
      console.log(`[${LOG_PREFIX}] Stack declares devServer=none — skipping bundler`)
      this._phase = 'ready'
      this.started = true
      // No sidecar on this path either (see compose note above).
      this.hasApiServer = false
      return { mode: 'no-bundler', port: this.runtimePort, timings }
    }

    if (devServer === 'metro') {
      // Web preview always builds; the device-preview Metro tunnel only
      // runs in local mode. Cloud pods skip the tunnel and surface a
      // "device preview not yet available in cloud" indicator via
      // /preview/metro. Setup runs in background — see start() docstring.
      this._phase = 'building'
      this.started = true
      this.backgroundSetupMetro(timings, bundlerCwd).catch((err: any) => {
        console.error(`[${LOG_PREFIX}] Background Metro setup failed:`, err.message)
        this.markSetupFailed(err)
      })
      // Mode label here is "in-progress" — final label (with tunnel
      // status etc.) is logged when backgroundSetupMetro finishes.
      return { mode: 'metro-web (background)', port: this.runtimePort, timings }
    }

    const hasPrebuiltDist = existsSync(join(bundlerCwd, 'dist', 'index.html'))

    if (hasPrebuiltDist) {
      console.log(`[${LOG_PREFIX}] Pre-built dist/ found — serving immediately, setup continues in background`)
      this._phase = 'ready'
    } else {
      this._phase = 'building'
    }
    this.started = true

    this.backgroundSetup(timings).catch((err) => {
      console.error(`[${LOG_PREFIX}] Background setup failed:`, err.message)
      this.markSetupFailed(err)
    })

    return {
      mode: hasPrebuiltDist ? 'prebuilt-dist' : 'background-build',
      port: this.runtimePort,
      timings,
    }
  }

  /**
   * Pool pre-warm: run the project-INDEPENDENT heavy setup (deps install,
   * `prisma generate` + `db push`, and code generation) against the seeded
   * runtime template while the pod is still unassigned, so the post-assign
   * `start()` finds those artifacts already on disk and skips straight to
   * spawning the API sidecar (~5s) instead of paying the full ~20-30s
   * pipeline. This is what lets a warm pod surface "Project Ready" within a
   * few seconds instead of sitting on "Starting API server…".
   *
   * Deliberately does NOT spawn the persistent API server or flip `started`:
   *  - `start()` (run from `initializeEssentials` on `/pool/assign`) keeps
   *    ownership of the actual serving lifecycle, so its "if needed" guards
   *    still correctly re-run install/prisma/build for an EXISTING project
   *    whose S3-restored workspace differs from the template. A pre-spawned
   *    sidecar would otherwise serve stale template content / a stale-env DB.
   *  - the sidecar is spawned post-assign so it inherits the project's env
   *    (PROJECT_ID, tokens, SHOGO_API_URL) instead of the pool placeholder.
   *
   * Memoized + best-effort + idempotent: any failure just means the assign
   * path pays the normal cost, and a no-op once the preview has started.
   */
  prewarm(): Promise<void> {
    if (this.prewarmPromise) return this.prewarmPromise
    this.prewarmPromise = this._doPrewarm()
    return this.prewarmPromise
  }

  private async _doPrewarm(): Promise<void> {
    if (this.started) return
    const bundlerCwd = this.resolveBundlerCwd()
    if (!existsSync(join(bundlerCwd, 'package.json'))) {
      console.log(`[${LOG_PREFIX}] Pool pre-warm: no package.json in ${bundlerCwd} — skipping`)
      return
    }
    const devServer = this.resolveDevServer()
    if (devServer === 'none' || devServer === 'compose') {
      console.log(`[${LOG_PREFIX}] Pool pre-warm: devServer=${devServer} — skipping`)
      return
    }

    const timings: Record<string, number> = {}
    try {
      console.log(`[${LOG_PREFIX}] Pool pre-warm: install + prisma + codegen (unassigned pod)`)
      await this.installDepsIfNeeded(timings)
      await this.runPrismaIfNeeded(timings)
      // Pre-generate `server.tsx` + `src/generated/` too, so the post-assign
      // `startApiServer()` skips its on-first-boot codegen and just spawns.
      if (existsSync(join(bundlerCwd, 'prisma', 'schema.prisma')) && this.isShogoAppProject()) {
        await this.runShogoGenerate()
      }
      console.log(`[${LOG_PREFIX}] Pool pre-warm complete:`, JSON.stringify(timings))
    } catch (err: any) {
      console.error(
        `[${LOG_PREFIX}] Pool pre-warm failed (assign will pay full cost):`,
        err?.message ?? err,
      )
    } finally {
      // Pre-warm only seeds on-disk artifacts; it must not leave the manager
      // looking like it's mid-build. `start()` owns the real phase machine.
      // A warm VM can later become a workspace runtime that never starts this
      // manager, and a leftover `generating` reads as a wedged sidecar.
      if (!this.started) {
        this._phase = 'idle'
        this.apiPhase = 'idle'
      }
    }
  }

  /**
   * Pool pre-warm: build the seeded template into `outDir` with the given
   * `--base`, without touching `dist/` or any serving state. A workspace
   * runtime adopts this as its anchor's `dist/` so a new project's preview is
   * serveable the moment it is assigned. Resolves false on any failure.
   */
  async buildPoolDist(outDir: string, base: string): Promise<boolean> {
    if (this.started) return false
    const cwd = this.resolveBundlerCwd()
    const binDir = join(cwd, 'node_modules', '.bin')
    const isWindows = process.platform === 'win32'
    const viteBin = (isWindows ? [join(binDir, 'vite.CMD'), join(binDir, 'vite.cmd')] : [join(binDir, 'vite')]).find(
      (p) => existsSync(p),
    )
    if (!viteBin || this.resolveDevServer() !== 'vite') return false
    const invocation = resolveBinInvocation(cwd, 'vite') ?? { cmd: viteBin, argsPrefix: [] }
    const env = await this.projectProcessEnv({
      NODE_ENV: 'development',
      VITE_RUNTIME_PORT: String(this.runtimePort),
      CI: '1',
    })
    const exitCode = await new Promise<number | null>((resolveBuild) => {
      try {
        const proc = spawn(
          isWindows ? `"${invocation.cmd}"` : invocation.cmd,
          [...invocation.argsPrefix, 'build', '--outDir', outDir, '--emptyOutDir', '--base', base],
          {
            cwd,
            stdio: 'ignore',
            shell: isWindows,
            env,
          },
        )
        proc.on('error', () => resolveBuild(null))
        proc.on('exit', (code) => resolveBuild(code))
      } catch {
        resolveBuild(null)
      }
    })
    return exitCode === 0 && existsSync(join(outDir, 'index.html'))
  }

  private async backgroundSetup(timings: Record<string, number>): Promise<void> {
    // Captured before awaiting any in-flight pre-warm below: `start()` set
    // `_phase = 'ready'` synchronously for a prebuilt dist, and we don't want
    // a concurrent pre-warm's transient prisma/build phase mutations to flip
    // this decision.
    const startedWithPrebuiltDist = this._phase === 'ready'

    // `start()` returns before this finishes, so a restart can land mid-way
    // and run its own setup. `stop()` bumps the generation; past that point
    // this run must not start anything, or it races the restart's API server.
    const generation = this.apiServerGeneration
    const superseded = () => {
      if (generation === this.apiServerGeneration) return false
      console.log(`[${LOG_PREFIX}] Abandoning background setup superseded by a stop()/restart()`)
      return true
    }

    // If a pool pre-warm is still in flight (an assign that landed before the
    // unassigned pod finished pre-warming), let it settle first so we reuse
    // its prisma client / dev.db / generated server.tsx instead of racing a
    // second generate against it.
    if (this.prewarmPromise) {
      try {
        await this.prewarmPromise
      } catch {
        /* best-effort: prewarm logs its own failure */
      }
    }

    if (superseded()) return
    // A published image bakes dependencies, the generated Prisma client and the
    // root-based `dist/` in at build time (SHO-308 §2), so boot is a process
    // start: no install, no prisma, and no file watcher — a published
    // revision's source is immutable, and rebuilding it here would replace the
    // baked root-based bundle with a canvas-prefixed one.
    const bootPlan = publishedBootPlan()
    if (bootPlan.installDeps) {
      await this.installDepsIfNeeded(timings)
      if (superseded()) return
      await this.runPrismaIfNeeded(timings)
      if (superseded()) return
    }

    if (!startedWithPrebuiltDist) {
      this._phase = 'building'
    }
    if (bootPlan.watchFiles) {
      await this.startBuildWatch()
    }
    timings.buildWatch = 0
    if (superseded()) return

    if (!startedWithPrebuiltDist) {
      this._phase = 'starting-api'
    }
    await this.startApiServer()
    timings.apiServer = 0

    this._phase = 'ready'

    console.log(`[${LOG_PREFIX}] Background setup complete:`, JSON.stringify(timings))
  }

  private async backgroundSetupStaticBuild(timings: Record<string, number>, cwd: string): Promise<void> {
    // A published image bakes `node_modules` and the built `dist/` in at build
    // time (SHO-308 §2, {@link publishedBootPlan}), so boot there is a process
    // start: no install, no rebuild, no watcher. Rebuilding would also replace
    // the artifact the publish uploaded and served from the CDN. A pod whose
    // image carries no `dist/` (an image older than the build it is meant to
    // serve) still builds, exactly like a preview.
    const serveBakedArtifact =
      publishedBootPlan().fromImage && existsSync(join(cwd, 'dist', 'index.html'))
    const built = serveBakedArtifact ? true : await this.runStaticBuildCycle(timings)
    if (serveBakedArtifact) {
      console.log(`[${LOG_PREFIX}] Published image carries dist/ — starting the project server without rebuilding`)
      this._phase = 'ready'
      this.refreshStaticServerConfig()
    } else {
      this.staticWatchStop?.()
      this.staticWatchStop = watchStaticSources(cwd, { ignore: [DEFAULT_STAGING_DIR] }, (filename) => {
        if (this.watchersPaused || !this.started) return
        // The project's own server reads `dist/` and its own source: a change
        // under `server/` or to the config that declares it makes the running
        // process stale, while an ordinary source edit only needs the rebuild.
        if (filename && touchesStaticServerSource(filename)) this.staticServerStale = true
        void this.runStaticBuildCycle().then(() => this.syncStaticServerAfterChange())
      })
    }
    if (built) {
      // The learn server serves `dist/` itself, so it starts after the artifact
      // it is meant to serve exists.
      await this.startApiServer().catch((err: any) => {
        console.error(`[${LOG_PREFIX}] Project server start failed:`, err?.message ?? err)
      })
    }
    console.log(`[${LOG_PREFIX}] Static build setup complete:`, JSON.stringify(timings))
  }

  /**
   * After a watched change: restart the project's own server when the change
   * touched it or the config that declares it, or retire it when the `server`
   * block was removed. A plain rebuild leaves it running.
   */
  private async syncStaticServerAfterChange(): Promise<void> {
    if (!this.staticServerStale || !this.started) return
    this.staticServerStale = false
    const wasRunning = this.apiServerProcess !== null || this.staticServer !== null
    const server = this.refreshStaticServerConfig()
    this.hasApiServer = server !== null
    if (!server && !wasRunning) return
    console.log(
      server
        ? `[${LOG_PREFIX}] Project server source changed — restarting \`${server.command}\``
        : `[${LOG_PREFIX}] shogo.preview.json no longer declares a server — stopping it`,
    )
    await this.restartApiServerOnly().catch((err: any) => {
      console.error(`[${LOG_PREFIX}] Project server restart failed:`, err?.message ?? err)
    })
  }

  /** Build now; a trigger during a build joins it and runs one more pass. */
  private runStaticBuildCycle(timings: Record<string, number> = {}): Promise<boolean> {
    if (this.staticBuildInFlight) {
      this.staticBuildDirty = true
      return this.staticBuildInFlight
    }
    this.staticBuildInFlight = (async () => {
      let ok = false
      do {
        this.staticBuildDirty = false
        ok = await this.staticBuildOnce(timings)
      } while (this.staticBuildDirty && this.started)
      return ok
    })().finally(() => {
      this.staticBuildInFlight = null
    })
    return this.staticBuildInFlight
  }

  private async staticBuildOnce(timings: Record<string, number>): Promise<boolean> {
    const cwd = this.staticBuildCwd()
    ensureRuntimeLogDir(this.workspaceDir)
    const buildLogPath = previewBuildLogPath(this.workspaceDir)
    // Sources can arrive after start (a GitHub import into an empty project),
    // so dependencies are reconciled per build; the install marker makes this
    // a no-op when package.json is unchanged. Install comes before planning:
    // the plan prefers framework CLIs found in node_modules.
    const serving = this._phase === 'ready'
    if (existsSync(join(cwd, 'package.json'))) {
      try {
        if (!serving) this._phase = 'installing'
        await this.installDepsIfNeeded(timings, cwd)
      } catch (err: any) {
        this.markSetupFailed(err, { force: true })
        return false
      }
    }
    const plan = resolveStaticBuildPlan(cwd, { stagingDir: DEFAULT_STAGING_DIR, basePath: this.basePath })
    if ('error' in plan) {
      this.markSetupFailed(new Error(plan.error), { force: true })
      return false
    }
    if (!serving) this._phase = 'building'
    console.log(`[${LOG_PREFIX}] Static build: ${plan.label}`)
    cleanupStagingOutput(cwd, DEFAULT_STAGING_DIR)
    const result = await runStaticBuild(cwd, plan, {
      stagingDir: DEFAULT_STAGING_DIR,
      basePath: this.basePath,
      env: await this.projectProcessEnv({ NODE_ENV: 'production' }),
      onLine: (stream, line) => emitBuildLine(buildLogPath, `[${stream}]`, line, stream),
    })
    if (!result.ok) {
      cleanupStagingOutput(cwd, DEFAULT_STAGING_DIR)
      this.markSetupFailed(new Error(result.error), { force: true })
      return false
    }
    if (!(await commitBuildOutputAsync(cwd, DEFAULT_STAGING_DIR))) {
      this.markSetupFailed(new Error('Build succeeded but its output could not be moved into dist/'), { force: true })
      return false
    }
    this.lastSetupError = null
    this._phase = 'ready'
    // The build may have added or dropped `404.html`; the static serve reads the
    // cached name.
    if (this.staticServerLoaded) this.refreshStaticServerConfig()
    try {
      // A static build re-runs on any watched change, and Remotion/custom
      // output embeds render-time data, so ask the inputs instead of
      // assuming a rebuild means a new site. The plan decides where this
      // build writes (`outDir` from shogo.preview.json, default `dist`), and
      // the staging copy is ours too — both are output, not input.
      const outDirs = [DEFAULT_STAGING_DIR, plan.kind === 'command' ? plan.outDir : null].filter(
        (dir): dir is string => !!dir,
      )
      this.onBuildComplete?.({ outputChanged: consumeBuildInputChange(cwd, { ignore: outDirs }) })
    } catch (err: any) {
      console.warn(`[${LOG_PREFIX}] onBuildComplete subscriber threw: ${err?.message ?? err}`)
    }
    return true
  }

  private async backgroundSetupMetro(
    timings: Record<string, number>,
    bundlerCwd: string,
  ): Promise<void> {
    await this.runSetupTasksMetro(timings, bundlerCwd)
    // `runSetupTasksMetro` is responsible for flipping _phase / started
    // and logging the final mode label (web preview, tunnel status, etc.)
    // — keep this wrapper minimal so we don't double-emit phase changes.
    const apiSuffix = this.apiServerProcess ? '+api' : ''
    const bootPlan = publishedMetroBootPlan()
    let mode: string
    if (bootPlan.published) {
      mode = `${bootPlan.exportWeb ? 'published-web (boot export)' : 'published-web (artifact)'}${apiSuffix}`
    } else if (this.metroProcess) {
      mode = `metro-web${apiSuffix}+tunnel`
    } else if (this.localMode) {
      mode = `metro-web${apiSuffix} (tunnel-failed)`
    } else {
      mode = `metro-web${apiSuffix} (cloud-todo)`
    }
    console.log(`[${LOG_PREFIX}] Background Metro setup complete: ${mode}`)
  }

  /**
   * Metro/Expo setup path:
   *   1. install deps
   *   2. produce a static `dist/` via `expo export --platform web` so the
   *      runtime can serve a working iframe preview using react-native-web
   *   3. (LOCAL ONLY) start `expo start --tunnel`; capture the `exp://`
   *      URL Expo's tunnel server prints. Cloud mode skips this — see
   *      DEVICE_PREVIEW_CLOUD_TODO below.
   *
   * DEVICE_PREVIEW_CLOUD_TODO:
   *   Real-device preview from a cloud pod requires either:
   *     (a) WebSocket-aware proxy of Metro through the preview subdomain,
   *     (b) `eas update` per change against an OTA channel, or
   *     (c) per-pod `@expo/ngrok` tunnel.
   *   Until one is picked we ship web preview only in cloud and direct
   *   users to a local Shogo install for device preview.
   */
  private async runSetupTasksMetro(timings: Record<string, number>, bundlerCwd: string): Promise<void> {
    const bootPlan = publishedMetroBootPlan()

    if (bootPlan.installDeps) {
      await this.installDepsIfNeeded(timings, bundlerCwd)
      // Mobile (Metro/Expo) workspaces ship the same Hono + Prisma backend
      // at their root as Vite stacks. Generate the Prisma client up-front
      // so `startApiServer()` can spawn `server.tsx` cleanly below; this
      // is a no-op when there's no `prisma/schema.prisma` on disk.
      await this.runPrismaIfNeeded(timings)
    }

    if (bootPlan.published) {
      // A published pod serves `/api/*` only: its pages were exported on the
      // editing runtime at publish and are served from the bucket by the
      // `*.shogo.one` Worker. Re-exporting here needs ~2 GB, and an OOM kill
      // landed before `server.tsx` ever started (SHO-587). No tunnel and no
      // watcher either — published source is immutable.
      if (bootPlan.exportWeb) {
        console.log(`[${LOG_PREFIX}] published pod has no web artifact — exporting at boot (legacy)`)
      } else {
        console.log(
          `[${LOG_PREFIX}] published mode — web bundle served from the publish artifact, skipping expo export`,
        )
      }

      // `apiFirst`: the API is up before any export, so a failed or OOM-killed
      // export can no longer leave every `/api/*` at 404 behind a 503.
      this._phase = 'starting-api'
      await this.startApiServer()

      if (bootPlan.exportWeb) {
        this._phase = 'building'
        await this.runExpoExportWeb(timings, bundlerCwd)
      }

      this._phase = 'ready'
      this.started = true
      return
    }

    this._phase = 'building'
    await this.runExpoExportWeb(timings, bundlerCwd)

    if (this.localMode) {
      await this.startMetroTunnel(bundlerCwd)
      timings.metro = 0
    } else {
      console.log(`[${LOG_PREFIX}] Cloud mode — skipping Metro tunnel (DEVICE_PREVIEW_CLOUD_TODO)`)
    }

    // Bring up the colocated Hono API server. `startApiServer()`
    // self-heals: when `prisma/schema.prisma` and `package.json` are
    // both present it generates `server.tsx` (if missing) and spawns
    // `bun run server.tsx`; otherwise it stays in `idle` and the
    // mobile client just runs without a backend, like before.
    this._phase = 'starting-api'
    await this.startApiServer()

    this._phase = 'ready'
    this.started = true
  }

  /**
   * Publish the in-flight install as {@link depsGate} for its whole body — not
   * just the `runWorkspaceInstall` window — so codegen triggered before the
   * install starts waits instead of racing it. Cleared on settle; a throwing
   * install still clears it (the failure is captured in `lastInstallError`).
   */
  private installDepsIfNeeded(timings: Record<string, number>, cwd?: string): Promise<void> {
    const run = this._installDepsIfNeeded(timings, cwd)
    const gate = run.finally(() => {
      if (this.depsGate === gate) this.depsGate = null
    })
    this.depsGate = gate
    return gate
  }

  private async _installDepsIfNeeded(timings: Record<string, number>, cwd?: string): Promise<void> {
    const installCwd = cwd ?? this.bundlerCwd

    // Run the legacy-SDK migration before any hash/install gating. Two
    // reasons this must live here in addition to `ensureWorkspaceDeps`:
    //   1. Not every project boot goes through `ensureWorkspaceDeps` —
    //      restored workspaces, pre-seeded templates, and certain
    //      RuntimeManager paths land in PreviewManager directly, and
    //      we observed (main.log, project 1a010000) the migration
    //      never firing for those.
    //   2. The migration's `clearInstallMarker` + stale-SDK wipe must
    //      run BEFORE we sample the install marker, otherwise we'd
    //      stamp a hash on a tree we just declared stale.
    try { migrateLegacyShogoSdkPin(installCwd) } catch (err: any) {
      console.warn(`[${LOG_PREFIX}] migrateLegacyShogoSdkPin threw: ${err?.message ?? err}`)
    }

    // A running install leaves node_modules half-written, and the project
    // source restored over it mid-install carries the dev workspace's install
    // marker, so the marker and top-level probe below would both pass. Let the
    // install finish first (it repeats until package.json stops changing).
    const inFlight = inFlightWorkspaceInstall(installCwd)
    if (inFlight) {
      console.log(`[${LOG_PREFIX}] install in flight for ${installCwd} — waiting before checking the install marker`)
      await inFlight.catch(() => {})
    }

    const hasNodeModules = existsSync(join(installCwd, 'node_modules'))

    // Cross-platform install-reuse guard.
    //
    // The host (`apps/api/.../ensureWorkspaceDeps`) populates the
    // workspace `node_modules` on macOS/Windows BEFORE the linux
    // guest VM 9p-mounts it. Rollup/esbuild/lightningcss/swc all
    // ship native bindings as `optionalDependencies` filtered by
    // `os`/`cpu`, so a Darwin-arm64 host install leaves
    // `@rollup/rollup-linux-arm64-gnu` (and friends) absent.
    //
    // Once the guest mounts the workspace, the install-marker hash
    // still matches (package.json didn't change) — without this
    // platform gate, `installDepsIfNeeded` would short-circuit and
    // the next `vite build` would die with
    //   Cannot find module @rollup/rollup-linux-arm64-gnu
    //   at requireWithFriendlyError (.../node_modules/rollup/dist/native.js)
    // exactly the regression visible across every macOS+VM session
    // in `~/Library/Logs/Shogo/main.log`.
    //
    // The host writes `node_modules/.shogo-platform` after every
    // install (via workspace-defaults.writePlatformMarker). When the
    // tag on disk doesn't match the running platform's tag, we
    // force a full install — bun on the running platform will pull
    // the matching natives (bun honors `os`/`cpu` relative to the
    // running platform, not the lockfile platform).
    //
    // Three states the guard handles:
    //   - tag matches    → fast paths run normally
    //   - tag mismatches → force install (BOTH fast paths skipped)
    //   - no tag on disk → legacy / first-run; treat as compatible
    //     (the host install will write a tag on its way out, so the
    //     next guest-side check is conclusive). Avoids paying a
    //     redundant install on every legacy workspace that didn't
    //     pre-date this marker.
    const platformOnDisk = hasNodeModules ? readInstallPlatformMarker(installCwd) : null
    const platformMismatched = !!(platformOnDisk && platformOnDisk !== INSTALL_PLATFORM_TAG)
    if (platformMismatched) {
      console.log(
        `[${LOG_PREFIX}] node_modules was installed for ${platformOnDisk} but we're running on ${INSTALL_PLATFORM_TAG} — forcing reinstall (cross-platform native bindings would be absent)`,
      )
      // Drop both markers so neither fast-path can short-circuit.
      // We intentionally don't delete `node_modules` itself — bun
      // overwrites stale package dirs during install, and a partial
      // rewrite is recoverable on the next start.
      try {
        const markerPath = join(installCwd, '.shogo', 'install-marker')
        if (existsSync(markerPath)) {
          const { unlinkSync } = require('fs')
          unlinkSync(markerPath)
        }
      } catch {
        // Best-effort: a leftover marker only causes one wasted
        // install on the next start.
      }
    }

    // Hash-based install gate: write `.shogo/install-marker` containing
    // sha256(package.json) after each successful install; on next start,
    // compare. Same hash → skip install. Replaces the older anchor-deps
    // heuristic, which had two failure modes:
    //   1. False positive — anchors present but other deps were stale,
    //      e.g. a project that pinned react@18 then bumped to 19.
    //   2. False negative — every install ran the anchor check from disk,
    //      which is technically O(deps) stat calls vs. one stat + read.
    //
    // The marker logic lives in workspace-defaults so `ensureWorkspaceDeps`
    // (host-side, host-spawned RuntimeManager) can write the same marker
    // after its install. Without that shared helper, a stack switch
    // (Vite → Expo) would always trip the "hash changed" path here even
    // though ensureWorkspaceDeps had just installed the right deps —
    // and on Windows boxes without Node.js the resulting reinstall blew
    // up with NodeMissingError.
    //
    // The marker is best-effort: any read/parse failure falls through to a
    // full install, so a corrupted marker can never cause a stale-deps
    // crash — only at most one redundant install.
    const expectedHash = computePackageJsonHash(installCwd)
    const recordedHash = readInstallMarker(installCwd)

    if (
      hasNodeModules &&
      expectedHash != null &&
      recordedHash != null &&
      expectedHash === recordedHash
    ) {
      // Trust-but-verify: the marker says "I installed for this exact
      // package.json", but in cloud mode the marker survives in the
      // workspace-archive S3 sync while `node_modules/` does NOT (it's
      // excluded from the project tar and lives in a separate deps-cache
      // pointer that only populates after a full install). If a pod
      // installed deps, wrote the marker, crashed before uploading the
      // deps cache, then got recycled — the next pod inherits the
      // marker but starts with the warm-pool's Vite template
      // `node_modules`. Hash matches, deps don't. Without this probe
      // we'd silently skip install forever and ship a workspace where
      // `expo`, `@react-three/fiber`, etc. are missing — exactly the
      // failure mode seen on 9e7ecdc7-... in staging on 2026-05-13.
      const missing = findMissingTopLevelDeps(installCwd)
      if (missing.length === 0) {
        console.log(`[${LOG_PREFIX}] install-marker matches package.json sha256 — skipping bun install`)
        timings.install = 0
        this._markDepsSettled()
        return
      }
      console.log(
        `[${LOG_PREFIX}] install-marker matches but ${missing.length} declared dep(s) missing from node_modules (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}) — marker is stale, running install`,
      )
      // fall through to install
    }

    // First-ever start with a pre-installed node_modules and no marker:
    // optimistically trust the install IF every top-level dependency
    // declared in package.json actually exists in node_modules/.
    //
    // Background: the original "just stamp the hash" heuristic was meant
    // to skip a redundant `bun install` for the runtime-template's
    // pre-warmed fast path. But it has a nasty failure mode for legacy
    // user workspaces: if a previous install crashed halfway, or the
    // workspace was migrated (e.g. by `migrateLegacyShogoSdkPin` rewriting
    // the SDK pin), node_modules can exist but be missing key deps —
    // vite, @shogo-ai/sdk, the prisma adapter — and we'd permanently
    // record the BROKEN state as "good", preventing every subsequent
    // start from ever installing them. Observed in main.log:
    //   "Vite build --watch exited (code=127, signal=null)"
    // on a workspace whose node_modules had no vite at all.
    //
    // The probe is cheap (one stat per top-level dep, capped at a few
    // dozen names) and catches both the partial-install and stale-tree
    // cases without bringing back the old anchor-deps false positives:
    // we check *every* declared dep, not a fixed list, so dep churn
    // can't desync the probe from the package.json the project is
    // actually pinning.
    if (hasNodeModules && expectedHash != null && recordedHash == null && !platformMismatched) {
      const missing = findMissingTopLevelDeps(installCwd)
      if (missing.length === 0) {
        console.log(
          `[${LOG_PREFIX}] node_modules/ present with all declared deps — recording hash without reinstall`,
        )
        writeInstallMarker(installCwd, expectedHash)
        timings.install = 0
        this._markDepsSettled()
        return
      }
      console.log(
        `[${LOG_PREFIX}] node_modules/ present but ${missing.length} declared dep(s) missing (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''}) — running install`,
      )
      // fall through to install
    }

    if (hasNodeModules && expectedHash != null && recordedHash !== expectedHash) {
      console.log(
        `[${LOG_PREFIX}] package.json hash changed since last install (${recordedHash?.slice(0, 8)} → ${expectedHash.slice(0, 8)}) — reinstalling`,
      )
    }

    // Only surface 'installing' to observers when the preview isn't already
    // serving. The publish path (`buildForPublish`) re-runs installDepsIfNeeded
    // after the project is live; changing the phase there permanently strands
    // the canvas on "Installing dependencies…" because the publish path never
    // resets it back to 'ready'. Projects that add a package then trigger a
    // publish were reliably hit by this — the guard on line 2573 uses the same
    // pattern for the restart path.
    if (!this.started) this._phase = 'installing'
    this.lastInstallError = null
    const t0 = Date.now()
    try {
      console.log(`[${LOG_PREFIX}] Installing dependencies in ${installCwd}...`)
      // `runWorkspaceInstall` (vs. raw `pkg.installAsync`) is the per-cwd
      // mutex that prevents this call from racing `ensureWorkspaceDeps` —
      // both ran concurrently on staging 2026-05-13 and bun crashed with
      // "FileNotFound: copying file dist/WasmPanicRegistry.js" because the
      // two installs stomped on each other's hardlink temp files. See
      // workspace-defaults.ts mutex doc for the full failure trace.
      //
      // No `frozen: true` here: we may be recovering from a stale
      // template node_modules with no user-owned lockfile. If a frozen
      // install is in flight from `ensureWorkspaceDeps` we'll just join
      // its promise — the resulting `node_modules/` is identical because
      // both callers see the same `package.json`.
      await runWorkspaceInstall(installCwd, { frozen: false })
      timings.install = Date.now() - t0
      console.log(`[${LOG_PREFIX}] Dependencies installed (${timings.install}ms)`)

      // Best-effort marker write — a failure here just means we'll run
      // install one more time on the next start, never anything worse.
      writeInstallMarker(installCwd, expectedHash ?? undefined)
      // Tag the install with the platform we ran on. Subsequent
      // boots on a DIFFERENT platform (host install → guest run,
      // or vice versa) will see the mismatch and re-install above.
      writeInstallPlatformMarker(installCwd)
    } catch (err: any) {
      timings.install = Date.now() - t0
      // Capture for getStatus() so observers can tell that install actually
      // failed even though `_phase` is about to march forward into the next
      // stage. Truncated like lastGenerateError to keep wire payload bounded.
      this.lastInstallError = (err?.message || String(err)).slice(0, 500)
      console.error(`[${LOG_PREFIX}] Dependency install failed:`, err.message)
    } finally {
      // Signal install-has-settled exactly once. Subsequent
      // installDepsIfNeeded calls (re-install on package.json change,
      // metro path follow-up at line ~1068) leave depsReady resolved.
      // Awaiters on a stack-switch reinstall can poll _phase instead;
      // we explicitly don't reset the gate or downstream canvas builds
      // would block on every package.json edit.
      this._markDepsSettled()
    }
  }

  /**
   * Resolve `depsReadyPromise` exactly once. Safe to call from multiple
   * exit paths (success / catch / early-skip in `installDepsIfNeeded`).
   */
  private _markDepsSettled(): void {
    if (this._depsSettled) return
    this._depsSettled = true
    this.depsReadyResolve?.()
    this.depsReadyResolve = null
  }

  /**
   * Candidate on-disk locations for the generated Prisma client, used to
   * decide whether `prisma generate` can be skipped on (re)start.
   *
   * Prisma 7's `prisma-client` provider (what the SDK templates pin) writes
   * the client to a project-relative `output` — the runtime template uses
   * `../src/generated/prisma` — NOT the legacy `node_modules/.prisma/client`
   * that `prisma-client-js` used. Checking only the legacy path meant the
   * client was "never found", so `prisma generate` re-ran on every restart
   * even with no schema changes (the user-visible "shogo generate runs before
   * the server starts" on a warm project). We parse the declared `output`
   * from `schema.prisma` and fall back to the SDK default + the legacy path
   * so both new and old projects skip correctly.
   */
  private prismaClientDirCandidates(cwd: string): string[] {
    const candidates: string[] = []
    const schemaDir = join(cwd, 'prisma')
    try {
      const schema = readFileSync(join(schemaDir, 'schema.prisma'), 'utf-8')
      // `output = "..."` inside the `generator <name> { ... }` block.
      const generatorBlock = schema.match(/generator\s+\w+\s*\{[\s\S]*?\}/)?.[0]
      const output = generatorBlock?.match(/\boutput\s*=\s*["']([^"']+)["']/)?.[1]
      if (output) {
        // `output` resolves relative to the schema file's directory.
        candidates.push(output.startsWith('/') ? output : join(schemaDir, output))
      }
    } catch {
      // Unreadable schema — fall through to the defaults below.
    }
    // SDK template default (Prisma 7) + legacy prisma-client-js location.
    candidates.push(join(cwd, 'src', 'generated', 'prisma'))
    candidates.push(join(cwd, 'node_modules', '.prisma', 'client'))
    return [...new Set(candidates)]
  }

  private async runPrismaIfNeeded(timings: Record<string, number>): Promise<void> {
    const cwd = this.bundlerCwd
    const prismaSchema = join(cwd, 'prisma', 'schema.prisma')
    if (!existsSync(prismaSchema)) return

    // Restore the protected header before any Prisma CLI reads the schema, so a
    // stray write_file that re-added a Prisma-6 datasource url can't break
    // `prisma generate` / `db push`. Same for prisma.config.ts (datasource.url).
    this.healSchemaHeader()
    this.healPrismaConfig()

    const prismaClientExists = this.prismaClientDirCandidates(cwd).some((p) => existsSync(p))
    if (prismaClientExists) {
      console.log(`[${LOG_PREFIX}] Prisma client exists — skipping generate`)
      timings.prisma = 0
    } else {
      this._phase = 'generating-prisma'
      const t1 = Date.now()
      try {
        // Async variant: prisma generate spawns a child Node process that
        // can take ~3s on a cold pod. The sync variant blocks the event
        // loop and was the root cause of the ~4.7s /pool/assign freeze
        // observed in staging on 2026-05-11. Always use *Async from here.
        await pkg.prismaGenerateAsync(cwd, { env: await this.projectProcessEnv() })
        timings.prisma = Date.now() - t1
      } catch (err: any) {
        timings.prisma = Date.now() - t1
        console.error(`[${LOG_PREFIX}] Prisma generate failed:`, err.message)
      }
    }

    const devDb = join(cwd, 'prisma', 'dev.db')

    // A published Postgres pod runs a `provider = "postgresql"` schema, and the
    // API pushes that schema into the environment's database itself
    // (`pushPublishedSchema`). Pushing `file:…/dev.db` here would exit P1013
    // ("the URL must start with the protocol postgresql://") — and since SHO-551
    // made a failed push fatal, that turned into a revision that never became
    // ready (QA round 1, reproduced). So the pod skips its own push entirely.
    if (databaseUrlGuard(process.env.DATABASE_URL).isPostgres) {
      console.log(`[${LOG_PREFIX}] DATABASE_URL is Postgres — the API owns this schema, skipping db push`)
      timings.dbPush = 0
      return
    }
    if (this.hostDatabaseUrl()) {
      console.log(`[${LOG_PREFIX}] A host-supplied app database is set — the host owns this schema, skipping db push`)
      timings.dbPush = 0
      return
    }

    // SHO-551 D: in a published pod, always run an additive db push even when
    // dev.db already exists — a republish may add new nullable columns that the
    // server's client expects. In the editor, keep today's behaviour (skip).
    const isPublishedMode =
      process.env.SHOGO_PUBLISHED_MODE === 'true' ||
      process.env.SHOGO_PREBUILT_IMAGE === 'true'

    if (existsSync(devDb) && !isPublishedMode) {
      console.log(`[${LOG_PREFIX}] SQLite db exists — skipping db push (editor mode)`)
      timings.dbPush = 0
      return
    }

    this._phase = 'pushing-db'
    const t2 = Date.now()
    try {
      await pkg.prismaDbPushAsync(cwd, {
        env: await this.projectProcessEnv({ DATABASE_URL: `file:${devDb}` }),
      })
      timings.dbPush = Date.now() - t2
      const mode = existsSync(devDb) && isPublishedMode ? 'Additive' : 'Fresh'
      console.log(`[${LOG_PREFIX}] ${mode} db push succeeded (${timings.dbPush}ms)`)
    } catch (err: any) {
      timings.dbPush = Date.now() - t2
      const msg = err.message?.slice(0, 400) ?? String(err)
      console.error(`[${LOG_PREFIX}] Prisma db push failed:`, msg)
      if (isPublishedMode) {
        // Boot fails → revision marked failed rather than starting against a schema mismatch.
        throw new Error(`Prisma db push failed (additive schema sync): ${msg}`)
      }
    }
  }
  /**
   * Stop the preview server and kill the bundler process.
   */
  stop(): void {
    this.intentionalStop = true
    this.stopSchemaWatcher()
    this.stopCustomRoutesWatcher()
    this.staticWatchStop?.()
    this.staticWatchStop = null
    if (this.schemaTimer) {
      clearTimeout(this.schemaTimer)
      this.schemaTimer = null
    }
    if (this.crashRestartTimer) {
      clearTimeout(this.crashRestartTimer)
      this.crashRestartTimer = null
    }
    if (this.webRebuildTimer) {
      clearTimeout(this.webRebuildTimer)
      this.webRebuildTimer = null
    }
    if (this.apiServerProcess) {
      console.log(`[${LOG_PREFIX}] Stopping API server...`)
      const proc = this.apiServerProcess
      this.apiServerProcess = null
      this.killApiServerProcessGroup(proc, 'SIGTERM')
      // Graceful in intent, verified in fact: whatever `server.tsx` started is
      // a grandchild the leader's pid never reaches (SHO-144).
      void this.apiContainment?.killTree()
    }
    this.apiListening = false
    // Invalidate any in-flight _startApiServerImpl() attempt. It's still
    // running (JS can't cancel a suspended await), but bumping the
    // generation lets it detect it's stale and bail before spawning, and
    // clearing apiServerStartInFlight lets the *next* startApiServer()
    // call (from the restart that's about to run) start a fresh attempt
    // immediately instead of joining this doomed one. See
    // {@link apiServerGeneration}.
    this.apiServerGeneration++
    this.apiServerStartInFlight = null
    if (this.buildWatchProcess) {
      console.log(`[${LOG_PREFIX}] Stopping Vite build watch...`)
      this.killBuildWatchProcessGroup(this.buildWatchProcess)
      this.buildWatchProcess = null
    }
    if (this.metroProcess) {
      console.log(`[${LOG_PREFIX}] Stopping Metro bundler...`)
      this.metroProcess.kill('SIGTERM')
      this.metroProcess = null
      this.metroUrl = null
    }
    this.started = false
    this._phase = 'idle'
    this.apiPhase = 'stopped'
  }

  /**
   * Send SIGTERM to vite-watch and (on POSIX) every process in its
   * group. The group is established at spawn via `detached: true` in
   * `startBuildWatch()`; a single signal here covers rollup native-
   * binding workers and any other grandchildren so they don't strand
   * as launchd-orphans.
   *
   * Falls back to a plain `proc.kill('SIGTERM')` when:
   *   - on Windows (no PGID concept),
   *   - the OS already reaped the leader (`proc.pid` is null), or
   *   - `process.kill(-pid, …)` raises (typically ESRCH because the
   *     group is already empty — still attempt the leader in case
   *     the kernel hasn't fully torn it down yet).
   *
   * The fall-back path is also what the lifecycle unit test exercises:
   * it wires a `{ kill, killed: false }` fake with no `pid`, so the
   * `!proc.pid` branch is what records the `'build:SIGTERM'` assertion.
   */
  private killBuildWatchProcessGroup(proc: ChildProcess): void {
    const pid = proc.pid
    const containment = this.buildWatchContainment
    if (process.platform !== 'win32' && pid) {
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        try { proc.kill('SIGTERM') } catch { /* already gone */ }
      }
    } else {
      try { proc.kill('SIGTERM') } catch { /* already gone */ }
    }
    if (pid) removeViteWatchPidfile(this.workspaceDir, pid)
    // Verified teardown: vite's rollup workers and native-binding loaders are
    // grandchildren, and on Windows the tree cannot be reached by parent pid at
    // all. Nothing waits on it — the exit handler resolves the lifecycle.
    void containment?.killTree({ graceMs: 0 })
  }

  get phase(): PreviewPhase {
    return this._phase
  }

  /**
   * Record a terminal cold-boot setup failure. Called from the background-setup
   * catch handlers so a genuine install/generate/build/API-spawn error surfaces
   * as `phase='failed'` (with a reason) instead of leaving `_phase` wedged at an
   * intermediate step and `running=false` forever — the "loading preview"
   * spinner that never resolves.
   *
   * A preview that already reached `ready` (e.g. a prebuilt dist serving while a
   * later background step blows up) is left untouched by default — the static
   * preview still works, so we must not flip it to failed.
   *
   * `force: true` overrides that guard. Used by the one-shot vite build failure
   * path: a prebuilt template `dist/` marks `_phase = 'ready'` before the FIRST
   * real build ever runs, so without `force` a genuine build failure (e.g.
   * ENOSPC) would be silently swallowed forever — the preview keeps serving the
   * stale template while reporting itself healthy. Once a build has actually
   * failed, staying "ready" is a lie, so this is not the same case the
   * ready-guard exists to protect.
   */
  private markSetupFailed(err: unknown, opts: { force?: boolean } = {}): void {
    if (this._phase === 'ready' && !opts.force) return
    const msg = err instanceof Error ? err.message : String(err)
    this.lastSetupError = msg || 'setup failed'
    this._phase = 'failed'
  }

  /**
   * Get the current preview status.
   * `running` is true when the preview is serveable — either because a pre-built
   * dist/ exists (started=true immediately) or because vite build --watch is live.
   *
   * `url` is the canonical URL to give to humans / browsers (external if set,
   * else localhost). `internalUrl` and `publicUrl` are always populated so
   * callers can pick the right one for their context (e.g. an in-pod agent
   * should use `internalUrl`, a QA subagent driving a real browser should use
   * `publicUrl`/`url`).
   *
   * `port` is kept for backwards compatibility with the `/preview/status`
   * endpoint and equals `runtimePort` (the port the runtime is actually
   * bound on, which is where dist/ is served from).
   */
  getStatus(): {
    running: boolean
    port: number | null
    url: string | null
    internalUrl: string | null
    publicUrl: string | null
    workspaceDir: string
    bundlerCwd: string
    phase: PreviewPhase
    devServer: DevServerKind
    metroUrl: string | null
    // Phase of the project's API sidecar (root `server.tsx`). Surfaced so
    // clients can render an accurate "Starting API server…" label.
    apiServerPhase: ApiServerPhase
    // Single gate for "is it safe to load the app UI?". True when the
    // project has no sidecar (nothing to wait for) or the sidecar passed
    // its `/health` check. Distinct from `running`: a prebuilt `dist/`
    // makes `running` true immediately, well before the sidecar binds its
    // port, so the client must gate on this instead to avoid rendering the
    // SPA while its `/api/*` calls still 503.
    apiReady: boolean
    // Per-stage errors. `null` means that stage either has not run or
    // completed successfully. PreviewManager catches and logs install /
    // prisma failures rather than crashing — without surfacing them here,
    // `phase === 'ready'` looks identical regardless of whether the
    // project actually built. The import bootstrap bridge keys off these
    // to emit `failed` for the right step instead of a misleading `ok`.
    errors: {
      install: string | null
      generate: string | null
      // Non-null when cold-boot setup terminally failed (phase === 'failed').
      setup: string | null
    }
  } {
    if (this.started && this._phase === 'ready') this.everReady = true
    // A schema-triggered regen (the agent edits prisma/schema.prisma) bounces
    // the API sidecar and re-pushes the DB, transiently moving `_phase` off
    // 'ready' — but the bundler/static server stays up the whole time. An
    // already-serving project must keep reporting `running`, otherwise the
    // preview-router Worker drops the iframe to "loading preview" mid-session
    // (and, before the phase-restore fix in handleSchemaChange/sync, forever).
    const running = this.started && (this._phase === 'ready' || (this.regenerating && this.everReady))
    return {
      running,
      port: running ? this.runtimePort : null,
      // Never hand out a cloud pod's localhost as the user-facing URL — see
      // `externalUrlOrNull`. In local dev this still returns the localhost URL.
      url: running ? this.externalUrlOrNull : null,
      internalUrl: running ? this.internalUrl : null,
      publicUrl: running && this.publicUrl ? this.publicUrl : null,
      workspaceDir: this.workspaceDir,
      bundlerCwd: this.bundlerCwd,
      phase: this._phase,
      devServer: this.resolveDevServer(),
      metroUrl: running ? this.metroUrl : null,
      apiServerPhase: this.apiPhase,
      // A project that runs its own server still has static pages: the build is
      // the app, the declared routes are extras, so the canvas must not wait on
      // the sidecar (and must not stay blank if it crashes).
      apiReady: this.hasApiServer === false || this.apiPhase === 'healthy' || this.hasCustomServer,
      errors: {
        install: this.lastInstallError,
        generate: this.lastGenerateError,
        setup: this.lastSetupError,
      },
    }
  }

  /**
   * Best-effort deletion of legacy `.build.log` / `.console.log` left at
   * the workspace root or bundler cwd by pre-2026-05 runtimes. Called
   * once per `start()`. Errors are swallowed — the new canonical
   * location (`<workspace>/.shogo/logs/`) doesn't depend on the old
   * files being gone, this is purely defensive against the chokidar
   * rebuild-loop trigger they used to provide.
   */
  private cleanupLegacyRuntimeLogs(): void {
    const candidates = new Set<string>([
      join(this.workspaceDir, '.build.log'),
      join(this.workspaceDir, '.console.log'),
      // Vite stacks historically wrote both files into
      // `<workspace>/project/`; cover both layouts so the cleanup is
      // single-pass regardless of which path resolveBundlerCwd picks.
      join(this.bundlerCwd, '.build.log'),
      join(this.bundlerCwd, '.console.log'),
    ])
    for (const path of candidates) {
      if (!existsSync(path)) continue
      try {
        unlinkSync(path)
      } catch {
        // File handle still held by a leaked watcher / antivirus scan /
        // permission glitch — not worth surfacing. The new logs go to
        // `.shogo/logs/` regardless.
      }
    }
  }

  /** Truncate runtime `console.log` and clear the server's in-memory buffer (if wired). */
  private clearRuntimeConsoleLog(): void {
    ensureRuntimeLogDir(this.workspaceDir)
    const consolePath = previewConsoleLogPath(this.workspaceDir)
    try {
      writeFileSync(consolePath, '', 'utf-8')
    } catch (err: any) {
      console.warn(`[${LOG_PREFIX}] Could not truncate ${consolePath}:`, err.message)
    }
    this.onConsoleLogReset?.()
  }

  /**
   * One-shot `vite build --outDir dist.staging` used to seed `dist/`
   * before the long-running watcher takes over. Atomically swaps the
   * staging output into place on success and cleans it up on failure.
   * Best-effort: the watcher still spawns even if this fails — the
   * watcher's own first build will eventually populate `dist/` (just
   * with the historical 404 window we're trying to avoid).
   */
  /**
   * Extra `vite build` args that pin the public base path. Empty for
   * single-project runtimes (vite default base `/`); `['--base', '/p/<id>/']`
   * for a workspace project served under its path prefix so the emitted
   * `<script src>` / `<link href>` are prefixed too.
   */
  private viteBaseArgs(basePath = this.basePath): string[] {
    return basePath ? ['--base', basePath] : []
  }

  /**
   * Write a thin Vite config wrapper inside `.shogo/` that imports the
   * workspace's `vite.config.ts` and excludes `.shogo/**` from watching.
   * This prevents rebuild loops: every build writes runtime state into
   * `.shogo/` (build log, output manifest, prune history, fingerprint),
   * and if any of those files is watched the write triggers another
   * build, ad infinitum.
   *
   * `vite build --watch` only honours `build.watch` (Rollup's watcher);
   * `server.watch` applies to the dev server alone. Tailwind v4 registers
   * every non-gitignored project file as a CSS dependency, so without
   * `build.watch.exclude` the `.shogo/` state files are watched.
   *
   * The wrapper is written on every `startBuildWatch` call — cheap
   * (single writeFileSync) and idempotent. Existing workspaces whose
   * own `vite.config.ts` already includes the ignore are unaffected
   * (the extra entry is harmless).
   */
  private ensureViteWatchConfig(cwd: string): string {
    const shogoDir = join(cwd, '.shogo')
    try { mkdirSync(shogoDir, { recursive: true }) } catch { /* exists */ }
    const configPath = join(shogoDir, 'vite.watch.config.ts')
    const wrapper = [
      '// Auto-generated by agent-runtime — do not edit.',
      '// Adds .shogo/ to Vite\'s watch ignore to prevent build-log infinite loops,',
      '// and records each build\'s emitted files so stale chunks can be pruned.',
      "import { writeFileSync } from 'fs'",
      "import { createHash } from 'crypto'",
      "import { defineConfig, mergeConfig } from 'vite'",
      "import userConfig from '../vite.config'",
      '',
      'export default mergeConfig(userConfig, defineConfig({',
      '  server: {',
      '    watch: {',
      "      ignored: ['**/.shogo/**'],",
      '    },',
      '  },',
      '  build: {',
      '    watch: {',
      "      exclude: ['**/.shogo/**'],",
      '    },',
      '  },',
      `  plugins: [${buildOutputManifestPluginSource(join(shogoDir, BUILD_OUTPUT_MANIFEST))}],`,
      '}))',
      '',
    ].join('\n')
    writeFileSync(configPath, wrapper, 'utf-8')
    return configPath
  }

  private async runViteOneShotBuild(
    viteBin: string,
    cwd: string,
    buildLogPath: string,
    isWindows: boolean,
    options: OneShotBuildOptions = {},
  ): Promise<boolean> {
    const stagingDir = options.stagingDir ?? DEFAULT_STAGING_DIR
    const promote = options.promote ?? true
    const basePath = options.basePath === undefined ? this.basePath : options.basePath
    cleanupStagingOutput(cwd, stagingDir)
    console.log(`[${LOG_PREFIX}] Seeding dist/ via one-shot vite build (staging)...`)
    // Route through bundled `bun` when system node is missing — otherwise
    // the shim's `#!/usr/bin/env node` shebang fails with code 127. See
    // resolveBinInvocation() doc-block for the full story.
    const invocation = resolveBinInvocation(cwd, 'vite') ?? { cmd: viteBin, argsPrefix: [] }
    // Tail of stderr (bounded so a runaway build can't grow this
    // unbounded) — used to classify the failure (ENOSPC vs. a normal
    // build error) and to surface a useful excerpt in `errors.setup`.
    let stderrTail = ''
    const env = await this.projectProcessEnv({
      NODE_ENV: 'development',
      VITE_RUNTIME_PORT: String(this.runtimePort),
      CI: '1',
    })
    const exitCode = await new Promise<number | null>((resolveBuild) => {
      let proc: ChildProcess
      try {
        proc = spawn(
          isWindows ? `"${invocation.cmd}"` : invocation.cmd,
          [...invocation.argsPrefix, 'build', '--outDir', stagingDir, '--emptyOutDir', ...this.viteBaseArgs(basePath ?? undefined)],
          {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: isWindows,
            env,
          },
        )
      } catch (err: any) {
        console.error(`[${LOG_PREFIX}] Failed to spawn one-shot vite build: ${err?.message ?? err}`)
        resolveBuild(null)
        return
      }
      proc.on('error', (err: Error) => {
        console.error(`[${LOG_PREFIX}] One-shot vite build error: ${err.message}`)
        resolveBuild(null)
      })
      proc.stdout?.on('data', (data: Buffer) => {
        const line = data.toString().trim()
        emitBuildLine(buildLogPath, '[stdout]', line, 'stdout')
      })
      proc.stderr?.on('data', (data: Buffer) => {
        const line = data.toString().trim()
        emitBuildLine(buildLogPath, '[stderr]', line, 'stderr')
        stderrTail = (stderrTail + '\n' + line).slice(-4000)
      })
      proc.on('exit', (code) => resolveBuild(code))
    })

    if (exitCode === 0) {
      if (promote) {
        const committed = await commitBuildOutputAsync(cwd, stagingDir)
        if (!committed) {
          console.warn(
            `[${LOG_PREFIX}] One-shot vite build succeeded but commit into dist/ failed`,
          )
          return false
        }
      }
      return true
    } else {
      console.warn(`[${LOG_PREFIX}] One-shot vite build failed (code=${exitCode})`)
      cleanupStagingOutput(cwd, stagingDir)

      let message = `Build failed (vite exited with code ${exitCode}).${stderrTail ? ` ${stderrTail.trim().slice(-500)}` : ''}`
      if (ENOSPC_PATTERN.test(stderrTail)) {
        const reclaimed = bestEffortReclaimDiskSpace(cwd)
        // Auto-grow first (SHO-697): a full disk that grows itself is the fix
        // that needs nobody to click anything.
        const grown = await tryAutoGrowOnEnospc()
        if (grown?.grew) {
          message = `Workspace disk was full (build failed with ENOSPC) and grew from ${grown.fromGiB} to ${grown.toGiB} GiB. Rebuild the preview.`
        } else {
          message = reclaimed.length
            ? `Workspace disk is full (build failed with ENOSPC). Freed cache space at: ${reclaimed.join(', ')}. Run \`du -sh\` to find large files, delete what you don't need, then rebuild.`
            : `Workspace disk is full (build failed with ENOSPC). Could not free any cache automatically. Run \`du -sh\` to find large files, delete what you don't need, then rebuild.`
        }
      }
      // A prebuilt dist/ (template seed) already marked `_phase = 'ready'`
      // before this — the first REAL — build ran (see start()'s fast-path
      // doc-block). Without `force`, markSetupFailed would no-op here and
      // the preview would keep silently serving the stale prebuilt dist
      // forever while reporting itself healthy. Force the transition so
      // `errors.setup` (and the "failed" phase/overlay) become visible.
      if (promote) this.markSetupFailed(new Error(message), { force: true })
      return false
    }
  }

  private async startBuildWatch(): Promise<void> {
    const cwd = this.bundlerCwd
    ensureRuntimeLogDir(this.workspaceDir)
    const buildLogPath = previewBuildLogPath(this.workspaceDir)

    // On Windows the bun/npm-installed shim at `.bin/vite` is a POSIX shell
    // script that `child_process.spawn` cannot execute directly — it has to
    // be `.bin/vite.CMD`. Pick the right shim per-platform and bail out
    // cleanly if neither exists (e.g. dependency install failed earlier).
    const binDir = join(cwd, 'node_modules', '.bin')
    const isWindows = process.platform === 'win32'
    const viteCandidates = isWindows
      ? [join(binDir, 'vite.CMD'), join(binDir, 'vite.cmd'), join(binDir, 'vite.exe')]
      : [join(binDir, 'vite')]
    const viteBin = viteCandidates.find((p) => existsSync(p))
    if (!viteBin) {
      console.log(`[${LOG_PREFIX}] Vite not found in node_modules — skipping watch`)
      return
    }

    // Vite's default `--watch` mode empties `dist/` on its initial pass,
    // which would briefly 404 every refresh during that window and leave
    // the live preview broken if the very first build failed. Do a
    // one-shot `vite build --outDir dist.staging` instead and atomically
    // promote the result; the subsequent watch then runs with
    // `--emptyOutDir false` so it only ever rewrites files in place.
    if (!existsSync(join(cwd, 'dist', 'index.html'))) {
      await this.runViteOneShotBuild(viteBin, cwd, buildLogPath, isWindows)
    }
    const watchEnv = await this.projectProcessEnv({
      NODE_ENV: 'development',
      VITE_RUNTIME_PORT: String(this.runtimePort),
    })

    console.log(`[${LOG_PREFIX}] Starting vite build --watch (no empty)...`)

    // Reap any orphan vite-watch processes from prior agent-runtime
    // incarnations targeting this same workspace BEFORE we spawn a
    // fresh one. This is the canonical leak path: the vite child is
    // spawned `detached: true` (see comment block below) so it lives
    // in its own PGID — outside the agent-runtime's group — and
    // survives a SIGKILL of the parent (macOS jetsam OOM, hot
    // reload, WorkerRuntimeManager's 5s `waitForExit` timeout firing
    // before agent-runtime's 30s graceful drain completes). Without
    // this reap, every agent-runtime restart inside a Shogo session
    // adds one stranded watcher at ~1-2GB RSS; a single session has
    // been observed accumulating 15+ orphans totalling 27GB before
    // anyone noticed. See {@link reapStaleViteWatchers} for the full
    // detection and kill logic.
    // The pidfile is the precise cleanup path for the immediately previous
    // incarnation. The process-table reaper remains as a fallback for older
    // runtimes that predate pidfiles and for multiple accumulated orphans.
    killViteWatchFromPidfile(this.workspaceDir)
    reapStaleViteWatchers(cwd)

    // Same node-missing fallback as runViteOneShotBuild — see
    // resolveBinInvocation() for rationale.
    const invocation = resolveBinInvocation(cwd, 'vite') ?? { cmd: viteBin, argsPrefix: [] }

    // Generate a wrapper config that adds .shogo/ to Vite's watch
    // ignore list — prevents the build-log infinite loop where
    // emitBuildLine → scheduleLogWrite → appendFile triggers
    // chokidar → rebuild → more stdout → more writes.
    const watchConfigPath = this.ensureViteWatchConfig(cwd)

    // POSIX: spawn vite as its own process-group leader so `stop()` can
    // tear down the entire subtree below it — rollup workers, native-
    // binding loaders, any future grandchildren — with a single
    // `process.kill(-pid, SIGTERM)`. Without this, a direct
    // `proc.kill('SIGTERM')` only reaches vite itself and any
    // grandchildren survive as launchd-orphans, which compounded into
    // the 20-watcher accumulation in workspace 291eda2a-… (see
    // AgentGateway.stop()'s previewManager-stop comment for the full
    // chain). Windows has no PGID concept and Node's docs warn that
    // `detached: true` there spawns a separate console window instead
    // of a process group, so we keep the attached default on win32.
    // Mirrors `packages/shogo-worker/src/lib/runtime-manager.ts`'s
    // detach for the outer agent-runtime spawn.
    const useProcessGroup = !isWindows
    let viteProcess: ChildProcess
    try {
      viteProcess = spawn(
        isWindows ? `"${invocation.cmd}"` : invocation.cmd,
        [...invocation.argsPrefix, 'build', '--watch', '--emptyOutDir', 'false', '--config', watchConfigPath, ...this.viteBaseArgs()],
        {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          // `.CMD` shims must go through cmd.exe on Windows.
          shell: isWindows,
          detached: useProcessGroup,
          env: watchEnv,
        },
      )
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] Failed to spawn vite build --watch: ${err?.message ?? err}`)
      return
    }

    this.buildWatchProcess = viteProcess
    // Containment before anything else: the ledger entry and (on Windows) the
    // job have to exist while the parent chain is still intact.
    this.buildWatchContainment?.dispose()
    this.buildWatchContainment = containChild(viteProcess, {
      label: 'vite-watch',
      workspaceDir: this.workspaceDir,
    })
    if (viteProcess.pid) {
      try {
        writeViteWatchPidfile(this.workspaceDir, {
          pid: viteProcess.pid,
          pgid: useProcessGroup ? viteProcess.pid : viteProcess.pid,
          startedAt: Date.now(),
          bundlerCwd: cwd,
        })
      } catch (err: any) {
        console.warn(`[${LOG_PREFIX}] Could not write Vite watch pidfile: ${err?.message ?? err}`)
      }
    }

    // Drop the internal handle from the agent-runtime's event-loop
    // ref-count. The HTTP server keeps the loop alive in steady state
    // anyway, so this is purely defensive: if the runtime ever tries
    // to exit cleanly without going through `stop()`, the detached
    // group shouldn't pin the parent alive. Stdio pipes stay ref'd so
    // the build-log writer keeps draining vite's stdout/stderr.
    // Matches the worker-manager precedent at runtime-manager.ts:969.
    if (useProcessGroup) {
      try { viteProcess.unref() } catch { /* unref is best-effort */ }
    }

    // Async spawn errors (e.g. ENOENT surfaced after the call returns) must
    // not bubble up — without this listener Node treats them as uncaught and
    // tears down the entire agent runtime process.
    viteProcess.on('error', (err: Error) => {
      console.error(`[${LOG_PREFIX}] Vite build --watch error: ${err.message}`)
      if (this.buildWatchProcess === viteProcess) {
        this.buildWatchProcess = null
        this.buildWatchContainment?.dispose()
        this.buildWatchContainment = null
      }
      if (viteProcess.pid) removeViteWatchPidfile(this.workspaceDir, viteProcess.pid)
    })

    viteProcess.stdout?.on('data', (data: Buffer) => {
      const line = data.toString().trim()
      emitBuildLine(buildLogPath, '[stdout]', line, 'stdout')
      // Vite's `--watch` mode emits a `built in 1234ms.` line as the
      // last entry of every successful rebuild — after `dist/` has
      // been rewritten in place. Fire the reload signal here instead
      // of from CanvasBuildManager (which used to race vite-watch on
      // dist/ and is now disabled for vite stacks). Cheap regex on
      // every line, but only the rebuild summary line trips it.
      // Multi-chunk emissions can pack several log lines into one
      // 'data' event, so we scan the whole buffer rather than relying
      // on each chunk being a single line.
      if (BUILT_IN_MS_PATTERN.test(line)) {
        try {
          const { removed } = pruneStaleBuildOutput(join(cwd, '.shogo'))
          if (removed.length > 0) {
            console.log(`[${LOG_PREFIX}] Pruned ${removed.length} stale build file(s) from previous rebuilds`)
          }
        } catch (err: any) {
          console.warn(`[${LOG_PREFIX}] Build output prune failed: ${err?.message ?? err}`)
        }
      }
      if (this.onBuildComplete && BUILT_IN_MS_PATTERN.test(line)) {
        try {
          const outputChanged = consumeBuildOutputChange(join(cwd, '.shogo'))
          this.onBuildComplete({ outputChanged })
        } catch (err: any) {
          // Swallow callback errors — a broken subscriber must not
          // tear down vite-watch, which is the workspace's only
          // remaining build pipeline.
          console.warn(`[${LOG_PREFIX}] onBuildComplete subscriber threw: ${err?.message ?? err}`)
        }
      }
    })

    viteProcess.stderr?.on('data', (data: Buffer) => {
      const line = data.toString().trim()
      emitBuildLine(buildLogPath, '[stderr]', line, 'stderr')
    })

    viteProcess.on('exit', (code, signal) => {
      console.log(`[${LOG_PREFIX}] Vite build --watch exited (code=${code}, signal=${signal})`)
      if (this.buildWatchProcess === viteProcess) {
        this.buildWatchProcess = null
        this.buildWatchContainment?.dispose()
        this.buildWatchContainment = null
      }
      if (viteProcess.pid) removeViteWatchPidfile(this.workspaceDir, viteProcess.pid)
    })

    await new Promise((resolve) => setTimeout(resolve, 3000))
  }

  /**
   * Reap an orphaned API sidecar from a prior agent-runtime incarnation that
   * is still holding this project's API port.
   *
   * The sidecar is spawned detached (its own process group) so killApiServer
   * can group-kill it cleanly — but that also means a SIGKILL of the
   * agent-runtime parent (macOS jetsam, or the WorkerRuntimeManager teardown
   * budget firing before the graceful drain) can strand it holding the port.
   * On the next start that stranded process would EADDRINUSE our fresh spawn
   * and bounce us through the crash handler into a sustained /api/* 503.
   *
   * Scoped strictly to whoever currently holds `this.apiPort` (forceKillPort
   * resolves the owner via lsof/fuser or, on the slim prod image, /proc), so
   * it can never touch a sibling workspace's sidecar on a different port. This
   * is the API-sidecar analog of {@link reapStaleViteWatchers}.
   */
  private async reapStaleApiSidecars(): Promise<void> {
    if (await this.isPortFree()) return
    console.warn(
      `[${LOG_PREFIX}] API port ${this.apiPort} occupied at start — reaping stale sidecar from a prior incarnation`,
    )
    await this.forceKillPort()
    await this.waitForPortRelease()
  }

  /**
   * Spawn (or re-spawn) the API sidecar. Thin single-flight wrapper —
   * see {@link apiServerStartInFlight} — around {@link _startApiServerImpl},
   * which does the actual reap/generate/drift-check/spawn/health-check
   * work. Concurrent callers join the same in-flight promise rather than
   * each attempting their own spawn.
   */
  /** In a workspace runtime, this project's runtime token for the processes it runs. */
  private async fetchAppRuntimeToken(): Promise<string | null | undefined> {
    if (process.env.WORKSPACE_RUNTIME !== 'true' || !this.workspaceProjectId) return undefined
    return fetchAppRuntimeToken(this.workspaceProjectId)
  }

  /** The host-supplied app database; workspace projects use `WORKSPACE_DATABASE_URLS` instead. */
  private hostDatabaseUrl(): string | null {
    // `workspaceProjectId` is the precise single-project signal here: a
    // workspace runtime's PreviewManagers are always created with it set, so
    // this never adopts a host DB in workspace mode regardless of the ambient
    // WORKSPACE_RUNTIME flag.
    return this.workspaceProjectId ? null : hostedAppDatabaseUrl(process.env)
  }

  /**
   * True when a host supplies this runtime's App database, so the runtime never
   * pushes a schema to it. Read by the sync result, `server_sync` and the
   * project-server prompt section.
   */
  get hostOwnsSchema(): boolean {
    return this.hostDatabaseUrl() !== null
  }

  /**
   * The SQL that would bring the host-supplied app database in line with
   * `prisma/schema.prisma` (see app-schema-sql.ts), or null when the host
   * supplies no database.
   */
  async hostDatabaseSchemaSql(deps?: { runMigrateDiff?: RunMigrateDiff }): Promise<AppSchemaSqlResult | null> {
    const databaseUrl = this.hostDatabaseUrl()
    if (!databaseUrl) return null
    this.healSchemaHeader()
    this.healPrismaConfig()
    return appSchemaSql(this.bundlerCwd, databaseUrl, deps)
  }

  /** {@link resolveProjectProcessEnv} for this project, plus `extra`. */
  private async projectProcessEnv(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    return {
      ...resolveProjectProcessEnv({
        parentEnv: process.env,
        projectId: this.workspaceProjectId,
        appRuntimeToken: await this.fetchAppRuntimeToken(),
      }),
      ...extra,
    }
  }

  private async startApiServer(): Promise<void> {
    if (this.apiServerStartInFlight) {
      console.log(`[${LOG_PREFIX}] API server start already in flight — awaiting it instead of spawning a second one`)
      return this.apiServerStartInFlight
    }
    this.apiServerStartInFlight = this._startApiServerImpl().finally(() => {
      this.apiServerStartInFlight = null
    })
    return this.apiServerStartInFlight
  }

  private async _startApiServerImpl(): Promise<void> {
    // Snapshot the generation this attempt belongs to. `stop()` bumps
    // `apiServerGeneration` synchronously, so if this attempt is still
    // resuming from an `await` after a `stop()` fired (e.g. the
    // hydrate-triggered restart that follows nearly every cold boot), the
    // checks below let it bail rather than spawning a now-unwanted sidecar
    // or clobbering the state of whichever fresh attempt superseded it.
    const generation = this.apiServerGeneration
    const isStaleAttempt = () => generation !== this.apiServerGeneration
    // A static-build project that declares its own server (`shogo.preview.json`
    // `server`) runs that command instead of the generated `server.tsx`: no
    // codegen, no Prisma, no drift heal — just the project's process.
    const customServer = this.resolveDevServer() === 'static-build' ? this.customServer : null
    const cwd = customServer ? this.staticBuildCwd() : this.bundlerCwd

    // Not a Shogo app project (monorepo root, an agent checkout of it): codegen
    // here emits no `server.tsx`, so there is no sidecar to spawn and no reason
    // to generate. Gate first so every caller — first boot, drift heal, crash
    // recovery, `sync()`/`server_sync` — short-circuits here rather than leaving
    // `crashed` for `maybeRecoverApiServer()` to retry on every request.
    if (!customServer && !this.isShogoAppProject()) {
      this.skipApiSidecar()
      return
    }

    // Every path that wants a fresh server kills the current one first, so a
    // live healthy process here is ours to keep — the reap below would
    // otherwise SIGKILL it as a "stale sidecar" and trip crash recovery.
    const running = this.apiServerProcess
    if (running && !running.killed && running.exitCode === null && running.signalCode === null && this.apiPhase === 'healthy') {
      console.log(`[${LOG_PREFIX}] API server already healthy on port ${this.apiPort} — keeping it`)
      return
    }

    // Clear any orphaned sidecar squatting our port BEFORE the (slower)
    // generate/drift steps below, so the fresh spawn never races an
    // EADDRINUSE. The isPortFree/forceKill block just before spawn remains as
    // a second line of defense for a squatter that appears mid-startup.
    await this.reapStaleApiSidecars()
    if (isStaleAttempt()) {
      console.log(`[${LOG_PREFIX}] Abandoning stale API server start attempt (superseded by a stop()/restart())`)
      return
    }

    // A project that runs its own server skips the generated-`server.tsx`
    // pipeline entirely: no `shogo generate`, no drift heal, no Prisma.
    if (!customServer) {
      // The runtime template no longer ships a hand-written `server.tsx`
      // — it's generated by the SDK from `shogo.config.json` (see
      // `templates/runtime-template/shogo.config.json`). We treat both
      // `server.tsx` AND the per-model routes index as required artifacts:
      // missing either means we need to run code generation before
      // spawning. Generate-on-first-boot is cheap (~1s) and idempotent;
      // after that the schema watcher / `sync()` handle subsequent runs.
      const serverFile = join(cwd, 'server.tsx')
      const routesIndexTsx = join(cwd, 'src', 'generated', 'index.tsx')
      const routesIndexTs = join(cwd, 'src', 'generated', 'index.ts')
      const hasGeneratedIndex = existsSync(routesIndexTsx) || existsSync(routesIndexTs)
      const hasServerEntry = existsSync(serverFile)

      if (!hasServerEntry || !hasGeneratedIndex) {
        // Skip the call when there's nothing to generate from. A workspace
        // with neither `package.json` nor `prisma/schema.prisma` yet is
        // simply pre-bootstrap — leave apiPhase=idle so the gateway
        // surfaces the "available, edit prisma/schema.prisma to begin"
        // message rather than "crashed".
        const schemaPath = join(cwd, 'prisma', 'schema.prisma')
        if (!existsSync(join(cwd, 'package.json')) || !existsSync(schemaPath)) {
          this.apiPhase = 'idle'
          // No sidecar for this project — nothing for the UI to wait on.
          this.hasApiServer = false
          return
        }

        // A fresh pod reaches here from the gateway's boot-time ensure (or an
        // `/api/*` proxy, an agent turn) while `start()`'s background install is
        // still writing `node_modules`. Wait for it: generating first fails in
        // 0.0s with "Module not found …/cli.mjs" and leaves a sticky
        // `errors.generate` (SHO-617). `runShogoGenerate()` is gated too, so
        // `sync()` and the schema watcher get the same protection.
        await this.awaitDepsBeforeGenerate()
        const ok = await this.runShogoGenerate()
        if (isStaleAttempt()) {
          console.log(`[${LOG_PREFIX}] Abandoning stale API server start attempt (superseded by a stop()/restart())`)
          return
        }
        if (!ok) {
          console.warn(
            `[${LOG_PREFIX}] Initial shogo generate failed — server.tsx will likely crash. ` +
              `Last error: ${this.lastGenerateError ?? 'unknown'}`,
          )
        }

        // Re-check after generation. If `server.tsx` still isn't on disk,
        // bail before spawn — the SDK CLI failed silently or
        // `shogo.config.json` isn't configured to emit it.
        if (!existsSync(serverFile)) {
          this.apiPhase = ok ? 'idle' : 'crashed'
          // Generation produced no `server.tsx` (idle) or failed (crashed);
          // either way there's no sidecar process to come up, so don't make
          // the client wait on one.
          this.hasApiServer = false
          return
        }
      } else {
        // Both outputs are already on disk, so this attempt skips codegen —
        // nothing would ever clear a `lastGenerateError` left by an earlier,
        // raced-too-early run, and `/preview/status` kept reporting a failure
        // for outputs that are demonstrably present (Odin, SHO-617). Clearing it
        // here covers every caller that reaches the sidecar without generating:
        // `restart()`, a rehydrate, a bundled workspace that ships `src/generated`.
        this.lastGenerateError = null
      }

      // Drift check: a `server.tsx` that exists on disk but predates the
      // current `shogo.config.json#customRoutesPath` won't import
      // `custom-routes.ts`. The SPA's static catch-all then serves
      // `index.html` (HTTP 200) for `/api/*` requests, silently masking
      // the missing mount. Detect that here and self-heal — regenerate
      // when the file looks SDK-generated (safe to overwrite), patch in
      // place otherwise (preserves hand edits). See `server-tsx-drift.ts`.
      if (existsSync(serverFile)) {
        const drift = checkServerTsxDrift(cwd)
        if (drift.drifted) {
          const heal = healServerTsxDrift(cwd, drift)
          if (heal.mode === 'regenerate') {
            console.warn(
              `[${LOG_PREFIX}] server.tsx (SDK-generated) is missing the custom-routes mount ` +
                `(${drift.reason}). Regenerating before spawn...`,
            )
            await this.runShogoGenerate()
          } else if (heal.mode === 'patched') {
            console.warn(
              `[${LOG_PREFIX}] server.tsx (hand-edited) was missing the custom-routes mount. ` +
                `Inserted import + app.route in place; other edits preserved.`,
            )
          } else if (heal.mode === 'failed') {
            console.error(
              `[${LOG_PREFIX}] Could not heal server.tsx drift: ${heal.reason}. ` +
                `Custom routes will not be mounted at ${drift.apiBasePath}. ` +
                `Edit server.tsx by hand or run \`bun run generate\`.`,
            )
          }
        }
      }
    }

    if (isStaleAttempt()) {
      console.log(`[${LOG_PREFIX}] Abandoning stale API server start attempt (superseded by a stop()/restart())`)
      return
    }

    ensureRuntimeLogDir(this.workspaceDir)
    const buildLogPath = previewBuildLogPath(this.workspaceDir)
    console.log(`[${LOG_PREFIX}] Starting API server on port ${this.apiPort}...`)
    this.apiPhase = 'starting'
    // Committed to spawning a sidecar — the UI must wait for it to pass its
    // health check before loading (`getStatus().apiReady`).
    this.hasApiServer = true
    // We're about to spawn a brand-new process; the previous one (if any)
    // is no longer authoritative for "is the port bound?". Re-flip on
    // successful health check below.
    this.apiListening = false

    // Make sure the port is actually free before we spawn — a previous
    // run may have leaked a process or had its EADDRINUSE handler skip
    // cleanup. The schema-change and sync() restart paths reach us via
    // startApiServer() WITHOUT a preceding forceKillPort() (unlike
    // restartApiServerOnly/handleCrash), so if the old sidecar is slow to
    // release the port we'd otherwise spawn straight into EADDRINUSE and
    // bounce through the crash handler — surfacing as sustained /api/* 503s.
    // Escalate to a force-kill instead of waiting-then-spawning blindly.
    if (!(await this.isPortFree())) {
      await this.waitForPortRelease()
      if (!(await this.isPortFree())) {
        await this.forceKillPort()
        await this.waitForPortRelease()
      }
    }

    // Each fresh spawn is also a fresh chance to recover from a crash
    // loop; the running counter only matters across consecutive failures
    // without an intervening spawn.
    this.intentionalStop = false

    // Final guard: if the port is STILL held after the force-kill + wait above,
    // do NOT blind-spawn into EADDRINUSE (which crashes immediately and bounces
    // through handleCrash — a hot loop). Instead back off and retry on the same
    // bounded schedule as crash recovery, so a genuinely stuck squatter (e.g.
    // a foreign process on this port that we lack permission to kill) degrades
    // to a clean, capped retry rather than a crash storm.
    if (!(await this.isPortFree())) {
      this.crashCount++
      if (this.crashCount > MAX_CRASH_RESTARTS) {
        console.error(
          `[${LOG_PREFIX}] Port ${this.apiPort} still occupied after force-kill; ` +
            `exceeded ${MAX_CRASH_RESTARTS} attempts — giving up (phase=crashed). ` +
            `The next /api/* request will trigger on-demand recovery.`,
        )
        this.apiPhase = 'crashed'
        this.hasApiServer = false
        return
      }
      const backoff = Math.min(
        CRASH_BACKOFF_BASE_MS * Math.pow(2, this.crashCount - 1),
        CRASH_BACKOFF_MAX_MS,
      )
      console.warn(
        `[${LOG_PREFIX}] Port ${this.apiPort} still occupied after force-kill; ` +
          `retrying startApiServer in ${backoff}ms (attempt ${this.crashCount}/${MAX_CRASH_RESTARTS})`,
      )
      this.apiPhase = 'restarting'
      if (this.crashRestartTimer) clearTimeout(this.crashRestartTimer)
      this.crashRestartTimer = setTimeout(() => {
        this.crashRestartTimer = null
        if (this.intentionalStop || this.regenerating) return
        void this.startApiServer().catch((err: any) => {
          console.error(`[${LOG_PREFIX}] Port-contention retry failed: ${err?.message ?? err}`)
        })
      }, backoff)
      return
    }

    const appRuntimeToken = customServer ? null : await this.fetchAppRuntimeToken()

    // Last chance before we actually spawn a process bound to the port —
    // if a stop()/restart() superseded this attempt while we were awaiting
    // the port-free checks above, bail rather than spawning a sidecar the
    // fresh (superseding) attempt didn't ask for and may have already
    // spawned its own copy of.
    if (isStaleAttempt()) {
      console.log(`[${LOG_PREFIX}] Abandoning stale API server start attempt (superseded by a stop()/restart())`)
      return
    }

    // Pass the resolved port through every name `server.tsx` and the SDK
    // template scripts might consult: `PORT` is the canonical Bun.serve
    // input; `API_SERVER_PORT` and the legacy `SKILL_SERVER_PORT` alias
    // keep generated code / rolled-back binaries consistent with the
    // host-side runtime checks.
    const portStr = String(this.apiPort)

    // POSIX: spawn the sidecar as its own process-group leader (pgid == pid)
    // so killApiServer can tear down the whole subtree — server.tsx plus any
    // grandchildren it spawns — with one `process.kill(-pid, …)` instead of
    // leaving them stranded holding the port. Mirrors startBuildWatch()'s
    // detach for vite. Windows has no PGID concept (and `detached` there opens
    // a separate console window), so keep the attached default on win32.
    const useProcessGroup = process.platform !== 'win32'
    const proc = customServer
      ? spawn(
          process.platform === 'win32' ? 'cmd' : 'sh',
          [process.platform === 'win32' ? '/c' : '-c', customServer.command],
          {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: useProcessGroup,
            env: await this.projectProcessEnv({
              PORT: portStr,
              API_SERVER_PORT: portStr,
              SHOGO_BASE_PATH: this.basePath || '/',
              NODE_ENV: 'production',
            }),
          },
        )
      : spawn(pkg.bunBinary, ['run', 'server.tsx'], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: useProcessGroup,
          env: resolveApiServerEnv({
            parentEnv: process.env,
            portStr,
            cwd,
            projectId: this.workspaceProjectId,
            appRuntimeToken,
          }),
        })

    this.apiServerProcess = proc
    this.apiContainment?.dispose()
    this.apiContainment = containChild(proc, {
      label: 'api-sidecar',
      workspaceDir: this.workspaceDir,
    })

    // Drop the detached leader from the event-loop ref-count (the HTTP server
    // keeps the loop alive anyway); stdio pipes stay ref'd so the build-log
    // writer keeps draining stdout/stderr. Matches startBuildWatch().
    if (useProcessGroup) {
      try { proc.unref() } catch { /* unref is best-effort */ }
    }

    proc.stdout?.on('data', (data: Buffer) => {
      const line = data.toString().trim()
      emitBuildLine(buildLogPath, '[api-stdout]', line, 'stdout')
    })

    proc.stderr?.on('data', (data: Buffer) => {
      const line = data.toString().trim()
      if (line) this.lastApiStderr = line.slice(0, 2000)
      emitBuildLine(buildLogPath, '[api-stderr]', line, 'stderr')
    })

    proc.on('exit', (code, signal) => {
      console.log(`[${LOG_PREFIX}] API server exited (code=${code}, signal=${signal})`)
      if (this.apiServerProcess === proc) {
        this.apiServerProcess = null
        this.apiContainment?.dispose()
        this.apiContainment = null
        // Stop advertising a listening port the moment the owning
        // process is gone — without this the `/api/*` proxy would
        // keep fetching against a dead socket between the exit and
        // the next `startApiServer()` flipping the flag back on.
        this.apiListening = false
      }

      // Don't downgrade an `idle`/`stopped` phase set by `stop()`, and
      // don't trigger crash recovery when the exit was intentional
      // (`stop()`, `restartApiServerOnly()`, `sync()`, schema-driven
      // restart). Schema-driven `runShogoGenerate` flips `regenerating`
      // so we treat that the same as an intentional teardown.
      if (this.apiPhase === 'starting' || this.apiPhase === 'healthy') {
        this.apiPhase = 'crashed'
      }
      if (!this.intentionalStop && !this.regenerating && this.apiPhase === 'crashed') {
        this.handleCrash()
      }
    })

    // Poll /health up to HEALTH_CHECK_RETRIES * HEALTH_CHECK_INTERVAL_MS
    // before declaring the server healthy. Falls back to a fixed delay
    // (matches old behaviour) when the health endpoint never appears.
    //
    // A project's OWN server has no `/__shogo/health`: it is someone else's
    // app (a Pages-Functions host, an Astro SSR entry), so any HTTP response on
    // the port — even a 404 — proves it is listening and serving.
    let healthy = false
    for (let i = 0; i < HEALTH_CHECK_RETRIES; i++) {
      await new Promise((r) => setTimeout(r, HEALTH_CHECK_INTERVAL_MS))
      if (proc.killed || this.apiServerProcess !== proc) break
      try {
        const resp = await fetch(`${this.apiServerUrl}/health`, { signal: AbortSignal.timeout(2000) })
        if (resp.ok || customServer) {
          healthy = true
          break
        }
      } catch {
        // not ready yet
      }
    }

    if (healthy) {
      this.markApiServerHealthy()
      this.lastApiStderr = null
      this.apiReloadedAt = Date.now()
      // First positive evidence the spawned process has bound the
      // port — unlock the public `apiServerPort` getter so the
      // `/api/*` proxy in server.ts will start forwarding traffic
      // (its short startup grace window in `app.all('/api/*')` is
      // waiting on exactly this flag).
      this.apiListening = true
      // A fresh, healthy process clears the crash budget so a long-
      // running server that crashes once tomorrow doesn't run out of
      // retries because of yesterday's bad start.
      this.crashCount = 0
      this.recoveryAttempts = 0
      console.log(`[${LOG_PREFIX}] API server healthy on port ${this.apiPort}`)
    } else if (this.apiServerProcess === proc && !proc.killed) {
      // Process is up but /health never responded — treat as best-effort
      // running. The caller can still proxy to it (if templates omit
      // /health entirely, prior behaviour was the same fixed-delay return).
      // Flip `apiListening` here too so a template that intentionally
      // skips /health doesn't permanently 503 every /api/* request.
      this.markApiServerHealthy()
      this.apiListening = true
      this.crashCount = 0
      this.recoveryAttempts = 0
      console.warn(`[${LOG_PREFIX}] API server started but /health never returned 2xx — proceeding anyway`)
    }

    // The generated-server watchers belong to `server.tsx`/Prisma; a project's
    // own server is restarted by the static source watcher instead.
    if (!customServer) {
      this.startSchemaWatcher()
      this.startCustomRoutesWatcher()
    }
  }

  /**
   * Fast path for `custom-routes.ts` edits: kill the running server,
   * wait for the port to free, then respawn `server.tsx`. Skips the
   * full regenerate + `db push` cycle because non-CRUD route edits
   * don't change the schema.
   *
   * Safe to call concurrently with itself — the second caller will
   * find `intentionalStop=true` already set and just join the kill
   * promise. Returns once the new process is healthy (or its health
   * check times out).
   *
   * Public so the gateway tools layer can invoke it directly from
   * `edit_file`/`write_file` of `custom-routes.ts` (the watcher path is
   * the safety net; the synchronous tool-level call lets us answer the
   * agent with a single round-trip "server restarted with your new
   * routes").
   */
  async restartApiServerOnly(): Promise<void> {
    if (this.crashRestartTimer) {
      clearTimeout(this.crashRestartTimer)
      this.crashRestartTimer = null
    }
    this.intentionalStop = true
    this.apiPhase = 'restarting'
    await this.killApiServer()
    await this.forceKillPort()
    await this.waitForPortRelease()
    // killApiServer / forceKillPort have set `intentionalStop=true`;
    // `startApiServer` will reset it before spawning the new process.
    await this.startApiServer()
  }

  /**
   * Stop the API sidecar and free its port ahead of a VM memory snapshot, and
   * hold watchers so nothing respawns it before the freeze. A snapshot taken
   * with the sidecar running resumes it mid-flight with dead sockets; a wedged
   * one keeps the port, so every later start fails with EADDRINUSE. Undone by
   * {@link rehydrateApiServer}. Returns whether a sidecar was stopped.
   */
  async quiesceApiServer(): Promise<boolean> {
    if (!this.watchersPaused) {
      this.pauseWatchers()
      this.quiescePausedWatchers = true
    }
    const running =
      this.hasApiServer === true && this.apiPhase !== 'stopped' && this.apiPhase !== 'idle'
    if (!running) return false
    this.quiescedApi = true
    this.apiPhase = 'stopped'
    await this.killApiServer()
    await this.forceKillPort()
    await this.waitForPortRelease()
    return true
  }

  /**
   * After a snapshot resume: restart a sidecar that {@link quiesceApiServer}
   * stopped, or one that came back broken (a snapshot taken before quiesce
   * existed), then release the watchers quiesce held. `restart` resolves when
   * the new sidecar is healthy or its start gives up.
   */
  rehydrateApiServer(): { restarting: boolean; restart: Promise<void> } {
    const wasQuiesced = this.quiescedApi
    this.quiescedApi = false
    const release = () => {
      if (this.quiescePausedWatchers) {
        this.quiescePausedWatchers = false
        this.resumeWatchers()
      }
    }
    const broken = this.hasApiServer === true && this.apiPhase === 'crashed'
    if (!wasQuiesced && !broken) {
      const restart =
        this.hasApiServer === true && this.apiPhase === 'healthy'
          ? this.isApiHealthy().then((ok) =>
              ok ? undefined : this.restartApiServerOnly(),
            )
          : Promise.resolve()
      return { restarting: false, restart: restart.finally(release) }
    }
    this.crashCount = 0
    return { restarting: true, restart: this.restartApiServerOnly().finally(release) }
  }

  /**
   * Watch `custom-routes.ts` (and `.tsx`) at the project root for
   * changes and trigger a fast restart via {@link restartApiServerOnly}.
   * Uses `fs.watch` on the parent directory since the file may not
   * exist on first start (older workspaces, projects upgraded mid-
   * flight from the merged-server era).
   */
  private startCustomRoutesWatcher(): void {
    const cwd = this.bundlerCwd
    if (!existsSync(cwd)) return
    if (this.customRoutesWatcher) return

    try {
      this.customRoutesWatcher = watch(cwd, (_event, filename) => {
        if (!filename) return
        if (filename !== 'custom-routes.ts' && filename !== 'custom-routes.tsx') return

        // Skip while a regenerate is in flight — the surrounding cycle
        // already bounces the server, no need to pile on a second
        // restart on top.
        if (this.regenerating) return
        if (this.apiPhase === 'restarting') return

        if (this.customRoutesTimer) clearTimeout(this.customRoutesTimer)
        this.customRoutesTimer = setTimeout(() => {
          this.customRoutesTimer = null
          if (this.regenerating) return
          console.log(`[${LOG_PREFIX}] custom-routes change detected, fast-restarting API server...`)
          void this.restartApiServerOnly().catch((err: any) => {
            console.error(`[${LOG_PREFIX}] custom-routes restart failed: ${err?.message ?? err}`)
          })
        }, CUSTOM_ROUTES_DEBOUNCE_MS)
      })
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] Failed to watch ${cwd} for custom-routes changes: ${err.message}`)
    }
  }

  private stopCustomRoutesWatcher(): void {
    if (this.customRoutesWatcher) {
      this.customRoutesWatcher.close()
      this.customRoutesWatcher = null
    }
    if (this.customRoutesTimer) {
      clearTimeout(this.customRoutesTimer)
      this.customRoutesTimer = null
    }
  }

  /**
   * Schedule a respawn after an unexpected exit using exponential
   * backoff. Bounded by `MAX_CRASH_RESTARTS` to avoid burning CPU on a
   * permanently-broken `server.tsx` (e.g. a syntax error the agent
   * hasn't fixed). The agent surfaces the failure via
   * `apiLastGenerateError` and the `apiServerPhase=crashed` state.
   *
   * Mirrors the retired shim's `handleCrash` algorithm so pods rolled
   * forward across the merge see the same recovery behaviour they had
   * before.
   */
  private handleCrash(): void {
    if (this.intentionalStop || this.regenerating) return

    this.crashCount++
    if (this.crashCount > MAX_CRASH_RESTARTS) {
      console.error(`[${LOG_PREFIX}] Exceeded max crash restarts (${MAX_CRASH_RESTARTS}), giving up`)
      this.apiPhase = 'crashed'
      return
    }

    const backoff = Math.min(
      CRASH_BACKOFF_BASE_MS * Math.pow(2, this.crashCount - 1),
      CRASH_BACKOFF_MAX_MS,
    )
    console.log(`[${LOG_PREFIX}] API server crash #${this.crashCount}, restarting in ${backoff}ms...`)
    this.apiPhase = 'restarting'

    if (this.crashRestartTimer) clearTimeout(this.crashRestartTimer)
    this.crashRestartTimer = setTimeout(async () => {
      this.crashRestartTimer = null
      if (this.intentionalStop || this.regenerating) return
      try {
        await this.killApiServer()
        await this.forceKillPort()
        await this.waitForPortRelease()
        await this.startApiServer()
      } catch (err: any) {
        console.error(`[${LOG_PREFIX}] Crash-restart attempt failed: ${err?.message ?? err}`)
      }
    }, backoff)
  }

  /**
   * Lazily revive a sidecar that crashed *beyond* the restart cap.
   *
   * `handleCrash()` deliberately gives up after `MAX_CRASH_RESTARTS`
   * consecutive failures to avoid a hot spawn loop — but that left the
   * `/api/*` proxy returning a permanent 503 ("API server not ready",
   * phase=`crashed`) until a human hit `POST /preview/restart`. That manual
   * step is exactly the friction users reported as "the API randomly dies and
   * never comes back".
   *
   * Calling this from the proxy on a null-port request turns the *next user
   * API call* into the recovery trigger: reset the crash budget and re-attempt
   * a single start. The phase flips to `restarting`, which is inside the
   * proxy's startup-grace set, so the same request can pick up the freshly
   * bound port instead of erroring. A genuinely-broken `server.tsx` simply
   * crashes back to `crashed` and the following request retries — bounded,
   * self-healing, and no busy loop (concurrent requests during recovery see a
   * non-`crashed` phase and skip re-spawning).
   *
   * Returns true when a recovery attempt was kicked off.
   */
  maybeRecoverApiServer(): boolean {
    if (this.apiPhase !== 'crashed') return false
    if (this.intentionalStop || this.regenerating) return false

    // A crash-looping sidecar plus a busy proxy would otherwise spawn a fresh
    // process per request (SHO-509). The first attempt after a crash is
    // immediate; each further attempt while the API stays `crashed` waits
    // longer (30s, 60s, 2m … capped at 10 min), so a permanently broken
    // `server.tsx` cannot spawn a generate every few seconds. The caller keeps
    // its 503 and the next request past the cooldown retries.
    const now = Date.now()
    if (now - this.lastRecoveryAttemptAt < this.recoveryCooldownMs()) return false
    this.lastRecoveryAttemptAt = now
    this.recoveryAttempts += 1

    console.log(`[${LOG_PREFIX}] API server is in 'crashed' state; attempting on-demand recovery`)
    // Fresh budget for this user-initiated attempt, and flip out of `crashed`
    // immediately so concurrent requests don't each spawn a sidecar.
    this.crashCount = 0
    this.apiPhase = 'restarting'
    void this.startApiServer().catch((err: any) => {
      console.error(`[${LOG_PREFIX}] On-demand API recovery failed: ${err?.message ?? err}`)
    })
    return true
  }

  /**
   * How long to wait before the next on-demand recovery. Zero for the first
   * attempt after a crash (the caller's request should not be made to wait),
   * then exponential from {@link RECOVERY_BACKOFF_BASE_MS}, capped at
   * {@link RECOVERY_BACKOFF_MAX_MS}. A healthy start resets the count.
   */
  private recoveryCooldownMs(): number {
    if (this.recoveryAttempts <= 0) return 0
    const exponent = Math.min(this.recoveryAttempts - 1, 16)
    return Math.min(RECOVERY_BACKOFF_BASE_MS * 2 ** exponent, RECOVERY_BACKOFF_MAX_MS)
  }

  /**
   * Record that a person (or the Studio UI) stopped this project on purpose,
   * so {@link ensureApiServer} leaves it stopped instead of reviving it on the
   * next `/api/*` request or agent turn. Called by the `/preview/stop` routes.
   */
  markStoppedByUser(): void {
    this.stoppedByUser = true
  }

  get isStoppedByUser(): boolean {
    return this.stoppedByUser
  }

  /** Last error this project's API server produced, for `ensureApiServer`/`server_sync` reporting. */
  private apiBuildError(): string | null {
    return this.lastGenerateError ?? this.lastSetupError ?? this.lastApiStderr
  }

  /**
   * Status snapshot with no side effects — what `/preview/status`,
   * `/agent/api-server/status` and `server_sync({ mode: 'status' })` report.
   */
  async apiServerStatus(): Promise<EnsureApiServerResult> {
    const port = this.apiServerPort
    const routes = await this.fetchActiveRoutes()
    return {
      phase: this.hasApiServer === false && this.apiPhase !== 'crashed' ? 'none' : this.apiPhase,
      port,
      reloadedAt: this.apiReloadedAt,
      routes: routes.routes,
      routesSource: routes.routesSource,
      buildError: this.apiBuildError(),
    }
  }

  /**
   * Make sure this project's API sidecar is up and answering, starting it if
   * it is idle/stopped/crashed, and wait for a real health answer before
   * returning.
   *
   * This is the on-demand entry point for `/api/*` (server.ts) and for agent
   * turns (gateway.ts). Before it existed, only `crashed` self-healed: an
   * `idle` runtime (a schedule or trigger turn on a cold pod, a first request
   * before any preview start) and a `stopped` one (left over from
   * {@link quiesceApiServer} when no rehydrate ran) returned 503 forever, and
   * agents worked around it by touching files and polling build.log.
   *
   * Concurrent callers share one in-flight promise, so 20 parallel requests
   * spawn exactly one sidecar. `phase: 'none'` means the project has no API
   * server at all and no work was done.
   */
  async ensureApiServer(opts: EnsureApiServerOptions = {}): Promise<EnsureApiServerResult> {
    if (this.ensureInFlight) return this.ensureInFlight
    this.ensureInFlight = this._ensureApiServer(opts.timeoutMs ?? ENSURE_API_SERVER_TIMEOUT_MS).finally(() => {
      this.ensureInFlight = null
    })
    return this.ensureInFlight
  }

  private async _ensureApiServer(timeoutMs: number): Promise<EnsureApiServerResult> {
    // No sidecar for this project (pre-bootstrap, or generation produced no
    // `server.tsx`): nothing to start, and saying so must not look like a
    // failure. A `crashed` phase with `hasApiServer === false` is a generate
    // failure and is reported as such below.
    if (this.hasApiServer === false && this.apiPhase !== 'crashed') {
      return this.snapshot('none')
    }

    const phase = this.apiPhase
    if (phase === 'stopped' && this.stoppedByUser) {
      return this.snapshot(phase)
    }

    try {
      if (phase === 'crashed') {
        this.maybeRecoverApiServer()
      } else if (phase === 'idle') {
        if (this.started) {
          // Bundler is already up — only the API sidecar is missing.
          await this.startApiServer()
        } else {
          // Cold runtime: run the real lifecycle (install/generate/build +
          // sidecar). It backgrounds its expensive work, so the readiness
          // probe below is what actually waits.
          void this.start().catch((err: any) => {
            console.error(`[${LOG_PREFIX}] On-demand preview start failed: ${err?.message ?? err}`)
          })
        }
      } else if (phase === 'stopped') {
        // Restartable `stopped` (left behind by quiesce, or by a stop that
        // never rehydrated) — no deliberate stop to respect here.
        this.crashCount = 0
        await this.restartApiServerOnly()
      } else if (phase === 'starting' || phase === 'restarting' || phase === 'generating') {
        await (this.apiServerStartInFlight ?? this.lifecycleInFlight ?? Promise.resolve())
      } else if (phase === 'healthy' && this.apiServerPort == null) {
        // Phase says healthy but the port went away (a crash between the
        // exit handler and the next recovery) — start it again.
        await this.startApiServer()
      }
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] ensureApiServer start failed: ${err?.message ?? err}`)
    }

    const deadline = Date.now() + Math.max(0, timeoutMs)
    let recoveredOnce = this.apiPhase !== 'crashed'
    while (Date.now() < deadline) {
      const port = this.apiServerPort
      if (port != null) {
        const health = await this.probeApiServer(port)
        if (health !== 'down') {
          if (this.apiPhase !== 'healthy') {
            this.markApiServerHealthy()
            this.apiListening = true
            this.crashCount = 0
            this.recoveryAttempts = 0
          }
          this.apiReloadedAt = Date.now()
          return {
            phase: 'healthy',
            port: this.apiServerPort,
            reloadedAt: this.apiReloadedAt,
            ...(await this.fetchActiveRoutes()),
            buildError: this.apiBuildError(),
          }
        }
      }
      if (this.apiPhase === 'crashed') {
        // One recovery attempt per ensure call; a second crash cycle inside
        // the same budget is a genuinely broken server, not a slow one.
        if (recoveredOnce) break
        recoveredOnce = true
        this.maybeRecoverApiServer()
      }
      if (this.apiPhase === 'stopped' && this.stoppedByUser) break
      await new Promise((r) => setTimeout(r, ENSURE_POLL_INTERVAL_MS))
    }

    return this.snapshot(this.hasApiServer === false && this.apiPhase !== 'crashed' ? 'none' : this.apiPhase)
  }

  /**
   * Ask the sidecar how it is. `ok` = `/__shogo/health` answered 2xx,
   * `legacy` = an older `server.tsx` without that path but `/health` answers,
   * `down` = nothing usable.
   */
  private async probeApiServer(port: number): Promise<'ok' | 'legacy' | 'down'> {
    const base = `http://127.0.0.1:${port}`
    // A project's own server has no `/__shogo/health` — any answer at all
    // (even a 404) means it is listening.
    if (this.hasCustomServer) {
      try {
        await fetch(`${base}/`, { signal: AbortSignal.timeout(2000), redirect: 'manual' })
        return 'ok'
      } catch {
        return 'down'
      }
    }
    try {
      const resp = await fetch(`${base}${API_HEALTH_PATH}`, { signal: AbortSignal.timeout(2000) })
      if (resp.ok) return 'ok'
    } catch {
      return 'down'
    }
    try {
      const legacy = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) })
      return legacy.ok ? 'legacy' : 'down'
    } catch {
      return 'down'
    }
  }

  /** Build an {@link EnsureApiServerResult} from current state, without starting anything. */
  private snapshot(phase: EnsureApiServerPhase): EnsureApiServerResult {
    return {
      phase,
      port: this.apiServerPort,
      reloadedAt: this.apiReloadedAt,
      routes: this.getActiveRoutes(),
      routesSource: 'generated-files',
      buildError: this.apiBuildError(),
    }
  }

  /**
   * Force-kill any process listening on the API port. Used before
   * spawning a fresh server so a leaked previous process (or an
   * unrelated user-spawned binary) can't squat the port and EADDRINUSE
   * the new spawn.
   *
   * Cross-platform:
   *   - POSIX: tries `lsof -ti` first, then falls back to `fuser`;
   *     both are universally available on Linux pods and macOS dev
   *     machines. Failure (missing binary, permission denied) is
   *     swallowed via `|| true` and the empty stdout returns early.
   *   - Windows: uses `netstat -ano | findstr :<port> | findstr LISTENING`
   *     to enumerate PIDs and `taskkill /F /PID` to kill them.
   *     Going through cmd.exe with the POSIX one-liner above used
   *     to spray three lines of "system cannot find the path
   *     specified" / "'true' is not recognized" into the runtime
   *     log on every `restartApiServerOnly()` (custom-routes save,
   *     schema change, crash recovery) — harmless but alarming.
   *
   * Best-effort regardless of platform: the caller already polls the
   * port via {@link waitForPortRelease} and a leaked process will
   * then surface as a crash loop the operator can investigate.
   */
  private async forceKillPort(): Promise<void> {
    if (process.platform === 'win32') {
      this.forceKillPortWindows()
      return
    }
    this.forceKillPortPosix()
  }

  private forceKillPortPosix(): void {
    const pids = new Set<string>()

    // Preferred: lsof / fuser (present on dev machines / macOS).
    try {
      const result = execSync(
        `lsof -ti :${this.apiPort} 2>/dev/null || fuser ${this.apiPort}/tcp 2>/dev/null || true`,
        { encoding: 'utf-8', timeout: 5000 },
      ).trim()
      for (const pid of result.split(/\s+/).filter(Boolean)) pids.add(pid)
    } catch {
      // lsof / fuser missing — fall through to the /proc scan below.
    }

    // Fallback for slim containers: the production runtime image ships neither
    // lsof nor fuser, so the block above finds nothing and forceKillPort used
    // to be a silent no-op — a leaked/slow-releasing socket then sent
    // startApiServer straight into an EADDRINUSE crash loop. Resolve the port
    // owner directly from /proc so the kill always works.
    if (pids.size === 0) {
      for (const pid of findPidsHoldingPortViaProc(this.apiPort)) pids.add(String(pid))
    }

    if (pids.size === 0) return

    // Never signal ourselves or our parent — the agent-runtime listens on its
    // own PORT (not this.apiPort), but guard defensively so a bad match can't
    // take the whole runtime down.
    const selfPid = String(process.pid)
    const parentPid = String(process.ppid)
    for (const pid of pids) {
      if (pid === selfPid || pid === parentPid) continue
      try {
        process.kill(Number(pid), 'SIGKILL')
        console.log(`[${LOG_PREFIX}] Force-killed leaked process ${pid} on port ${this.apiPort}`)
      } catch {
        // Process already exited / permission denied — fine.
      }
    }
  }

  /**
   * Windows analog of `forceKillPortPosix`. `findstr` on stdin from
   * `netstat -ano` returns lines shaped like
   *   `  TCP    127.0.0.1:3001         0.0.0.0:0              LISTENING       12345`
   * — the trailing whitespace-separated token is the PID. We pass
   *   `2>nul` to suppress findstr's "no match" stderr and rely on
   * `taskkill /F /PID`'s own exit code (already swallowed by the
   * outer try/catch) for cleanup. The execSync call is wrapped in
   * try/catch because findstr exits 1 when no lines match — i.e.
   * the port is already free, which is the *expected* fast path.
   */
  private forceKillPortWindows(): void {
    let stdout = ''
    try {
      stdout = execSync(
        `netstat -ano | findstr :${this.apiPort} | findstr LISTENING`,
        { encoding: 'utf-8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] },
      )
    } catch {
      // findstr exit 1 = no listening process. Nothing to kill.
      return
    }

    // Defensively keep only numeric PIDs. Skip 0 (idle process) and
    // self/parent — we never want to taskkill the runtime itself.
    const selfPid = String(process.pid)
    const parentPid = String(process.ppid)
    const pids = [...new Set(
      stdout
        .split('\n')
        .map((line) => line.trim().split(/\s+/).pop() ?? '')
        .filter((pid) => /^\d+$/.test(pid) && pid !== '0' && pid !== selfPid && pid !== parentPid),
    )]

    for (const pid of pids) {
      try {
        execSync(`taskkill /F /PID ${pid}`, {
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 5000,
        })
        console.log(`[${LOG_PREFIX}] Force-killed leaked process ${pid} on port ${this.apiPort}`)
      } catch {
        // Process already exited / access denied — fine; the next
        // waitForPortRelease tick will tell us if the port is still
        // occupied.
      }
    }
  }

  /**
   * Block until the API port is free, polling at 250ms intervals.
   * Returns silently after `timeoutMs` even if the port is still bound
   * — the subsequent spawn will then EADDRINUSE and the crash handler
   * will retry. Logs a warning so operators can see "spawn raced port
   * cleanup" in the build log.
   */
  private async waitForPortRelease(timeoutMs = 5000): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const free = await this.isPortFree()
      if (free) return
      await new Promise((r) => setTimeout(r, 250))
    }
    console.warn(`[${LOG_PREFIX}] Port ${this.apiPort} still occupied after ${timeoutMs}ms`)
  }

  private isPortFree(): Promise<boolean> {
    return new Promise((resolveFree) => {
      const tester = createServer()
        .once('error', () => resolveFree(false))
        .once('listening', () => {
          tester.close(() => resolveFree(true))
        })
        .listen(this.apiPort, '127.0.0.1')
    })
  }

  /**
   * Resolve the `expo` CLI shim inside `<cwd>/node_modules/.bin`, picking
   * the per-platform variant `child_process.spawn` can actually execute.
   *
   * On Windows the no-extension `expo` file is a POSIX shell script that
   * `spawn` can't run — `existsSync` returns true but `spawn` then async-
   * emits ENOENT, which (without an `'error'` listener) kills the runtime.
   * The real shim is `expo.CMD`/`expo.cmd`. Mirrors the same logic in
   * `startBuildWatch` for Vite.
   */
  private resolveExpoBin(cwd: string): string | null {
    const binDir = join(cwd, 'node_modules', '.bin')
    const isWindows = process.platform === 'win32'
    const candidates = isWindows
      ? [join(binDir, 'expo.CMD'), join(binDir, 'expo.cmd'), join(binDir, 'expo.exe')]
      : [join(binDir, 'expo')]
    return candidates.find((p) => existsSync(p)) ?? null
  }

  /**
   * Run `expo export --platform web --output-dir dist.staging` once,
   * then atomically promote `dist.staging/` into `dist/`. Writing to a
   * staging directory keeps the live `dist/` serveable while the export
   * runs (typically several seconds) and leaves the previous good
   * build intact if the export fails — without this, `expo export`
   * would clear `dist/` first and any refresh during the build window
   * would 404.
   *
   * Re-run on demand via `restart()`.
   */
  /**
   * Re-export the Expo web bundle after a source edit, without the sidecar
   * restart that `restart()` does. Debounced; edits that land while an
   * export is running queue exactly one more export, because the running
   * one may already have read the old sources.
   *
   * No-op for non-Metro stacks (Vite rebuilds via its own watch process)
   * and for managers that were never started — their first `start()`
   * exports the current tree anyway.
   */
  requestWebRebuild(): void {
    if (this.resolveDevServer() !== 'metro') return
    if (!this.started && this.expoExportInFlight.size === 0) return
    if (this.webRebuildTimer) clearTimeout(this.webRebuildTimer)
    this.webRebuildTimer = setTimeout(() => {
      this.webRebuildTimer = null
      void this.runWebRebuild()
    }, WEB_REBUILD_DEBOUNCE_MS)
  }

  private async runWebRebuild(): Promise<void> {
    if (this.webRebuildRunning) {
      this.webRebuildPending = true
      return
    }
    this.webRebuildRunning = true
    try {
      do {
        this.webRebuildPending = false
        // Await any export already running BEFORE hashing: an in-flight export
        // still has its `app.json` base-path patch applied, so its inputs are
        // not the tree the user has on disk. Only once it settles (and its
        // restore has run) does the digest below describe the restored tree.
        await Promise.all([...this.expoExportInFlight.values()].map((promise) => promise.catch(() => {})))
        const cwd = this.resolveBundlerCwd()
        if (this.expoInputsUnchanged(cwd)) {
          // The watcher reported a file the last export itself wrote back —
          // typically the `app.json` restore of the base-path patch. Nothing
          // to rebuild; exporting again would rewrite the file and re-arm the
          // loop (SHO-332).
          console.log(`[${LOG_PREFIX}] Expo inputs unchanged — skipping re-export`)
          continue
        }
        console.log(`[${LOG_PREFIX}] Source changed — re-exporting Expo web bundle`)
        await this.runExpoExportWeb({}, cwd)
      } while (this.webRebuildPending)
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] Expo web rebuild failed: ${err?.message ?? err}`)
    } finally {
      this.webRebuildRunning = false
    }
  }

  /**
   * Digest of everything an Expo web export of `cwd` consumes. Output
   * directories are excluded for the same reason `consumeBuildInputChange`
   * excludes them — a build that dirties its own inputs looks like an edit.
   */
  private expoExportInputs(cwd: string, stagingDir: string = DEFAULT_STAGING_DIR): string | null {
    return fingerprintBuildInputs(cwd, { ignore: ['dist', stagingDir] })
  }

  /**
   * Whether re-exporting `cwd` right now would reproduce the last landed
   * export. `false` whenever nothing has been recorded yet (first export) or
   * the tree has no hashable files, so a real change is never swallowed.
   */
  private expoInputsUnchanged(cwd: string): boolean {
    const lastExported = this.lastExpoExportInputs.get(cwd)
    if (!lastExported) return false
    const current = this.expoExportInputs(cwd)
    return current !== null && current === lastExported
  }

  private async runExpoExportWeb(
    timings: Record<string, number>,
    cwd: string,
    options: { basePath?: string | null; stagingDir?: string; promote?: boolean } = {},
  ): Promise<ExpoExportResult> {
    const basePath = options.basePath === undefined ? this.basePath : options.basePath
    const stagingDir = options.stagingDir ?? DEFAULT_STAGING_DIR
    const promote = options.promote ?? true
    const modeKey = JSON.stringify({ cwd, basePath, stagingDir, promote })
    const existing = this.expoExportInFlight.get(modeKey)
    if (existing) {
      console.log(`[${LOG_PREFIX}] expo export already running — awaiting in-flight build`)
      return existing
    }

    // Keep exports for different output modes strictly serial. This preserves
    // the old same-mode reentrancy behavior while ensuring a publish export
    // cannot accidentally join a preview export (or vice versa).
    const run = this.expoExportQueue.then(() => this._runExpoExportWebImpl(timings, cwd, {
      ...options,
      basePath,
      stagingDir,
      promote,
    }))
    this.expoExportInFlight.set(modeKey, run)
    this.expoExportQueue = run.then(
      () => {},
      () => {},
    )
    void run.then(
      () => {
        if (this.expoExportInFlight.get(modeKey) === run) this.expoExportInFlight.delete(modeKey)
      },
      () => {
        if (this.expoExportInFlight.get(modeKey) === run) this.expoExportInFlight.delete(modeKey)
      },
    )
    return run
  }

  private async _runExpoExportWebImpl(
    timings: Record<string, number>,
    cwd: string,
    options: { basePath?: string | null; stagingDir?: string; promote?: boolean } = {},
  ): Promise<ExpoExportResult> {
    const expoBin = this.resolveExpoBin(cwd)
    if (!expoBin) {
      console.log(`[${LOG_PREFIX}] expo CLI not found in node_modules — skipping web export`)
      return { ok: false, exitCode: null, signal: null, stderrTail: '', oom: false }
    }
    const isWindows = process.platform === 'win32'
    const basePath = options.basePath === undefined ? this.basePath : options.basePath
    const stagingDir = options.stagingDir ?? DEFAULT_STAGING_DIR
    const promote = options.promote ?? true

    // Build log always lives at `<workspace>/.shogo/logs/build.log` —
    // outside the bundler cwd, so Rollup's chokidar parent-dir watcher
    // never re-triggers on a build-log append. See `runtime-log-paths.ts`
    // file docstring for the rebuild-loop history.
    ensureRuntimeLogDir(this.workspaceDir)
    const buildLogPath = previewBuildLogPath(this.workspaceDir)
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true })
    // A leftover staging dir from a prior crashed build would confuse
    // expo export (it expects a clean output dir or none). Drop it
    // before spawning.
    cleanupStagingOutput(cwd, stagingDir)
    // Expo writes its home directory (`~/.expo`, telemetry's anonymous id) on
    // every CLI run. A published pod's `HOME` is the image's root-owned `/app`
    // while the runtime runs as `appuser`, so that write died with `EACCES:
    // permission denied, mkdir '/app/.expo'` — and node then exited 7 inside its
    // own error handler, which is the code Samsara's republish reported
    // (SHO-587). Telemetry buys a build nothing; and in a published pod the
    // directory Expo would have used points at the workspace instead, so any
    // other `~/.` write stays inside a tree this process owns. The editing
    // preview keeps its own `HOME`: it is writable there.
    const expoHome = join(this.workspaceDir, '.shogo', 'expo-home')
    const published = publishedMetroBootPlan().published
    if (published) {
      try {
        mkdirSync(expoHome, { recursive: true })
      } catch (err: any) {
        console.warn(`[${LOG_PREFIX}] Could not create ${expoHome} for the expo export: ${err?.message ?? err}`)
      }
    }
    const exportEnv = await this.projectProcessEnv({
      NODE_ENV: 'development',
      // Expo Router reads this when a project's dynamic config opts
      // into an environment-driven base URL. app.json projects are
      // patched below with the same normalized value.
      ...(basePath ? { EXPO_BASE_URL: normalizeExpoBasePath(basePath) } : {}),
      // CI=1 keeps Expo non-interactive (no prompts to install missing deps).
      CI: '1',
      EXPO_NO_TELEMETRY: '1',
      ...(published ? { HOME: expoHome, __UNSAFE_EXPO_HOME_DIRECTORY: expoHome } : {}),
    })

    const t0 = Date.now()
    /** Whether this export produced the served output (not a failed run). */
    let landed = false
    /** Whether the export left an `index.html` behind, i.e. it can be published. */
    let producedIndex = false
    // Hash the inputs BEFORE `patchExpoAppJsonForBasePath` writes the preview
    // prefix into app.json: this is the tree the export is about to consume.
    // Capturing it here (rather than re-hashing once the export finishes) is
    // what keeps a mid-flight edit visible — the edit makes the digest stale
    // so the follow-up rebuild `requestWebRebuild` queued still runs, instead
    // of being folded into the recorded value and skipped. The restore in the
    // `finally` below puts app.json back byte-identical, so the export's own
    // written-then-reverted file still hashes the same and its watcher echo
    // is recognised.
    const startInputs = this.expoExportInputs(cwd, stagingDir)
    const restoreExpoConfig = basePath
      ? patchExpoAppJsonForBasePath(cwd, basePath)
      : () => {}
    // A failed export has to say why: the last lines it printed are the only
    // copy of the real error a caller can act on (the build log lives on the
    // runtime). Kept small — this is a message, not a log.
    const stdoutTail: string[] = []
    const stderrTail: string[] = []
    const rememberOutput = (ring: string[], line: string) => {
      ring.push(line)
      if (ring.length > EXPO_OUTPUT_TAIL_LINES) ring.shift()
    }
    const oomKillsBefore = readCgroupOomKillCount()
    console.log(`[${LOG_PREFIX}] Running expo export --platform web (staging)...`)
    let exitCode: number | null = null
    let exitSignal: string | null = null
    try {
      await new Promise<void>((resolveExport) => {
        let proc: ChildProcess
        try {
          proc = spawn(isWindows ? `"${expoBin}"` : expoBin, ['export', '--platform', 'web', '--output-dir', stagingDir], {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            // `.CMD` shims must go through cmd.exe on Windows.
            shell: isWindows,
            env: exportEnv,
          })
        } catch (err: any) {
          console.error(`[${LOG_PREFIX}] Failed to spawn expo export: ${err?.message ?? err}`)
          resolveExport()
          return
        }
        // Async spawn errors (e.g. ENOENT surfaced after the call returns) must
        // not bubble up — without this listener Node treats them as uncaught and
        // tears down the entire agent runtime process.
        proc.on('error', (err: Error) => {
          console.error(`[${LOG_PREFIX}] expo export error: ${err.message}`)
          resolveExport()
        })
        proc.stdout?.on('data', (data: Buffer) => {
          const text = data.toString()
          for (const raw of text.split('\n')) {
            const line = raw.trim()
            if (!line) continue
            rememberOutput(stdoutTail, line)
            emitBuildLine(buildLogPath, '[expo-export-stdout]', line, 'stdout')
            this.forwardLogLine(`[expo-export] ${line}`, 'stdout')
          }
        })
        proc.stderr?.on('data', (data: Buffer) => {
          const text = data.toString()
          for (const raw of text.split('\n')) {
            const line = raw.trim()
            if (!line) continue
            rememberOutput(stderrTail, line)
            emitBuildLine(buildLogPath, '[expo-export-stderr]', line, 'stderr')
            this.forwardLogLine(`[expo-export] ${line}`, 'stderr')
          }
        })
        proc.on('exit', (code, signal) => {
          exitCode = code
          exitSignal = signal
          if (code !== 0) {
            console.error(`[${LOG_PREFIX}] expo export failed (code=${code}, signal=${signal ?? 'none'})`)
          }
          resolveExport()
        })
      })
    } finally {
      restoreExpoConfig()
    }

    if (exitCode === 0) {
      // `expo export` can exit 0 even when Metro's bundle silently failed —
      // for example, on 2026-05-13 (project 9e7ecdc7) a stray AppleDouble
      // file (`app/.__layout.tsx`) blew up Babel inside a jest-worker, the
      // worker crash didn't propagate to the parent, and `expo export`
      // happily returned with an empty `dist.staging/`. Without this
      // check we then atomically swap an empty dir into `dist/` and the
      // preview goes from "stale but working" to "404 on /".
      //
      // Refuse to swap unless staging actually contains `index.html`.
      const stagingIndex = join(cwd, stagingDir, 'index.html')
      if (!existsSync(stagingIndex)) {
        console.error(
          `[${LOG_PREFIX}] expo export exited 0 but ${stagingDir}/index.html ` +
            `is missing — refusing to swap. Previous build (if any) stays live. ` +
            `Inspect ${buildLogPath} for the real error.`,
        )
        cleanupStagingOutput(cwd, stagingDir)
      } else {
        producedIndex = true
        const committed = promote
          ? await commitBuildOutputAsync(cwd, stagingDir)
          : true
        landed = committed
        if (!committed) {
          console.warn(
            `[${LOG_PREFIX}] expo export succeeded but commit into dist/ failed — ` +
              `previous build (if any) remains live`,
          )
        } else if (promote && this.onBuildComplete) {
          // Cloud Expo has no HMR. `/preview/restart` and the boot-time
          // seed both land here; fire the same reload toast CBM uses so
          // the canvas iframe picks up the new hashed `entry-*.js` — but
          // only when the export actually came from changed inputs, since
          // a restart over untouched sources produces a different bundle
          // (metro ids follow traversal order) for the same app.
          try {
            this.onBuildComplete({
              outputChanged: consumeBuildInputChange(cwd, { ignore: ['dist', stagingDir] }),
            })
          } catch (err: any) {
            console.warn(`[${LOG_PREFIX}] onBuildComplete subscriber threw: ${err?.message ?? err}`)
          }
        }
      }
    } else {
      // Failed build: drop the partial staging output so it can't poison
      // the next swap.
      cleanupStagingOutput(cwd, stagingDir)
    }

    // Record what this export consumed (`startInputs`, hashed before the
    // base-path patch), never a fresh hash of the current tree: an edit that
    // landed while the export ran makes the recorded digest stale, which is
    // exactly what keeps the queued follow-up rebuild alive. Only a landed
    // *preview* export records — a failed one must stay rebuildable, and a
    // publish export (`promote: false`, base path `/`) must not vouch for the
    // preview's tree.
    if (landed && promote) {
      this.lastExpoExportInputs.set(cwd, startInputs)
    }

    timings.expoExport = Date.now() - t0

    // Keep the last lines of stderr for the failure message; a bundler that
    // wrote nothing there (a Babel crash inside a worker, for one) still left
    // its reason on stdout.
    const tail = stderrTail.length > 0 ? stderrTail : stdoutTail
    const oomKillsAfter = readCgroupOomKillCount()
    const oomKillDelta =
      oomKillsAfter !== null && oomKillsBefore !== null ? oomKillsAfter - oomKillsBefore : null

    return {
      ok: exitCode === 0 && producedIndex,
      exitCode,
      signal: exitSignal,
      stderrTail: tail.join('\n'),
      oom: expoExportRanOutOfMemory({ oomKillDelta, output: tail.join('\n') }),
    }
  }

  /**
   * Local-mode-only: spawn `expo start --tunnel` and capture the
   * `exp://...exp.direct/...` URL Expo's tunnel server prints. The
   * tunnel survives NAT and lets a phone on a different network connect
   * to Metro running on the developer's machine, which is the whole
   * point of having on-device preview locally.
   *
   * The tunnel takes ~5–10s to establish, so we poll for the URL up to
   * 30s before resolving. If it never appears we leave `metroUrl=null`
   * and `/preview/metro` will report `tunnel-failed`.
   */
  /**
   * Whether `@expo/ngrok` (the dependency `expo start --tunnel` requires)
   * is installed in the bundler cwd's `node_modules`. Expo declares it as
   * an optional peer dep, so it's frequently missing in fresh installs.
   *
   * Detection uses `existsSync` rather than `require.resolve` because the
   * latter would actually load the module and we only want to know if the
   * tarball is present.
   */
  private hasNgrok(cwd: string): boolean {
    return existsSync(join(cwd, 'node_modules', '@expo', 'ngrok'))
  }

  private async startMetroTunnel(cwd: string): Promise<void> {
    if (!this.localMode) return

    const expoBin = this.resolveExpoBin(cwd)
    if (!expoBin) {
      console.log(`[${LOG_PREFIX}] expo CLI not found in node_modules — skipping device tunnel`)
      return
    }
    const isWindows = process.platform === 'win32'
    if (!this.hasNgrok(cwd)) {
      // Don't even try to spawn — `expo start --tunnel` would either prompt
      // to install ngrok (CI=1 suppresses the prompt → silent hang) or
      // fail after 30s. Surface the missing-dep state via getDevicePreview
      // and bail. Studio renders the install hint instead of a stale
      // "tunnel is starting…" message.
      console.warn(
        `[${LOG_PREFIX}] @expo/ngrok not found in node_modules — device tunnel disabled. ` +
        `Run \`bun add @expo/ngrok\` in the workspace to enable on-device preview.`,
      )
      this.metroNgrokAvailable = false
      return
    }
    this.metroNgrokAvailable = true

    // Build log lives at `<workspace>/.shogo/logs/build.log` for every
    // stack (Vite, Expo web export, Metro tunnel). See
    // `runtime-log-paths.ts` file docstring for the rebuild-loop history
    // that motivated moving out of the bundler cwd.
    ensureRuntimeLogDir(this.workspaceDir)
    const buildLogPath = previewBuildLogPath(this.workspaceDir)
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true })

    // Probe upward from 8081 because the Studio dev server squats on the
    // historic Metro default during `bun dev:all`. If we can't find a free
    // port, fall back to letting Expo pick (it'll log "Port X in use ...
    // using Y instead" on stderr and we'll capture the URL anyway).
    const probedPort = await pickFreePort()
    this.metroPort = probedPort
    const portArgs = probedPort != null ? ['--port', String(probedPort)] : []
    const tunnelEnv = await this.projectProcessEnv({ CI: '1', EXPO_NO_TELEMETRY: '1' })
    console.log(
      `[${LOG_PREFIX}] Starting Expo tunnel${probedPort != null ? ` on port ${probedPort}` : ''}...`,
    )

    // CI=1 keeps Expo non-interactive — no prompts to install ngrok, no
    // browser auto-open. The legacy `--non-interactive` CLI flag was
    // deprecated in Expo SDK 50 and now logs a warning + exits, so we
    // rely solely on the env var.
    let proc: ChildProcess
    try {
      proc = spawn(
        isWindows ? `"${expoBin}"` : expoBin,
        ['start', '--tunnel', ...portArgs],
        {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          // `.CMD` shims must go through cmd.exe on Windows.
          shell: isWindows,
          env: tunnelEnv,
        },
      )
    } catch (err: any) {
      console.error(`[${LOG_PREFIX}] Failed to spawn expo start --tunnel: ${err?.message ?? err}`)
      return
    }

    this.metroProcess = proc

    // Async spawn errors (e.g. ENOENT surfaced after the call returns) must
    // not bubble up — without this listener Node treats them as uncaught and
    // tears down the entire agent runtime process.
    proc.on('error', (err: Error) => {
      console.error(`[${LOG_PREFIX}] Expo tunnel error: ${err.message}`)
      if (this.metroProcess === proc) {
        this.metroProcess = null
        this.metroUrl = null
        this.metroPort = null
      }
    })
    // Match either the legacy `exp://` URL or the modern `exp+...://` scheme.
    const expRe = /(exp(?:s|\+[a-z0-9-]+)?:\/\/[^\s]+)/
    // If Expo decides to use a different port than we asked for ("Port 8081
    // is being used ... using port 8082"), capture the new value so the
    // status payload reflects reality.
    const portRebindRe = /[Pp]ort\s+(\d+)\s+(?:is being used|is in use)[\s\S]*?(?:using port\s+|on port\s+)(\d+)/

    const captureUrlFrom = (text: string) => {
      if (this.metroUrl) return
      const m = text.match(expRe)
      if (m) {
        this.metroUrl = m[1]
        console.log(`[${LOG_PREFIX}] Expo tunnel URL: ${this.metroUrl}`)
      }
    }
    const capturePortRebindFrom = (text: string) => {
      const m = text.match(portRebindRe)
      if (m) {
        const newPort = Number(m[2])
        if (Number.isFinite(newPort) && newPort !== this.metroPort) {
          console.log(`[${LOG_PREFIX}] Expo rebound Metro port: ${this.metroPort} -> ${newPort}`)
          this.metroPort = newPort
        }
      }
    }

    proc.stdout?.on('data', (data: Buffer) => {
      const text = data.toString()
      captureUrlFrom(text)
      capturePortRebindFrom(text)
      for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        emitBuildLine(buildLogPath, '[metro-stdout]', line, 'stdout')
        this.forwardLogLine(`[metro] ${line}`, 'stdout')
      }
    })
    proc.stderr?.on('data', (data: Buffer) => {
      const text = data.toString()
      // Expo logs the tunnel URL on stderr in some versions.
      captureUrlFrom(text)
      capturePortRebindFrom(text)
      for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        emitBuildLine(buildLogPath, '[metro-stderr]', line, 'stderr')
        this.forwardLogLine(`[metro] ${line}`, 'stderr')
      }
    })
    proc.on('exit', (code, signal) => {
      console.log(`[${LOG_PREFIX}] Expo tunnel exited (code=${code}, signal=${signal})`)
      if (this.metroProcess === proc) {
        this.metroProcess = null
        this.metroUrl = null
        this.metroPort = null
      }
    })

    // Poll up to 30s for the tunnel URL. The tunnel server handshake is
    // network-bound; we don't want to block the runtime indefinitely if
    // ngrok auth or DNS is unhappy.
    const deadline = Date.now() + 30_000
    while (!this.metroUrl && Date.now() < deadline && !proc.killed) {
      await new Promise((r) => setTimeout(r, 500))
    }
    if (!this.metroUrl) {
      console.warn(`[${LOG_PREFIX}] Expo tunnel did not advertise a URL within 30s — leaving metroUrl=null`)
    }
  }

  /**
   * Device-preview metadata. Mirrors what `/preview/metro` returns, but
   * keeps the logic unit-testable without an HTTP layer.
   */
  getDevicePreview(): {
    devServer: DevServerKind
    deviceMode: DeviceMode
    metroUrl: string | null
    metroPort: number | null
    publicUrl: string | null
    message: string | null
    docs: string | null
  } {
    const devServer = this.resolveDevServer()
    if (devServer !== 'metro') {
      return {
        devServer,
        deviceMode: 'not-applicable',
        metroUrl: null,
        metroPort: null,
        publicUrl: null,
        message: null,
        docs: null,
      }
    }
    if (!this.localMode) {
      return {
        devServer: 'metro',
        deviceMode: 'cloud-todo',
        metroUrl: null,
        metroPort: null,
        publicUrl: null,
        message:
          'On-device preview is not yet available in cloud projects. Web preview ' +
          'is rendered via react-native-web in the iframe. To test on a real ' +
          'phone, run this project in Shogo Local Mode (Desktop or self-hosted) ' +
          'and the runtime will start `expo start --tunnel` automatically.',
        docs: 'https://docs.shogo.ai/local-mode/device-preview',
      }
    }
    // Local mode: distinguish "tunnel can't run" (missing @expo/ngrok) from
    // "tunnel is establishing" (running but URL not yet captured). The
    // first state is fixable by the user; the second is just waiting.
    // Recompute ngrok availability on each call so an `expo install
    // @expo/ngrok` while the runtime is up flips the state next refresh.
    const ngrokAvailable = this.hasNgrok(this.bundlerCwd)
    if (!ngrokAvailable) {
      return {
        devServer: 'metro',
        deviceMode: 'local-tunnel-unavailable',
        metroUrl: null,
        metroPort: null,
        publicUrl: null,
        message:
          'On-device preview requires `@expo/ngrok`. Run `bun add @expo/ngrok` ' +
          "in the project root, then click Restart Preview. (Expo declares it " +
          "as an optional peer dep, so it's not always installed automatically.)",
        docs: 'https://docs.expo.dev/more/expo-cli/#tunneling',
      }
    }
    if (!this.metroUrl) {
      return {
        devServer: 'metro',
        deviceMode: 'local-tunnel',
        metroUrl: null,
        metroPort: this.metroPort,
        publicUrl: null,
        message:
          'Expo tunnel is starting (this can take 10–30 seconds on first run). ' +
          'Refresh in a moment to see the QR code.',
        docs: null,
      }
    }
    return {
      devServer: 'metro',
      deviceMode: 'local-tunnel',
      metroUrl: this.metroUrl,
      metroPort: this.metroPort,
      publicUrl: this.metroUrl,
      message: null,
      docs: null,
    }
  }
}
