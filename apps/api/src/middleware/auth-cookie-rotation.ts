// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Keeps people signed in across a BETTER_AUTH_SECRET rotation.
 *
 * Better Auth signs its cookies with a single secret. While
 * SIGNING_SECRET_PREVIOUS is set, a session cookie signed with one of those
 * secrets is re-signed with the current one before Better Auth reads it, and
 * the browser is handed the re-signed cookie. The token inside is still looked
 * up in the database, so an old secret on its own signs nobody in.
 *
 * The session cache cookie is dropped rather than re-signed: Better Auth trusts
 * it without a database read, so nothing signed with another secret may pass
 * for it.
 */

import type { MiddlewareHandler } from 'hono'
import { previousSigningSecrets } from '../lib/signing-secret-rotation'

const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 30
const SIGNED = ['session_token', 'dont_remember']
const CACHED = ['session_data', 'account_data']

const encoder = new TextEncoder()

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function signedWith(secret: string, value: string, signature: string): Promise<boolean> {
  try {
    const bytes = Uint8Array.from(atob(signature), (ch) => ch.charCodeAt(0))
    return await crypto.subtle.verify('HMAC', await hmacKey(secret), bytes, encoder.encode(value))
  } catch {
    return false
  }
}

/** Same encoding as better-call's `signCookieValue`. */
export async function signAuthCookieValue(value: string, secret: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(value))
  return encodeURIComponent(`${value}.${btoa(String.fromCharCode(...new Uint8Array(signature)))}`)
}

/** The cookie re-signed with `current`, or null when it isn't signed with any of `others`. */
async function resign(raw: string, current: string, others: string[]): Promise<string | null> {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  const dot = decoded.lastIndexOf('.')
  if (dot < 1) return null
  const value = decoded.slice(0, dot)
  const signature = decoded.slice(dot + 1)
  if (signature.length !== 44 || !signature.endsWith('=')) return null
  if (await signedWith(current, value, signature)) return null
  for (const other of others) {
    if (await signedWith(other, value, signature)) return signAuthCookieValue(value, current)
  }
  return null
}

function cookieSuffix(name: string, prefix: string, suffixes: string[]): string | null {
  const bare = name.startsWith('__Secure-') ? name.slice('__Secure-'.length) : name
  if (!bare.startsWith(`${prefix}.`)) return null
  const suffix = bare.slice(prefix.length + 1)
  return suffixes.includes(suffix) ? suffix : null
}

function setCookie(name: string, value: string, maxAge: number | null): string {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax']
  if (name.startsWith('__Secure-')) parts.push('Secure')
  if (maxAge !== null) parts.push(`Max-Age=${maxAge}`)
  return parts.join('; ')
}

export interface RewrittenCookies {
  header: string
  setCookies: string[]
}

/**
 * The request's Cookie header with auth cookies moved onto `current`, plus the
 * Set-Cookie lines that move the browser too. Null when nothing needs changing.
 */
export async function rewriteAuthCookies(
  cookieHeader: string,
  prefix: string,
  current: string,
  others: string[],
): Promise<RewrittenCookies | null> {
  const pairs = cookieHeader.split(';').map((part) => {
    const eq = part.indexOf('=')
    return eq < 0 ? { name: part.trim(), value: '' } : { name: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() }
  })
  const rememberSession = !pairs.some((p) => cookieSuffix(p.name, prefix, ['dont_remember']))
  const setCookies: string[] = []
  for (const pair of pairs) {
    const suffix = cookieSuffix(pair.name, prefix, SIGNED)
    if (!suffix) continue
    const next = await resign(pair.value, current, others)
    if (!next) continue
    pair.value = next
    const maxAge = suffix === 'session_token' && rememberSession ? SESSION_MAX_AGE_SEC : null
    setCookies.push(setCookie(pair.name, next, maxAge))
  }
  if (setCookies.length === 0) return null
  const kept = pairs.filter((p) => {
    if (!cookieSuffix(p.name, prefix, CACHED)) return true
    setCookies.push(setCookie(p.name, '', 0))
    return false
  })
  return { header: kept.filter((p) => p.name).map((p) => `${p.name}=${p.value}`).join('; '), setCookies }
}

export function authCookieRotation(prefix: string): MiddlewareHandler {
  return async (c, next) => {
    const current = process.env.BETTER_AUTH_SECRET
    const others = previousSigningSecrets().filter((s) => s !== current)
    const cookieHeader = c.req.raw.headers.get('cookie')
    if (!current || others.length === 0 || !cookieHeader) return next()

    const rewritten = await rewriteAuthCookies(cookieHeader, prefix, current, others)
    if (!rewritten) return next()
    c.req.raw.headers.set('cookie', rewritten.header)
    await next()
    if (c.res.status === 101) return

    const alreadySet = c.res.headers.getSetCookie().map((line) => line.slice(0, line.indexOf('=')))
    const extra = rewritten.setCookies.filter((line) => !alreadySet.includes(line.slice(0, line.indexOf('='))))
    if (extra.length === 0) return
    const res = new Response(c.res.body, c.res)
    for (const line of extra) res.headers.append('set-cookie', line)
    c.res = res
  }
}
