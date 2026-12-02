// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { contextBridge, ipcRenderer } from 'electron'
import { AudioCaptureManager, type PcmChunkMessage } from './audio/audio-capture-manager'
import type { IslandConfig } from './island-protocol'

const portArg = process.argv.find((a) => a.startsWith('--api-port='))
const apiPort = portArg ? portArg.split('=')[1] : '39100'
// --- Recording capture pipeline (runs here, in the renderer) ----------------

interface ActiveSession {
  id: string
  audioPath: string
  manager: AudioCaptureManager
}

let activeSession: ActiveSession | null = null

/** Stable error code returned when the OS/Chromium denies microphone access. */
const MIC_PERMISSION_DENIED = 'mic_permission_denied'

function sendPcmChunk(sessionId: string, source: 'mic' | 'system', chunk: PcmChunkMessage): void {
  // Electron's `ipcRenderer.postMessage` only accepts MessagePort objects in
  // the transfer list — unlike the web MessagePort API, ArrayBuffers are NOT
  // transferable across its IPC boundary (the structured-clone copy is done
  // by the IPC layer regardless). That's fine: 100 ms of 48 kHz mono Int16
  // is ~9.6 KB per message, well below any meaningful overhead.
  ipcRenderer.postMessage('recording:pcm', {
    sessionId,
    source,
    sampleRate: chunk.sampleRate,
    channels: chunk.channels,
    bitsPerSample: chunk.bitsPerSample,
    frames: chunk.frames,
    buffer: chunk.buffer,
  })
}

async function stopActive(): Promise<void> {
  if (!activeSession) return
  try {
    await activeSession.manager.stop()
  } catch (err) {
    console.warn('[ShogoPreload] capture stop error:', err)
  }
  activeSession = null
}

async function startRecording(): Promise<{ ok: boolean; id?: string; audioPath?: string; error?: string }> {
  if (activeSession) {
    return { ok: false, error: 'already recording' }
  }

  // Ask macOS for microphone access up front (shows the system prompt the
  // first time) so a denial surfaces as a specific, actionable error.
  const micAccess = (await ipcRenderer.invoke('media:ensure-mic')) as 'granted' | 'denied' | 'restricted'
  if (micAccess !== 'granted') {
    return { ok: false, error: MIC_PERMISSION_DENIED }
  }

  const session = (await ipcRenderer.invoke('recording:start-session')) as
    | { ok: true; id: string; audioPath: string; captureSystemAudio: boolean; platform: NodeJS.Platform }
    | { ok: false; error: string }

  if (!session.ok) {
    return { ok: false, error: session.error }
  }

  const manager = new AudioCaptureManager({
    onPcm: (source, chunk) => sendPcmChunk(session.id, source, chunk),
    onError: (source, err) => {
      ipcRenderer.send('recording:source-error', {
        sessionId: session.id,
        source,
        message: err.message,
      })
    },
    onInfo: (message, data) => {
      ipcRenderer.send('recording:source-info', { sessionId: session.id, message, data })
    },
  })

  try {
    const result = await manager.start({
      sessionId: session.id,
      captureSystemAudio: session.captureSystemAudio,
      platform: session.platform,
    })
    ipcRenderer.send('recording:capture-ready', {
      sessionId: session.id,
      mic: result.mic,
      system: result.system,
    })
    if (!result.mic) {
      await manager.stop()
      await ipcRenderer.invoke('recording:abort-session', { sessionId: session.id })
      return { ok: false, error: MIC_PERMISSION_DENIED }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await ipcRenderer.invoke('recording:abort-session', { sessionId: session.id })
    return { ok: false, error: message }
  }

  activeSession = { id: session.id, audioPath: session.audioPath, manager }
  return { ok: true, id: session.id, audioPath: session.audioPath }
}

async function stopRecording(): Promise<{ ok: boolean; id?: string; audioPath?: string; duration?: number; error?: string }> {
  const session = activeSession
  await stopActive()
  const stopped = (await ipcRenderer.invoke('recording:stop-session')) as
    | { ok: true; id: string; audioPath: string; duration: number }
    | { ok: false; error: string }
  if (!stopped.ok) return { ok: false, error: stopped.error }
  return {
    ok: true,
    id: session?.id ?? stopped.id,
    audioPath: stopped.audioPath,
    duration: stopped.duration,
  }
}

// Abort any in-flight capture if the window is torn down abruptly.
window.addEventListener('beforeunload', () => { void stopActive() })

// --- Exposed surface -------------------------------------------------------

ipcRenderer.on('shogo:chat:open-with-context', (_event, payload: { markdown?: string }) => {
  window.dispatchEvent(new CustomEvent('shogo:chat:open-with-context', { detail: payload }))
})

// A file link the window refused to open (no second window, no system
// browser) comes back here so the app shows it in its own pane.
ipcRenderer.on('shogo:open-file', (_event, payload: { href?: string }) => {
  window.dispatchEvent(new CustomEvent('shogo:open-file', { detail: payload }))
})

contextBridge.exposeInMainWorld('shogoDesktop', {
  platform: process.platform,
  isDesktop: true,
  apiUrl: `http://localhost:${apiPort}`,
  /** Request OS microphone access (prompts on macOS the first time). */
  ensureMicAccess: (): Promise<'granted' | 'denied' | 'restricted'> => ipcRenderer.invoke('media:ensure-mic'),
  /** Open System Settings > Privacy & Security > Microphone (macOS). */
  openMicrophoneSettings: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('media:open-mic-settings'),
  /** macOS privacy permissions (Accessibility, Screen Recording, Full Disk Access, mic). */
  permissions: {
    getStatus: () => ipcRenderer.invoke('permissions:get-status'),
    request: (kind: 'accessibility' | 'screen' | 'fullDisk' | 'mic') =>
      ipcRenderer.invoke('permissions:request', kind),
    openSettings: (kind: 'accessibility' | 'screen' | 'fullDisk' | 'mic') =>
      ipcRenderer.invoke('permissions:open-settings', kind),
    listLocalApps: () => ipcRenderer.invoke('permissions:list-local-apps'),
    relaunch: () => ipcRenderer.invoke('permissions:relaunch'),
  },
  /** Global dictation: shortcuts, native hotkey state, and pasting the transcript. */
  dictation: {
    getConfig: () => ipcRenderer.invoke('dictation:get-config'),
    setConfig: (patch: { pushToTalk?: string | null; handsFree?: string | null }) =>
      ipcRenderer.invoke('dictation:set-config', patch),
    getHotkeyState: () => ipcRenderer.invoke('dictation:hotkey-state'),
    onEvent: (cb: (event: { type: 'start' | 'stop' | 'cancel'; mode: 'push' | 'toggle' }) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, event: { type: 'start' | 'stop' | 'cancel'; mode: 'push' | 'toggle' }) =>
        cb(event)
      ipcRenderer.on('dictation:event', listener)
      return () => {
        ipcRenderer.removeListener('dictation:event', listener)
      }
    },
    deliverText: (text: string) => ipcRenderer.invoke('dictation:deliver-text', text),
  },
  /**
   * Huddles run in their own always-on-top window on desktop. The app window
   * opens it, mirrors its state, and sends it commands.
   */
  huddle: {
    open: (request: unknown): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('huddle:open', request),
    command: (command: unknown): void => ipcRenderer.send('huddle:command', command),
    focus: (mode?: 'expanded' | 'mini'): void => ipcRenderer.send('huddle:focus', mode),
    onState: (cb: (snapshot: unknown) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, snapshot: unknown) => cb(snapshot)
      ipcRenderer.on('huddle:state', listener)
      return () => {
        ipcRenderer.removeListener('huddle:state', listener)
      }
    },
  },
  getAppMode: () => ipcRenderer.invoke('get-app-mode'),
  getAppConfig: () => ipcRenderer.invoke('get-app-config'),
  // Machine limits for the commands an agent runs (SHO-203). `set` writes both
  // config.json and host-limits.json, so it lands on a running app.
  getHostRuntimeConfig: () => ipcRenderer.invoke('get-host-runtime-config'),
  setHostRuntimeConfig: (patch: { execMemoryMB?: number | 'auto' }) =>
    ipcRenderer.invoke('set-host-runtime-config', patch),
  setIslandConfig: (config: Partial<IslandConfig>) => ipcRenderer.invoke('set-island-config', config),
  onIslandConfigChanged: (callback: (config: IslandConfig) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, config: IslandConfig) => callback(config)
    ipcRenderer.on('island-config-changed', listener)
    return () => {
      ipcRenderer.removeListener('island-config-changed', listener)
    }
  },
  setAppMode: (mode: 'local' | 'cloud') => ipcRenderer.invoke('set-app-mode', mode),
  setBadgeCount: (count: number) => ipcRenderer.invoke('set-badge-count', count),

  codeWorkbench: {
    open: (opts?: { projectId?: string; workspacePath?: string }) => ipcRenderer.invoke('code-workbench:open', opts ?? {}),
  },
  // Open the native folder picker for external/IDE-style projects.
  // Returns `{ ok: true, paths: string[] }` on selection or
  // `{ ok: false, error?: string }` on cancel/error.
  clipboardWriteText: (text: string): Promise<boolean> =>
    ipcRenderer.invoke('clipboard:write-text', text),
  clipboardReadText: (): Promise<string> =>
    ipcRenderer.invoke('clipboard:read-text'),
  pickFolders: (opts?: { multi?: boolean; defaultPath?: string }): Promise<
    { ok: true; paths: string[] } | { ok: false; error?: string }
  > => ipcRenderer.invoke('pick-folders', opts ?? {}),
  /** Show a local file in Finder / Explorer. Main re-checks the path. */
  revealPath: (path: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('file:reveal', path),
  /** Open a local file with the OS's default app. Main re-checks the path. */
  openPath: (path: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('file:open', path),
  /**
   * Save a file the API serves straight to disk (SHO-626). Main hands the URL
   * to the session's download manager, so the bytes never pass through the
   * renderer and the click cannot become an in-app navigation.
   */
  downloadUrl: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('file:download-url', url),
  // Meeting recording — renderer owns the Web Audio pipeline, main owns the
  // file I/O + (on macOS) the shogo-sysaudio child process.
  startRecording: () => startRecording(),
  stopRecording: () => stopRecording(),
  getRecordingStatus: () => ipcRenderer.invoke('get-recording-status'),
  /** Tell the main process which personal workspace the app reads meetings from, so live transcript chunks land there. */
  setMeetingsWorkspace: (workspaceId: string | null) => ipcRenderer.send('meetings:set-workspace', workspaceId),
  getMeetingsWorkspace: (): Promise<string | null> => ipcRenderer.invoke('meetings:get-workspace'),
  getMeetingConfig: () => ipcRenderer.invoke('get-meeting-config'),
  setMeetingConfig: (config: Record<string, unknown>) => ipcRenderer.invoke('set-meeting-config', config),
  onRecordingStarted: (callback: (data: { id: string; path: string }) => void) => {
    ipcRenderer.on('recording-started', (_event, data) => callback(data))
  },
  onRecordingDuration: (callback: (data: { id: string; duration: number }) => void) => {
    ipcRenderer.on('recording-duration', (_event, data) => callback(data))
  },
  onRecordingStopped: (callback: (data: { id: string; audioPath: string; duration: number; liveChunks?: number }) => void) => {
    ipcRenderer.on('recording-stopped', (_event, data) => callback(data))
  },
  onRecordingResumed: (callback: (data: { id: string }) => void) => {
    ipcRenderer.on('recording-resumed', (_event, data) => callback(data))
  },
  onUpcomingMeeting: (callback: (data: { title: string; start: number; minutesUntilStart: number }) => void) => {
    ipcRenderer.on('upcoming-meeting', (_event, data) => callback(data))
  },
  onMeetingDetected: (callback: (data: { source: string; app?: string; title?: string }) => void) => {
    ipcRenderer.on('meeting-detected', (_event, data) => callback(data))
  },
  removeRecordingListeners: () => {
    ipcRenderer.removeAllListeners('recording-started')
    ipcRenderer.removeAllListeners('recording-duration')
    ipcRenderer.removeAllListeners('recording-stopped')
    ipcRenderer.removeAllListeners('recording-resumed')
    ipcRenderer.removeAllListeners('upcoming-meeting')
    ipcRenderer.removeAllListeners('meeting-detected')
  },
  onNavigate: (callback: (path: string) => void) => {
    ipcRenderer.on('navigate', (_event, path) => callback(path))
  },
  removeNavigateListener: () => {
    ipcRenderer.removeAllListeners('navigate')
  },

  // App updates — downloads are user-gated. The main process probes the
  // feed and broadcasts `status: 'available'` with a version; the renderer
  // shows a banner and only calls `downloadUpdate()` after the user
  // explicitly opts in.
  getUpdateStatus: () => ipcRenderer.invoke('get-update-status'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  dismissUpdate: () => ipcRenderer.invoke('dismiss-update'),
  /**
   * Restart to install (SHO-181). With no options this only *asks*: the main
   * process answers `{ needsChoice: true, activity }` when agent runs are live,
   * and restarts straight away when nothing is. `mode: 'now'` is the explicit
   * "interrupt them"; `mode: 'when-idle'` drains and restarts once the counts
   * settle.
   */
  installUpdate: (options?: { mode?: 'now' | 'when-idle' }): Promise<{
    ok: boolean
    mode?: 'now' | 'when-idle' | 'immediate'
    needsChoice?: boolean
    message?: string
    activity?: { agentRuns: number; backgroundCommands: number } | null
    error?: string
  }> => ipcRenderer.invoke('install-update', options),
  cancelIdleRestart: (): Promise<{ ok: boolean; cancelled: boolean }> =>
    ipcRenderer.invoke('cancel-idle-restart'),
  getLiveActivity: (): Promise<{
    ok: boolean
    total: number
    activity: { agentRuns: number; backgroundCommands: number } | null
  }> => ipcRenderer.invoke('get-live-activity'),
  /**
   * "Restarting when idle — N working", and the counts under it. Returns a
   * per-listener unsubscribe: the banner and Settings → Updates both listen, so
   * the shared `removeAllListeners` would cut the other one off (SHO-510).
   */
  onRestartDrain: (
    callback: (data: { active: boolean; activity: { agentRuns: number; backgroundCommands: number } | null }) => void,
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: { active: boolean; activity: { agentRuns: number; backgroundCommands: number } | null },
    ) => callback(data)
    ipcRenderer.on('desktop-restart-drain', listener)
    return () => {
      ipcRenderer.removeListener('desktop-restart-drain', listener)
    }
  },
  /** Kept for callers written before the per-listener unsubscribe existed. */
  removeRestartDrainListener: () => {
    ipcRenderer.removeAllListeners('desktop-restart-drain')
  },
  /** The one line the last deliberate stop owes the user (SHO-181). */
  getInterruptedNotice: (): Promise<{ notice: string | null }> =>
    ipcRenderer.invoke('get-interrupted-notice'),
  dismissInterruptedNotice: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('dismiss-interrupted-notice'),
  onInterruptedNotice: (callback: (data: { notice: string | null }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: { notice: string | null }) => callback(data)
    ipcRenderer.on('desktop-interrupted-notice', listener)
    return () => {
      ipcRenderer.removeListener('desktop-interrupted-notice', listener)
    }
  },
  /** Kept for callers written before the per-listener unsubscribe existed. */
  removeInterruptedNoticeListener: () => {
    ipcRenderer.removeAllListeners('desktop-interrupted-notice')
  },
  onUpdateStatus: (
    callback: (data: {
      status: string
      releaseName: string | null
      availableVersion: string | null
      channel?: 'stable' | 'beta'
      error?: string | null
    }) => void,
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      data: {
        status: string
        releaseName: string | null
        availableVersion: string | null
        channel?: 'stable' | 'beta'
        error?: string | null
      },
    ) => callback(data)
    ipcRenderer.on('desktop-update-status', listener)
    return () => {
      ipcRenderer.removeListener('desktop-update-status', listener)
    }
  },
  /** Kept for callers written before the per-listener unsubscribe existed. */
  removeUpdateListener: () => {
    ipcRenderer.removeAllListeners('desktop-update-status')
  },
  // Update channel — 'stable' (default) tracks tagged releases; 'beta' is an
  // opt-in channel that tracks the newest manually published prerelease. See
  // apps/desktop/src/update-channel.ts + updater.ts.
  getUpdateChannel: (): Promise<{ channel: 'stable' | 'beta' }> =>
    ipcRenderer.invoke('get-update-channel'),
  setUpdateChannel: (channel: 'stable' | 'beta'): Promise<{ ok: boolean; channel?: 'stable' | 'beta'; error?: string }> =>
    ipcRenderer.invoke('set-update-channel', channel),
  checkForUpdates: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('check-for-updates'),
  showRemoteActionNotification: (title: string, body: string) =>
    ipcRenderer.invoke('show-remote-action-notification', title, body),
  showChatNotification: (args: {
    title: string
    body: string
    sessionId: string
    projectId: string
  }) => ipcRenderer.invoke('show-chat-notification', args),
  islandUpdate: (snapshot: unknown) => {
    ipcRenderer.send('island:update', snapshot)
  },
  /** Publishes the menu-bar dropdown's model (see apps/desktop/src/tray-protocol.ts). */
  trayUpdate: (model: unknown) => {
    ipcRenderer.send('tray:update', model)
  },
  /** Tray actions that only the app can carry out (new chat, clear dots). */
  onTrayAction: (callback: (action: { type: 'new-chat' } | { type: 'clear-notifications' }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (!action || typeof action !== 'object') return
      const type = (action as { type?: unknown }).type
      if (type === 'new-chat' || type === 'clear-notifications') callback({ type })
    }
    ipcRenderer.on('tray-action', listener)
    return () => {
      ipcRenderer.removeListener('tray-action', listener)
    }
  },
  onIslandAction: (callback: (action: unknown) => void) => {
    ipcRenderer.on('island-action', (_event, action) => callback(action))
  },
  removeIslandActionListener: () => {
    ipcRenderer.removeAllListeners('island-action')
  },
  onNotificationClicked: (
    callback: (data: { sessionId: string; projectId: string }) => void,
  ) => {
    ipcRenderer.on('notification-clicked', (_event, data) => callback(data))
  },
  removeNotificationClickedListener: () => {
    ipcRenderer.removeAllListeners('notification-clicked')
  },
  isWindowFocused: () => ipcRenderer.invoke('get-window-focused'),
  requestAttention: (args: {
    dockBounce?: 'off' | 'once' | 'until-focused'
    flashTaskbar?: boolean
  }): Promise<{ ok: boolean; attention?: boolean }> => ipcRenderer.invoke('request-attention', args),

  // Cloud login (replaces the old paste-API-key flow)
  getDeviceInfo: (): Promise<{ id: string; name: string; platform: string; appVersion: string }> =>
    ipcRenderer.invoke('get-device-info'),
  startCloudLogin: (opts?: { workspaceId?: string }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('start-cloud-login', opts),
  cancelCloudLogin: (): Promise<{ ok: boolean; cancelled?: boolean }> =>
    ipcRenderer.invoke('cancel-cloud-login'),
  signOutCloud: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('sign-out-cloud'),
  onCloudLoginResult: (
    callback: (result: { ok: boolean; error?: string; email?: string; workspace?: string }) => void,
  ) => {
    ipcRenderer.on('cloud-login-result', (_event, result) => callback(result))
  },
  removeCloudLoginListener: () => {
    ipcRenderer.removeAllListeners('cloud-login-result')
  },
  onCloudConnectionStatus: (
    callback: (status: { connected: boolean; cloudKeyRejected: boolean; error?: unknown }) => void,
  ) => {
    ipcRenderer.on('cloud-connection-status', (_event, status) => callback(status))
  },
  removeCloudConnectionStatusListener: () => {
    ipcRenderer.removeAllListeners('cloud-connection-status')
  },

  // Offline-resilient chat, sleep/wake tier — see the `powerMonitor` wiring
  // in main.ts. `onSystemResume` lets the chat UI force an immediate
  // upstream-health probe / offline-queue drain right after the OS wakes,
  // instead of waiting out its normal reconnect-poll interval.
  onSystemResume: (callback: () => void): (() => void) => {
    const listener = () => callback()
    ipcRenderer.on('system-resume', listener)
    return () => ipcRenderer.removeListener('system-resume', listener)
  },
  onSystemSuspend: (callback: () => void): (() => void) => {
    const listener = () => callback()
    ipcRenderer.on('system-suspend', listener)
    return () => ipcRenderer.removeListener('system-suspend', listener)
  },

  // The desktop app's local API child can be killed from userland (SHO-26) and
  // is now respawned in-process — see `LocalApiSupervisor` in
  // `apps/desktop/src/local-server.ts`. While it is down every loopback
  // request fails, so the renderer needs to know when it is back (refetch /
  // re-drain) and when the app has given up on restarting it.
  onLocalServerRestarted: (
    callback: (info: { attempt: number; pid?: number }) => void,
  ): (() => void) => {
    const listener = (_event: unknown, info: { attempt: number; pid?: number }) => callback(info)
    ipcRenderer.on('local-server:restarted', listener)
    return () => ipcRenderer.removeListener('local-server:restarted', listener)
  },
  onLocalServerUnavailable: (callback: (info: { error: string }) => void): (() => void) => {
    const listener = (_event: unknown, info: { error: string }) => callback(info)
    ipcRenderer.on('local-server:unavailable', listener)
    return () => ipcRenderer.removeListener('local-server:unavailable', listener)
  },
  // SHO-60: a wedged API (alive but not serving) is now detected by the
  // supervisor's `/health` watchdog and recovered through the same restart
  // loop, so the banner needs the attempt that is under way, and the user
  // needs a way out when the loop gives up.
  onLocalServerRestarting: (
    callback: (info: { attempt: number; maxAttempts: number; delayMs: number }) => void,
  ): (() => void) => {
    const listener = (
      _event: unknown,
      info: { attempt: number; maxAttempts: number; delayMs: number },
    ) => callback(info)
    ipcRenderer.on('local-server:restarting', listener)
    return () => ipcRenderer.removeListener('local-server:restarting', listener)
  },
  /** Start a fresh API child without relaunching the app (banner's Retry). */
  restartLocalServer: (): Promise<{ ok: boolean; pid?: number; error?: string }> =>
    ipcRenderer.invoke('local-server:restart-now'),
  /** Reveal `api-supervisor.log` in the OS file manager (banner's Open log). */
  openLocalServerLog: (): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('local-server:open-log'),

  // Local filesystem fast-path for the IDE Monaco file tree + file reads.
  // Bypasses the loopback HTTP round-trip to per-project agent-runtimes so
  // the tree renders the moment the user opens a project, before the
  // runtime has finished spawning. Backed by `fs-ipc.ts` in main, which
  // validates every path against `getWorkspacesDir()` — calls for external
  // (folder-bound) projects return `ok: false` and the renderer falls back
  // to the HTTP `SdkFs` path. Writes / SSE subscriptions are intentionally
  // NOT included here: those still flow through agent-runtime so its file
  // watcher + RAG indexer stay authoritative for mutations.
  fs: {
    resolveWorkspace: (
      projectId: string,
      context?: {
        isExternalProject?: boolean | null
        folderPath?: string | null
        remoteHostId?: string | null
      },
    ): Promise<{ ok: boolean; root?: string; reason?: string }> =>
      ipcRenderer.invoke('fs:resolveWorkspace', projectId, context),
    listTree: (root: string, path?: string): Promise<{ ok: boolean; tree?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('fs:listTree', root, path),
    readFile: (root: string, relPath: string): Promise<{ ok: boolean; content?: string; size?: number; mtime?: number; error?: string }> =>
      ipcRenderer.invoke('fs:readFile', root, relPath),
  },

  // Desktop IDE extension management. Milestone A exposes safe install/list/
  // enable/disable state only; extension code execution is added behind the
  // same bridge in later milestones.
  extensions: {
    listInstalled: (workspaceRoot?: string): Promise<{ ok: boolean; extensions?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:listInstalled', { workspaceRoot }),
    search: (query: string, options?: { size?: number }): Promise<{ ok: boolean; results?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:search', query, options),
    listTrustedPublishers: (): Promise<{ ok: boolean; publishers?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:listTrustedPublishers'),
    trustPublisher: (publisher: string): Promise<{ ok: boolean; publisher?: unknown; error?: string }> =>
      ipcRenderer.invoke('extensions:trustPublisher', publisher),
    getWorkspaceTrust: (workspaceRoot?: string): Promise<{ ok: boolean; trust?: unknown; error?: string }> =>
      ipcRenderer.invoke('extensions:getWorkspaceTrust', workspaceRoot),
    trustWorkspace: (workspaceRoot: string): Promise<{ ok: boolean; workspace?: unknown; restartRequired?: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:trustWorkspace', workspaceRoot),
    installFromVsix: (workspaceRoot?: string): Promise<{ ok: boolean; extension?: unknown; restartRequired?: boolean; cancelled?: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:installFromVsix', { workspaceRoot }),
    installFromRegistry: (id: string, version?: string, workspaceRoot?: string): Promise<{ ok: boolean; extension?: unknown; restartRequired?: boolean; cancelled?: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:installFromRegistry', id, version, { workspaceRoot }),
    uninstall: (id: string): Promise<{ ok: boolean; restartRequired?: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:uninstall', id),
    enable: (id: string, scope?: 'global' | 'workspace', workspaceRoot?: string): Promise<{ ok: boolean; restartRequired?: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:enable', id, scope, workspaceRoot),
    disable: (id: string, scope?: 'global' | 'workspace', workspaceRoot?: string): Promise<{ ok: boolean; restartRequired?: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:disable', id, scope, workspaceRoot),
    restartHost: (workspaceRoot?: string): Promise<{ ok: boolean; restarted?: boolean; message?: string; error?: string }> =>
      ipcRenderer.invoke('extensions:restartHost', { workspaceRoot }),
    checkUpdates: (): Promise<{ ok: boolean; updates?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:checkUpdates'),
    update: (id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:update', id),
    getContributions: (workspaceRoot?: string): Promise<{ ok: boolean; extensions?: unknown[]; contributions?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:getContributions', { workspaceRoot }),
    runCommand: (commandId: string, args?: unknown[], workspaceRoot?: string): Promise<{ ok: boolean; result?: unknown; error?: string }> =>
      ipcRenderer.invoke('extensions:runCommand', commandId, args, { workspaceRoot }),
    activateEvent: (event: string, workspaceRoot?: string): Promise<{ ok: boolean; result?: unknown; error?: string }> =>
      ipcRenderer.invoke('extensions:activateEvent', event, { workspaceRoot }),
    getView: (viewId: string, workspaceRoot?: string, itemHandle?: string): Promise<{ ok: boolean; view?: unknown; error?: string }> =>
      ipcRenderer.invoke('extensions:getView', viewId, { workspaceRoot, itemHandle }),
    getStatusBarItems: (workspaceRoot?: string): Promise<{ ok: boolean; items?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:getStatusBarItems', { workspaceRoot }),
    getWebviewPanels: (workspaceRoot?: string): Promise<{ ok: boolean; panels?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:getWebviewPanels', { workspaceRoot }),
    getOutputChannels: (workspaceRoot?: string): Promise<{ ok: boolean; channels?: unknown[]; error?: string }> =>
      ipcRenderer.invoke('extensions:getOutputChannels', { workspaceRoot }),
    respondUiRequest: (requestId: string, response: { ok: boolean; result?: unknown; error?: string }): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:respondUiRequest', requestId, response),
    updateWorkspaceState: (state: unknown): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:updateWorkspaceState', state),
    onEvent: (callback: (event: unknown) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: unknown) => callback(data)
      ipcRenderer.on('extensions:event', listener)
      return () => ipcRenderer.removeListener('extensions:event', listener)
    },
    showRunningExtensions: (): Promise<{ ok: boolean; running?: unknown[]; diagnostics?: unknown[]; message?: string; error?: string }> =>
      ipcRenderer.invoke('extensions:showRunningExtensions'),
    startBisect: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('extensions:startBisect'),
  },

  // --- Git (G1: read-only awareness) ------------------------------------
  // Backed by `apps/desktop/src/git/` in main. Shells out to the user's
  // installed `git` CLI in the workspace root and streams porcelain v2
  // status snapshots to the renderer. Every call validates the workspace
  // path lives under $HOME on the main side; this surface is harmless on
  // its own.
  git: {
    probe: (): Promise<{ ok: boolean; available: boolean; version: string | null; supportsPorcelainV2: boolean; error?: string }> =>
      ipcRenderer.invoke('git:probe'),
    subscribe: (workspaceRoot: string, onSnapshot: (snap: unknown) => void): Promise<{ ok: boolean; subId?: string; channel?: string; snapshot?: unknown; reason?: string }> => {
      const result = ipcRenderer.invoke('git:subscribe', { workspaceRoot })
      void result.then((r: any) => {
        if (r?.ok && r.channel) {
          ipcRenderer.on(r.channel, (_event, snap) => onSnapshot(snap))
          if (r.snapshot) onSnapshot(r.snapshot)
        }
      })
      return result
    },
    unsubscribe: (subId: string, channel: string): Promise<{ ok: boolean; reason?: string }> => {
      ipcRenderer.removeAllListeners(channel)
      return ipcRenderer.invoke('git:unsubscribe', { subId })
    },
    refresh: (workspaceRoot: string): Promise<{ ok: boolean; reason?: string }> =>
      ipcRenderer.invoke('git:refresh', { workspaceRoot }),
    current: (workspaceRoot: string): Promise<{ ok: boolean; snapshot?: unknown; reason?: string }> =>
      ipcRenderer.invoke('git:current', { workspaceRoot }),
    // G2 — write side + project-root resolver. setProjectRoot is called by
    // useOpenLocalFolder right after POST /from-folders so external folder
    // projects can be resolved without an API round-trip on every git call.
    setProjectRoot: (projectId: string, root: string): Promise<{ ok: boolean; reason?: string }> =>
      ipcRenderer.invoke('git:setProjectRoot', { projectId, root }),
    unsetProjectRoot: (projectId: string): Promise<{ ok: boolean; reason?: string }> =>
      ipcRenderer.invoke('git:unsetProjectRoot', { projectId }),
    resolveProjectRoot: (projectId: string): Promise<{ ok: boolean; root?: string; reason?: string }> =>
      ipcRenderer.invoke('git:resolveProjectRoot', { projectId }),
    stage: (workspaceRoot: string, paths: string[]): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:stage', { workspaceRoot, paths }),
    unstage: (workspaceRoot: string, paths: string[]): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:unstage', { workspaceRoot, paths }),
    discard: (workspaceRoot: string, paths: string[]): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:discard', { workspaceRoot, paths }),
    commit: (workspaceRoot: string, message: string, opts?: { amend?: boolean; signoff?: boolean }): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:commit', { workspaceRoot, message, amend: opts?.amend, signoff: opts?.signoff }),
    commitAll: (workspaceRoot: string, message: string, opts?: { amend?: boolean; signoff?: boolean }): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:commitAll', { workspaceRoot, message, amend: opts?.amend, signoff: opts?.signoff }),
    commitAndPush: (workspaceRoot: string, message: string, opts?: { amend?: boolean; signoff?: boolean }): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:commitAndPush', { workspaceRoot, message, amend: opts?.amend, signoff: opts?.signoff }),
    commitAndSync: (workspaceRoot: string, message: string, opts?: { amend?: boolean; signoff?: boolean }): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:commitAndSync', { workspaceRoot, message, amend: opts?.amend, signoff: opts?.signoff }),
    generateCommitMessage: (workspaceRoot: string, apiUrl: string): Promise<{ ok: boolean; message?: string; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:generateCommitMessage', { workspaceRoot, apiUrl }),
    numStat: (workspaceRoot: string, cached?: boolean): Promise<{ ok: boolean; stats?: Record<string, { added: number; removed: number }>; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:numStat', { workspaceRoot, cached }),
    undoLastCommit: (workspaceRoot: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:undoLastCommit', { workspaceRoot }),
    fileContent: (workspaceRoot: string, path: string, ref: string): Promise<{ ok: boolean; content?: string; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:fileContent', { workspaceRoot, path, ref }),
    // G3 — branches.
    branches: {
      list: (workspaceRoot: string): Promise<{ ok: boolean; branches?: unknown[]; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:branches.list', { workspaceRoot }),
      checkout: (workspaceRoot: string, name: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:branches.checkout', { workspaceRoot, name }),
      create: (workspaceRoot: string, name: string, base?: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:branches.create', { workspaceRoot, name, base }),
      delete: (workspaceRoot: string, name: string, force?: boolean): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:branches.delete', { workspaceRoot, name, force }),
      rename: (workspaceRoot: string, oldName: string, newName: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:branches.rename', { workspaceRoot, oldName, newName }),
      publish: (workspaceRoot: string, branch: string, remote?: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:branches.publish', { workspaceRoot, branch, remote }),
    },
    // G3 — remotes (long-running; the renderer is responsible for the
    // spinner). Credential prompts are gated by GIT_TERMINAL_PROMPT=0 in
    // the spawn wrapper so push/pull either succeeds via the user's
    // credential helper or fails fast.
    remotes: {
      list: (workspaceRoot: string): Promise<{ ok: boolean; remotes?: string[]; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:remotes.list', { workspaceRoot }),
      fetch: (workspaceRoot: string, opts?: { remote?: string; prune?: boolean; all?: boolean }): Promise<{ ok: boolean; output?: string; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:remotes.fetch', { workspaceRoot, ...(opts ?? {}) }),
      pull: (workspaceRoot: string, opts?: { remote?: string; branch?: string; rebase?: boolean; ffOnly?: boolean }): Promise<{ ok: boolean; output?: string; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:remotes.pull', { workspaceRoot, ...(opts ?? {}) }),
      push: (workspaceRoot: string, opts?: { remote?: string; branch?: string; force?: boolean; forceWithLease?: boolean; tags?: boolean; setUpstream?: boolean }): Promise<{ ok: boolean; output?: string; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:remotes.push', { workspaceRoot, ...(opts ?? {}) }),
      sync: (workspaceRoot: string, opts?: { remote?: string; branch?: string; rebase?: boolean }): Promise<{ ok: boolean; output?: string; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:remotes.sync', { workspaceRoot, ...(opts ?? {}) }),
    },
    // G3 — stash.
    stash: {
      list: (workspaceRoot: string): Promise<{ ok: boolean; entries?: unknown[]; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:stash.list', { workspaceRoot }),
      push: (workspaceRoot: string, opts?: { message?: string; keepIndex?: boolean; includeUntracked?: boolean }): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:stash.push', { workspaceRoot, ...(opts ?? {}) }),
      apply: (workspaceRoot: string, ref: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:stash.apply', { workspaceRoot, ref }),
      pop: (workspaceRoot: string, ref: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:stash.pop', { workspaceRoot, ref }),
      drop: (workspaceRoot: string, ref: string): Promise<{ ok: boolean; reason?: string; error?: string }> =>
        ipcRenderer.invoke('git:stash.drop', { workspaceRoot, ref }),
    },
    // G4 — per-file diff markers (for gutter decorations) + blame (for
    // inline blame at end-of-cursor-line).
    diffMarkers: (workspaceRoot: string, path: string, base?: string): Promise<{ ok: boolean; markers?: unknown[]; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:diffMarkers', { workspaceRoot, path, base }),
    blame: (workspaceRoot: string, path: string): Promise<{ ok: boolean; lines?: unknown[]; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:blame', { workspaceRoot, path }),
    history: (workspaceRoot: string, opts?: { limit?: number; allBranches?: boolean }): Promise<{ ok: boolean; commits?: unknown[]; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:history', { workspaceRoot, ...(opts ?? {}) }),
    // G4.5 — 3-way merge stages + per-hunk revert.
    mergeStages: (workspaceRoot: string, path: string): Promise<{ ok: boolean; stages?: { base: string | null; ours: string | null; theirs: string | null; working: string }; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:mergeStages', { workspaceRoot, path }),
    revertHunk: (workspaceRoot: string, path: string, workingStart: number, workingEnd: number, headStart: number | null, headEnd: number | null): Promise<{ ok: boolean; reason?: string; error?: string }> =>
      ipcRenderer.invoke('git:revertHunk', { workspaceRoot, path, workingStart, workingEnd, headStart, headEnd }),
    // G3.5 — streaming fetch/pull/push. `onProgress` is invoked per
    // stderr progress line; the returned promise resolves when the op
    // completes (success or failure).
    fetchStreaming: (workspaceRoot: string, opts: { remote?: string; prune?: boolean; all?: boolean }, onProgress: (p: { phase: string; percent: number | null; raw: string }) => void): Promise<{ ok: boolean; jobId?: string; output?: string; reason?: string; error?: string }> => {
      const jobId = `job-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
      const channel = `git:progress:${jobId}`;
      const listener = (_e: unknown, p: { phase: string; percent: number | null; raw: string }) => onProgress(p);
      ipcRenderer.on(channel, listener);
      return ipcRenderer.invoke('git:remotes.fetchStreaming', { workspaceRoot, ...opts, jobId }).finally(() => ipcRenderer.removeListener(channel, listener));
    },
    pullStreaming: (workspaceRoot: string, opts: { remote?: string; branch?: string; rebase?: boolean; ffOnly?: boolean }, onProgress: (p: { phase: string; percent: number | null; raw: string }) => void): Promise<{ ok: boolean; jobId?: string; output?: string; reason?: string; error?: string }> => {
      const jobId = `job-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
      const channel = `git:progress:${jobId}`;
      const listener = (_e: unknown, p: { phase: string; percent: number | null; raw: string }) => onProgress(p);
      ipcRenderer.on(channel, listener);
      return ipcRenderer.invoke('git:remotes.pullStreaming', { workspaceRoot, ...opts, jobId }).finally(() => ipcRenderer.removeListener(channel, listener));
    },
    pushStreaming: (workspaceRoot: string, opts: { remote?: string; branch?: string; forceWithLease?: boolean; force?: boolean; tags?: boolean; setUpstream?: boolean }, onProgress: (p: { phase: string; percent: number | null; raw: string }) => void): Promise<{ ok: boolean; jobId?: string; output?: string; reason?: string; error?: string }> => {
      const jobId = `job-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
      const channel = `git:progress:${jobId}`;
      const listener = (_e: unknown, p: { phase: string; percent: number | null; raw: string }) => onProgress(p);
      ipcRenderer.on(channel, listener);
      return ipcRenderer.invoke('git:remotes.pushStreaming', { workspaceRoot, ...opts, jobId }).finally(() => ipcRenderer.removeListener(channel, listener));
    },
  },

  // --- External preview (Electron WebContentsView) ---------------------
  // Used by ExternalPreviewWebView in apps/mobile to embed a real
  // Chromium view of the user's own dev server. Lives outside the React
  // tree as an absolutely-positioned overlay; the renderer publishes
  // bounds and main keeps the view aligned. See preview-views.ts.
  preview: {
    open: (
      projectId: string,
      url: string,
      opts?: { allowNonLocal?: boolean },
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('preview:open', {
        projectId,
        url,
        allowNonLocal: !!opts?.allowNonLocal,
      }),
    close: (projectId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('preview:close', { projectId }),
    setBounds: (
      projectId: string,
      bounds: { x: number; y: number; width: number; height: number },
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('preview:set-bounds', { projectId, bounds }),
    setVisible: (projectId: string, visible: boolean): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('preview:set-visible', { projectId, visible }),
    /** Still image (data URL) of the live preview, or null if unavailable. */
    capture: (projectId: string): Promise<string | null> =>
      ipcRenderer.invoke('preview:capture', { projectId }),
    reload: (projectId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('preview:reload', { projectId }),
    goBack: (projectId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('preview:go-back', { projectId }),
    goForward: (projectId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('preview:go-forward', { projectId }),
    getState: (projectId: string): Promise<
      | { url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean }
      | null
    > => ipcRenderer.invoke('preview:get-state', { projectId }),
    /**
     * Subscribe to preview lifecycle events (url-changed, load-failed,
     * title-changed, loading-changed). Returns an unsubscribe handle.
     * Events for all projects share a single channel; the callback is
     * expected to filter by `projectId`.
     */
    onEvent: (
      callback: (ev: {
        projectId: string
        event: 'url-changed' | 'load-failed' | 'title-changed' | 'loading-changed'
        url?: string
        title?: string
        errorCode?: number
        errorDescription?: string
        loading?: boolean
      }) => void,
    ): (() => void) => {
      const listener = (_event: unknown, ev: any) => callback(ev)
      ipcRenderer.on('preview:event', listener)
      return () => {
        ipcRenderer.removeListener('preview:event', listener)
      }
    },
  },
// --- Run and Debug (M1: package.json script runner) ----------------
  // Backed by `apps/desktop/src/run-ipc.ts` in main. Reads
  // package.json scripts, spawns the appropriate package-manager
  // command (bun/pnpm/yarn/npm based on lockfile detection), and
  // streams stdout/stderr/exit to the renderer over named events.
  // Full DAP integration is tracked as FEAT-DEBUG; this is the
  // "Run without debugging" equivalent.
  run: {
    listScripts: (root: string): Promise<{ ok: boolean; scripts?: { name: string; command: string }[]; packageManager?: 'bun' | 'pnpm' | 'yarn' | 'npm'; error?: string }> =>
      ipcRenderer.invoke('run:listScripts', root),
    start: (
      root: string,
      scriptName: string,
      preferredPm?: 'bun' | 'pnpm' | 'yarn' | 'npm',
      options?: { debug?: boolean },
    ): Promise<{ ok: boolean; runId?: string; inspectorWsUrl?: string; error?: string }> =>
      ipcRenderer.invoke('run:start', root, scriptName, preferredPm, options),
    onInspector: (
      runId: string,
      cb: (info: { runId: string; wsUrl: string }) => void,
    ): (() => void) => {
      const channel = `run:inspector:${runId}`
      const listener = (_e: unknown, payload: { runId: string; wsUrl: string }) => cb(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    stop: (runId: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('run:stop', runId),
    onOutput: (runId: string, cb: (data: { stream: 'stdout' | 'stderr'; data: string }) => void): (() => void) => {
      const channel = `run:output:${runId}`
      const listener = (_e: unknown, payload: { stream: 'stdout' | 'stderr'; data: string }) => cb(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    onExit: (runId: string, cb: (info: { code: number | null; signal: string | null }) => void): (() => void) => {
      const channel = `run:exit:${runId}`
      const listener = (_e: unknown, payload: { code: number | null; signal: string | null }) => cb(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
  },

  // Debug Adapter (Chrome DevTools Protocol) — full breakpoint / step /
  // evaluate surface, layered on top of an `--inspect-brk` child spawned
  // by `run.start({ debug: true })`.  The renderer first calls
  // `run.start(..., { debug: true })`, awaits the inspector URL via
  // `run.onInspector`, then calls `debug.start(wsUrl)`.
  debug: {
    start: (wsUrl: string): Promise<{ ok: boolean; sessionId?: string; error?: string }> =>
      ipcRenderer.invoke('debug:start', wsUrl),
    setBreakpoint: (
      sessionId: string,
      args: { url: string; lineNumber: number; columnNumber?: number; condition?: string },
    ): Promise<{ ok: boolean; bp?: { id: string; url: string; lineNumber: number }; error?: string }> =>
      ipcRenderer.invoke('debug:setBreakpoint', sessionId, args),
    removeBreakpoint: (sessionId: string, id: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('debug:removeBreakpoint', sessionId, id),
    resume:   (sessionId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('debug:resume',   sessionId),
    pause:    (sessionId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('debug:pause',    sessionId),
    stepOver: (sessionId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('debug:stepOver', sessionId),
    stepInto: (sessionId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('debug:stepInto', sessionId),
    stepOut:  (sessionId: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('debug:stepOut',  sessionId),
    evaluate: (sessionId: string, expression: string): Promise<{ ok: boolean; result?: { ok: boolean; text: string; data?: unknown }; error?: string }> =>
      ipcRenderer.invoke('debug:evaluate', sessionId, expression),
    detach:   (sessionId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('debug:detach', sessionId),
    onEvent:  (sessionId: string, cb: (ev: { type: string; payload: unknown }) => void): (() => void) => {
      const channel = `debug:event:${sessionId}`
      const listener = (_e: unknown, payload: { type: string; payload: unknown }) => cb(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
  },

  // Bug report / log sharing
  captureScreenshot: (): Promise<{ ok: boolean; base64?: string; error?: string }> =>
    ipcRenderer.invoke('capture-screenshot'),
  exportBugReport: (payload: { description: string; attachments?: { name: string; dataUrl: string }[] }): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke('export-bug-report', payload),
  submitBugReport: (payload: { description: string; attachments?: { name: string; dataUrl: string }[] }): Promise<{ ok: boolean; error?: string; discord?: { ok: boolean }; github?: { ok: boolean; issueUrl?: string } }> =>
    ipcRenderer.invoke('submit-bug-report', payload),
  getBugReportConfig: (): Promise<{ hasDiscord: boolean; hasGitHub: boolean; maxLogLines: number }> =>
    ipcRenderer.invoke('get-bug-report-config'),
  setBugReportConfig: (config: { discordWebhookUrl?: string; githubRepo?: string; githubToken?: string; maxLogLines?: number }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('set-bug-report-config', config),
  getSystemInfo: (): Promise<Record<string, unknown>> =>
    ipcRenderer.invoke('get-system-info'),

  // Terminal → Chat: receive terminal debug context from the desktop terminal
  // bridge (e.g. "Debug with AI" right-click action). The payload carries a
  // pre-rendered markdown report that the chat panel can inject as the
  // initial user message.
  onChatWithContext: (callback: (data: { markdown: string }) => void): (() => void) => {
    const listener = (_e: unknown, data: { markdown: string }) => callback(data)
    ipcRenderer.on('shogo:chat:open-with-context', listener)
    return () => { ipcRenderer.removeListener('shogo:chat:open-with-context', listener) }
  },
  removeChatWithContextListener: () => {
    ipcRenderer.removeAllListeners('shogo:chat:open-with-context')
  },
})

// ─── Desktop terminal bridge ─────────────────────────────────────────────────
// Exposes window.shogoDesktopTerminal. Lives in its own module so the
// terminal-related contextBridge surface and port-handoff plumbing stay
// out of the recording / IDE / preview wiring above. See
// `preload-terminal.ts` for the full bridge implementation.
import { exposeShogoDesktopTerminalBridge } from './preload-terminal'
exposeShogoDesktopTerminalBridge()

// Exposes window.shogoDesktopPorts — Phase 12 Ports tab bridge. Lives in its
// own module so the contextBridge surface stays separable per feature.
import { exposeShogoDesktopPortsBridge } from './preload-ports'
exposeShogoDesktopPortsBridge()

import { exposeShogoIslandBridge } from './preload-island'
exposeShogoIslandBridge()

// Exposes window.shogoHuddleHost, only in the huddle window.
import { exposeShogoHuddleHostBridge } from './preload-huddle'
exposeShogoHuddleHostBridge()

if (process.env.SHOGO_E2E === '1' || process.env.PLAYWRIGHT_E2E === '1') {
  contextBridge.exposeInMainWorld('shogoTesting', {
    openTerminal() {
      window.dispatchEvent(new KeyboardEvent('keydown', {
        key: '`',
        code: 'Backquote',
        metaKey: process.platform === 'darwin',
        ctrlKey: process.platform !== 'darwin',
        bubbles: true,
      }))
    },
    sendKeys(text: string) {
      document.activeElement?.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: text,
        bubbles: true,
      }))
    },
    getActiveSurface() {
      return document.querySelector('[data-shogo-terminal-surface="true"]') !== null
    },
    /** The menu-bar dropdown as plain lines, built by main from the real
     * template. See apps/desktop/e2e/tray-menu.spec.ts. */
    getTrayMenu(): Promise<string[]> {
      return ipcRenderer.invoke('tray:debug-menu')
    },
    /** Click a dropdown row by label, exactly as a person would. */
    clickTrayItem(label: string): Promise<boolean> {
      return ipcRenderer.invoke('tray:debug-click', label)
    },
  })
}
