// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { nanoid } from 'nanoid'
import type { ProxyTokenPayload } from './ai-proxy-token'
import { getShogoCloudUrl } from './cloud-urls'
import { getNativeProviderApiKeySync } from '../services/provider-credentials.service'
import { prisma } from './prisma'
import { getMergedModelEntrySync } from '../services/model-registry.service'
import { getModelEntry } from '@shogo/model-catalog'
import {
  ensureLiveSessionMeter,
  finalizeLiveSessionMeter,
  logLiveMeterFailure,
  observeGeminiEvent,
  observeLiveEvent,
  type LiveSessionMeterContext,
} from './live-session-meter'
import {
  GEMINI_LIVE_WS_URL,
  startGeminiUpstream,
  withGeminiSessionDefaults,
  type GeminiUpstreamHandle,
} from './live-gemini-upstream'
import {
  DEFAULT_OPENAI_LIVE_MODEL,
  isGeminiLiveSession,
  normalizeLiveModelId,
  validateLiveSessionStart,
  type GeminiLiveSetup,
  type LiveSessionStart,
} from './live-session'

export interface LiveRelayData {
  kind: 'live-relay'
  tokenPayload: ProxyTokenPayload
  sessionId?: string
  attach?: boolean
  /**
   * EZ Mode browser session (Gemini Live): the conversation prompt, voice and
   * tool declaration are composed server-side from this ticket, so the browser
   * never holds a key and never composes the prompt.
   */
  geminiTicket?: { chatSessionId: string; projectId: string; model: string }
}

interface RelayState {
  client: any
  /** OpenAI upstream socket. Gemini sessions use `gemini` instead. */
  upstream: any
  gemini?: GeminiUpstreamHandle
  provider?: 'openai' | 'google'
  data: LiveRelayData
  upstreamReady: boolean
  validated: boolean
  validating: boolean
  firstClientMessage: boolean
  pending: unknown[]
  firstForwardedMessage?: string
  model?: string
  backendModel?: string
  meter?: LiveSessionMeterContext
  finalized: boolean
}

const states = new Map<any, RelayState>()

function cloudForwarding(): boolean {
  if (process.env.SHOGO_LOCAL_MODE !== 'true' || !process.env.SHOGO_API_KEY) return false
  const mode = process.env.AI_MODE
  return mode !== 'api-keys' && mode !== 'local-llm'
}

function cloudWebSocketUrl(path: string): string {
  return `${getShogoCloudUrl().replace(/^http/, 'ws')}${path}`
}

function openSocket(url: string, authorization: string): any {
  const Socket = (globalThis as any).WebSocket
  return new Socket(url, { headers: { Authorization: authorization } })
}

function toJson(raw: unknown): Record<string, any> | null {
  try {
    const text =
      typeof raw === 'string'
        ? raw
        : raw instanceof Uint8Array
          ? new TextDecoder().decode(raw)
          : String(raw)
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function sendError(client: any, status: number, code: string, message: string): void {
  try {
    client.send(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', code, message, status },
    }))
  } catch {}
}

function closeSocket(socket: any): void {
  try {
    socket?.close()
  } catch {}
}

/**
 * Admit a Live session once for the whole call. The normal chat proxy performs
 * this gate before contacting a provider; Live sessions are long-lived, so the
 * check happens at the start and never again.
 */
async function admitBalance(state: RelayState): Promise<boolean> {
  if (process.env.SHOGO_LOCAL_MODE === 'true') return true
  const { checkUsageBalance } = await import('../services/billing.service')
  const balance = await checkUsageBalance(
    state.data.tokenPayload.workspaceId,
    0.001,
    state.data.tokenPayload.userId ?? undefined,
  )
  if (balance.ok) return true
  sendError(state.client, 402, 'usage_limit_reached', 'Workspace usage limit reached.')
  closeSocket(state.client)
  return false
}

function createMeter(state: RelayState, sessionId: string): LiveSessionMeterContext {
  const context: LiveSessionMeterContext = {
    sessionId,
    tokenPayload: state.data.tokenPayload,
    model: state.model || DEFAULT_OPENAI_LIVE_MODEL,
    backendModel: state.backendModel,
    transport: state.data.attach ? 'sideband' : 'websocket',
    responseIds: new Set(),
    startedAtMs: Date.now(),
  }
  state.meter = context
  return context
}

async function observeUpstream(state: RelayState, raw: unknown): Promise<void> {
  const event = toJson(raw)
  // `observeLiveEvent` writes the row itself on `session.started`, and reports a
  // failed write with its ids instead of throwing. This guard is for anything
  // else that escapes observation (a duration write, token billing), so the
  // `session.closed` finalize below still runs: an uncaught rejection here used
  // to drop the rest of the frame and leave the session unbilled.
  if (!state.meter && event?.type === 'session.started' && typeof event.session?.id === 'string') {
    state.meter = createMeter(state, event.session.id)
  }
  if (state.meter) {
    try {
      await observeLiveEvent(state.meter, raw)
    } catch (error) {
      logLiveMeterFailure('live event observation', state.meter, error)
    }
  }

  if (event?.type === 'session.closed' && state.meter && !state.finalized) {
    state.finalized = true
    const seconds = typeof event.usage?.seconds === 'number' ? event.usage.seconds : undefined
    void finalizeLiveSessionMeter(state.meter, { confirmed: true, seconds }).catch((error) => {
      console.error('[Live] final billing failed:', error)
    })
  }
}

function flush(state: RelayState): void {
  if (!state.upstreamReady) return
  while (state.pending.length > 0) {
    const message = state.pending.shift()
    try {
      state.upstream.send(message)
    } catch {
      state.pending.unshift(message)
      return
    }
  }
}

function attachHandlers(socket: any, handlers: {
  open: () => void
  message: (event: any) => void
  close: () => void
  error: (error: unknown) => void
}): void {
  socket.onopen = handlers.open
  socket.onmessage = handlers.message
  socket.onclose = handlers.close
  socket.onerror = handlers.error
}

export function liveRelayOpen(ws: any): void {
  const data = ws.data as LiveRelayData
  const state: RelayState = {
    client: ws,
    upstream: null,
    data,
    upstreamReady: false,
    validated: Boolean(data.attach),
    validating: false,
    firstClientMessage: !data.attach,
    pending: [],
    finalized: false,
  }
  states.set(ws, state)

  if (data.attach) {
    openOpenAiAttach(state)
    return
  }

  // A ticketed EZ Mode session already knows its provider: the server composed
  // the setup, so wait for nothing and open it now.
  if (data.geminiTicket) {
    state.firstClientMessage = false
    state.validating = true
    void startTicketedGeminiSession(state).catch((error) => {
      sendError(ws, 400, 'invalid_session', error instanceof Error ? error.message : String(error))
      closeSocket(ws)
    }).finally(() => {
      state.validating = false
    })
    return
  }

  // Otherwise the first client frame decides the provider: `session.start` is
  // OpenAI, `setup` is Gemini.
}

/** OpenAI sideband: attaches to an existing session to meter it. */
function openOpenAiAttach(state: RelayState): void {
  const isCloud = cloudForwarding()
  const authorization = `Bearer ${isCloud ? process.env.SHOGO_API_KEY : getNativeProviderApiKeySync('openai') || ''}`
  if (!authorization.slice(7)) {
    sendError(state.client, 503, 'provider_not_configured', 'The OpenAI provider is not configured.')
    closeSocket(state.client)
    return
  }
  if (!state.data.sessionId) {
    sendError(state.client, 400, 'session_required', 'A sideband needs a session id.')
    closeSocket(state.client)
    return
  }
  if (!isCloud) {
    const sessionId = state.data.sessionId
    void (async () => {
      const row = await (prisma as any).liveSessionMeter.findUnique({ where: { sessionId } })
      if (!row || row.workspaceId !== state.data.tokenPayload.workspaceId) {
        sendError(state.client, 403, 'session_not_found', 'Live session not found for this workspace.')
        closeSocket(state.client)
        return
      }
      // Sidebands exist to meter OpenAI sessions through OpenAI's attach
      // endpoint. A Google session is metered from its own usage frames on the
      // primary socket, so there is nothing to attach to.
      if (isGoogleLiveModel(row.model)) {
        sendError(state.client, 400, 'attach_not_supported', 'Gemini Live sessions cannot be attached to; they are metered on the session socket.')
        closeSocket(state.client)
        return
      }
      state.model = row.model
      state.backendModel = row.backendModel ?? undefined
      state.meter = {
        sessionId: row.sessionId,
        tokenPayload: state.data.tokenPayload,
        model: row.model,
        backendModel: row.backendModel ?? undefined,
        transport: 'sideband',
        responseIds: new Set(),
        startedAtMs: Date.now(),
      }
      connectOpenAiUpstream(state, authorization, isCloud)
    })().catch(() => closeSocket(state.client))
    return
  }
  connectOpenAiUpstream(state, authorization, isCloud)
}

function isGoogleLiveModel(model: string): boolean {
  // The meter stores whatever id the caller used: a catalog slug for EZ Mode
  // and direct SDK calls, a DB row id for a picker selection. Both resolve
  // through the merged registry; the static catalog covers an instance whose
  // DB rows have not loaded yet.
  const slug = normalizeLiveModelId(model)
  const provider = getMergedModelEntrySync(slug)?.provider ?? getModelEntry(slug)?.provider
  return provider === 'google'
}

async function validatePrimaryStart(state: RelayState, raw: unknown): Promise<boolean> {
  const event = toJson(raw)
  if (
    !event ||
    (event.type !== 'session.start' && !(event.setup && typeof event.setup === 'object')) ||
    (event.type === 'session.start' && (!event.session || typeof event.session !== 'object'))
  ) {
    sendError(state.client, 400, 'session_start_required', 'The first Live event must be session.start or a Gemini setup.')
    closeSocket(state.client)
    return false
  }

  if (event.setup && typeof event.setup === 'object') {
    return startGeminiSession(state, event.setup as GeminiLiveSetup)
  }

  const session = event.session as LiveSessionStart
  const result = await validateLiveSessionStart(state.data.tokenPayload, session, {
    allowCloudForwarding: cloudForwarding(),
  })
  if (!result.ok) {
    sendError(state.client, result.status, result.code, result.message)
    closeSocket(state.client)
    return false
  }
  if (!(await admitBalance(state))) return false

  state.provider = 'openai'
  state.model = session.model
  state.backendModel = result.backendModel
  const forwardedSession: LiveSessionStart = {
    ...session,
    model: result.upstreamModel,
    ...(result.upstreamBackendModel && session.delegation?.responses
      ? {
          delegation: {
            ...session.delegation,
            responses: {
              ...session.delegation.responses,
              model: result.upstreamBackendModel,
            },
          },
        }
      : {}),
  }
  state.firstForwardedMessage = JSON.stringify({ ...event, session: forwardedSession })
  state.validated = true
  const isCloud = cloudForwarding()
  const authorization = `Bearer ${isCloud ? process.env.SHOGO_API_KEY : getNativeProviderApiKeySync('openai') || ''}`
  if (!authorization.slice(7)) {
    sendError(state.client, 503, 'provider_not_configured', 'The OpenAI provider is not configured.')
    closeSocket(state.client)
    return false
  }
  connectOpenAiUpstream(state, authorization, isCloud)
  return true
}

/**
 * The Gemini leg of the gate: validate the setup (visibility, member access,
 * balance), then open Google. The setup we forward is ours, not the client's:
 * the model is rewritten to `models/<id>` and resumption/compression are merged
 * in, so the caller can't opt out of the settings a long call needs.
 */
async function startGeminiSession(
  state: RelayState,
  setup: GeminiLiveSetup,
): Promise<boolean> {
  const result = await validateLiveSessionStart(state.data.tokenPayload, { setup }, {
    allowCloudForwarding: cloudForwarding(),
  })
  if (!result.ok) {
    sendError(state.client, result.status, result.code, result.message)
    closeSocket(state.client)
    return false
  }
  if (!(await admitBalance(state))) return false

  const isCloud = cloudForwarding()
  const key = getNativeProviderApiKeySync('google') || ''
  if (!isCloud && !key) {
    sendError(state.client, 503, 'provider_not_configured', 'The Google provider is not configured for Live Sessions.')
    closeSocket(state.client)
    return false
  }

  state.provider = 'google'
  // The meter names the session by the id the caller used (a catalog slug for
  // EZ Mode and direct SDK callers, a row id for a picker selection), the same
  // way the OpenAI path does.
  state.model = typeof setup.model === 'string' ? normalizeLiveModelId(setup.model) : result.model.id
  // Strip the OpenAI-only delegation block; it has no meaning to Google and the
  // API rejects unknown setup fields.
  const forwarded: Record<string, unknown> = { ...setup, model: result.upstreamModel }
  delete forwarded.delegation
  const forwardedSetup = withGeminiSessionDefaults(forwarded)

  state.gemini = startGeminiUpstream({
    client: state.client,
    setup: forwardedSetup,
    forwarding: isCloud,
    target: isCloud
      ? { url: cloudWebSocketUrl('/api/ai/v1/live/sessions'), headers: { Authorization: `Bearer ${process.env.SHOGO_API_KEY}` } }
      // The key rides in a header, never the URL, so it cannot leak into a log
      // or an error message that quotes the endpoint.
      : { url: GEMINI_LIVE_WS_URL, headers: { 'x-goog-api-key': key } },
    onSetupComplete: async () => {
      // A forwarding desktop bills nothing: the cloud relay mints the id and
      // charges the session, and its `{ shogo: { sessionId } }` frame reaches
      // the browser through this pipe.
      if (isCloud) return undefined
      const sessionId = `glive_${nanoid(24)}`
      state.meter = createMeter(state, sessionId)
      try {
        await ensureLiveSessionMeter(state.meter)
      } catch (error) {
        // Report it with the ids and still hand the client its session id: the
        // Google session is live, and dropping the id used to leave the caller
        // with an unattachable session and no trace of why.
        logLiveMeterFailure('gemini setup meter write', state.meter, error)
      }
      return sessionId
    },
    onFrame: (raw) => {
      if (!state.meter) return
      void observeGeminiEvent(state.meter, raw).catch((error) => {
        console.error('[Live] gemini usage observation failed:', error)
      })
    },
    onClose: () => {
      if (state.meter && !state.finalized) {
        state.finalized = true
        void finalizeLiveSessionMeter(state.meter, { confirmed: false }).catch((error) => {
          console.error('[Live] unconfirmed billing failed:', error)
        })
      }
      closeSocket(state.client)
      states.delete(state.client)
    },
  })
  state.validated = true
  state.upstreamReady = true
  // Anything the client sent while validation was in flight goes out now, in
  // order. The setup frame itself is never replayed: our own setup already went.
  for (const message of state.pending.splice(0)) state.gemini.send(message)
  return true
}

/** Compose a ticketed EZ Mode session's setup server-side and open it. */
async function startTicketedGeminiSession(state: RelayState): Promise<void> {
  const ticket = state.data.geminiTicket
  if (!ticket) throw new Error('Missing Gemini session ticket.')
  const { composeEzModeGeminiSetup } = await import('./ez-mode-gemini')
  const setup = await composeEzModeGeminiSetup({
    projectId: ticket.projectId,
    model: ticket.model,
  })
  const started = await startGeminiSession(state, setup)
  if (!started) throw new Error('Gemini Live session was refused.')
}

function connectOpenAiUpstream(state: RelayState, authorization: string, isCloud: boolean): void {
  const path = state.data.attach && state.data.sessionId
    ? `/api/ai/v1/live/sessions/${encodeURIComponent(state.data.sessionId)}/attach`
    : '/api/ai/v1/live/sessions'
  const url = isCloud ? cloudWebSocketUrl(path) : (
    state.data.attach && state.data.sessionId
      ? `wss://api.openai.com/v1/live/sessions/${encodeURIComponent(state.data.sessionId)}/attach`
      : 'wss://api.openai.com/v1/live/sessions'
  )
  let upstream: any
  try {
    upstream = openSocket(url, authorization)
  } catch (error) {
    sendError(state.client, 502, 'upstream_connect_failed', String(error))
    closeSocket(state.client)
    return
  }
  state.upstream = upstream
  attachHandlers(upstream, {
    open: () => {
      state.upstreamReady = true
      flush(state)
    },
    message: (event) => {
      const raw = event?.data ?? event
      void observeUpstream(state, raw)
      try { state.client.send(raw) } catch {}
    },
    close: () => {
      if (state.meter && !state.finalized && !isCloud) {
        state.finalized = true
        void finalizeLiveSessionMeter(state.meter, { confirmed: false }).catch((error) => {
          console.error('[Live] unconfirmed billing failed:', error)
        })
      }
      closeSocket(state.client)
      states.delete(state.client)
    },
    error: (error) => {
      console.error('[Live] upstream socket error:', error)
    },
  })
}

export function liveRelayMessage(ws: any, raw: unknown): void {
  const state = states.get(ws)
  if (!state) return

  if (state.firstClientMessage) {
    state.firstClientMessage = false
    state.validating = true
    void validatePrimaryStart(state, raw).then((ok) => {
      state.validating = false
      if (!ok) return
      if (state.provider === 'openai') {
        // Messages received while async validation was in flight are already
        // queued; session.start must remain ahead of them.
        state.pending.unshift(state.firstForwardedMessage ?? raw)
        flush(state)
      }
    }).catch((error) => {
      sendError(ws, 400, 'invalid_session', error instanceof Error ? error.message : String(error))
      closeSocket(ws)
    })
    return
  }

  if (state.gemini) {
    state.gemini.send(raw)
    return
  }

  if (state.validating || !state.validated || !state.upstreamReady) {
    state.pending.push(raw)
    return
  }
  try { state.upstream.send(raw) } catch {}
}

export function liveRelayClose(ws: any): void {
  const state = states.get(ws)
  if (!state) return
  if (state.meter && !state.finalized) {
    state.finalized = true
    void finalizeLiveSessionMeter(state.meter, { confirmed: false }).catch(() => {})
  }
  if (state.gemini) state.gemini.close()
  closeSocket(state.upstream)
  states.delete(ws)
}

/**
 * Start a server-side sideband for WebRTC sessions so Shogo can meter the
 * duration even though audio travels directly between the browser and OpenAI.
 */
export function startLiveSidebandMeter(
  context: LiveSessionMeterContext,
  openaiApiKey: string,
): void {
  const Socket = (globalThis as any).WebSocket
  let socket: any
  try {
    socket = new Socket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(context.sessionId)}/attach`, {
      headers: { Authorization: `Bearer ${openaiApiKey}` },
    })
  } catch (error) {
    console.error('[Live] failed to attach metering sideband:', error)
    return
  }
  let finalized = false
  attachHandlers(socket, {
    open: () => {},
    message: (event) => {
      const raw = event?.data ?? event
      void observeLiveEvent(context, raw).then(() => {
        const parsed = toJson(raw)
        if (parsed?.type === 'session.closed' && !finalized) {
          finalized = true
          const seconds = typeof parsed.usage?.seconds === 'number' ? parsed.usage.seconds : undefined
          return finalizeLiveSessionMeter(context, { confirmed: true, seconds })
        }
      }).catch((error) => console.error('[Live] sideband event error:', error))
    },
    close: () => {
      // A sideband disconnect does not mean the browser's primary WebRTC
      // session ended. Keep the meter open; a later session.closed event (or
      // an explicit server-side cleanup path) is the billing boundary.
      if (!finalized) console.warn('[Live] metering sideband disconnected before session.closed')
    },
    error: (error) => console.error('[Live] sideband socket error:', error),
  })
}

export function isLiveRelayData(value: unknown): value is LiveRelayData {
  return !!value && typeof value === 'object' && (value as any).kind === 'live-relay'
}
