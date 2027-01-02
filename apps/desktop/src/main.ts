// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

// Squirrel.Windows launches the app with lifecycle flags during
// install / update / uninstall. We must handle them immediately
// and exit before any heavy initialization runs.
import { handleSquirrelEvent } from './squirrel-startup'
if (handleSquirrelEvent()) {
  process.exit(0)
}

// Sentry must be the first non-Squirrel import so its uncaughtException
// / unhandledRejection / Crashpad hooks are installed BEFORE anything
// that can throw (db-recovery, prisma migrations, native module loads,
// etc.). `initSentry()` is a no-op when the build-time DSN is unset,
// so contributor / fork builds remain telemetry-free.
import { initSentry, setSentryDeviceTag } from './sentry'
initSentry()

import { app, BrowserWindow, protocol, net, session, ipcMain, Menu, shell, Notification, dialog, powerMonitor, systemPreferences, desktopCapturer } from 'electron'
import { ensureMediaAccess, ensureMicAccess, MAC_MIC_SETTINGS_URL, type MicAccess } from './media-permissions'
import type { DictationHotkeyService } from './dictation-hotkey'
import { normalizeDictationConfig } from './dictation-protocol'
import {
  getPermissionStatus,
  isPermissionKind,
  listLocalApps,
  openPermissionSettings,
  requestPermission,
  type OsPermissionDeps,
} from './os-permissions'
import path from 'path'
import os from 'os'
import fs from 'fs'
import crypto from 'crypto'
import http, { type Server as HttpServer } from 'http'
import https from 'https'
import {
  startLocalServer,
  stopLocalServer,
  getApiUrl,
  setExternalApiPort,
  restartLocalApiNow,
  openApiCrashLog,
} from './local-server'
import { initSignozLogExporter, exportLogLine, shutdownSignozLogExporter, type DesktopLogLevel } from './signoz-log-exporter'
import { appendMainLogLineSync, formatLogLine, formatLogMessage, resolveMainLogDir } from './main-log'
import { getWebDir, getBunPath, getDbPath, getWorkspacesDir, getWorkspacesDirDecision, getDataDir } from './paths'
import { openLocalFile, revealLocalFile } from './local-file-target'
import { buildHostLimits, hostRuntimeView, writeHostLimits } from './host-limits'
import { normalizeExecMemoryMB } from './runtime-memory'
import { buildLocalCsp } from './local-csp'
import { liftLocalConnectionLimit } from './connection-limit'
import { decidePermission, isTrustedAppOrigin, type TrustedOriginOptions } from './session-permissions'
import { runSpotlightHint, SPOTLIGHT_SETTINGS_URL } from './spotlight-hint'
import type { WorkspacesDirDecision } from './spotlight-exclusion'
import {
  routeShogoRequest,
  verifyWebBundleIntegrity as verifyWebBundleIntegrityPure,
} from './web-bundle'
import {
  DatabaseRecoveryError,
  detectFailedMigrations,
  backupDatabase,
  repairFailedMigrations,
} from './db-recovery'
import { readConfig, writeConfig, getDeviceInfo, getCloudUrl } from './config'
import type { BugReportPayload } from './bug-report'
import { initAutoUpdater, getIsApplyingUpdate, readLiveActivity, recordLastQuit, loadInterruptedNotice } from './updater'
import { describeLiveActivity, liveActivityTotal, setApiDrain } from './live-activity'
import { IdleRestart } from './restart-when-idle'
type RecordingModule = typeof import('./recording')
import { registerFsIpcHandlers } from './fs-ipc'
import { registerFileDownloadIpcHandlers } from './file-download-ipc'
import { registerGitIpcHandlers, disposeGitIpc } from './git/ipc'
import { registerRunIpcHandlers, disposeRunIpc } from './run-ipc'
import { DEBUG_IPC_CHANNELS } from './debug-channels'
import { registerTerminalIpcHandlers, disposeTerminalIpc } from './ipc/terminal-ipc'
import { startTerminalExecServer, stopTerminalExecServer, getTerminalExecToken } from './ipc/terminal-exec-server'
import { registerLlmIpcHandlers, disposeLlmIpcHandlers } from './ipc/llm-ipc'
import { registerPortsIpcHandlers, disposePortsIpcHandlers } from './ipc/ports-ipc'
import { EXTENSION_IPC_CHANNELS } from './extensions/channels'
import { registerLazyChannels } from './lazy-ipc'
import { createTray, destroyTray, refreshTray, setTrayModel, describeTrayMenuForTests, clickTrayItemForTests } from './tray'
import { WindowManager } from './window-manager'
import { IslandWindow } from './island-window'
import { HuddleHostWindow } from './huddle-window'
import {
  openPreview,
  closePreview,
  setPreviewBounds,
  setPreviewVisible,
  capturePreview,
  reloadPreview,
  goBackPreview,
  goForwardPreview,
  getPreviewState,
  closeAllForWindow,
  onPreviewEvent,
  type PreviewBounds,
} from './preview-views'

// Shape of JSON responses from the local API's cloud-login endpoints
// (used by the heartbeat + signout helpers below). Every field is optional
// because we parse error bodies / empty 4xx responses through the same path.
interface CloudLoginBody {
  ok?: boolean
  error?: string
  email?: string
  workspace?: string
  revoked?: boolean
  cloudKeyRejected?: boolean
}

// --- Persistent file logging ---
//
// We keep two write paths on purpose:
//
//   * `writeLog()` uses a buffered `fs.createWriteStream`. Fast, batched,
//     fine for the high-volume INFO/WARN traffic that the app produces
//     during normal operation. NEVER call this for messages you need to
//     survive a crash — the buffer flushes asynchronously and is lost if
//     the process exits before the next tick.
//
//   * `writeLogSync()` uses `fs.appendFileSync`. Slower (a real syscall
//     per line), but guarantees the bytes are on disk by the time it
//     returns. Use this for FATAL / startup-failure events that we
//     specifically want to see in `main.log` when the user reports
//     "Shogo doesn't open" — those used to disappear with the buffer
//     when the buggy v1.7.8 release auto-quit after a failed migration,
//     leaving only `[Desktop] === Shogo starting ===` in the log and
//     nothing else to diagnose from.
const logDir = resolveMainLogDir({
  userDataDir: app.getPath('userData'),
  homeDir: app.getPath('home'),
})
fs.mkdirSync(logDir, { recursive: true })
const logFile = path.join(logDir, 'main.log')
const logStream = fs.createWriteStream(logFile, { flags: 'a' })

function toDesktopLogLevel(level: string): DesktopLogLevel {
  return level === 'ERROR' ? 'ERROR'
    : level === 'WARN' ? 'WARN'
    : level === 'FATAL' ? 'FATAL'
    : 'INFO'
}

function writeLog(level: string, ...args: unknown[]): void {
  logStream.write(formatLogLine(level, args))
  // Tee to SigNoz. exportLogLine MUST NOT call
  // console.* — it runs behind the patched console below, so any console use
  // here would re-enter writeLog and loop.
  exportLogLine(toDesktopLogLevel(level), formatLogMessage(args))
}

function writeLogSync(level: string, ...args: unknown[]): void {
  // If even the sync write fails (full disk, EACCES from a virus
  // scanner) there is nothing useful we can do — the process is
  // already on its way out.
  appendMainLogLineSync(logFile, level, ...args)
}

const origLog = console.log
const origError = console.error
const origWarn = console.warn
console.log = (...args: unknown[]) => { origLog(...args); writeLog('INFO', ...args) }
console.error = (...args: unknown[]) => { origError(...args); writeLog('ERROR', ...args) }
console.warn = (...args: unknown[]) => { origWarn(...args); writeLog('WARN', ...args) }

// Start SigNoz log export. Must be after the console.* patch so it can derive
// sanitized structured telemetry from main-process log lines — including the
// local API process's stdout/stderr, which local-server.ts pipes through
// console.*. Never throws.
initSignozLogExporter({ serviceVersion: app.getVersion() })

process.on('uncaughtException', (err) => {
  // Sync write so the FATAL line actually reaches disk before Electron
  // tears the process down. The previous async `logStream.write` +
  // `logStream.end` sequence raced the exit and routinely lost the
  // line on Windows.
  writeLogSync('FATAL', 'Uncaught exception:', err)
})
process.on('unhandledRejection', (reason) => {
  writeLogSync('FATAL', 'Unhandled rejection:', reason)
})

console.log(`[Desktop] === Shogo starting (v${app.getVersion()}, packaged=${app.isPackaged}) ===`)

// Must be called before app 'ready' — gives shogo:// a real origin instead of "null"
// Used by the in-process protocol.handle for shogo://app/* asset serving
// (see registerProtocol). The legacy shogo://auth-callback deep link is
// no longer used now that sign-in is poll-based — see runCloudSignIn().
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'shogo',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
])

liftLocalConnectionLimit(app.commandLine)

// Running a dev build next to an installed Shogo is otherwise impossible:
// the packaged app holds the single-instance lock and owns the default
// userData directory. An explicit override lets `bun run desktop:dev` use
// its own state while the installed app keeps running.
const userDataOverride = process.env.SHOGO_USER_DATA_DIR
if (userDataOverride) {
  app.setPath('userData', path.resolve(userDataOverride))
}

// Single-instance: keep one Shogo app process per user. Second-instance
// currently preserves legacy behavior by focusing the primary window
// (no auth-callback handling — sign-in is now driven by polling the cloud,
// not a deep link).
if (!ensureSingleInstanceLock()) {
  process.exit(0)
}

app.on('second-instance', () => {
  windowManager.focusPrimaryWindow()
})

const IS_DEV = !app.isPackaged

/** This machine's RAM in MB, the unit every host limit is expressed in. */
function totalSystemMemMB(): number {
  return Math.round(os.totalmem() / 1024 / 1024)
}

let islandWindow: IslandWindow | null = null
let huddleHostWindow: HuddleHostWindow | null = null
const windowManager = new WindowManager({
  onWindowClosed: (window) => {
    closeAllForWindow(window)
    // The island is itself a BrowserWindow, so `window-all-closed` never
    // fires while it's alive; quit here once the last app window goes, on
    // every platform (otherwise the island and process outlive the app).
    if (!windowManager.hasWindows()) {
      islandWindow?.destroy()
      islandWindow = null
      huddleHostWindow?.destroy()
      huddleHostWindow = null
      app.quit()
    }
  },
})
let recordingP: Promise<RecordingModule> | null = null
function loadRecording(): Promise<RecordingModule> {
  recordingP ??= import('./recording')
  return recordingP
}

let dictationP: Promise<DictationHotkeyService> | null = null
function loadDictation(): Promise<DictationHotkeyService> {
  dictationP ??= import('./dictation-hotkey').then(({ DictationHotkeyService: Service }) =>
    new Service(() => windowManager.getPrimaryWindow()),
  )
  return dictationP
}

function loadBugReport() {
  return import('./bug-report')
}

let ideLoaded = false
function loadIde() {
  ideLoaded = true
  return import('./ide-views')
}

let debugLoaded = false
const lazyDebug = registerLazyChannels(ipcMain, DEBUG_IPC_CHANNELS, async () => {
  debugLoaded = true
  const mod = await import('./debug-ipc')
  mod.registerDebugIpcHandlers()
  return { call: (channel, event, args) => mod.callDebugIpc(channel, event, args) }
})

let extensionsLoaded = false
const lazyExtensions = registerLazyChannels(ipcMain, EXTENSION_IPC_CHANNELS, async () => {
  extensionsLoaded = true
  const mod = await import('./extensions/ipc')
  mod.registerExtensionsIpcHandlers()
  return { call: (channel, event, args) => mod.callExtensionsIpc(channel, event, args) }
})

function stopDictation(): void {
  void dictationP?.then((service) => service.stop())
}

function stopRecording(): void {
  void recordingP?.then((mod) => mod.cleanupRecording())
}

function disposeIdeIfLoaded(): void {
  if (!ideLoaded) return
  void import('./ide-views').then((mod) => mod.disposeIdeServers())
}

function disposeDebugIfLoaded(): void {
  lazyDebug.dispose()
  if (!debugLoaded) return
  void import('./debug-ipc').then((mod) => mod.disposeDebugIpc())
}

function disposeExtensionsIfLoaded(): void {
  lazyExtensions.dispose()
  if (!extensionsLoaded) return
  void import('./extensions/ipc').then((mod) => mod.disposeExtensionsIpcHandlers())
}

let isCloudMode = false

// --- Cloud sign-in: poll-based device flow (no deep link) ---
//
// The actual handshake (POST /api/cli/login/start → open browser →
// poll /api/cli/login/poll → return minted key) lives in the MIT
// `@shogo-ai/worker/cloud-login` module so the desktop and the
// `shogo login` CLI share one implementation. The cloud only has to
// understand one device flow.
//
// Desktop-specific glue we keep here:
//   - `shell.openExternal` instead of the worker's child_process opener
//     (Electron has a first-class API and macOS sandboxing prefers it)
//   - `installSignalHandlers: false` — the worker would otherwise hook
//     SIGINT/SIGTERM, which would race with Electron's lifecycle
//   - PUT the minted key to the local API at /api/local/shogo-key
//     (validates against cloud, persists localConfig, restarts the
//     instance tunnel)
//   - Notify the renderer via `cloud-login-result` IPC
//   - `activeCloudSignIn` cancel handle used by the IPC cancel path
//
// No localhost listener, no protocol handler — works behind firewalls
// and over SSH-forwarded sessions.

function ensureSingleInstanceLock(): boolean {
  const gotLock = app.requestSingleInstanceLock()
  if (!gotLock) {
    app.quit()
    return false
  }
  return true
}

// In-flight sign-in handle so the renderer can cancel via IPC and so a
// fresh sign-in can supersede an earlier one. The handshake itself runs
// inside @shogo-ai/worker/cloud-login — we just thread an AbortController
// through to its `abortSignal` option. `done` lets a superseding caller
// wait for the previous run's cleanup; `superseded` suppresses the
// previous run's "Cancelled" notification when it was replaced.
type CloudSignInHandle = {
  abort: AbortController
  done: Promise<unknown>
  superseded: boolean
}
let activeCloudSignIn: CloudSignInHandle | null = null

function notifyRendererLoginResult(payload: {
  ok: boolean
  error?: string
  email?: string
  workspace?: string
}): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('cloud-login-result', payload)
  }
}

async function runCloudSignIn(opts?: { workspaceId?: string }): Promise<{ ok: boolean; error?: string }> {
  // A new sign-in transparently supersedes any in-flight one: abort it
  // and wait for its cleanup (its finally clears the slot) before we
  // claim ownership. The superseded run's "Cancelled" notification is
  // suppressed so the user never sees a spurious error.
  if (activeCloudSignIn) {
    const prev = activeCloudSignIn
    prev.superseded = true
    prev.abort.abort()
    await prev.done.catch(() => {})
  }
  const ac = new AbortController()
  const handle: CloudSignInHandle = { abort: ac, done: Promise.resolve(), superseded: false }
  activeCloudSignIn = handle
  const run = performCloudSignIn(opts, ac, handle)
  handle.done = run
  return run
}

async function performCloudSignIn(
  opts: { workspaceId?: string } | undefined,
  ac: AbortController,
  handle: CloudSignInHandle,
): Promise<{ ok: boolean; error?: string }> {
  const cloudUrl = getCloudUrl()
  const device = getDeviceInfo()

  let mintedKey: string
  let mintedEmail: string | null
  let mintedWorkspace: string | null
  let mintedWorkspaces: unknown = null
  try {
    const { runCloudLogin } = await import('@shogo-ai/worker/cloud-login')
    const result = await runCloudLogin({
      cloudUrl,
      client: 'desktop',
      deviceId: device.id,
      deviceName: device.name,
      devicePlatform: device.platform,
      appVersion: device.appVersion,
      workspaceId: opts?.workspaceId,
      // Use Electron's first-class shell helper instead of the worker's
      // child_process opener (macOS sandboxing prefers it).
      openBrowser: (url) => shell.openExternal(url).then(() => undefined),
      // Don't let the worker steal SIGINT/SIGTERM from Electron's lifecycle.
      installSignalHandlers: false,
      abortSignal: ac.signal,
      log: (line) => writeLog('info', '[CloudLogin]', line),
    })
    mintedKey = result.key
    mintedEmail = result.email
    mintedWorkspace = result.workspace
    mintedWorkspaces = result.workspaces
  } catch (err) {
    // Superseded by a newer sign-in: stay silent so the user doesn't see
    // a "Cancelled" error for the run they intentionally replaced.
    if (handle.superseded) return { ok: false, error: 'Cancelled' }
    const { CloudLoginError: CloudLoginFailure } = await import('@shogo-ai/worker/cloud-login')
    const error =
      err instanceof CloudLoginFailure
        ? mapCloudLoginError(err)
        : `Sign-in failed: ${(err as Error)?.message ?? err}`
    const out = { ok: false as const, error }
    notifyRendererLoginResult(out)
    return out
  } finally {
    // Only relinquish the slot if this run still owns it — a superseding
    // run may have already installed its own handle.
    if (activeCloudSignIn === handle) activeCloudSignIn = null
  }

  // Hand the minted key to the local API. The existing PUT handler
  // re-validates against cloud, persists localConfig, and restarts
  // the instance tunnel.
  try {
    const persistRes = await fetch(`${getApiUrl()}/api/local/shogo-key`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: mintedKey, workspaces: mintedWorkspaces }),
    })
    const persistBody = (await persistRes.json().catch(() => ({}))) as CloudLoginBody
    if (!persistRes.ok || persistBody?.ok === false) {
      const error = persistBody?.error || `Local API rejected the minted key (HTTP ${persistRes.status})`
      notifyRendererLoginResult({ ok: false, error })
      return { ok: false, error }
    }
  } catch (err) {
    const error = `Local API unreachable: ${(err as Error)?.message ?? err}`
    notifyRendererLoginResult({ ok: false, error })
    return { ok: false, error }
  }

  notifyRendererLoginResult({
    ok: true,
    email: mintedEmail ?? undefined,
    workspace: mintedWorkspace ?? undefined,
  })

  // Bring the main window forward so the user sees the result.
  windowManager.focusPrimaryWindow()

  return { ok: true }
}

/** Translate the worker's typed CloudLoginError into the user-facing
 * strings the renderer's Settings UI expects. Keeps the strings in one
 * place (the previous duplicate had them inlined at five different
 * `return { ok: false, error: '...' }` sites). */
function mapCloudLoginError(err: { kind: string; message: string }): string {
  switch (err.kind) {
    case 'denied': return 'Sign-in was denied in the browser.'
    case 'expired': return 'Sign-in request expired before approval.'
    case 'timeout': return 'Sign-in timed out before approval.'
    case 'cancelled': return 'Cancelled'
    case 'transport': return err.message
    default: return err.message
  }
}

// Keep the cloud-minted device key fresh by pinging the local heartbeat
// endpoint periodically. The local API forwards this to the cloud
// `/api/api-keys/heartbeat`, which updates `lastSeenAt` / `deviceAppVersion`
// for the Devices UI. If the cloud rejects the key (revoked / expired),
// we push `cloudKeyRejected` to the renderer so Settings can show a
// warning banner — but we never auto-sign the user out. The AI proxy
// also updates `lastSeenAt` on every authenticated call, so this only
// matters when the device is idle.
const HEARTBEAT_INTERVAL_MS = 5 * 60_000
let heartbeatTimer: NodeJS.Timeout | null = null

// Bug: a persistently-revoked key used to push the SAME passive
// `cloud-connection-status` IPC event every 5 minutes forever, logging a
// warning each tick and relying on the user to notice a small banner buried
// on the Settings screen. One user's logs showed 15,000+ of these silent
// rejections over weeks — the underlying "please sign in again" issue never
// surfaced anywhere the user would actually see it. Track the rejection as
// an *episode* instead of a per-tick fact: warn/notify once when it starts,
// stay quiet while it persists, and only reset once the key is healthy
// again (so a future, unrelated rejection still gets its own notification).
let cloudKeyRejectionNotified = false

function notifyCloudKeyRejected(): void {
  if (cloudKeyRejectionNotified) return
  cloudKeyRejectionNotified = true
  if (!Notification.isSupported()) return
  const n = new Notification({
    title: 'Shogo Cloud API key needs attention',
    body: 'Shogo Cloud rejected this device API key — open Settings to mint a fresh key.',
    silent: false,
  })
  n.on('click', () => {
    windowManager.focusAndNavigatePrimaryWindow('/general')
  })
  n.show()
}

function startCloudLoginHeartbeat(): void {
  if (heartbeatTimer) return
  let bootRetryScheduled = false
  const tick = async (isBootRetry = false): Promise<void> => {
    try {
      const res = await fetch(`${getApiUrl()}/api/local/cloud-login/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceAppVersion: app.getVersion() }),
      })
      const body = (await res.json().catch(() => ({}))) as CloudLoginBody
      if (body?.cloudKeyRejected && !isBootRetry && !bootRetryScheduled) {
        bootRetryScheduled = true
        console.warn(
          `[CloudLogin] Initial heartbeat rejected API key (keyPrefix=${(body as any)?.keyPrefix || 'unknown'}); retrying in 10s before notifying`,
        )
        setTimeout(() => { void tick(true) }, 10_000)
      } else if (body?.cloudKeyRejected) {
        notifyCloudKeyRejected()
      } else if (body?.ok) {
        // Key is healthy again — a future rejection is a new, distinct
        // episode and deserves its own notification.
        cloudKeyRejectionNotified = false
      }
      // Push current cloud-connection health to the renderer so the
      // Settings UI can show a warning banner without signing out.
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('cloud-connection-status', {
          connected: body?.ok === true,
          cloudKeyRejected: !!body?.cloudKeyRejected,
          error: body?.error,
        })
      }
    } catch {
      // Transient network / local server hiccups are fine — next tick retries.
    }
  }
  heartbeatTimer = setInterval(() => { void tick() }, HEARTBEAT_INTERVAL_MS)
  setTimeout(() => { void tick() }, 30_000)
}

// =============================================================================
// Database recovery dialog
// =============================================================================
//
// When startLocalServer() throws a DatabaseRecoveryError (i.e. Prisma has a
// row in `_prisma_migrations` with finished_at = NULL and refuses to run
// any further migrations), this function turns it into a modal dialog with
// three options:
//
//   1. Repair — back up the current DB, clear the failed-migration row, and
//      relaunch the app so `prisma migrate deploy` can retry the migration
//      cleanly. (Only succeeds if the user is on a release where the
//      underlying migration bug has been fixed; if not, they hit the same
//      dialog again on next launch, and they have the backup.)
//
//   2. Show Logs — opens the log directory in the OS file manager so the
//      user can attach `main.log` to a bug report.
//
//   3. Quit — closes the dialog and exits. User can manually delete the
//      DB, restore an external backup, or wait for a new release.
//
// Returns 'relaunched' if the user chose Repair and the recovery
// succeeded (caller should NOT call app.quit() — we already called
// app.relaunch + app.exit). Returns 'quit' otherwise (caller should
// call app.quit() to exit cleanly).
async function handleDatabaseRecovery(
  err: DatabaseRecoveryError,
): Promise<'relaunched' | 'quit'> {
  const { failures, dbPath } = err
  const names = failures.map((f) => f.name).join('\n  • ')
  const firstExcerpt = failures[0]?.errorExcerpt?.split('\n')[0] ?? '(no error excerpt available)'

  const detail =
    `Shogo's local database has ${failures.length} migration(s) recorded as failed:\n\n  • ${names}\n\n` +
    `Error: ${firstExcerpt}\n\n` +
    `This usually means a previous app update shipped a buggy database migration. ` +
    `Repair backs up your current database (to a .bak-<timestamp> file next to it), ` +
    `clears the failed migration record, and relaunches Shogo so the migration can be ` +
    `re-attempted with the current app version.\n\n` +
    `If you've already installed an update since the failure, repair will most likely ` +
    `succeed. If it doesn't, you can quit and report the bug — your data is safe in ` +
    `the backup file.`

  let choice: number
  try {
    const res = await dialog.showMessageBox({
      type: 'error',
      title: 'Shogo: database needs repair',
      message: 'A previous update left the database in an inconsistent state.',
      detail,
      buttons: ['Repair and relaunch', 'Show logs', 'Quit'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    })
    choice = res.response
  } catch (dialogErr) {
    // Headless environments (e2e tests, CI smoke tests) can't show
    // dialogs. Fall back to quitting so the parent process sees the
    // non-zero exit code rather than hanging forever.
    writeLogSync('FATAL', '[Desktop] Recovery dialog unavailable, exiting:', dialogErr)
    return 'quit'
  }

  if (choice === 1) {
    // Show logs: open the log directory and quit so the user can read
    // it without the dialog blocking the file manager.
    try {
      void shell.openPath(logDir)
    } catch {
      // Best-effort — if opening fails, the dialog already told them
      // the path in the body text.
    }
    return 'quit'
  }
  if (choice === 2) {
    return 'quit'
  }

  // Choice 0: Repair.
  return performDatabaseRepair(failures, dbPath)
}

// Shared repair body for both the boot-time recovery dialog and the
// on-demand "Repair Local Database" action. Belt-and-braces — back up
// first, ALWAYS, then clear the failed migration row(s) and relaunch so
// the next startup runs `prisma migrate deploy` against the recovered DB.
//
// Returns 'relaunched' on success (caller must NOT call app.quit() — we
// already called app.relaunch + app.exit) or 'quit' if the repair failed.
function performDatabaseRepair(
  failures: { name: string }[],
  dbPath: string,
): 'relaunched' | 'quit' {
  try {
    const bunPath = getBunPath()
    const backupPath = backupDatabase(dbPath)
    writeLogSync('INFO', `[Desktop] DB backup written to ${backupPath} before repair`)

    repairFailedMigrations(
      bunPath,
      dbPath,
      failures.map((f) => f.name),
    )
    writeLogSync(
      'INFO',
      `[Desktop] Cleared ${failures.length} failed migration row(s); relaunching to retry deploy.`,
    )
  } catch (repairErr) {
    writeLogSync('FATAL', '[Desktop] Repair attempt failed:', repairErr)
    try {
      dialog.showErrorBox(
        'Repair failed',
        `Could not repair the database automatically.\n\n` +
          `Error: ${repairErr instanceof Error ? repairErr.message : String(repairErr)}\n\n` +
          `A backup of the original database may still have been created next to:\n${dbPath}\n\n` +
          `Logs: ${logFile}`,
      )
    } catch {
      // Headless — already logged FATAL above.
    }
    return 'quit'
  }

  // Successful repair: relaunch Shogo so the next startup sees a
  // recovered DB and runs `prisma migrate deploy` against it. We use
  // app.relaunch + app.exit (instead of app.quit) because we want to
  // skip the normal shutdown hooks — there's no API server to drain,
  // no window to confirm closing, and we want the dock icon to bounce
  // again immediately rather than waiting for whenever-quit-completes.
  app.relaunch()
  app.exit(0)
  return 'relaunched'
}

// On-demand database repair, triggered from the Help menu or a settings
// button (NOT the boot-failure path). Detects failed migrations up front
// so a healthy DB gets a reassuring "nothing to do" message instead of a
// scary repair prompt. When failures exist, confirms with the user, then
// runs the same backup + clear + relaunch flow as the boot dialog.
async function repairLocalDatabaseInteractive(): Promise<void> {
  const dbPath = getDbPath()

  let failures: { name: string; errorExcerpt: string }[]
  try {
    failures = detectFailedMigrations(getBunPath(), dbPath)
  } catch (err) {
    writeLogSync('ERROR', '[Desktop] On-demand repair: detection failed:', err)
    dialog.showErrorBox(
      'Could not check the database',
      `Shogo could not inspect its local database.\n\n` +
        `Error: ${err instanceof Error ? err.message : String(err)}\n\n` +
        `Logs: ${logFile}`,
    )
    return
  }

  if (failures.length === 0) {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Shogo: database is healthy',
      message: 'No repair needed.',
      detail:
        `Shogo's local database has no failed migrations.\n\n` +
        `Database: ${dbPath}`,
      buttons: ['OK'],
      defaultId: 0,
      noLink: true,
    })
    return
  }

  const names = failures.map((f) => f.name).join('\n  • ')
  const res = await dialog.showMessageBox({
    type: 'warning',
    title: 'Shogo: repair local database',
    message: `Found ${failures.length} failed migration(s).`,
    detail:
      `The following migration(s) are recorded as failed:\n\n  • ${names}\n\n` +
      `Repair backs up your current database (to a .bak-<timestamp> file next to it), ` +
      `clears the failed migration record, and relaunches Shogo so the migration can be ` +
      `re-attempted.`,
    buttons: ['Repair and relaunch', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  if (res.response !== 0) return

  performDatabaseRepair(failures, dbPath)
}

let embeddedWebServer: HttpServer | null = null
let embeddedWebServerUrl: string | null = null
let embeddedWebServerStarting: Promise<string> | null = null
const embeddedWebCookieJar = new Map<string, string>()

const EMBEDDED_WEB_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
}

function embeddedWebContentType(filePath: string): string {
  return EMBEDDED_WEB_CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function embeddedDesktopBridgeScript(): string {
  const platform = process.platform
  return `<script>
(function(){
  const apiUrl = window.location.origin;
  const platform = ${JSON.stringify(platform)};
  const bridge = {
    platform,
    isDesktop: true,
    apiUrl,
    getAppMode: async () => 'local',
    getAppConfig: async () => ({ mode: 'local' }),
    setAppMode: async () => ({ ok: false, error: 'Not available inside Shogo IDE embed' }),
    clipboardWriteText: async (text) => { try { await navigator.clipboard.writeText(String(text || '')); return true; } catch (_) { return false; } },
    clipboardReadText: async () => { try { return await navigator.clipboard.readText(); } catch (_) { return ''; } },
    pickFolders: async () => ({ ok: false, error: 'Open folders from the main Shogo Desktop window.' }),
    startRecording: async () => ({ ok: false, error: 'Recording is not available inside Shogo IDE embed' }),
    stopRecording: async () => ({ ok: false, error: 'Recording is not available inside Shogo IDE embed' }),
    getRecordingStatus: async () => ({ isRecording: false, active: false }),
    getMeetingConfig: async () => ({}),
    setMeetingConfig: async () => ({ ok: false }),
    onRecordingStarted: () => {},
    onRecordingDuration: () => {},
    onRecordingStopped: () => {},
    removeRecordingListeners: () => {},
    getUpdateStatus: async () => ({ status: 'idle', releaseName: null, availableVersion: null }),
    onUpdateStatus: () => {},
    removeUpdateListener: () => {},
    downloadUpdate: async () => ({ ok: false, error: 'Updates are handled by Shogo Desktop' }),
    dismissUpdate: async () => ({ ok: true }),
    installUpdate: async () => {},
    getBugReportConfig: async () => ({}),
    getSystemInfo: async () => ({ appVersion: '', electronVersion: '', platform, arch: '', osVersion: '', totalMemoryMB: 0, freeMemoryMB: 0, cpuModel: '', cpuCores: 0, deviceName: 'Shogo IDE' }),
    exportBugReport: async () => ({ ok: false, error: 'Open bug report export in Shogo Desktop' }),
    startCloudLogin: async () => ({ ok: false, error: 'Open cloud login in Shogo Desktop' }),
    signOutCloud: async () => ({ ok: false }),
    onNavigate: () => {},
    removeNavigateListener: () => {},
    codeWorkbench: { open: async () => ({ ok: false, error: 'Already inside Shogo IDE' }) },
  };
  window.shogoDesktop = Object.assign({}, bridge, window.shogoDesktop || {});
})();
</script>`
}

function injectEmbeddedDesktopBridge(html: string): string {
  const script = embeddedDesktopBridgeScript()
  if (html.includes('window.shogoDesktop=Object.assign')) return html
  if (html.includes('</head>')) return html.replace('</head>', `${script}</head>`)
  return `${script}${html}`
}

function normalizeCookieHeader(value: string | string[] | undefined): string {
  if (!value) return ''
  return Array.isArray(value) ? value.join('; ') : value
}

function rememberEmbeddedSetCookies(value: string | string[] | undefined): void {
  const cookies = Array.isArray(value) ? value : value ? [value] : []
  for (const cookie of cookies) {
    const pair = cookie.split(';', 1)[0]?.trim()
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const cookieValue = pair.slice(eq + 1).trim()
    if (!name) continue
    if (!cookieValue) embeddedWebCookieJar.delete(name)
    else embeddedWebCookieJar.set(name, cookieValue)
  }
}

function getEmbeddedCookieHeader(existing: string | string[] | undefined): string | undefined {
  const merged = new Map<string, string>()
  const existingHeader = normalizeCookieHeader(existing)
  for (const part of existingHeader.split(';')) {
    const pair = part.trim()
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    merged.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
  for (const [name, value] of embeddedWebCookieJar) merged.set(name, value)
  const header = Array.from(merged.entries()).map(([name, value]) => `${name}=${value}`).join('; ')
  return header || undefined
}

function proxyEmbeddedApiRequest(req: http.IncomingMessage, res: http.ServerResponse, requestUrl: URL): void {
  const apiUrl = new URL(getApiUrl())
  const headers = { ...req.headers, host: apiUrl.host }
  const cookieHeader = getEmbeddedCookieHeader(req.headers.cookie)
  if (cookieHeader) headers.cookie = cookieHeader
  const proxyReq = http.request({
    hostname: apiUrl.hostname,
    port: apiUrl.port,
    path: `${requestUrl.pathname}${requestUrl.search}`,
    method: req.method,
    headers,
  }, (proxyRes) => {
    const responseHeaders = { ...proxyRes.headers }
    if (responseHeaders['set-cookie']) {
      rememberEmbeddedSetCookies(responseHeaders['set-cookie'])
      responseHeaders['set-cookie'] = (Array.isArray(responseHeaders['set-cookie'])
        ? responseHeaders['set-cookie']
        : [responseHeaders['set-cookie']]
      ).map((cookie) => cookie.replace(/;\s*Domain=[^;]+/gi, ''))
    }
    res.writeHead(proxyRes.statusCode ?? 502, responseHeaders)
    proxyRes.pipe(res)
  })
  proxyReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
  })
  req.pipe(proxyReq)
}

function stopEmbeddedWebServer(): void {
  embeddedWebServer?.close()
  embeddedWebServer = null
  embeddedWebServerUrl = null
  embeddedWebServerStarting = null
  embeddedWebCookieJar.clear()
}

async function getEmbeddedWebServerUrl(): Promise<string> {
  if (embeddedWebServerUrl) return embeddedWebServerUrl
  if (embeddedWebServerStarting) return embeddedWebServerStarting

  embeddedWebServerStarting = new Promise((resolve, reject) => {
    const webDir = getWebDir()
    const server = http.createServer((req, res) => {
      try {
        const requestUrl = new URL(req.url || '/', 'http://127.0.0.1')
        if (requestUrl.pathname.startsWith('/api/')) {
          proxyEmbeddedApiRequest(req, res, requestUrl)
          return
        }
        const decision = routeShogoRequest(requestUrl.pathname, webDir, (candidate) => {
          try {
            return fs.statSync(candidate).isFile()
          } catch {
            return false
          }
        })

        if (decision.kind === 'not-found') {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(`Not Found: /${decision.urlPath}`)
          return
        }

        const contentType = embeddedWebContentType(decision.absolutePath)
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        })
        if (contentType.startsWith('text/html')) {
          res.end(injectEmbeddedDesktopBridge(fs.readFileSync(decision.absolutePath, 'utf8')))
          return
        }
        fs.createReadStream(decision.absolutePath).pipe(res)
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(err instanceof Error ? err.message : String(err))
      }
    })

    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Embedded web server did not bind to a TCP port'))
        return
      }
      embeddedWebServer = server
      embeddedWebServerUrl = `http://127.0.0.1:${address.port}`
      console.log(`[Desktop] Embedded web server listening on ${embeddedWebServerUrl}`)
      resolve(embeddedWebServerUrl)
    })
  })

  return embeddedWebServerStarting
}

function getAppWindowUrl(pathWithQuery = '/'): string {
  if (isCloudMode) {
    return new URL(pathWithQuery, getCloudUrl()).toString()
  }
  if (IS_DEV) {
    const devUrl = process.env.DESKTOP_DEV_URL || `http://localhost:8081`
    return new URL(pathWithQuery, devUrl).toString()
  }
  return new URL(pathWithQuery, 'shogo://app').toString()
}

function canCheckHttpUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function isHttpUrlReachable(rawUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    try {
      const url = new URL(rawUrl)
      const client = url.protocol === 'https:' ? https : http
      const req = client.request(url, { method: 'GET', timeout: 750 }, (res) => {
        res.resume()
        finish((res.statusCode ?? 500) < 500)
      })
      req.on('timeout', () => {
        req.destroy()
        finish(false)
      })
      req.on('error', () => finish(false))
      req.end()
    } catch {
      finish(false)
    }
  })
}

async function getEmbeddableAppWindowUrl(pathWithQuery = '/'): Promise<string> {
  if (isCloudMode) return getAppWindowUrl(pathWithQuery)

  if (IS_DEV) {
    const devBaseUrl = process.env.DESKTOP_DEV_URL || `http://localhost:8081`
    const devUrl = new URL(pathWithQuery, devBaseUrl).toString()
    if (canCheckHttpUrl(devUrl) && await isHttpUrlReachable(new URL('/', devBaseUrl).toString())) return devUrl
  }

  return new URL(pathWithQuery, await getEmbeddedWebServerUrl()).toString()
}

function loadAppWindow(window: BrowserWindow, pathWithQuery = '/'): void {
  const url = getAppWindowUrl(pathWithQuery)
  window.loadURL(url).catch((err) => {
    // A reload or redirect during the first load rejects with ERR_ABORTED
    // even though the dev server is up; only an unreachable server falls back.
    if ((err as { code?: string } | null)?.code === 'ERR_ABORTED') return
    if (!isCloudMode && IS_DEV) {
      loadProductionWeb(window, pathWithQuery)
    }
  })
}

function buildCodeWorkbenchPath(options: { projectId?: string; workspacePath?: string } = {}): string {
  const projectPath = options.projectId ? `/(app)/projects/${encodeURIComponent(options.projectId)}` : '/(app)'
  const params = new URLSearchParams({ tab: 'ide' })
  if (options.workspacePath) params.set('workspacePath', options.workspacePath)
  return `${projectPath}?${params.toString()}`
}

function buildCodeWorkbenchChatPath(options: { projectId: string; workspacePath?: string }): string {
  const params = new URLSearchParams({ tab: 'chat-fullscreen', embed: 'ide' })
  if (options.workspacePath) params.set('workspacePath', options.workspacePath)
  return `/projects/${encodeURIComponent(options.projectId)}?${params.toString()}`
}

function openNewWindow(): void {
  loadAppWindow(windowManager.createAppWindow())
}

// E2E only: lets Playwright open a second app window, which can't be done
// through the native menu.
if (process.env.SHOGO_E2E === '1') {
  ;(globalThis as { __shogoE2E?: { openNewWindow: () => void } }).__shogoE2E = { openNewWindow }
}

async function openCodeWorkbenchWindow(
  options: { projectId?: string; workspacePath?: string } = {},
  ownerWindow?: BrowserWindow | null,
): Promise<{ ok: true; windowId: number; url: string } | { ok: false; error: string }> {
  if (!options.projectId) return { ok: false, error: 'project-id-required' }
  const { openIdeWindow } = await loadIde()
  return openIdeWindow(
    options.projectId,
    () => windowManager.createCodeWorkbenchWindow(options),
    {
      workspacePath: options.workspacePath,
      ownerWindowId: ownerWindow?.id,
      chatUrl: await getEmbeddableAppWindowUrl(buildCodeWorkbenchChatPath({
        projectId: options.projectId,
        workspacePath: options.workspacePath,
      })),
    },
  )
}

function parseCodeWorkbenchOptionsFromUrl(rawUrl: string): { projectId?: string; workspacePath?: string } | null {
  try {
    const url = new URL(rawUrl)
    const parts = url.pathname.split('/').filter(Boolean)
    const projectIndex = parts.indexOf('projects')
    const encodedProjectId = projectIndex >= 0 ? parts[projectIndex + 1] : undefined
    if (!encodedProjectId) return null
    const workspacePath = url.searchParams.get('workspacePath') ?? undefined
    return { projectId: decodeURIComponent(encodedProjectId), workspacePath }
  } catch {
    return null
  }
}

function getActiveCodeWorkbenchOptions(): { projectId?: string; workspacePath?: string } | null {
  const focusedRecord = windowManager.getFocusedWindowRecord()
  if (focusedRecord?.codeWorkbench?.projectId) return focusedRecord.codeWorkbench

  const focusedUrl = focusedRecord?.browserWindow.webContents.getURL()
  const focusedOptions = focusedUrl ? parseCodeWorkbenchOptionsFromUrl(focusedUrl) : null
  if (focusedOptions?.projectId) return focusedOptions

  const primaryUrl = windowManager.getPrimaryWindow()?.webContents.getURL()
  return primaryUrl ? parseCodeWorkbenchOptionsFromUrl(primaryUrl) : null
}

function openActiveCodeWorkbenchFromMenu(): void {
  const options = getActiveCodeWorkbenchOptions()
  if (!options?.projectId) {
    const win = BrowserWindow.getFocusedWindow() ?? windowManager.getPrimaryWindow()
    const dialogOptions = {
      type: 'info' as const,
      message: 'Open a project first',
      detail: 'Shogo IDE opens the workspace for the project currently selected in Shogo.',
      buttons: ['OK'],
    }
    if (win) void dialog.showMessageBox(win, dialogOptions)
    else void dialog.showMessageBox(dialogOptions)
    return
  }

  const ownerWindow = BrowserWindow.getFocusedWindow() ?? windowManager.getPrimaryWindow()
  void openCodeWorkbenchWindow(options, ownerWindow).then((result) => {
    if (!result.ok) {
      const win = BrowserWindow.getFocusedWindow() ?? windowManager.getPrimaryWindow()
      const dialogOptions = {
        type: 'error' as const,
        message: 'Could not open Shogo IDE',
        detail: result.error,
        buttons: ['OK'],
      }
      if (win) void dialog.showMessageBox(win, dialogOptions)
      else void dialog.showMessageBox(dialogOptions)
    }
  })
}

function buildDockMenu(): void {
  if (process.platform !== 'darwin' || !app.dock) return
  app.dock.setMenu(Menu.buildFromTemplate([
    {
      label: 'New Window',
      click: () => { openNewWindow() },
    },
  ]))
}

function buildAppMenu(): void {
  const config = readConfig()
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{
      label: app.name,
      submenu: [
        { role: 'about' as const },
        { type: 'separator' as const },
        { role: 'services' as const },
        { type: 'separator' as const },
        { role: 'hide' as const },
        { role: 'hideOthers' as const },
        { role: 'unhide' as const },
        { type: 'separator' as const },
        { role: 'quit' as const },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CmdOrCtrl+N',
          click: () => { openNewWindow() },
        },
        {
          label: 'Open Shogo IDE',
          click: () => { openActiveCodeWorkbenchFromMenu() },
        },
        { type: 'separator' },
        {
          label: config.mode === 'cloud' ? 'Switch to Local Mode' : 'Switch to Cloud Mode',
          click: () => {
            const newMode = config.mode === 'cloud' ? 'local' : 'cloud'
            writeConfig({ mode: newMode })
            app.relaunch()
            app.exit(0)
          },
        },
        { type: 'separator' },
        process.platform === 'darwin'
          ? { role: 'close' as const }
          : { role: 'quit' as const },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        {
          label: 'New Window',
          click: () => { openNewWindow() },
        },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        ...(process.platform === 'darwin' ? [
          { type: 'separator' as const },
          { role: 'front' as const },
        ] : [
          { role: 'close' as const },
        ]),
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Documentation',
          click: () => { shell.openExternal('https://docs.shogo.ai') },
        },
        {
          label: "What's New",
          click: () => { shell.openExternal('https://docs.shogo.ai/changelog') },
        },
        { type: 'separator' },
        {
          label: 'Repair Local Database...',
          click: () => { void repairLocalDatabaseInteractive() },
        },
        {
          label: 'Report Bug...',
          click: () => {
            windowManager.focusAndNavigatePrimaryWindow('/settings?tab=support')
          },
        },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function mediaAccessDeps() {
  return {
    platform: process.platform,
    getMediaAccessStatus: (type: 'microphone' | 'camera') => systemPreferences.getMediaAccessStatus(type),
    askForMediaAccess: (type: 'microphone' | 'camera') => systemPreferences.askForMediaAccess(type),
  }
}

function checkMicAccess(): Promise<MicAccess> {
  return ensureMicAccess(mediaAccessDeps())
}

/** Every OS grant a getUserMedia request needs: the mic for audio, the camera for video. */
async function checkCaptureAccess(mediaTypes: string[] | undefined): Promise<boolean> {
  const wantsAudio = !mediaTypes || mediaTypes.includes('audio')
  const wantsVideo = !!mediaTypes?.includes('video')
  if (wantsAudio && (await checkMicAccess()) !== 'granted') {
    console.warn('[Desktop] microphone access not granted; denying media request')
    return false
  }
  if (wantsVideo && (await ensureMediaAccess(mediaAccessDeps(), 'camera')) !== 'granted') {
    console.warn('[Desktop] camera access not granted; denying media request')
    return false
  }
  return true
}

/**
 * Pick what to share for getDisplayMedia (huddle screen share). macOS 15+
 * shows the system picker instead; elsewhere we offer the displays.
 */
async function pickDisplaySource(): Promise<Electron.DesktopCapturerSource | null> {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
  if (sources.length <= 1) return sources[0] ?? null
  const parent = BrowserWindow.getFocusedWindow()
  const options = {
    type: 'question' as const,
    message: 'Share which screen?',
    buttons: [...sources.map((s, i) => s.name || `Screen ${i + 1}`), 'Cancel'],
    cancelId: sources.length,
    defaultId: 0,
  }
  const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
  return sources[response] ?? null
}

function osPermissionDeps(): OsPermissionDeps {
  return {
    platform: process.platform,
    homeDir: os.homedir(),
    isTrustedAccessibilityClient: (prompt) => systemPreferences.isTrustedAccessibilityClient(prompt),
    getMediaAccessStatus: (type) => systemPreferences.getMediaAccessStatus(type),
    askForMicrophoneAccess: () => systemPreferences.askForMediaAccess('microphone'),
    triggerScreenCapturePrompt: async () => {
      // Requesting a capture source is what makes macOS show the Screen
      // Recording prompt and list Shogo under that Settings pane.
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
    },
    probeRead: async (p) => {
      await fs.promises.readdir(p)
    },
    openExternal: (url) => shell.openExternal(url),
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('media:ensure-mic', () => checkMicAccess())
  ipcMain.handle('permissions:get-status', () => getPermissionStatus(osPermissionDeps()))
  ipcMain.handle('permissions:request', async (_event, kind: unknown) => {
    if (!isPermissionKind(kind)) return { ok: false as const, error: 'unknown permission' }
    const deps = osPermissionDeps()
    const result = await requestPermission(deps, kind)
    return { ok: true as const, ...result, status: await getPermissionStatus(deps) }
  })
  ipcMain.handle('permissions:open-settings', async (_event, kind: unknown) => {
    if (!isPermissionKind(kind)) return { ok: false }
    return { ok: await openPermissionSettings(osPermissionDeps(), kind) }
  })
  ipcMain.handle('permissions:list-local-apps', () =>
    listLocalApps({
      platform: process.platform,
      homeDir: os.homedir(),
      exists: (p) => fs.promises.access(p).then(() => true, () => false),
    }),
  )
  ipcMain.handle('dictation:get-config', () => readConfig().dictation)
  ipcMain.handle('dictation:set-config', async (_event, patch: unknown) => {
    const current = readConfig().dictation
    const next = normalizeDictationConfig(patch, current)
    writeConfig({ dictation: next })
    await (await loadDictation()).applyConfig(next)
    return { ok: true as const, config: next }
  })
  ipcMain.handle('dictation:hotkey-state', async () => {
    const { fnAvailable } = (await loadDictation()).getState()
    return { fnAvailable }
  })
  ipcMain.handle('dictation:deliver-text', async (_event, text: unknown) =>
    (await loadDictation()).deliverText(typeof text === 'string' ? text : ''),
  )
  ipcMain.handle('permissions:relaunch', () => {
    app.relaunch()
    app.exit(0)
  })
  // SHO-60: the local API's own recovery surface. Before this the only way back
  // from a wedged/dead API was quitting and relaunching the whole app.
  ipcMain.handle('local-server:restart-now', () => restartLocalApiNow())
  ipcMain.handle('local-server:open-log', () => openApiCrashLog())
  ipcMain.handle('media:open-mic-settings', async () => {
    if (process.platform !== 'darwin') return { ok: false }
    await shell.openExternal(MAC_MIC_SETTINGS_URL)
    return { ok: true }
  })
  ipcMain.handle('get-app-mode', () => readConfig().mode)
  ipcMain.handle('get-app-config', () => readConfig())
  // SHO-203: the machine-level limits an agent runtime reads from
  // host-limits.json. Settings owns the command budget, and writing the file
  // here (rather than at spawn) is what makes a change land on a running app.
  ipcMain.handle('get-host-runtime-config', () =>
    hostRuntimeView(readConfig().hostRuntime, totalSystemMemMB()),
  )
  ipcMain.handle('set-host-runtime-config', (_event, patch: unknown) => {
    const totalMemMB = totalSystemMemMB()
    try {
      const current = readConfig().hostRuntime
      const requested = (typeof patch === 'object' && patch !== null ? patch : {}) as {
        execMemoryMB?: unknown
      }
      const next = {
        ...current,
        execMemoryMB:
          'execMemoryMB' in requested
            ? normalizeExecMemoryMB(requested.execMemoryMB)
            : current.execMemoryMB,
      }
      writeConfig({ hostRuntime: next })
      writeHostLimits(getDataDir(), buildHostLimits(next.execMemoryMB, totalMemMB))
      return { ok: true as const, config: hostRuntimeView(next, totalMemMB) }
    } catch (err) {
      writeLogSync('ERROR', '[Desktop] set-host-runtime-config failed:', err)
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
        config: hostRuntimeView(readConfig().hostRuntime, totalMemMB),
      }
    }
  })
  ipcMain.handle('set-island-config', (_event, patch: unknown) => {
    if (!islandWindow) return { ok: false, error: 'Island is unavailable', config: readConfig().island }
    const result = islandWindow.updateConfig(patch)
    // The tray shows "Show Island", so a change made in Settings has to reach it.
    if (result.ok) refreshTray()
    return result
  })
  ipcMain.handle('code-workbench:open', (event, options?: { projectId?: string; workspacePath?: string }) => {
    return openCodeWorkbenchWindow(options ?? {}, windowManager.getWindowForWebContents(event.sender))
  })

  // A local `file://` share in the viewer: show it in Finder (Explorer on
  // Windows) or open it with the OS's default app. Main does not trust the
  // renderer's path — it resolves it to a real regular file first, and a file
  // the OS would run is revealed in its folder instead of launched.
  ipcMain.handle('file:reveal', (_event, filePath: string) => revealLocalFile(filePath, shell))

  ipcMain.handle('file:open', (_event, filePath: string) => openLocalFile(filePath, shell))

  // On-demand local-database repair, surfaced from the support/settings UI.
  // Detects failed migrations, confirms with the user, then backs up,
  // clears the failed row(s), and relaunches. Returns a status the
  // renderer can use to show a toast (the relaunch case never returns).
  ipcMain.handle('repair-database', async () => {
    try {
      await repairLocalDatabaseInteractive()
      return { ok: true as const }
    } catch (err) {
      writeLogSync('ERROR', '[Desktop] repair-database IPC failed:', err)
      return { ok: false as const, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('set-app-mode', (_event, mode: 'local' | 'cloud') => {
    writeConfig({ mode })
    app.relaunch()
    app.exit(0)
  })

  // Folder picker for "external" (VS Code-style) projects. Bound to a
  // single visible window so the OS sheet attaches to the right frame on
  // macOS. Returns absolute paths; the caller is responsible for POSTing
  // them to /api/local/projects/from-folders.
  ipcMain.handle('pick-folders', async (event, opts?: { multi?: boolean; defaultPath?: string }) => {
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    const properties: Array<
      'openDirectory' | 'multiSelections' | 'createDirectory' | 'showHiddenFiles'
    > = ['openDirectory', 'createDirectory']
    if (opts?.multi) properties.push('multiSelections')
    try {
      const res = win
        ? await dialog.showOpenDialog(win, { properties, defaultPath: opts?.defaultPath })
        : await dialog.showOpenDialog({ properties, defaultPath: opts?.defaultPath })
      if (res.canceled || res.filePaths.length === 0) return { ok: false as const }
      return { ok: true as const, paths: res.filePaths }
    } catch (err) {
      console.error('[Desktop] pick-folders failed:', err)
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false as const, error: message }
    }
  })

  ipcMain.handle('get-device-info', () => getDeviceInfo())
  ipcMain.handle('clipboard:write-text', (_event, text: string) => {
    const { clipboard } = require('electron') as typeof import('electron')
    clipboard.writeText(text)
    return true
  })
  ipcMain.handle('clipboard:read-text', () => {
    const { clipboard } = require('electron') as typeof import('electron')
    return clipboard.readText()
  })

  // Cloud sign-in: drive the same poll-based device flow the CLI uses
  // (see runCloudSignIn() above). We open the system browser pointed at
  // /auth/cli-link, poll cloud /api/cli/login/poll until approved or
  // cancelled, then PUT the minted key into local /api/local/shogo-key.
  // The renderer's `cloud-login-result` IPC fires exactly once.
  // Pass `{ workspaceId }` to pre-select a workspace on the bridge picker.
  ipcMain.handle('start-cloud-login', async (_event, opts?: { workspaceId?: string }) => {
    try {
      return await runCloudSignIn(opts)
    } catch (err) {
      console.error('[Desktop] start-cloud-login failed:', err)
      return { ok: false, error: (err as Error)?.message || 'Failed to start cloud login' }
    }
  })

  // Cancel an in-progress sign-in (the user closed the browser tab and
  // wants to try a different workspace, etc.). Idempotent — no-op when
  // nothing is in flight.
  ipcMain.handle('cancel-cloud-login', () => {
    if (!activeCloudSignIn) return { ok: true, cancelled: false }
    activeCloudSignIn.abort.abort()
    return { ok: true, cancelled: true }
  })

  ipcMain.handle('sign-out-cloud', async () => {
    try {
      const res = await fetch(`${getApiUrl()}/api/local/cloud-login/signout`, { method: 'POST' })
      const body = (await res.json().catch(() => ({}))) as CloudLoginBody
      return { ok: res.ok && body?.ok !== false, error: body?.error }
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'Sign-out failed' }
    }
  })

  // Unread team chat count on the dock / taskbar icon.
  ipcMain.handle('set-badge-count', (_event, count: unknown) => {
    const n = typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.min(Math.floor(count), 9999)) : 0
    return app.setBadgeCount(n)
  })

  // Desktop notification for remote actions
  ipcMain.handle('show-remote-action-notification', (_event, title: string, body: string) => {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show()
    }
  })

  // Chat-turn-complete notification: includes session + project so a click
  // can focus the window and navigate the renderer to the right chat.
  ipcMain.handle(
    'show-chat-notification',
    (
      _event,
      args: { title: string; body: string; sessionId: string; projectId: string },
    ) => {
      if (!Notification.isSupported()) return
      const { title, body, sessionId, projectId } = args
      const n = new Notification({ title, body, silent: false })
      n.on('click', () => {
        windowManager.focusAndSendToPrimaryWindow('notification-clicked', { sessionId, projectId })
      })
      n.show()
    },
  )

  // Asks for attention on a chat message that arrived while the window is in
  // the background: bounce the dock (macOS) or flash the taskbar button
  // (Windows). The renderer picks the mode from this device's settings.
  ipcMain.handle(
    'request-attention',
    (
      event,
      args: { dockBounce?: 'off' | 'once' | 'until-focused'; flashTaskbar?: boolean } | undefined,
    ) => {
      const window = windowManager.getWindowForWebContents(event.sender)
      if (!window || window.isFocused()) return { ok: true, attention: false }
      let attention = false
      const bounce = args?.dockBounce ?? 'off'
      if (process.platform === 'darwin' && app.dock && bounce !== 'off') {
        app.dock.bounce(bounce === 'until-focused' ? 'critical' : 'informational')
        attention = true
      }
      if (process.platform === 'win32' && args?.flashTaskbar) {
        window.flashFrame(true)
        window.once('focus', () => window.flashFrame(false))
        attention = true
      }
      return { ok: true, attention }
    },
  )

  // Source of truth for renderer inactivity detection on desktop —
  // document.hasFocus() is unreliable when another app is foregrounded on
  // macOS, so we defer to BrowserWindow.isFocused().
  ipcMain.handle('get-window-focused', (event) => {
    const window = windowManager.getWindowForWebContents(event.sender)
    return !!window && window.isFocused()
  })

  // --- Bug report / log sharing ---

  ipcMain.handle('capture-screenshot', async (event) => {
    const window = windowManager.getWindowForWebContents(event.sender)
    if (!window) return { ok: false, error: 'No sender window available' }
    try {
      const image = await window.webContents.capturePage()
      return { ok: true, base64: image.toPNG().toString('base64') }
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'Screenshot capture failed' }
    }
  })

  ipcMain.handle('export-bug-report', async (_event, payload: BugReportPayload) => {
    try {
      const { buildBugReportZip } = await loadBugReport()
      const bundle = buildBugReportZip(payload)
      const result = await dialog.showSaveDialog({
        title: 'Save Bug Report',
        defaultPath: bundle.filename,
        filters: [{ name: 'Zip Archive', extensions: ['zip'] }],
      })
      if (result.canceled || !result.filePath) {
        return { ok: false, error: 'Cancelled' }
      }
      fs.writeFileSync(result.filePath, bundle.zipBuffer)
      return { ok: true, path: result.filePath }
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'Export failed' }
    }
  })

  ipcMain.handle('submit-bug-report', async (_event, payload: BugReportPayload) => {
    try {
      const config = readConfig()
      const { buildBugReportZip, submitToDiscord, submitToGitHub } = await loadBugReport()
      const bundle = buildBugReportZip(payload)
      const results: { discord?: { ok: boolean; error?: string }; github?: { ok: boolean; error?: string; issueUrl?: string } } = {}

      if (config.bugReport?.discordWebhookUrl) {
        results.discord = await submitToDiscord(config.bugReport.discordWebhookUrl, payload, bundle)
      }

      if (config.bugReport?.githubRepo && config.bugReport?.githubToken) {
        results.github = await submitToGitHub(config.bugReport.githubRepo, config.bugReport.githubToken, payload)
      }

      if (!results.discord && !results.github) {
        return { ok: false, error: 'No submission targets configured. Use "Export" to save locally.' }
      }

      const anyFailed = (results.discord && !results.discord.ok) || (results.github && !results.github.ok)
      if (anyFailed) {
        const errors = [results.discord?.error, results.github?.error].filter(Boolean).join('; ')
        return { ok: false, error: errors }
      }
      return { ok: true, ...results }
    } catch (err) {
      return { ok: false, error: (err as Error)?.message || 'Submission failed' }
    }
  })

  ipcMain.handle('get-bug-report-config', () => {
    const config = readConfig()
    return {
      hasDiscord: !!config.bugReport?.discordWebhookUrl,
      hasGitHub: !!(config.bugReport?.githubRepo && config.bugReport?.githubToken),
      maxLogLines: config.bugReport?.maxLogLines ?? 500,
    }
  })

  ipcMain.handle('set-bug-report-config', (_event, bugReport: { discordWebhookUrl?: string; githubRepo?: string; githubToken?: string; maxLogLines?: number }) => {
    const current = readConfig()
    writeConfig({ bugReport: { ...current.bugReport, ...bugReport } })
    return { ok: true }
  })

  ipcMain.handle('get-system-info', async () => (await loadBugReport()).collectSystemInfo())

  // ---------------------------------------------------------------------
  // External preview: Electron WebContentsView overlay
  // ---------------------------------------------------------------------
  //
  // For projects with `workingMode === 'external'` we let users embed a
  // real Chromium view of their own dev server. The view lives in
  // `preview-views.ts` as a per-project registry; main.ts is the IPC
  // bridge between the renderer (React layout) and that registry.
  //
  // Bounds are pushed by the renderer in window-local CSS pixels; we pass
  // them straight through because `WebContentsView.setBounds` operates in
  // the same coordinate space as the host BrowserWindow.

  ipcMain.handle(
    'preview:open',
    (event, args: { projectId: string; url: string; allowNonLocal?: boolean }) => {
      const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
      if (!win) return { ok: false, error: 'no-window' }
      return openPreview(args?.projectId, args?.url, win, {
        allowNonLocal: !!args?.allowNonLocal,
      })
    },
  )

  ipcMain.handle('preview:close', (event, args: { projectId: string }) => {
    if (!args?.projectId) return { ok: false, error: 'project-id-required' }
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    closePreview(win.id, args.projectId)
    return { ok: true }
  })

  ipcMain.handle('preview:set-bounds', (event, args: { projectId: string; bounds: PreviewBounds }) => {
    if (!args?.projectId || !args?.bounds) return { ok: false }
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    setPreviewBounds(win.id, args.projectId, args.bounds)
    return { ok: true }
  })

  ipcMain.handle('preview:set-visible', (event, args: { projectId: string; visible: boolean }) => {
    if (!args?.projectId) return { ok: false }
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    setPreviewVisible(win.id, args.projectId, !!args.visible)
    return { ok: true }
  })

  ipcMain.handle('preview:capture', async (event, args: { projectId: string }) => {
    if (!args?.projectId) return null
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return null
    return capturePreview(win.id, args.projectId)
  })

  ipcMain.handle('preview:reload', (event, args: { projectId: string }) => {
    if (!args?.projectId) return { ok: false, error: 'project-id-required' }
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    reloadPreview(win.id, args.projectId)
    return { ok: true }
  })

  ipcMain.handle('preview:go-back', (event, args: { projectId: string }) => {
    if (!args?.projectId) return { ok: false, error: 'project-id-required' }
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    goBackPreview(win.id, args.projectId)
    return { ok: true }
  })

  ipcMain.handle('preview:go-forward', (event, args: { projectId: string }) => {
    if (!args?.projectId) return { ok: false, error: 'project-id-required' }
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return { ok: false, error: 'no-window' }
    goForwardPreview(win.id, args.projectId)
    return { ok: true }
  })

  ipcMain.handle('preview:get-state', (event, args: { projectId: string }) => {
    if (!args?.projectId) return null
    const win = windowManager.getWindowForWebContentsOrFocused(event.sender)
    if (!win) return null
    return getPreviewState(win.id, args.projectId)
  })

  onPreviewEvent((ev) => {
    windowManager.sendToWindow(ev.windowId, 'preview:event', ev)
  })
}

function createWindow(): void {
  loadAppWindow(windowManager.createPrimaryWindow())
}

function loadProductionWeb(window: BrowserWindow, pathWithQuery = '/'): void {
  const webDir = getWebDir()
  const indexPath = path.join(webDir, 'index.html')

  if (!fs.existsSync(indexPath)) {
    console.error(`[Desktop] Web build not found at ${indexPath}`)
    window.loadURL('data:text/html,<h1>Web build not found</h1><p>Run expo export --platform web first.</p>')
    return
  }

  window.loadURL(new URL(pathWithQuery, 'shogo://app').toString())
}

function registerProtocol(): void {
  protocol.handle('shogo', (request) => {
    const webDir = getWebDir()
    const urlPath = new URL(request.url).pathname

    const decision = routeShogoRequest(urlPath, webDir, (p) => {
      try {
        return fs.statSync(p).isFile()
      } catch {
        return false
      }
    })

    switch (decision.kind) {
      case 'file':
        return net.fetch(`file://${decision.absolutePath}`)
      case 'spa-fallback':
        return net.fetch(`file://${decision.absolutePath}`)
      case 'not-found':
        console.warn(`[Desktop] shogo:// 404 for missing static asset: /${decision.urlPath}`)
        return new Response(`Not Found: /${decision.urlPath}`, {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        })
    }
  })
}

/** Thin Electron-side wrapper around the pure check in `web-bundle.ts`. */
function verifyWebBundleIntegrity(): { ok: true } | { ok: false; missing: string[] } {
  return verifyWebBundleIntegrityPure(getWebDir(), (p) => {
    try {
      const st = fs.statSync(p)
      return { exists: true, isFile: st.isFile(), size: st.size }
    } catch {
      return { exists: false, isFile: false, size: 0 }
    }
  })
}

function isTrustedMediaOrigin(url: string): boolean {
  return isTrustedAppOrigin(url, permissionOptions())
}

/** Static inputs for the permission decision, re-read on every request so a
 *  cloud-mode switch or a dev URL change takes effect without a restart. */
function permissionOptions(): TrustedOriginOptions {
  return {
    isDev: IS_DEV,
    devUrl: process.env.DESKTOP_DEV_URL,
    cloudUrl: isCloudMode ? getCloudUrl() : undefined,
  }
}

/** Origin the renderer is actually served from. Packaged builds use `shogo://app`;
 *  `IS_DEV` loads Metro at DESKTOP_DEV_URL (default http://localhost:8081). */
function rendererCorsOrigin(): string {
  if (!IS_DEV) return 'shogo://app'
  try {
    return new URL(process.env.DESKTOP_DEV_URL || 'http://localhost:8081').origin
  } catch {
    return 'http://localhost:8081'
  }
}

function setupSessionHandlers(): void {
  const apiOrigin = getApiUrl()
  const appOrigin = rendererCorsOrigin()
  const ses = session.defaultSession

  // Allow microphone (and other media) requests only from our own app
  // origins. Without an explicit handler, Electron's default is to deny
  // permission requests from non-standard schemes like `shogo://`, which
  // is why getUserMedia silently fails in the packaged macOS build.
  // `fullscreen` is granted for the same origins: a video's native fullscreen
  // control, the huddle window and IDE zen mode all request it, and a denial
  // rejects the promise with nothing on screen (SHO-262). Everything else is
  // still denied.
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = details?.requestingUrl || webContents.getURL()
    const decision = decidePermission(permission, requestingUrl, permissionOptions())
    if (decision === 'media') {
      const mediaTypes = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes
      // Mic and camera requests must also clear the macOS TCC gate (prompting once).
      void checkCaptureAccess(mediaTypes).then(callback)
      return
    }
    if (decision === 'allow') {
      callback(true)
      return
    }
    if (permission === 'media') {
      console.warn(`[Desktop] denying ${permission} request from untrusted origin: ${requestingUrl}`)
    }
    callback(false)
  })

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    // `requestingOrigin` is empty for some non-standard schemes, so fall back to
    // the request's URL and then to the frame itself before denying.
    const url = requestingOrigin || details?.requestingUrl || webContents?.getURL?.() || ''
    return decidePermission(permission, url, permissionOptions()) !== 'deny'
  })

  ses.setDisplayMediaRequestHandler((request, callback) => {
    const requestingUrl = request.frame?.url || request.securityOrigin
    if (!isTrustedMediaOrigin(requestingUrl) || !request.videoRequested) {
      console.warn(`[Desktop] denying display capture from ${requestingUrl}`)
      callback({})
      return
    }
    void pickDisplaySource()
      .then((source) => {
        if (!source) return callback({})
        callback({ video: source, ...(request.audioRequested && process.platform === 'win32' ? { audio: 'loopback' as const } : {}) })
      })
      .catch((err) => {
        console.warn('[Desktop] display capture failed:', (err as Error).message)
        callback({})
      })
  }, { useSystemPicker: true })

  ses.webRequest.onBeforeSendHeaders(
    { urls: [`${apiOrigin}/*`] },
    (details, callback) => {
      ses.cookies.get({ url: apiOrigin })
        .then((cookies) => {
          const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ')
          const headers = { ...details.requestHeaders }
          if (cookieStr) {
            headers['Cookie'] = cookieStr
          }
          callback({ requestHeaders: headers })
        })
        .catch(() => callback({ requestHeaders: details.requestHeaders }))
    }
  )

  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders }

    const isApiOrigin = details.url.startsWith(apiOrigin)
    // Direct agent-runtime ports (e.g. http://localhost:<agentPort>/agent/
    // workspace/download/...) echo back `ALLOWED_ORIGINS[0]` (http://localhost:3000)
    // for our `shogo://app` origin, so credentialed fetches — chat image
    // copy/download — are CORS-blocked even though the <img> renders fine.
    // Rewrite the CORS headers here so those fetches succeed regardless of the
    // runtime's own CORS config.
    const isLocalAgent =
      !isApiOrigin && /^https?:\/\/(localhost|127\.0\.0\.1):\d+/i.test(details.url)

    if (isApiOrigin || isLocalAgent) {
      // Must match the renderer origin. Overwriting with `shogo://app` while
      // IS_DEV serves Metro from http://localhost:8081 CORS-blocks every
      // credentialed API call (`Failed to fetch` on /api/local/api-keys).
      headers['Access-Control-Allow-Origin'] = [appOrigin]
      headers['Access-Control-Allow-Credentials'] = ['true']
      headers['Access-Control-Allow-Methods'] = ['GET,POST,PUT,PATCH,DELETE,OPTIONS']

      // Preserve the server's `Access-Control-Allow-Headers` when present:
      // Hono's `cors()` middleware reflects the request's
      // `Access-Control-Request-Headers`, so the API already echoes back any
      // custom header the renderer sends (`X-Chat-Session-Id`, `X-Session-Id`,
      // `x-client-version`, `x-sync-version`, …). Overwriting it with a static
      // list silently broke preflights as soon as we added new headers — see
      // the 1.7.15 chat regression where `x-chat-session-id` was rejected.
      // Fall back to a permissive default only if the server didn't send one.
      const hasAllowHeaders =
        (headers['Access-Control-Allow-Headers']?.length ?? 0) > 0 ||
        (headers['access-control-allow-headers']?.length ?? 0) > 0
      if (!hasAllowHeaders) {
        headers['Access-Control-Allow-Headers'] = ['Content-Type,Authorization,X-Requested-With']
      }
    }

    // Packaged `shogo://` is cross-site to http://localhost:API, so cookies
    // need SameSite=None; Secure. IS_DEV is same-site localhost HTTP — leave
    // the server's Lax cookies alone (`Secure` would be ignored or dropped).
    if (isApiOrigin && !IS_DEV) {
      const setCookies = headers['Set-Cookie'] || headers['set-cookie']
      if (setCookies) {
        const rewritten = setCookies.map((cookie: string) => {
          let c = cookie.replace(/;\s*SameSite=\w+/i, '')
          c = c.replace(/;\s*Secure/i, '')
          return `${c}; SameSite=None; Secure`
        })
        headers['Set-Cookie'] = rewritten
        delete headers['set-cookie']
      }
    }

    // Cloud mode sets no CSP at all, matching the web app.
    if (!isCloudMode) {
      headers['Content-Security-Policy'] = [buildLocalCsp(apiOrigin)]
    }

    callback({ responseHeaders: headers })
  })
}

/**
 * One-time, darwin-only nudge when the workspaces dir could not be excluded
 * from Spotlight indexing (SHO-152). Shown after the window exists so it has
 * something to be modal to; the dismissal is remembered in `config.json`.
 * Headless e2e runs never see it.
 */
function maybeShowSpotlightHint(decision: WorkspacesDirDecision | null): void {
  if (process.platform !== 'darwin') return
  // Any e2e run: `SHOGO_E2E` is set to '1' by some harnesses and 'true' by
  // others, and a modal dialog would hang a headless one either way.
  if (process.env.SHOGO_E2E) return
  if (!decision?.blocked) return
  void runSpotlightHint(
    {
      workspacesDir: decision.workspacesDir,
      blocked: decision.blocked,
      detail: decision.detail,
    },
    {
      isDismissed: () => readConfig().spotlightHintDismissed,
      rememberDismissed: () => {
        try {
          writeConfig({ spotlightHintDismissed: true })
        } catch {
          // Best-effort: worst case the hint shows again next launch.
        }
      },
      openSettings: () => {
        void shell.openExternal(SPOTLIGHT_SETTINGS_URL)
      },
      ask: async ({ message, detail, buttons }) => {
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message,
          detail,
          buttons,
          defaultId: 0,
          cancelId: buttons.length - 1,
          noLink: true,
        })
        return response
      },
    },
  ).catch(() => {
    // The hint is advisory; never let it interfere with startup.
  })
}

app.whenReady().then(async () => {
  const config = readConfig()
  isCloudMode = config.mode === 'cloud'

  // Tag Sentry events with the stable per-install device id now that
  // `readConfig()` has materialised it. Done here (not inside
  // `initSentry()`) because `app.getPath('userData')` is only reliably
  // resolvable once Electron is ready, and `readConfig()` reads from
  // that path. No-op when Sentry was never initialised.
  setSentryDeviceTag(config.deviceId)

  console.log(`[Desktop] Starting in ${isCloudMode ? 'cloud' : 'local'} mode`)

  registerProtocol()

  // Integrity-check the on-disk web bundle BEFORE we open a window pointed
  // at it. The build-time sync (`apps/desktop/scripts/sync-web.mjs`) is
  // the primary guard against shipping an incomplete `resources/web/`; this
  // is the belt-and-suspenders runtime guard for installs that bypassed it
  // (older releases, partial copies, disk corruption). Without it a missing
  // `vs/loader.js` would surface as an opaque "IDE editor stuck on Loading…"
  // — see `registerProtocol()` above and `BUILD.md` for the full history.
  // In dev mode the renderer is served by `expo start --web` over HTTP, so
  // `resources/web/` is irrelevant and the check is skipped.
  if (!IS_DEV && !isCloudMode) {
    const integrity = verifyWebBundleIntegrity()
    if (!integrity.ok) {
      writeLogSync(
        'FATAL',
        '[Desktop] resources/web/ is missing required assets:',
        integrity.missing,
      )
      try {
        dialog.showErrorBox(
          'Shogo install is incomplete',
          'The Shogo app bundle is missing required web assets and will now exit.\n\n' +
            `Missing files (relative to resources/web/):\n  - ${integrity.missing.join('\n  - ')}\n\n` +
            'This usually means the package was built without running ' +
            '`apps/desktop/scripts/sync-web.mjs`. Reinstall the app from a ' +
            'fresh download, or rebuild from source per apps/desktop/BUILD.md.\n\n' +
            `Logs: ${logFile}`,
        )
      } catch {
        // Headless / no-display fallback — we've already FATAL-logged above.
      }
      app.quit()
      return
    }
  }

  registerIpcHandlers()
  const recording = await loadRecording()
  recording.setRecordingWindowResolver(() => windowManager.getPrimaryWindow())
  recording.registerRecordingIpcHandlers()
  // Local-mode filesystem fast-path: lets the IDE renderer skip the HTTP
  // round-trip to agent-runtime for tree listing + file reads on managed
  // projects. Safe to register in cloud mode too — the handlers reject any
  // root that isn't under the local workspaces dir, so cloud-only sessions
  // simply never invoke them.
  registerFsIpcHandlers()
  registerFileDownloadIpcHandlers()
  registerGitIpcHandlers()
  registerRunIpcHandlers()
  registerTerminalIpcHandlers()
  registerLlmIpcHandlers()
  registerPortsIpcHandlers()
  buildAppMenu()
  buildDockMenu()

  // macOS: move the workspaces dir to `workspaces.noindex` before the API
  // server, every runtime and every terminal resolve paths against it — the
  // API receives the resulting real path as `WORKSPACES_DIR`. No-op off darwin
  // and on every launch after the first (SHO-152).
  const workspacesDecision = isCloudMode ? null : getWorkspacesDirDecision()

  const skipLocalServer = !isCloudMode && process.env.SHOGO_SKIP_LOCAL_SERVER === 'true'
  if (!isCloudMode && !skipLocalServer) {
    console.log('[Desktop] Starting local server...')
    try {
      // Start the terminal exec server for agent -> visible terminal commands
      const terminalExecUrl = await startTerminalExecServer()
      process.env.TERMINAL_EXEC_URL = terminalExecUrl
      process.env.TERMINAL_EXEC_TOKEN = getTerminalExecToken()
      await startLocalServer()
    } catch (err) {
      writeLogSync('FATAL', '[Desktop] Failed to start local server:', err)

      if (err instanceof DatabaseRecoveryError) {
        const handled = await handleDatabaseRecovery(err)
        if (handled === 'relaunched') return
        // 'quit' / 'show-logs' falls through to app.quit().
      } else {
        // Non-DB startup failure (port conflict, missing binary, etc.):
        // surface it as a single-button error dialog before quitting so
        // users don't see a dock icon that does nothing. The message
        // intentionally points at main.log so support handoffs are
        // self-serve.
        try {
          dialog.showErrorBox(
            'Shogo could not start',
            `Shogo failed to start its local server and will now exit.\n\n` +
              `Details: ${err instanceof Error ? err.message : String(err)}\n\n` +
              `Logs are at:\n${logFile}`,
          )
        } catch {
          // If even the dialog throws (e.g. running headless under e2e
          // without a display), we've already logged the FATAL above —
          // the quit path below is still correct.
        }
      }

      app.quit()
      return
    }
    setupSessionHandlers()
  } else if (skipLocalServer) {
    console.log('[Desktop] SHOGO_SKIP_LOCAL_SERVER=true — skipping local API (e2e mode)')
    if (process.env.SHOGO_E2E_API_PORT) setExternalApiPort(Number(process.env.SHOGO_E2E_API_PORT))
  }

  // The dropdown's model is published by every window, so it has to be
  // listening before the first window exists: the renderer publishes its first
  // model as soon as it mounts, and a publish that arrived before the listener
  // would leave the menu empty until a chat changed (SHO-555).
  const trayModels = new Map<number, { model: unknown; at: number }>()
  const publishTrayModel = (): void => {
    const focused = windowManager.getFocusedWindowRecord()?.browserWindow.id
    const chosen =
      (focused !== undefined ? trayModels.get(focused) : undefined) ??
      [...trayModels.values()].sort((a, b) => b.at - a.at)[0]
    if (chosen) setTrayModel(chosen.model)
  }
  ipcMain.on('tray:update', (event, raw: unknown) => {
    const window = windowManager.getWindowForWebContents(event.sender)
    if (!window) return
    if (!trayModels.has(window.id)) {
      const windowId = window.id
      window.once('closed', () => {
        trayModels.delete(windowId)
        publishTrayModel()
      })
    }
    trayModels.set(window.id, { model: raw, at: Date.now() })
    publishTrayModel()
  })

  createWindow()
  maybeShowSpotlightHint(workspacesDecision)
  void loadDictation().then((service) => service.start(readConfig().dictation))
  islandWindow = new IslandWindow(windowManager, {
    loadApp: (window) => loadAppWindow(window, '/island'),
    ...(isCloudMode
      ? {}
      : {
          meeting: {
            getState: recording.getMeetingState,
            subscribe: recording.onMeetingStateChange,
            respond: recording.respondToMeeting,
          },
        }),
  })
  recording.setMeetingPromptPresenter(() => islandWindow?.canPresentMeetingPrompt() ?? false)
  huddleHostWindow = new HuddleHostWindow(windowManager, {
    loadApp: (window) => loadAppWindow(window, '/huddle'),
  })

  // The menu-bar item exists in both modes: the chat list it shows is the same
  // everywhere, and only Meetings is local.
  createTray({
    localMode: !isCloudMode,
    openChat: (row) => {
      void islandWindow?.openChat(row)
    },
    // Only the window that takes the new chat should create one, so this goes
    // to the primary window; a new chat made in every window would make N.
    newChat: () => {
      windowManager.focusAndSendToPrimaryWindow('tray-action', { type: 'new-chat' })
    },
    // Clearing has to reach every window: each one owns its own "unopened" set.
    clearNotifications: () => {
      windowManager.sendToAllWindows('tray-action', { type: 'clear-notifications' })
    },
    openApp: () => {
      if (windowManager.focusPrimaryWindow()) return
      // No window to focus (all closed): make the app the active app so its
      // dock icon or taskbar button is in front.
      if (process.platform === 'darwin') app.focus({ steal: true })
    },
    openSettings: () => {
      windowManager.focusAndNavigatePrimaryWindow('/settings')
    },
    ...(isCloudMode
      ? {}
      : {
          openMeetings: () => {
            windowManager.focusAndNavigatePrimaryWindow('/meetings')
          },
          setIslandEnabled: (enabled: boolean) => {
            islandWindow?.updateConfig({ enabled })
          },
        }),
  })

  if (process.env.SHOGO_E2E === '1' || process.env.PLAYWRIGHT_E2E === '1') {
    ipcMain.handle('tray:debug-menu', () => describeTrayMenuForTests())
    ipcMain.handle('tray:debug-click', (_event, label: unknown) =>
      typeof label === 'string' ? clickTrayItemForTests(label) : false,
    )
  }

  if (!isCloudMode) {
    recording.initMeetingConfig()
    startCloudLoginHeartbeat()
    void recording.startRecordingHttpBridge()
  }

  // SHOGO_UPDATER_E2E lets the update-channel Playwright spec exercise the
  // real updater IPC surface (probe, channel switch, banner status) against
  // an unpackaged `dist/main.js` build pointed at a mock feed server via
  // SHOGO_UPDATE_FEED_BASE_URL — see apps/desktop/e2e/update-channel.spec.ts.
  if (app.isPackaged || process.env.SHOGO_UPDATER_E2E === '1') {
    initAutoUpdater()
  } else {
    // In dev mode, register no-op handlers so the renderer doesn't crash
    // when it invokes update-related IPC (initAutoUpdater registers these
    // only in packaged builds).
    ipcMain.handle('get-update-status', () => ({ status: 'idle', releaseName: null, availableVersion: null, channel: 'stable' }))
    ipcMain.handle('get-update-channel', () => ({ channel: 'stable' }))
    ipcMain.handle('set-update-channel', () => ({ ok: false, error: 'Updates disabled in dev mode' }))
    ipcMain.handle('check-for-updates', () => ({ ok: false, error: 'Updates disabled in dev mode' }))
    ipcMain.handle('download-update', () => ({ ok: false, error: 'Updates disabled in dev mode' }))
    ipcMain.handle('dismiss-update', () => ({ ok: true }))
    ipcMain.handle('install-update', () => ({ ok: false, error: 'Updates disabled in dev mode' }))
    ipcMain.handle('cancel-idle-restart', () => ({ ok: true, cancelled: false }))
    ipcMain.handle('get-live-activity', async () => {
      const activity = await readLiveActivity()
      return { ok: true, activity, total: liveActivityTotal(activity) }
    })
    ipcMain.handle('get-interrupted-notice', () => ({ notice: null }))
    ipcMain.handle('dismiss-interrupted-notice', () => ({ ok: true }))
  }

  // The one line the last deliberate stop owes the person who chose it (SHO-181).
  loadInterruptedNotice()
  app.on('activate', () => {
    if (!windowManager.hasWindows()) {
      createWindow()
    } else {
      // The always-visible island panel makes macOS think the app already has
      // a visible window, so it no longer restores a minimized one itself.
      windowManager.focusPrimaryWindow()
    }
  })

  // Offline-resilient chat, sleep/wake tier: a laptop suspend can outlast
  // both the agent loop's fast inference-retry budget AND its connectivity
  // park polling by a wide margin (backoff caps at 15s; a lid-closed nap is
  // often 8+ hours). The park loop and the renderer's own reconnect polls
  // (`ChatPanel`'s offline send-queue drain, `auto-resuming-fetch`) will
  // eventually notice on their own timers, but "eventually" after a long
  // sleep means minutes of dead air before the first post-wake probe fires.
  // `powerMonitor.on('resume', ...)` fires immediately when the OS wakes,
  // so we forward it to every renderer to force an immediate probe/retry
  // instead of waiting out normal backoff. See `onSystemResume` in
  // `preload.ts`.
  powerMonitor.on('resume', () => {
    console.log('[Desktop] System resumed from sleep — notifying renderers to re-probe connectivity')
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('system-resume')
    }
  })
  powerMonitor.on('suspend', () => {
    console.log('[Desktop] System suspending')
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('system-suspend')
    }
  })
})

app.on('window-all-closed', () => {
  app.quit()
})

let isQuitting = false

/**
 * The Quit gate (SHO-181).
 *
 * Quitting kills every live agent run exactly as an update restart does, and the
 * tray/menu Quit did it without a word. So Quit asks first, before anything is
 * torn down — Cancel has to leave the app exactly as it was.
 *
 * `quitGateResolved` lets the second pass through: a decision of "quit" re-enters
 * `app.quit()`, which fires this handler again.
 */
let quitGateResolved = false
let quitGatePending = false
let quitWhileIdle: IdleRestart | null = null

async function decideQuitWithLiveWork(): Promise<'proceed' | 'cancel' | 'waiting'> {
  const activity = await readLiveActivity().catch(() => null)
  if (liveActivityTotal(activity) === 0) return 'proceed'

  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['Quit When Idle', 'Quit Now', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    message: `${describeLiveActivity(activity)}. Quit Shogo?`,
    detail:
      'Quit When Idle lets the running agent work finish before the app closes. Quitting now stops it — it resumes automatically on the next launch.',
  })

  if (response === 2) {
    console.log('[Desktop] Quit cancelled — live work keeps running')
    // A previous "Quit When Idle" may still be holding automatic starts.
    await quitWhileIdle?.cancel()
    return 'cancel'
  }
  if (response === 1) {
    console.log('[Desktop] Quit now chosen with live work')
    await quitWhileIdle?.cancel()
    recordLastQuit('quit', activity)
    return 'proceed'
  }

  // The same drain-and-wait loop the update banner runs, ended by a quit instead.
  if (!quitWhileIdle) {
    quitWhileIdle = new IdleRestart({
      readActivity: async () => await readLiveActivity(),
      setDrain: async (on) => await setApiDrain(getApiUrl(), on),
      quit: () => {
        console.log('[Desktop] Nothing is running — finishing the quit')
        quitGateResolved = true
        app.quit()
      },
      log: (line) => console.log(`[Desktop] ${line}`),
    })
  }
  await quitWhileIdle.start()
  return 'waiting'
}

app.on('before-quit', (event) => {
  console.log(`[Desktop] before-quit fired, isQuitting=${isQuitting}, isCloudMode=${isCloudMode}, applyingUpdate=${getIsApplyingUpdate()}`)
  // Flush any queued SigNoz log records before exit (best-effort, never blocks).
  void shutdownSignozLogExporter().catch(() => {})
  if (isQuitting) return

  // Ask before killing live agent runs (SHO-181). Skipped when the update path
  // already asked, and in cloud mode, where nothing runs locally.
  if (!isCloudMode && !getIsApplyingUpdate() && !quitGateResolved) {
    event.preventDefault()
    if (quitGatePending) return
    quitGatePending = true
    void decideQuitWithLiveWork()
      .then((decision) => {
        quitGatePending = false
        if (decision === 'cancel') return
        // 'waiting': the idle loop calls app.quit() once the counts settle.
        if (decision === 'waiting') return
        quitGateResolved = true
        app.quit()
      })
      .catch((err) => {
        // A gate that fails must never hold the app open.
        quitGatePending = false
        console.error('[Desktop] Quit gate failed — quitting anyway:', err)
        quitGateResolved = true
        app.quit()
      })
    return
  }

  islandWindow?.destroy()
  islandWindow = null
  huddleHostWindow?.destroy()
  huddleHostWindow = null
  if (isCloudMode) {
    destroyTray()
    disposeIdeIfLoaded()
    return
  }
  isQuitting = true

  if (getIsApplyingUpdate()) {
    console.log('[Desktop] Update pending — doing fast sync cleanup, letting Squirrel handle restart')
    stopRecording()
    stopDictation()
    destroyTray()
    void disposeTerminalIpc().catch(() => {})
    disposeLlmIpcHandlers()
    disposePortsIpcHandlers()
    disposeExtensionsIfLoaded()
    disposeGitIpc()
    disposeRunIpc()
    disposeDebugIfLoaded()
    disposeIdeIfLoaded()
    if (process.platform === 'win32') {
      // Windows has no SIGTERM, so the API is *told* to stop and that request
      // needs this process to stay alive long enough to be delivered. Squirrel
      // has already spawned its installer and waits for this process to exit,
      // so a bounded wait costs nothing (SHO-181).
      event.preventDefault()
      console.log('[Desktop] Waiting up to 3s for the API to stop before the update restarts the app')
      void Promise.race([
        stopLocalServer('update').catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ]).finally(() => {
        console.log('[Desktop] Exiting app for the update')
        app.exit(0)
      })
      return
    }
    // Elsewhere the SIGTERM has already gone out and the detached child finishes
    // its shutdown on its own — do not hold Squirrel's install open for it.
    stopLocalServer('update').catch(() => {})
    return
  }

  event.preventDefault()
  console.log('[Desktop] Waiting for server cleanup before exit...')
  stopRecording()
  stopDictation()
  destroyTray()
  disposeLlmIpcHandlers()
  disposePortsIpcHandlers()
  disposeExtensionsIfLoaded()
  disposeGitIpc()
  disposeRunIpc()
  disposeDebugIfLoaded()
  disposeIdeIfLoaded()
  Promise.allSettled([disposeTerminalIpc(), stopTerminalExecServer(), stopLocalServer('quit')])
    .then(() => console.log('[Desktop] Server cleanup complete'))
    .catch((err) => console.error('[Desktop] Server cleanup error:', err))
    .finally(() => {
      console.log('[Desktop] Exiting app')
      app.exit(0)
    })
})
