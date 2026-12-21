// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Fetch wrapper that makes an AI SDK chat stream durable across mid-turn
 * disconnects.
 *
 * The runtime emits three out-of-band data events on every chat turn:
 *   - `data-turn-start`    — once at the start with `{ turnId, chatSessionId }`
 *   - `data-turn-seq`      — every ~250ms with `{ seq }` (last buffered chunk)
 *   - `data-turn-complete` — exactly once at clean termination
 *
 * If the response body ends without ever emitting `data-turn-complete` —
 * whether by a clean premature EOF OR by a mid-stream transport failure that
 * makes `reader.read()` throw (an HTTP/2 reset surfacing as
 * `net::ERR_HTTP2_PROTOCOL_ERROR` / `TypeError: network error`, or an aborted
 * `BodyStreamBuffer`) — the turn was interrupted (proxy idle timeout, mobile
 * background, network blip, etc.) but the runtime is almost certainly still
 * producing tokens into its in-memory buffer. This wrapper transparently calls
 * the `/stream?fromSeq=N` endpoint and continues piping bytes into the
 * underlying body so the AI SDK never sees a disconnect. Only if every resume
 * attempt is exhausted does an unrecovered transport error propagate to the
 * AI SDK.
 *
 * The wrapper is invisible to the AI SDK: it returns a Response whose body
 * is a single ReadableStream that keeps yielding bytes across reconnects
 * until either `data-turn-complete` arrives or the resume budget is
 * exhausted.
 */

export interface AutoResumingFetchOptions {
  /**
   * Total attempts for the initial chat POST when fetch fails before a
   * Response exists. A request with a client turn id is idempotent server-side,
   * so one bounded retry covers transient browser/network failures such as
   * iOS Safari's "Load failed". Default 2 (one retry).
   */
  initialRequestAttempts?: number
  /**
   * Maximum number of automatic resume attempts after a premature EOF.
   * Each attempt uses exponential backoff capped at `maxBackoffMs`.
   * Default 8.
   */
  maxResumeAttempts?: number
  /** Initial backoff delay in ms. Default 500. */
  initialBackoffMs?: number
  /** Maximum backoff delay in ms. Default 5000. */
  maxBackoffMs?: number
  /**
   * Override the resume URL builder. By default the wrapper assumes the
   * chat POST URL ends in `/chat` and the resume URL is the same with
   * `/{chatSessionId}/stream` appended.
   */
  buildResumeUrl?: (chatPostUrl: string, chatSessionId: string) => string
  /** Optional logger; defaults to console. Pass null to silence. */
  logger?: { warn: (...args: any[]) => void; log: (...args: any[]) => void } | null
  /**
   * Wire-level liveness callback. Fired for EVERY chunk the wrapper
   * reads off the underlying fetch body, including SSE comment lines
   * (e.g. the API's `: proxy-keep-alive\n\n` heartbeat) that never
   * surface to the AI SDK as a `data-*` event. Use this to drive a
   * stall watchdog that needs to distinguish "stream is dead" from
   * "stream is alive but pre-text-delta".
   *
   * Receives the raw chunk byte length so callers can also use it for
   * lightweight throughput metering. Errors thrown inside the callback
   * are caught and ignored — this hook is best-effort and must never
   * break the body pipeline.
   */
  onChunk?: (info: { bytes: number; resumed: boolean }) => void
  /**
   * A chat send that the server queued instead of running (SHO-689): the
   * workspace's desktop is offline, so the turn waits for it. The answer is a
   * `202` with a JSON body (`{ queued: true, queuedMessageId, … }`), which the AI
   * SDK would otherwise read as an empty event stream — the message sat in the
   * transcript with no reply and no explanation.
   *
   * The wrapper reports it here and answers with an event stream that ends at
   * once, so no assistant turn is started. The caller shows the message as
   * queued and the desktop runs the turn when it comes back.
   */
  onQueued?: (info: QueuedChatTurn) => void
}

/** What a `202 { queued: true }` chat answer says. */
export interface QueuedChatTurn {
  queuedMessageId: string | null
  /** The machine the turn waits for, when the server named it. */
  hostName: string | null
  instanceId: string | null
  message: string | null
}

const DEFAULT_OPTIONS: Required<Omit<AutoResumingFetchOptions, 'buildResumeUrl' | 'logger' | 'onChunk' | 'onQueued'>> = {
  initialRequestAttempts: 2,
  maxResumeAttempts: 8,
  initialBackoffMs: 500,
  maxBackoffMs: 5_000,
}

/** The SDK's resume convention: `${chatPostUrl}/${chatSessionId}/stream`. */
const RESUME_STREAM_URL = /\/([^/?#]+)\/stream(?:[?#]|$)/

const TURN_HEADER = {
  TURN_ID: 'X-Turn-Id',
  CHAT_SESSION_ID: 'X-Chat-Session-Id',
} as const

let readableStreamResponseSupport:
  | { responseCtor: typeof Response; supported: boolean }
  | null = null

/**
 * Default resume URL builder: appends `/<chatSessionId>/stream` to a chat
 * POST URL like `…/projects/<id>/chat` or `…/agent/chat`.
 */
export function defaultBuildResumeUrl(chatPostUrl: string, chatSessionId: string): string {
  // Strip a trailing slash, then append `/<chatSessionId>/stream`.
  const trimmed = chatPostUrl.replace(/\/+$/, '')
  return `${trimmed}/${encodeURIComponent(chatSessionId)}/stream`
}

function responseConstructorSupportsReadableStreamBody(): boolean {
  const responseCtor = globalThis.Response
  if (readableStreamResponseSupport?.responseCtor === responseCtor) {
    return readableStreamResponseSupport.supported
  }

  let supported = false
  try {
    const probe = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
    supported = !!new responseCtor(probe).body
  } catch {
    supported = false
  }

  readableStreamResponseSupport = { responseCtor, supported }
  return supported
}

async function drainStreamBody(body: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    try { reader.releaseLock() } catch { /* noop */ }
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out as Uint8Array<ArrayBuffer>
}

function createBodyPreservingResponse(source: Response, body: ReadableStream<Uint8Array>): Response {
  let currentBody = body
  let consumed = false

  const responseLike = {
    get body() {
      return currentBody
    },
    get bodyUsed() {
      return consumed || currentBody.locked
    },
    get headers() {
      return source.headers
    },
    get ok() {
      return source.ok
    },
    get redirected() {
      return source.redirected
    },
    get status() {
      return source.status
    },
    get statusText() {
      return source.statusText
    },
    get type() {
      return source.type
    },
    get url() {
      return source.url
    },
    async arrayBuffer() {
      if (consumed) throw new TypeError('Body is already used')
      consumed = true
      const bytes = await drainStreamBody(currentBody)
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    },
    async bytes() {
      if (consumed) throw new TypeError('Body is already used')
      consumed = true
      return drainStreamBody(currentBody)
    },
    async text() {
      return new TextDecoder().decode(await this.bytes())
    },
    async json() {
      return JSON.parse(await this.text())
    },
    async blob() {
      const type = source.headers.get('Content-Type') ?? ''
      return new Blob([await this.arrayBuffer()], { type })
    },
    async formData() {
      throw new TypeError('formData() is not supported for streaming chat responses')
    },
    clone() {
      if (consumed || currentBody.locked) {
        throw new TypeError('Body is already used')
      }
      const [bodyForOriginal, bodyForClone] = currentBody.tee()
      currentBody = bodyForOriginal
      return createBodyPreservingResponse(source, bodyForClone)
    },
  }

  return responseLike as unknown as Response
}

function createResponseWithBody(source: Response, body: ReadableStream<Uint8Array>): Response {
  if (responseConstructorSupportsReadableStreamBody()) {
    return new Response(body, {
      status: source.status,
      statusText: source.statusText,
      headers: source.headers,
    })
  }

  // React Native / Expo can expose a native ReadableStream on the original
  // fetch response while global Response cannot re-wrap that stream. Returning
  // a Response-compatible object preserves the body so the AI SDK can consume
  // the stream instead of failing with "The response body is empty."
  return createBodyPreservingResponse(source, body)
}

/**
 * Give a non-2xx chat response a readable body.
 *
 * The AI SDK turns a failed chat request into `new Error(await
 * response.text())`. When the API/proxy answers with no body — a 401 from the
 * auth middleware, a bare 502 from an evicted pod, a 504 from the gateway — that
 * becomes an `Error` whose `message` is `""`. The panel then renders `""` as the
 * error (`formatErrorMessage` passes empty text through), and Sentry files it as
 * "Error: No error message" with `rawMessage: ""`, so neither the user nor the
 * dashboard learns which status refused the send (SHOGO-ANDROID-5: 447 events
 * across 108 users).
 *
 * Substituting a JSON envelope keeps the status — the one fact such a response
 * does carry — in front of the SDK, the UI and telemetry.
 */
async function ensureReadableErrorBody(response: Response): Promise<Response> {
  if (response.ok) return response
  // Read once and rebuild: the AI SDK reads this body itself, and a consumed
  // original would throw "Body already used" instead of surfacing the status.
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  const substitute = !text.trim()
  const statusText = response.statusText ? ` ${response.statusText}` : ''
  const body = substitute
    ? JSON.stringify({
        error: {
          code: `chat_stream_http_${response.status}`,
          message: `The chat request failed (HTTP ${response.status}${statusText}).`,
        },
      })
    : text
  const headers = new Headers(response.headers)
  if (substitute) headers.set('content-type', 'application/json')
  // The original length described the bytes we replaced with.
  headers.delete('content-length')
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Read a `202 { queued: true }` chat answer, or null for anything else.
 *
 * The body is read from a clone: a response that turns out not to be a queue
 * answer is still the caller's to consume. A queue answer is small JSON, so the
 * clone costs nothing.
 */
async function queuedTurnFrom(response: Response): Promise<QueuedChatTurn | null> {
  if (response.status !== 202) return null
  if (!/application\/json/i.test(response.headers.get('content-type') ?? '')) return null
  let body: any
  try {
    body = await response.clone().json()
  } catch {
    return null
  }
  if (!body || body.queued !== true) return null
  // A queue answer names the queued row (the server persisted the person's
  // message) or refuses with `host_offline`. Other 202 JSON — the context
  // compaction route answers `{ compacted: false, queued: true }` — is not a
  // turn the desktop owes a reply to and must pass through untouched.
  const refusal = body.error ?? {}
  if (typeof body.queuedMessageId !== 'string' && refusal.code !== 'host_offline') return null
  const host = body.host ?? {}
  return {
    queuedMessageId: typeof body.queuedMessageId === 'string' ? body.queuedMessageId : null,
    hostName: typeof host.name === 'string' && host.name.trim() ? host.name : null,
    instanceId:
      typeof host.instanceId === 'string'
        ? host.instanceId
        : typeof refusal.instanceId === 'string'
          ? refusal.instanceId
          : null,
    message: typeof refusal.message === 'string' ? refusal.message : null,
  }
}

/**
 * An event stream with nothing in it, for a turn that is queued rather than
 * running. It closes at once, so the AI SDK finishes the send without starting
 * an assistant message — the queued row is the whole story.
 */
function emptyEventStreamResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
  if (responseConstructorSupportsReadableStreamBody()) {
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    })
  }
  return new Response(null, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  })
}

/**
 * Wrap a fetch implementation so that any chat POST whose response carries
 * `X-Turn-Id` + `X-Chat-Session-Id` headers, and any `…/<chatSessionId>/stream`
 * resume GET whose response carries `X-Turn-Id`, becomes auto-resuming on
 * premature stream termination.
 */
export function createAutoResumingFetch(
  baseFetch: typeof globalThis.fetch,
  options: AutoResumingFetchOptions = {},
): typeof globalThis.fetch {
  const opts = {
    ...DEFAULT_OPTIONS,
    buildResumeUrl: options.buildResumeUrl ?? defaultBuildResumeUrl,
    logger: options.logger === null ? null : (options.logger ?? console),
    ...options,
  }

  const wrapped: typeof globalThis.fetch = async (input, init) => {
    const method = (init?.method || 'GET').toUpperCase()
    const requestUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as Request).url
    // Wrap chat POSTs and the SDK's `resumeStream()` GET of
    // `…/<chatSessionId>/stream`. A resume stream outlives proxy idle
    // timeouts no better than the POST does, and without a `fromSeq`
    // reconnect here the panel's only recovery is another `resumeStream()`,
    // which replays the whole turn from seq 0. DELETE (stop) etc. pass through.
    const resumeMatch = method === 'GET' ? RESUME_STREAM_URL.exec(requestUrl) : null
    if (method !== 'POST' && !resumeMatch) {
      return baseFetch(input as any, init)
    }

    let initialResponse: Response | undefined
    let initialRequestError: unknown = null
    const initialAttempts = Math.max(1, opts.initialRequestAttempts)
    for (let attempt = 1; attempt <= initialAttempts; attempt++) {
      try {
        initialResponse = await baseFetch(input as any, init)
        initialRequestError = null
        break
      } catch (error) {
        initialRequestError = error
        const aborted =
          init?.signal?.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        if (aborted || attempt === initialAttempts) throw error

        const backoff = Math.min(
          opts.initialBackoffMs * Math.pow(2, attempt - 1),
          opts.maxBackoffMs,
        )
        if (opts.logger) {
          opts.logger.warn(
            `[AutoResume] initial chat request failed (${error instanceof Error ? error.message : String(error)}); retrying in ${backoff}ms (attempt ${attempt + 1}/${initialAttempts})`,
          )
        }
        await new Promise<void>((resolve) => setTimeout(resolve, backoff))
      }
    }
    // The loop either assigns a response or throws the final request error.
    // Keep this guard for TypeScript's definite-assignment analysis and for
    // unusual fetch implementations that resolve without a Response.
    if (initialRequestError || !initialResponse) {
      throw initialRequestError ?? new TypeError('Initial chat request failed')
    }
    // A send the server queued for an offline desktop (SHO-689). Reported before
    // the HTTP checks below: 202 is `ok`, and its JSON body is not a stream.
    const queuedTurn = await queuedTurnFrom(initialResponse)
    if (queuedTurn) {
      try {
        opts.onQueued?.(queuedTurn)
      } catch (err) {
        // The caller's UI must never be able to break the send path.
        opts.logger?.warn('[AutoResume] onQueued threw:', err)
      }
      return emptyEventStreamResponse()
    }
    if (!initialResponse.ok) return ensureReadableErrorBody(initialResponse)
    if (!initialResponse.body) return initialResponse

    const turnId = initialResponse.headers.get(TURN_HEADER.TURN_ID)
    const chatSessionId = resumeMatch
      ? decodeURIComponent(resumeMatch[1])
      : initialResponse.headers.get(TURN_HEADER.CHAT_SESSION_ID)
    // A stream relayed through a machine's tunnel carries no response headers,
    // so a remote machine's turn arrives without `X-Turn-Id`. The runtime's own
    // `data-turn-start` frame names the turn and session, so an event stream is
    // still resumable: the durable body learns both from that frame.
    const isEventStream = (initialResponse.headers.get('content-type') ?? '').includes('text/event-stream')
    if ((!turnId || !chatSessionId) && !isEventStream) {
      // Server didn't tag this response with durable turn metadata —
      // not a chat stream we can resume. Pass through.
      return initialResponse
    }

    const resolveResumeUrl = (sessionId: string) =>
      resumeMatch ? requestUrl.replace(/[?#].*$/, '') : opts.buildResumeUrl(requestUrl, sessionId)
    const initialSeq = resumeMatch
      ? Math.max(0, Number(new URL(requestUrl, 'http://x').searchParams.get('fromSeq')) || 0)
      : 0
    const logger = opts.logger

    const wrappedBody = createDurableBody({
      initialBody: initialResponse.body,
      resolveResumeUrl,
      chatSessionId: chatSessionId || requestChatSessionId(input, init),
      initialSeq,
      fetcher: baseFetch,
      maxResumeAttempts: opts.maxResumeAttempts,
      initialBackoffMs: opts.initialBackoffMs,
      maxBackoffMs: opts.maxBackoffMs,
      logger,
      turnId,
      onChunk: options.onChunk,
      // Carry the original request's credentials mode onto the internal
      // resume GET so same-site cookies — notably Cloudflare's `__cflb`
      // load-balancer affinity cookie — ride along and keep the reconnect
      // pinned to the region that owns the turn's stream buffer. Without
      // this the resume can be geo-steered to a different region that has
      // no buffer (204) or hasn't replicated the project row yet (404).
      credentials: init?.credentials,
    })

    // Re-construct the Response so the AI SDK reads from our durable body
    // but sees the original status / headers / content-type.
    return createResponseWithBody(initialResponse, wrappedBody)
  }

  return wrapped
}

/** The chat session the caller sent, for a response that did not echo it. */
function requestChatSessionId(input: unknown, init: RequestInit | undefined): string | null {
  try {
    const fromInit = init?.headers ? new Headers(init.headers).get(TURN_HEADER.CHAT_SESSION_ID) : null
    if (fromInit) return fromInit
    return typeof Request !== 'undefined' && input instanceof Request
      ? input.headers.get(TURN_HEADER.CHAT_SESSION_ID)
      : null
  } catch {
    return null
  }
}

interface DurableBodyOpts {
  initialBody: ReadableStream<Uint8Array>
  /** The resume endpoint for a session (`…/<chatSessionId>/stream`). */
  resolveResumeUrl: (chatSessionId: string) => string
  /** From the response or request headers; else learned from `data-turn-start`. */
  chatSessionId: string | null
  /** Seq the initial body starts after (a resume GET's `fromSeq`). */
  initialSeq?: number
  fetcher: typeof globalThis.fetch
  maxResumeAttempts: number
  initialBackoffMs: number
  maxBackoffMs: number
  logger: { warn: (...args: any[]) => void; log: (...args: any[]) => void } | null
  /** From `X-Turn-Id`; null when the response had no headers (a tunnel relay). */
  turnId: string | null
  onChunk?: (info: { bytes: number; resumed: boolean }) => void
  /**
   * Credentials mode forwarded from the original chat POST to the internal
   * resume GET so affinity cookies (e.g. Cloudflare `__cflb`) are sent and
   * the reconnect stays in the region that owns the stream buffer.
   */
  credentials?: RequestCredentials
}

function createDurableBody(opts: DurableBodyOpts): ReadableStream<Uint8Array> {
  const {
    initialBody,
    resolveResumeUrl,
    initialSeq = 0,
    fetcher,
    maxResumeAttempts,
    initialBackoffMs,
    maxBackoffMs,
    logger,
    onChunk,
    credentials,
  } = opts
  let turnId = opts.turnId
  let chatSessionId = opts.chatSessionId

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      // A stream has one terminal transition. In particular, Expo's native
      // stream bridge reports (rather than silently ignores) `close()` after
      // `error()`. Keep the terminal state ourselves so the cleanup path
      // never asks the bridge to close an already-errored stream.
      let streamErrored = false
      let lastSeq = initialSeq
      let turnCompleted = false
      let cancelled = false
      // A resumed body that starts a different turn (the session moved on)
      // must not be appended to this one.
      let foreignTurn = false
      let resumeAttempts = 0
      const encoder = new TextEncoder()
      // A fresh decoder is minted per underlying body (initial + each resume)
      // via `resetFrameBuffer()` so a multi-byte UTF-8 sequence split across a
      // disconnect boundary never corrupts the next body's first frame.
      let decoder = new TextDecoder()
      // Text of bytes read off the wire but NOT yet forwarded to the AI SDK.
      // Invariant: after every `flushCompleteFrames()` this holds AT MOST one
      // trailing PARTIAL SSE frame (everything up to the last `\n\n` has been
      // enqueued). On a mid-turn disconnect it is DISCARDED — see
      // `resetFrameBuffer()`.
      let pending = ''

      const log = (msg: string) => {
        if (logger) logger.log(`[AutoResume:${(turnId ?? 'unknown').slice(0, 8)}] ${msg}`)
      }
      const warn = (msg: string) => {
        if (logger) logger.warn(`[AutoResume:${(turnId ?? 'unknown').slice(0, 8)}] ${msg}`)
      }

      // Enqueue every COMPLETE SSE frame currently buffered in `pending`
      // (frames are delimited by a blank line, `\n\n`) into the AI SDK body,
      // parsing each for durable-turn book-keeping on the way out. A trailing
      // partial frame — the tail of a frame still mid-flight on the wire —
      // stays in `pending` and is NEVER forwarded until its `\n\n` arrives.
      //
      // This is the crux of the fix: the AI SDK's SSE/JSON parser must only
      // ever be handed whole frames. Forwarding a partial frame lets a
      // subsequent resume (which replays from a chunk/seq boundary that does
      // not line up with where the wire cut the frame) splice the truncated
      // head against a replayed frame → `AI_JSONParseError: Expected '}'`.
      //
      // Returns false if the downstream consumer (AI SDK) cancelled.
      const flushCompleteFrames = (): boolean => {
        let idx = pending.indexOf('\n\n')
        if (idx === -1) return true
        let out = ''
        while (idx !== -1) {
          if (!parseFrame(pending.slice(0, idx))) {
            foreignTurn = true
            pending = ''
            break
          }
          out += pending.slice(0, idx + 2)
          pending = pending.slice(idx + 2)
          idx = pending.indexOf('\n\n')
        }
        try {
          if (out) controller.enqueue(encoder.encode(out))
        } catch {
          // Downstream (AI SDK) cancelled — stop pumping.
          cancelled = true
          return false
        }
        return !foreignTurn
      }

      // Drop any buffered partial frame and reset the streaming decoder before
      // reattaching to a new (resumed) body. The resume replays the interrupted
      // frame in full from `?fromSeq=N`, so keeping the stale partial around
      // would re-create the very splice we are guarding against.
      const resetFrameBuffer = () => {
        pending = ''
        decoder = new TextDecoder()
      }

      // Returns false for a frame that starts a different turn than this one.
      const parseFrame = (frame: string): boolean => {
        // AI SDK / SSE frame: lines like `data: {...}` joined by \n. We
        // only care about `data:` lines whose payload looks like one of
        // our durable-turn marker events.
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (!payload || payload === '[DONE]') continue
          // Cheap pre-filter to avoid JSON.parse on every text-delta.
          if (
            !payload.includes('data-turn-seq') &&
            !payload.includes('data-turn-complete') &&
            !payload.includes('data-turn-start')
          ) {
            continue
          }
          try {
            const evt = JSON.parse(payload)
            if (evt?.type === 'data-turn-start') {
              const startedTurn = typeof evt?.data?.turnId === 'string' ? evt.data.turnId : null
              if (startedTurn && turnId && startedTurn !== turnId) {
                warn(`resume returned a different turn (${startedTurn}); stopping`)
                return false
              }
              if (startedTurn && !turnId) turnId = startedTurn
              if (!chatSessionId && typeof evt?.data?.chatSessionId === 'string') {
                chatSessionId = evt.data.chatSessionId
              }
            } else if (evt?.type === 'data-turn-seq' && typeof evt?.data?.seq === 'number') {
              if (evt.data.seq > lastSeq) lastSeq = evt.data.seq
            } else if (evt?.type === 'data-turn-complete') {
              turnCompleted = true
            }
          } catch {
            /* ignore — wasn't actually one of our markers */
          }
        }
        return true
      }

      const pumpBody = async (
        body: ReadableStream<Uint8Array>,
        resumed: boolean,
      ): Promise<{ bytes: number; error?: unknown }> => {
        const reader = body.getReader()
        let bytes = 0
        try {
          while (!cancelled) {
            let done: boolean
            let value: Uint8Array | undefined
            try {
              const r = await reader.read()
              done = r.done
              value = r.value
            } catch (err) {
              // Mid-stream transport failure — the underlying HTTP/2 stream was
              // reset (`net::ERR_HTTP2_PROTOCOL_ERROR` → `TypeError: network
              // error`) or the body buffer was aborted (`BodyStreamBuffer was
              // aborted`). This is NOT a clean EOF, but the runtime is almost
              // certainly still buffering the turn server-side, so treat it
              // exactly like a premature EOF: return (rather than throw) so the
              // caller's resume loop can reattach via `/stream?fromSeq=N`
              // instead of killing the whole stream. The error is surfaced so an
              // eventual give-up can still propagate it to the UI.
              return { bytes, error: err }
            }
            if (done) return { bytes }
            if (!value) continue
            bytes += value.byteLength
            // Wire-level liveness signal — fire BEFORE enqueueing so a
            // downstream cancel (e.g. user-stop) that throws from
            // `controller.enqueue()` doesn't swallow the heartbeat for
            // the chunk we just successfully read. Fired per RAW read (not
            // per forwarded frame) so a long partial frame still counts as
            // liveness for the stall watchdog. Best-effort; never let a buggy
            // callback break the body pipeline.
            if (onChunk) {
              try {
                onChunk({ bytes: value.byteLength, resumed })
              } catch {
                /* swallow — onChunk is advisory */
              }
            }
            // Accumulate the raw bytes and forward only COMPLETE frames. A
            // trailing partial frame is held back (and dropped on the next
            // resume) so the AI SDK never parses a spliced/half `data:` line.
            pending += decoder.decode(value, { stream: true })
            if (!flushCompleteFrames()) {
              // Downstream consumer (AI SDK) cancelled — stop pumping.
              return { bytes }
            }
          }
        } finally {
          try { reader.releaseLock() } catch { /* noop */ }
        }
        return { bytes }
      }

      const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

      // Tracks the most recent mid-stream transport error (a thrown
      // `reader.read()`), if any. A clean pump (EOF) clears it. If we
      // ultimately give up while one is still pending, we propagate it so the
      // UI surfaces the interrupted state instead of silently truncating.
      let lastTransportError: unknown = null

      try {
        const firstPump = await pumpBody(initialBody, /* resumed */ false)
        lastTransportError = firstPump.error ?? null

        // Without a turn and session there is nothing to reattach to: such a
        // body ends (or errors) exactly as the underlying response did.
        while (
          !turnCompleted &&
          !cancelled &&
          !foreignTurn &&
          turnId &&
          chatSessionId &&
          resumeAttempts < maxResumeAttempts
        ) {
          resumeAttempts++
          const backoff = Math.min(
            initialBackoffMs * Math.pow(2, resumeAttempts - 1),
            maxBackoffMs,
          )
          const reason = lastTransportError
            ? `stream errored mid-turn (${(lastTransportError as any)?.message || lastTransportError})`
            : 'stream EOF without turn-complete'
          warn(
            `${reason}; reconnecting fromSeq=${lastSeq} (attempt ${resumeAttempts}/${maxResumeAttempts}, backoff ${backoff}ms)`,
          )
          await sleep(backoff)
          if (cancelled) break

          let resumeRes: Response
          try {
            const url = `${resolveResumeUrl(chatSessionId)}?fromSeq=${lastSeq}`
            resumeRes = await fetcher(url, { method: 'GET', credentials })
          } catch (err: any) {
            lastTransportError = err
            warn(`resume fetch threw: ${err?.message || err}`)
            continue
          }

          // Only a 200 with a body is a resumable stream. Any other status is
          // terminal: 204 = turn no longer buffered; 4xx/5xx (e.g. a 404 from
          // a region that doesn't own the session, a 401/403 auth failure, a
          // 503 from a down home-region peer) is NOT a stream and must never
          // be pumped into the AI SDK body or retried. Retrying a hard 404
          // here is what produced the observed "50-75 stream 404s/min" storm:
          // the error body has bytes > 0, which reset the attempt counter and
          // looped forever. Stop and let the UI surface a Retry instead.
          if (resumeRes.status !== 200 || !resumeRes.body) {
            log(`resume returned ${resumeRes.status} — not a resumable stream, stopping`)
            try { resumeRes.body?.cancel() } catch { /* noop */ }
            break
          }

          // Confirm we're still talking about the same turn. If the
          // server has rotated to a new turnId on the same session, we
          // would corrupt the AI SDK accumulator by appending the new
          // turn's bytes onto the old one — bail out instead.
          const resumeTurnId = resumeRes.headers.get(TURN_HEADER.TURN_ID)
          if (resumeTurnId && resumeTurnId !== turnId) {
            warn(`resume returned a different turnId (${resumeTurnId}); stopping`)
            try { resumeRes.body.cancel() } catch { /* noop */ }
            break
          }

          // Discard any partial frame left over from the interrupted body.
          // The resume replays that frame in full from `?fromSeq=N`, so
          // keeping the truncated head would splice it against the replayed
          // copy — the `AI_JSONParseError` this whole wrapper must avoid.
          resetFrameBuffer()

          // Snapshot the durable seq cursor BEFORE pumping so we can tell
          // real forward progress (new frames past what we've seen) from a
          // completed buffer merely replaying its tail.
          const seqBeforeResume = lastSeq
          const { bytes, error } = await pumpBody(resumeRes.body, /* resumed */ true)
          if (foreignTurn) {
            try { await resumeRes.body.cancel() } catch { /* noop */ }
            break
          }
          // A resume that ended on a clean EOF clears any pending transport
          // error; one that threw again keeps it set for the (bounded) loop.
          lastTransportError = error ?? null
          // Only reset the attempt budget when the resume ADVANCED the seq
          // cursor. The old `if (bytes > 0)` check treated any bytes as
          // progress — but a turn that completed server-side WITHOUT a
          // `data-turn-complete` frame in its buffer (abnormal termination:
          // pod OOM/crash, bg-reader error, abort race) replays the same
          // tail on every `?fromSeq=N` reconnect. Since `fromSeq` never
          // advances (no new `data-turn-seq`), each replay delivered bytes,
          // reset the counter, and the loop ran until the 30s buffer grace —
          // pinning `useChat().status` at `streaming` the whole time and
          // wedging the composer on Stop/Queue. Gating the reset on seq
          // progress lets pure-duplicate replays accrue toward
          // `maxResumeAttempts` so we give up and close the body (→ ready).
          if (bytes > 0 && lastSeq > seqBeforeResume) resumeAttempts = 0
        }

        if (!turnCompleted && !cancelled) {
          if (turnId) warn(`gave up after ${resumeAttempts} resume attempts; closing stream`)
          // If we bailed with an unrecovered transport error still pending,
          // propagate it so the AI SDK's `onError` fires (interrupted banner +
          // stuck-tool cleanup) and the stall watchdog can probe/reattach. A
          // clean-EOF give-up closes silently and defers to the watchdog, as
          // before.
          if (lastTransportError) {
            streamErrored = true
            try { controller.error(lastTransportError) } catch { /* already errored */ }
            return
          }
        }
      } catch (err: any) {
        warn(`durable body errored: ${err?.message || err}`)
        streamErrored = true
        try { controller.error(err) } catch { /* already errored */ }
        return
      } finally {
        if (!streamErrored) {
          try { controller.close() } catch { /* already closed */ }
        }
      }
    },
    cancel() {
      // Downstream cancelled (e.g. AI SDK got an error or user-stop).
      // The async loop above checks `cancelled` and exits its read loop;
      // we don't have direct access to it here, but pump will notice the
      // controller refusing further enqueues and stop on the next chunk.
    },
  })
}
