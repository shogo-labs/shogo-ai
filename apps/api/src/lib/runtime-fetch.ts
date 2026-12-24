// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The ONE door from the API to a runtime (SHO-699).
 *
 * Every proxied call — preview render, per-port preview, websocket/upgrade
 * proxies, shared-file downloads, workspace export, chat and agent calls — goes
 * through `runtimeFetch`. It does three things a bare `fetch(resolvedUrl)` does
 * not:
 *
 *   1. It names the runtime the call is meant for (`x-shogo-runtime-for`), so a
 *      runtime that is not that one refuses the call (`421 runtime_misrouted`)
 *      instead of answering with its own project's bytes.
 *   2. It checks what actually answered. A 421, or a response stamped with a
 *      different key, is a MISROUTE: the body is dropped unread, the URL cache
 *      entry is invalidated, and the call is re-resolved once and retried once
 *      for an idempotent method. If it misroutes again the caller gets
 *      `RuntimeMisroutedError` — never the foreign body.
 *   3. It counts `runtime.misroute_refused` and logs both keys, so a routing
 *      fault is visible as a number instead of as a customer seeing another
 *      customer's page.
 *
 * A response with NO stamp is accepted for now: runtime images built before
 * SHO-699 do not set it, and the rollout ships the API first. That fallback can
 * be deleted once every metal host and every Knative runtime image is on a
 * release that carries the guard (the 421 check keeps working in the meantime,
 * because a current runtime refuses a misaddressed call outright).
 */

import { metrics } from '@opentelemetry/api'
// The dedicated subpath, not the barrel: this module is imported by proxy
// routes that tests mock heavily, and the barrel pulls in half the runtime.
import {
  RUNTIME_FOR_HEADER,
  RUNTIME_MISROUTED_CODE,
  RUNTIME_MISROUTED_STATUS,
} from '@shogo/shared-runtime/runtime-identity'

const meter = metrics.getMeter('shogo-api')

/** A call the API refused to answer from the wrong runtime. */
const misrouteCounter = meter.createCounter('runtime.misroute_refused', {
  description:
    'API→runtime calls refused because the runtime that answered was not the one addressed (SHO-699)',
})

export class RuntimeMisroutedError extends Error {
  readonly code = RUNTIME_MISROUTED_CODE
  constructor(
    /** The runtime the call was meant for. */
    readonly runtimeKey: string,
    /** What answered instead (its stamp), when it said. */
    readonly servedKey: string | undefined,
    readonly logTag: string,
  ) {
    super(
      `runtime ${runtimeKey} answered by ${servedKey ?? 'an unidentified runtime'} — refusing to serve its bytes`,
    )
    this.name = 'RuntimeMisroutedError'
  }
}

/** How the next resolve must behave after a misroute. Set by `setRuntimeUrlInvalidator`. */
type RuntimeUrlInvalidator = (runtimeKey: string) => void | Promise<void>

let invalidateOverride: RuntimeUrlInvalidator | null = null
let defaultInvalidator: RuntimeUrlInvalidator | null = null

/**
 * Test seam. Pass `null` to restore the production invalidator (the metal warm
 * pool controller's URL cache).
 */
export function setRuntimeUrlInvalidator(fn: RuntimeUrlInvalidator | null): void {
  invalidateOverride = fn
}

/**
 * Drop the cached URL for `runtimeKey`, so the next resolve asks the substrate
 * again instead of handing back the address that just misrouted.
 *
 * Exported for callers that detect a misroute themselves — the chat routes see
 * the runtime's own `401 auth_mismatch` and must re-resolve, which is only a
 * new address if this ran first.
 */
export async function invalidateRuntimeUrlCache(runtimeKey: string): Promise<void> {
  await invalidateRuntimeUrl(runtimeKey)
}

/**
 * True when an error came out of `runtimeFetch`'s own judgement — the runtime
 * that answered was not the one the call was addressed to. The cache entry is
 * already dropped and the foreign body already discarded.
 */
export function isRuntimeMisroutedError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === RUNTIME_MISROUTED_CODE
}

/**
 * The runtime's own answer, when it says "this call is not for me".
 *
 * Two shapes mean the same thing: the `421 runtime_misrouted` a runtime built
 * with the SHO-699 guard answers, and the `401 auth_mismatch` an older image
 * answers a token minted for a different workspace or project. The second is
 * not an auth failure of the caller's session: the token was minted for the
 * runtime the API meant to reach, and the runtime that refused it is someone
 * else's. A chat POST that lands on one has to be re-resolved and retried, not
 * reported to the browser as an expired sign-in.
 */
export async function isRuntimeMisrouteRefusal(response: Response): Promise<boolean> {
  if (response.status === RUNTIME_MISROUTED_STATUS) return true
  if (response.status !== 401) return false
  try {
    const body = (await response.clone().json()) as { error?: { code?: string }; code?: string }
    return (body?.error?.code ?? body?.code) === 'auth_mismatch'
  } catch {
    return false
  }
}

/**
 * Count a misroute a caller detected itself, on the same counter the guard
 * increments — a runtime's own `401 auth_mismatch` is caught in the chat route,
 * not in `runtimeFetch`'s judgement, and it must land on one series so one alert
 * covers both shapes.
 */
export function recordRuntimeMisroute(runtimeKey: string | null, reason: string): void {
  misrouteCounter.add(1, { runtime_key: runtimeKey ?? 'unnamed', reason })
}

async function invalidateRuntimeUrl(runtimeKey: string): Promise<void> {
  const fn =
    invalidateOverride ??
    (defaultInvalidator ??= async (key: string) => {
      // Lazily imported: this module is load-bearing for every proxy route and
      // must not drag Prisma/the controller in at import time.
      const { getMetalWarmPoolController } = await import('./metal-warm-pool-controller')
      getMetalWarmPoolController().invalidateUrlCache(key)
    })
  try {
    await fn(runtimeKey)
  } catch (err: any) {
    console.warn(`[runtime-fetch] could not invalidate the cached URL for ${runtimeKey}:`, err?.message ?? err)
  }
}

export interface RuntimeFetchOptions {
  /**
   * The key this call is addressed to: `ws:<workspaceId>`,
   * `ws:proj:<anchorProjectId>` or `published:<projectId>`. It is both the header
   * value and the key the answer is checked against.
   *
   * Every caller must give one — the enumerator in
   * `runtime-fetch-call-sites.test.ts` fails any `runtimeFetch` call whose
   * arguments do not name a runtime, so this is a hard requirement that also
   * covers the resolver form (`resolve` returning `{ url, runtimeKey }`). An
   * omitted key throws at runtime rather than silently going unguarded.
   *
   * `null` is the ONE explicit escape: it says the API genuinely cannot name the
   * runtime behind the URL (a desktop-hosted runtime it did not boot, or a test
   * seam that only answers with a URL). The call then goes out exactly as it did
   * before the guard existed — no header, no judgement — and the enumerator
   * pins the exact set of call sites allowed to do it.
   */
  runtimeKey?: string | null
  /**
   * Resolves the FULL target URL, and — when the resolver knows it — the
   * runtime identity behind it. Called once; called again after a misroute, once
   * the cache entry has been dropped. A failed resolve is the caller's error to
   * handle (the preview paths turn it into a retryable 503).
   *
   * Returning the key from the same resolution that produced the URL is the
   * preferred form: the header can then never name a runtime other than the one
   * the caller just resolved.
   */
  resolve: () => Promise<string | RuntimeTarget>
  init?: RequestInit
  /** Log/metric tag, e.g. 'preview/render'. */
  logTag?: string
  /** Retry a misroute once. Defaults to idempotent methods only (GET/HEAD). */
  retryOnMisroute?: boolean
  /**
   * Transport seam. Production always uses the global `fetch`; a caller that
   * already injects a fetch for tests (the local publish service) passes it here
   * so its calls still get the identity header and the response judgement.
   */
  fetchImpl?: typeof fetch
}

/** What a resolver hands back: a bare URL, or the URL plus the runtime's key. */
export type RuntimeTarget = { url: string; runtimeKey?: string | null }

export type RuntimeRouteVerdict =
  | { misrouted: false }
  | { misrouted: true; servedKey: string | undefined; reason: 'status' | 'stamp' }

/**
 * Decide whether a runtime's answer came from the runtime we addressed. Split
 * out so the rule is unit-testable without a live runtime.
 */
export async function judgeRuntimeResponse(
  response: Response,
  runtimeKey: string,
): Promise<RuntimeRouteVerdict> {
  // A response from a fake/partial fetch implementation has no headers; treat
  // that as "no stamp", which is what an older runtime image looks like too.
  const stamped = response.headers?.get?.(RUNTIME_FOR_HEADER) ?? undefined
  if (response.status === RUNTIME_MISROUTED_STATUS) {
    // The runtime names itself in the stamp and, on a well-behaved image, in the
    // body's `error.code`. Either form is conclusive: something answered that
    // was not asked for this call.
    let code: string | undefined
    try {
      const body = (await response.clone().json()) as { error?: { code?: string } }
      code = body?.error?.code
    } catch {
      /* not JSON — the status alone is enough */
    }
    if (code === undefined || code === RUNTIME_MISROUTED_CODE) {
      return { misrouted: true, servedKey: stamped, reason: 'status' }
    }
  }
  if (stamped && stamped !== runtimeKey) {
    return { misrouted: true, servedKey: stamped, reason: 'stamp' }
  }
  return { misrouted: false }
}

/** The caller's headers plus our identity header, keeping their shape: a
 * `Headers` stays a `Headers` (several call sites hand one in and read it back
 * afterwards), a plain object stays a plain object. */
function withRuntimeKey(headers: HeadersInit | undefined, runtimeKey: string): HeadersInit {
  const headerBag = headers as { forEach?: unknown } | undefined
  const isHeaders =
    headers instanceof Headers ||
    (typeof headerBag?.forEach === 'function' && !Array.isArray(headers))
  if (isHeaders) {
    const out = new Headers(headers as HeadersInit)
    // Ours wins: a caller must not be able to address a runtime other than the
    // one it is asking for.
    out.set(RUNTIME_FOR_HEADER, runtimeKey)
    return out
  }
  const out: Record<string, string> = {}
  if (!headers) return { [RUNTIME_FOR_HEADER]: runtimeKey }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value
  } else {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      if (value !== undefined) out[key] = value
    }
  }
  // Ours wins, for the reason above.
  out[RUNTIME_FOR_HEADER] = runtimeKey
  return out
}

/**
 * Fetch a URL on a runtime, guarded. See the module comment: the returned
 * response is always one the addressed runtime answered for. Throws
 * `RuntimeMisroutedError` rather than return a foreign body.
 */
export async function runtimeFetch(
  opts: RuntimeFetchOptions,
): Promise<Response> {
  const logTag = opts.logTag ?? 'runtime-fetch'
  const method = (opts.init?.method ?? 'GET').toUpperCase()
  const idempotent = method === 'GET' || method === 'HEAD'
  const mayRetry = opts.retryOnMisroute ?? idempotent
  const attempts = mayRetry ? 2 : 1

  for (let attempt = 0; attempt < attempts; attempt++) {
    const target = await opts.resolve()
    const targetUrl = typeof target === 'string' ? target : target.url
    // The resolver's word wins, including an explicit null ("this URL cannot be
    // named"); an options-level key is the fallback for a resolver that only
    // knows the URL.
    const resolvedKey = typeof target === 'string' ? undefined : target.runtimeKey
    const runtimeKey = resolvedKey === undefined ? opts.runtimeKey : resolvedKey
    if (runtimeKey === undefined) {
      // Compile-enforced for TypeScript callers; this catches a JS caller or a
      // cast that slipped one through.
      throw new Error(
        `[${logTag}] runtimeFetch needs a runtimeKey — name the runtime this call is for, ` +
          `or pass null deliberately when it cannot be named`,
      )
    }
    if (runtimeKey === null) {
      // The API cannot say which runtime identity is behind this URL (a desktop
      // runtime it did not boot, or a test seam that only answers with a URL), so
      // it neither asserts an identity nor judges the answer — the pre-guard
      // call. `runtime-fetch-call-sites.test.ts` pins who is allowed to do this.
      return (opts.fetchImpl ?? fetch)(targetUrl, opts.init)
    }
    const response = await (opts.fetchImpl ?? fetch)(targetUrl, {
      ...opts.init,
      headers: withRuntimeKey(opts.init?.headers, runtimeKey),
    })
    const verdict = await judgeRuntimeResponse(response, runtimeKey)
    if (!verdict.misrouted) return response

    // Never let a foreign body reach the caller — not even a partially read one.
    await response.body?.cancel().catch(() => {})
    misrouteCounter.add(1, { runtime_key: runtimeKey, reason: verdict.reason })
    console.error(
      `[${logTag}] runtime misroute refused: meant for ${runtimeKey}, answered by ` +
        `${verdict.servedKey ?? 'an unidentified runtime'} (${verdict.reason}, ${method} ${targetUrl})`,
    )
    await invalidateRuntimeUrl(runtimeKey)

    if (attempt + 1 >= attempts) {
      throw new RuntimeMisroutedError(runtimeKey, verdict.servedKey, logTag)
    }
  }

  // Unreachable: every pass returns, retries or throws.
  throw new Error(`[${logTag}] runtimeFetch exhausted its attempts`)
}
