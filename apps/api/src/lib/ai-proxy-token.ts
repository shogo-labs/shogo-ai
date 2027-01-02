// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * AI Proxy Token Generation & Validation
 *
 * Creates and validates project-scoped JWT tokens for authenticating
 * AI proxy requests. These tokens:
 *
 * - Are signed with HMAC-SHA256 using AI_PROXY_SECRET (or BETTER_AUTH_SECRET)
 * - Contain projectId, workspaceId, and optional userId
 * - Have a configurable expiry (default 24 hours)
 * - Are used by project runtimes and SDK apps to call the AI proxy
 *
 * Token format: base64url(header).base64url(payload).base64url(signature)
 *
 * Usage:
 *   // Generate (API server side)
 *   const token = await generateProxyToken(projectId, workspaceId, userId)
 *
 *   // Validate (AI proxy middleware)
 *   const payload = await verifyProxyToken(token)
 *   if (!payload) { // unauthorized }
 */

import { SYSTEM_PROJECT_ID, SYSTEM_WORKSPACE_ID } from './system-proxy-ids'
import { verificationSecrets } from './signing-secret-rotation'

// =============================================================================
// Configuration
// =============================================================================

/** Default token expiry: 24 hours */
const DEFAULT_EXPIRY_MS = 24 * 60 * 60 * 1000

/**
 * Get the signing secret for proxy tokens.
 * Falls back to BETTER_AUTH_SECRET for convenience in existing deployments.
 */
export function getProxySecret(): string {
  const secret =
    process.env.AI_PROXY_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    process.env.PREVIEW_TOKEN_SECRET
  if (secret) return secret

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      '[AI Proxy Token] FATAL: No signing secret configured in production. ' +
      'Set AI_PROXY_SECRET, BETTER_AUTH_SECRET, or PREVIEW_TOKEN_SECRET.'
    )
  }

  console.warn('[AI Proxy Token] WARNING: No signing secret set, using development-only fallback')
  return 'shogo-dev-only-ai-proxy-secret'
}

/**
 * Longest lifetime a server token may have. The API re-mints it well inside
 * this window, so a copy that escapes the process stops working within hours
 * instead of a week.
 */
export const MAX_SYSTEM_TOKEN_LIFETIME_SEC = 2 * 60 * 60

/** Longest lifetime any proxy token may carry (runtime pod tokens: 7 days). */
export const MAX_TOKEN_LIFETIME_SEC = 7 * 24 * 60 * 60

/**
 * Any token that names the system sentinel in either field is a server token.
 *
 * Exported so the proxy can apply the same test when it enforces the
 * per-tag system-token policy (`routes/ai-proxy.ts` `enforceSystemTokenPolicy`);
 * a token signed under the system key must never be trusted for more than
 * policy allows, whatever other claims it carries.
 */
export function claimsSystemScope(payload: { projectId?: unknown; workspaceId?: unknown }): boolean {
  return payload.projectId === SYSTEM_PROJECT_ID || payload.workspaceId === SYSTEM_WORKSPACE_ID
}

/**
 * Key for server tokens, kept apart from the key that signs every project,
 * workspace and pod token. `AI_PROXY_SYSTEM_SECRET` sets it; otherwise it is
 * derived from the proxy secret under its own label. Either way a server token
 * signed with the plain proxy secret (every one minted before this key
 * existed) no longer verifies, and rotating `AI_PROXY_SYSTEM_SECRET` revokes
 * server tokens without touching any pod's token.
 */
async function getSystemSigningKey(): Promise<string> {
  return process.env.AI_PROXY_SYSTEM_SECRET || systemSigningKeyFrom(getProxySecret())
}

async function systemSigningKeyFrom(proxySecret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(proxySecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const derived = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode('shogo-ai-proxy:system-token:v2'),
  )
  return base64urlEncode(derived)
}

async function signingSecretFor(payload: { projectId?: unknown; workspaceId?: unknown }): Promise<string> {
  return claimsSystemScope(payload) ? getSystemSigningKey() : getProxySecret()
}

/** Keys a token with these claims may carry: the signing key, then any from before a rotation. */
async function verificationSecretsFor(payload: { projectId?: unknown; workspaceId?: unknown }): Promise<string[]> {
  if (!claimsSystemScope(payload)) return verificationSecrets(getProxySecret())
  if (process.env.AI_PROXY_SYSTEM_SECRET) return [process.env.AI_PROXY_SYSTEM_SECRET]
  return Promise.all(verificationSecrets(getProxySecret()).map(systemSigningKeyFrom))
}

// =============================================================================
// Types
// =============================================================================

/**
 * Payload embedded in proxy tokens.
 */
export interface ProxyTokenPayload {
  /** Project ID this token is scoped to */
  projectId: string
  /** Workspace ID for billing/analytics */
  workspaceId: string
  /** User who generated the token (optional) */
  userId?: string
  /** Token type identifier */
  type: 'ai-proxy'
  /** Issued at (unix seconds) */
  iat: number
  /** Expires at (unix seconds) */
  exp: number
  /**
   * How the bearer was authenticated. Set by the proxy auth validators (NOT
   * part of the signed JWT). Used to gate privileged behaviors that only the
   * server itself may request — e.g. tagging an internal, non-billable
   * completion. Only `'proxy-jwt'` (a server-minted token) is trusted for that;
   * `'api-key'` (workspace key), `'runtime'` (per-project pod token), and
   * `'session'` (a browser session) are not.
   */
  authKind?: 'api-key' | 'runtime' | 'proxy-jwt' | 'session'
  /**
   * The person this request acts for (SHO-417), resolved once by the proxy
   * auth wrapper: a valid `X-Requester-Ticket` wins, else `userId`. Not part
   * of the signed token — it is stamped per request. Policy checks and
   * per-seat billing both read this, so they can never disagree.
   */
  actingUserId?: string
  /**
   * Usage attribution for a call a paired desktop forwarded from a workspace
   * that machine hosts (SHO-590). Set only by the proxy auth validator, only
   * for a device key, and only after `resolveHostedUsageAttribution` proved the
   * binding — never trusted from the request. Read by the usage writers and
   * their cache invalidation; the wallet, the gates and per-member limits keep
   * using `workspaceId` / `actingUserId` above.
   */
  usageWorkspaceId?: string
  usageProjectId?: string | null
  usageMemberId?: string | null
}

// =============================================================================
// Encoding Helpers
// =============================================================================

function base64urlEncode(data: string | ArrayBuffer): string {
  const bytes =
    typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
  const base64 = btoa(String.fromCharCode(...bytes))
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64urlDecode(str: string): string {
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  return atob(padded)
}

/** Every proxy token carries exactly this header; anything else is refused. */
const ENCODED_HEADER = base64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))

// =============================================================================
// Token Generation
// =============================================================================

/**
 * Generate a project-scoped AI proxy token.
 *
 * @param projectId - Project this token authorizes
 * @param workspaceId - Workspace for billing context
 * @param userId - Optional user identity
 * @param expiryMs - Token lifetime in milliseconds (default: 24 hours)
 * @returns Signed JWT string
 */
export async function generateProxyToken(
  projectId: string,
  workspaceId: string,
  userId?: string,
  expiryMs: number = DEFAULT_EXPIRY_MS
): Promise<string> {
  const secret = await signingSecretFor({ projectId, workspaceId })

  const now = Date.now()
  const payload: ProxyTokenPayload = {
    projectId,
    workspaceId,
    userId,
    type: 'ai-proxy',
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + expiryMs) / 1000),
  }

  const encodedPayload = base64urlEncode(JSON.stringify(payload))
  const signingInput = `${ENCODED_HEADER}.${encodedPayload}`

  // Sign with HMAC-SHA256
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )

  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))

  return `${signingInput}.${base64urlEncode(signature)}`
}

// =============================================================================
// Token Verification
// =============================================================================

/**
 * Verify and decode an AI proxy token.
 *
 * @param token - JWT token string
 * @returns Decoded payload if valid, null if invalid/expired
 */
export async function verifyProxyToken(token: string): Promise<ProxyTokenPayload | null> {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) {
      return null
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts
    if (encodedHeader !== ENCODED_HEADER) {
      console.log('[AI Proxy Token] Invalid header')
      return null
    }
    const signingInput = `${encodedHeader}.${encodedPayload}`
    // The claims pick the key, so they are read before the signature is
    // checked; nothing else trusts them until it passes.
    const claimed = JSON.parse(base64urlDecode(encodedPayload)) as Record<string, unknown>
    if (!claimed || typeof claimed !== 'object') return null
    const signatureStr = base64urlDecode(encodedSignature)
    const signatureBytes = new Uint8Array(signatureStr.length)
    for (let i = 0; i < signatureStr.length; i++) {
      signatureBytes[i] = signatureStr.charCodeAt(i)
    }

    let valid = false
    for (const secret of await verificationSecretsFor(claimed)) {
      const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify']
      )
      if (await crypto.subtle.verify('HMAC', key, signatureBytes, new TextEncoder().encode(signingInput))) {
        valid = true
        break
      }
    }

    if (!valid) {
      console.log('[AI Proxy Token] Invalid signature')
      return null
    }

    // Decode payload
    const payload: ProxyTokenPayload = JSON.parse(base64urlDecode(encodedPayload))

    // Validate token type
    if (payload.type !== 'ai-proxy') {
      console.log('[AI Proxy Token] Invalid token type:', payload.type)
      return null
    }

    // Check expiration
    const now = Math.floor(Date.now() / 1000)
    if (payload.exp < now) {
      console.log('[AI Proxy Token] Token expired')
      return null
    }

    // No token the platform mints lives longer than a week (runtime pods get
    // 7 days, a user-minted token 24 hours). Anything longer, or with no
    // issue time, was minted by the pre-SHO-668 anonymous endpoint with a
    // caller-chosen lifetime and must not keep verifying (SEC-40).
    if (typeof payload.iat !== 'number' || payload.exp - payload.iat > MAX_TOKEN_LIFETIME_SEC) {
      console.log('[AI Proxy Token] Token lifetime exceeds the limit')
      return null
    }

    if (
      claimsSystemScope(payload) &&
      (typeof payload.iat !== 'number' || payload.exp - payload.iat > MAX_SYSTEM_TOKEN_LIFETIME_SEC)
    ) {
      console.log('[AI Proxy Token] Server token lifetime exceeds the limit')
      return null
    }

    return payload
  } catch (error) {
    console.error('[AI Proxy Token] Verification error:', error)
    return null
  }
}

/**
 * Extract project ID from a proxy token without full verification.
 * Used for quick routing decisions; full verification should still be done separately.
 */
export function extractProjectIdFromProxyToken(token: string): string | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const payload: ProxyTokenPayload = JSON.parse(base64urlDecode(parts[1]))
    return payload.projectId || null
  } catch {
    return null
  }
}
