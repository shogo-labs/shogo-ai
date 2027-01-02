/**
 * Rate Limiting Middleware
 *
 * In-memory sliding window rate limiter. Each key (IP or user) gets a window
 * of `windowMs` during which at most `max` requests are allowed.
 *
 * When REDIS_URL is set in production, this should be swapped for a
 * Redis-backed store (e.g. ioredis + sorted sets) for cross-pod consistency.
 */

import type { Context, Next, MiddlewareHandler } from 'hono'

const LOAD_TEST_SECRET = process.env.LOAD_TEST_SECRET

const DEFAULT_GC_RETENTION_MS = 120_000

interface RateLimitEntry {
  timestamps: number[]
  head: number
}

interface RateLimitStore {
  entries: Map<string, RateLimitEntry>
  retentionMs: number
}

interface RateLimitOptions {
  /** Maximum requests per window (default: 100) */
  max?: number
  /** Window size in milliseconds (default: 60_000 = 1 minute) */
  windowMs?: number
  /** Extract the key to rate-limit on. Defaults to IP address. */
  keyGenerator?: (c: Context) => string
  /** Message returned when rate-limited (default: 'Too many requests') */
  message?: string
  /** Path prefixes to exempt from this limiter (they use their own auth/limits) */
  skipPrefixes?: string[]
}

const stores = new Map<string, RateLimitStore>()

function getStore(name: string, windowMs: number): RateLimitStore {
  const minRetention = Math.max(DEFAULT_GC_RETENTION_MS, windowMs)
  let store = stores.get(name)
  if (!store) {
    store = { entries: new Map(), retentionMs: minRetention }
    stores.set(name, store)
  } else if (minRetention > store.retentionMs) {
    store.retentionMs = minRetention
  }
  return store
}

let gcTimer: ReturnType<typeof setInterval> | null = null

function ensureGC() {
  if (gcTimer) return
  gcTimer = setInterval(() => {
    const now = Date.now()
    for (const store of stores.values()) {
      const cutoff = now - store.retentionMs
      for (const [key, entry] of store.entries) {
        if (entry.head >= entry.timestamps.length || entry.timestamps[entry.timestamps.length - 1] < cutoff) {
          store.entries.delete(key)
        }
      }
    }
  }, 60_000)
  if (gcTimer && typeof gcTimer === 'object' && 'unref' in gcTimer) {
    gcTimer.unref()
  }
}

function getClientIp(c: Context): string {
  return (
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    'unknown'
  )
}

export function rateLimiter(
  name: string,
  opts: RateLimitOptions = {}
): MiddlewareHandler {
  const max = opts.max ?? 100
  const windowMs = opts.windowMs ?? 60_000
  const message = opts.message ?? 'Too many requests, please try again later'
  const keyGenerator = opts.keyGenerator ?? getClientIp
  const skipPrefixes = opts.skipPrefixes
  const store = getStore(name, windowMs)

  ensureGC()

  return async (c: Context, next: Next) => {
    if (LOAD_TEST_SECRET && c.req.header('x-load-test-key') === LOAD_TEST_SECRET) {
      await next()
      return
    }

    if (skipPrefixes?.length) {
      const path = c.req.path ?? new URL(c.req.url).pathname
      if (skipPrefixes.some((p) => path.startsWith(p))) {
        await next()
        return
      }
    }

    const key = keyGenerator(c)
    const now = Date.now()
    const windowStart = now - windowMs

    let entry = store.entries.get(key)
    if (!entry) {
      entry = { timestamps: [], head: 0 }
      store.entries.set(key, entry)
    }

    const ts = entry.timestamps
    let head = entry.head
    while (head < ts.length && ts[head] <= windowStart) {
      head++
    }
    if (head > 0 && head >= ts.length >> 1) {
      ts.splice(0, head)
      head = 0
    }
    entry.head = head

    const active = ts.length - head
    if (active >= max) {
      c.header('Retry-After', String(Math.ceil(windowMs / 1000)))
      c.header('X-RateLimit-Limit', String(max))
      c.header('X-RateLimit-Remaining', '0')
      return c.json(
        { error: { code: 'rate_limited', message } },
        429
      )
    }

    ts.push(now)

    c.header('X-RateLimit-Limit', String(max))
    c.header('X-RateLimit-Remaining', String(max - (active + 1)))

    await next()
  }
}
