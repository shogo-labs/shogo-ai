// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Google Live upstream leg for the Live relay.
 *
 * Gemini Live is WebSocket-only (`BidiGenerateContent`) and has no WebRTC and no
 * server-run backend, so it cannot reuse the OpenAI transport. What it *does*
 * share with GPT-Live is everything around the socket: the same session gate,
 * the same meter, the same SDK hook. This module owns only the upstream half —
 * connect, forward, survive Google's connection rotation.
 *
 * Protocol notes that are easy to get wrong (checked against a live session on
 * 2026-12-03):
 *  - Upstream frames are JSON, usually delivered as bytes, and Google sends
 *    empty `{}` heartbeats.
 *  - `usageMetadata` is per **turn**, not a running total.
 *  - `setupComplete` is the only signal that the session is live; audio sent
 *    before it may be dropped, so we hold it.
 *  - Google closes a connection after ~10 minutes (`goAway` first), and a
 *    connection is only resumable if the setup asked for `sessionResumption`.
 */

export const GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

/** 100 ms of 16 kHz PCM is sent per frame, so this is ~25 s of held audio. */
const MAX_BUFFERED_FRAMES = 250
/** Consecutive reconnect attempts allowed before the call is ended. */
const MAX_RECONNECT_ATTEMPTS = 2
const RECONNECT_DELAY_MS = 300

export interface GeminiSocketLike {
  send(data: unknown): void
  close?(): void
  onopen?: (() => void) | null
  onmessage?: ((event: unknown) => void) | null
  onclose?: ((event: unknown) => void) | null
  onerror?: ((error: unknown) => void) | null
}

export type GeminiSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => GeminiSocketLike

export interface GeminiUpstreamHost {
  /** The browser's socket; parsed upstream frames are forwarded here as JSON text. */
  client: { send(data: unknown): void }
  /** The validated setup, its model already rewritten to `models/<id>`. */
  setup: Record<string, unknown>
  /** Google directly (key in a header) or Shogo Cloud (Bearer) when forwarding. */
  target: { url: string; headers: Record<string, string> }
  /**
   * Desktop → cloud forwarding: the cloud relay owns the Google connection,
   * including resumption and metering, so this leg is a plain pipe.
   */
  forwarding?: boolean
  /**
   * Called once per session when Google confirms the setup. Returns the session
   * id Shogo mints, which is announced to the client before `setupComplete`.
   */
  onSetupComplete?: () => string | undefined | Promise<string | undefined>
  /** Every parsed upstream frame, as it arrives (metering hook). */
  onFrame?: (raw: string, parsed: Record<string, unknown> | null) => void
  /** The call is over and the client socket should be closed. */
  onClose?: () => void
  log?: (message: string, detail?: unknown) => void
  openSocket?: GeminiSocketFactory
}

export interface GeminiUpstreamHandle {
  /** Forward one client frame upstream, or hold it until the session is live. */
  send(raw: unknown): void
  /** Close deliberately: no reconnect, no further frames. */
  close(): void
}

function decodeFrame(raw: unknown): string | null {
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw)
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw))
  return null
}

function parseFrame(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Merge in the two settings a long call depends on, without overriding a caller
 * that set its own: resumption (so Google can hand us a handle to continue
 * from) and sliding-window compression (so a 15-minute audio-only call does not
 * simply end). The setup the relay forwards is this one, never the raw client
 * object.
 */
export function withGeminiSessionDefaults(setup: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...setup }
  if (!isObject(next.sessionResumption)) next.sessionResumption = {}
  if (!isObject(next.contextWindowCompression)) {
    next.contextWindowCompression = { slidingWindow: {} }
  }
  return next
}

function defaultOpenSocket(url: string, headers: Record<string, string>): GeminiSocketLike {
  const Socket = (globalThis as any).WebSocket
  return new Socket(url, { headers })
}

/**
 * Open one Gemini session. The returned handle survives Google's connection
 * rotation: the client socket stays open, the meter keeps running, and audio
 * sent while the upstream is reconnecting is replayed in order.
 */
export function startGeminiUpstream(host: GeminiUpstreamHost): GeminiUpstreamHandle {
  const openSocket = host.openSocket ?? defaultOpenSocket
  const log = host.log ?? ((message: string, detail?: unknown) => {
    console.warn(`[Live:gemini] ${message}`, detail ?? '')
  })

  let socket: GeminiSocketLike | null = null
  let ready = false
  let established = false
  let closed = false
  let reconnects = 0
  let handle: string | null = null
  let buffer: string[] = []

  const forward = (raw: string, parsed: Record<string, unknown> | null) => {
    host.onFrame?.(raw, parsed)
    try {
      host.client.send(raw)
    } catch (error) {
      log('client send failed', error)
    }
  }

  const finish = () => {
    if (closed) return
    closed = true
    buffer = []
    const current = socket
    socket = null
    ready = false
    try {
      current?.close?.()
    } catch {}
    host.onClose?.()
  }

  const flush = () => {
    const current = socket
    if (!current || !ready) return
    while (buffer.length > 0) {
      const frame = buffer.shift()!
      try {
        current.send(frame)
      } catch (error) {
        buffer.unshift(frame)
        log('replay failed, keeping the rest buffered', error)
        return
      }
    }
  }

  const onSetupComplete = async (raw: string, parsed: Record<string, unknown>) => {
    ready = true
    const first = !established
    established = true
    // A successful resume restarts the retry budget: a long call may rotate
    // through several connections and only consecutive failures should end it.
    reconnects = 0
    if (first) {
      try {
        const sessionId = await host.onSetupComplete?.()
        if (sessionId && !closed) {
          try {
            host.client.send(JSON.stringify({ shogo: { sessionId } }))
          } catch {}
        }
      } catch (error) {
        log('session id minting failed', error)
      }
    }
    if (closed) return
    forward(raw, parsed)
    flush()
  }

  const handleFrame = (text: string) => {
    const parsed = parseFrame(text)
    if (!parsed) {
      forward(text, null)
      return
    }
    const update = parsed.sessionResumptionUpdate
    if (isObject(update) && typeof update.newHandle === 'string') handle = update.newHandle
    if (parsed.goAway !== undefined) {
      // Google is rotating this connection. Anything the caller says now is
      // held and replayed on the resumed one instead of being sent into a
      // socket that is about to close.
      ready = false
    }
    if (parsed.setupComplete !== undefined) {
      void onSetupComplete(text, parsed)
      return
    }
    forward(text, parsed)
  }

  const handlePayload = (payload: unknown) => {
    const text = decodeFrame(payload)
    if (text !== null) {
      handleFrame(text)
      return
    }
    // Some runtimes hand binary frames over as Blobs.
    if (payload && typeof (payload as Blob).text === 'function') {
      void (payload as Blob).text().then(handleFrame).catch(() => {})
    }
  }

  const connect = (resume: boolean) => {
    if (closed) return
    const setup = resume && handle
      ? withGeminiSessionDefaults({ ...host.setup, sessionResumption: { handle } })
      : withGeminiSessionDefaults(host.setup)
    let next: GeminiSocketLike
    try {
      next = openSocket(host.target.url, host.target.headers)
    } catch (error) {
      log('connect failed', error)
      finish()
      return
    }
    socket = next
    ready = false
    next.onopen = () => {
      if (socket !== next || closed) return
      try {
        next.send(JSON.stringify({ setup }))
      } catch (error) {
        log('setup send failed', error)
        finish()
      }
    }
    next.onmessage = (event) => {
      if (socket !== next || closed) return
      handlePayload((event as { data?: unknown })?.data ?? event)
    }
    next.onclose = (event) => {
      if (socket !== next) return
      socket = null
      ready = false
      if (closed) return
      // Desktop → cloud: the cloud relay owns resumption, so a closed upstream
      // is the end of the call from this side.
      if (host.forwarding) {
        finish()
        return
      }
      if (handle && reconnects < MAX_RECONNECT_ATTEMPTS) {
        reconnects += 1
        log('upstream closed, resuming', { attempt: reconnects, code: (event as { code?: number })?.code })
        setTimeout(() => connect(true), RECONNECT_DELAY_MS)
        return
      }
      log('upstream closed without a resumable handle', { code: (event as { code?: number })?.code })
      finish()
    }
    next.onerror = (error) => {
      // Google reports protocol errors as JSON frames, so this is transport-level
      // only; the close handler decides whether the call continues.
      log('upstream socket error', error)
    }
  }

  connect(false)

  return {
    send(raw) {
      if (closed) return
      const text = typeof raw === 'string' ? raw : decodeFrame(raw)
      if (text === null) return
      if (!ready) {
        // Frames that arrive before the session is live are held in order and
        // replayed once it is; when the buffer is full the newest frame is
        // dropped so the audio the user already spoke is never the missing part.
        if (buffer.length < MAX_BUFFERED_FRAMES) buffer.push(text)
        return
      }
      try {
        socket?.send(text)
      } catch (error) {
        log('upstream send failed', error)
      }
    },
    close() {
      finish()
    },
  }
}
