// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * DB-backed signup risk assessment.
 *
 * Called from the Better Auth `user.create.after` hook (new signups) and from
 * `afterEmailVerification` (re-score once the mailbox is confirmed). It
 * gathers signals, scores them with the pure scorer, and stores the result in
 * `signup_risk_assessments`. Credit granting happens in
 * `signup-credit.service.ts`.
 *
 * Scope: signals are IP (or IPv6 /64), device id, canonical email, email
 * shape, disposable domain, and provider. A Turnstile token and a datacenter
 * ASN lookup are not included yet. See the plan's "deferred" notes.
 */

import { isIP } from 'node:net'
import { prisma } from '../lib/prisma'
import { canonicalizeEmail, emailDomain } from '../lib/email-canonical'
import { normalizeDisplayName } from '../lib/identity-keys'
import { isHostingIp } from '../config/hosting-ip'
import { recordAccountNetworkSighting } from './trial-identity.service'
import {
  E2E_BOOTSTRAP_HEADER,
  isE2eBootstrapRequest,
} from '../lib/e2e-bootstrap-secret'
import {
  SIGNUP_RISK_BURST_MINUTES,
  SIGNUP_RISK_WINDOW_DAYS,
} from '../config/signup-risk-config'
import {
  scoreSignupRisk,
  type SignupProvider,
  type SignupRiskFeatures,
  type SignupRiskResult,
} from './signup-risk-scoring'

/** Headers as either a Fetch `Headers` or a plain record (tests, hooks). */
export type HeaderSource =
  | { get(name: string): string | null | undefined }
  | Record<string, string | string[] | undefined>
  | null
  | undefined

export interface SignupRequestInfo {
  ip: string | null
  /** IPv4 address, or the IPv6 /64 prefix as `a:b:c:d`. */
  ipPrefix: string | null
  country: string | null
  deviceId: string | null
  /** Request carried a valid e2e bootstrap secret (see `e2e-bootstrap-secret.ts`). */
  e2eAllowlisted: boolean
}

export function readHeader(headers: HeaderSource, name: string): string | null {
  if (!headers) return null
  const value =
    typeof (headers as any).get === 'function'
      ? (headers as { get(n: string): string | null | undefined }).get(name)
      : (headers as Record<string, string | string[] | undefined>)[name]
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

/** Expand an IPv6 address to eight 4-digit groups. Returns null if invalid. */
export function expandIPv6(ip: string): string[] | null {
  if (isIP(ip) !== 6) return null
  const [head, tail] = ip.split('::')
  if (ip.split('::').length > 2) return null
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const missing = 8 - h.length - t.length
  if (missing < 0) return null
  return [...h, ...Array(missing).fill('0'), ...t].map((g) => g.padStart(4, '0').toLowerCase())
}

/**
 * Prefix used for IP clustering: the address itself for IPv4, or the first
 * 64 bits for IPv6. Attackers rotate IPv6 addresses within one /64 cheaply.
 */
export function ipPrefixFor(ip: string): string | null {
  const version = isIP(ip)
  if (version === 4) return ip
  if (version === 6) {
    const groups = expandIPv6(ip)
    if (!groups) return null
    return groups.slice(0, 4).join(':')
  }
  return null
}

/** Client IP from Cloudflare, then a reverse proxy, then `x-forwarded-for`. */
export function readClientIp(headers: HeaderSource): string | null {
  for (const name of ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for']) {
    const raw = readHeader(headers, name)
    if (!raw) continue
    const candidate = raw.split(',')[0].trim()
    if (isIP(candidate)) return candidate
  }
  return null
}

const DEVICE_ID_HEADER = 'x-shogo-device-id'
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/

/**
 * First-party cookie carrying the same device id as `DEVICE_ID_HEADER`.
 *
 * Google and Apple sign-ups are created on `/callback/:provider`, a top-level
 * redirect the client cannot attach headers to, so the header alone left every
 * OAuth signup with `deviceId: null` (SHO-440). `auth.ts` sets this cookie on
 * `/sign-in/social` and `/sign-up/email` when the request carries a valid
 * header; the browser then sends it back on the callback and on checkout.
 */
export const DEVICE_ID_COOKIE = 'shogo.device_id'

/** One cookie value from a raw `Cookie:` header, URL-decoded. */
export function readCookie(headers: HeaderSource, name: string): string | null {
  const raw = readHeader(headers, 'cookie')
  if (!raw) return null
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() !== name) continue
    const value = part.slice(eq + 1).trim()
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  return null
}

/** The first valid device id: the header wins, then the cookie. */
export function readDeviceId(headers: HeaderSource): string | null {
  for (const candidate of [readHeader(headers, DEVICE_ID_HEADER), readCookie(headers, DEVICE_ID_COOKIE)]) {
    if (candidate && DEVICE_ID_PATTERN.test(candidate)) return candidate
  }
  return null
}

export function readSignupRequestInfo(headers: HeaderSource): SignupRequestInfo {
  const ip = readClientIp(headers)
  const deviceId = readDeviceId(headers)
  return {
    ip,
    ipPrefix: ip ? ipPrefixFor(ip) : null,
    country: readHeader(headers, 'cf-ipcountry'),
    deviceId,
    e2eAllowlisted: isE2eBootstrapRequest(readHeader(headers, E2E_BOOTSTRAP_HEADER)),
  }
}

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
}

/**
 * Gather the DB-backed features for one signup. Counts exclude the account
 * being scored. Rows older than the window are not counted.
 */
export async function collectSignupRiskFeatures(params: {
  userId: string
  email: string
  /** The display name as registered; compared normalised (SHO-693). */
  name?: string | null
  provider: SignupProvider
  emailVerified: boolean
  request: SignupRequestInfo
  now?: Date
}): Promise<SignupRiskFeatures> {
  const now = params.now ?? new Date()
  const windowStart = daysAgo(now, SIGNUP_RISK_WINDOW_DAYS)
  const burstStart = new Date(now.getTime() - SIGNUP_RISK_BURST_MINUTES * 60 * 1000)
  const canonical = canonicalizeEmail(params.email)
  const { ipPrefix, deviceId } = params.request

  const linkedByIp = ipPrefix
    ? prisma.signupRiskAssessment.count({
        where: { ipPrefix, userId: { not: params.userId }, createdAt: { gte: windowStart } },
      })
    : Promise.resolve(0)
  const linkedByDevice = deviceId
    ? prisma.signupRiskAssessment.count({
        where: { deviceId, userId: { not: params.userId }, createdAt: { gte: windowStart } },
      })
    : Promise.resolve(0)
  const burst =
    ipPrefix || deviceId
      ? prisma.signupRiskAssessment.count({
          where: {
            userId: { not: params.userId },
            createdAt: { gte: burstStart },
            OR: [
              ...(ipPrefix ? [{ ipPrefix }] : []),
              ...(deviceId ? [{ deviceId }] : []),
            ],
          },
        })
      : Promise.resolve(0)
  const collisions = prisma.user.count({
    where: { emailCanonical: canonical, id: { not: params.userId } },
  })
  // SHO-693: a farm reuses one person's Google display name across accounts.
  // Only a name with at least two tokens counts (see `normalizeDisplayName`),
  // so a single common first name never adds risk.
  const nameCanonical = normalizeDisplayName(params.name)
  const sharedDisplayName = nameCanonical
    ? prisma.user.count({
        where: {
          nameCanonical,
          id: { not: params.userId },
          createdAt: { gte: windowStart },
        },
      })
    : Promise.resolve(0)

  // SHO-459: count banned accounts sharing ip/device/email to hold linked signups.
  // SignupRiskAssessment has no relation to User, so resolve the linked ids first.
  const bannedLinked = (async () => {
    const linkedIds =
      ipPrefix || deviceId
        ? (
            await prisma.signupRiskAssessment.findMany({
              where: {
                userId: { not: params.userId },
                OR: [
                  ...(ipPrefix ? [{ ipPrefix }] : []),
                  ...(deviceId ? [{ deviceId }] : []),
                ],
              },
              select: { userId: true },
            })
          ).map((row) => row.userId)
        : []
    return prisma.user.count({
      where: {
        bannedAt: { not: null },
        id: { not: params.userId },
        OR: [
          { emailCanonical: canonical },
          ...(linkedIds.length ? [{ id: { in: linkedIds } }] : []),
        ],
      },
    })
  })()

  const [ipLinkedAccounts, deviceLinkedAccounts, burstSignups, canonicalCollisions, bannedLinkedAccounts, sharedDisplayNameAccounts] =
    await Promise.all([linkedByIp, linkedByDevice, burst, collisions, bannedLinked, sharedDisplayName])

  return {
    email: params.email,
    provider: params.provider,
    emailVerified: params.emailVerified,
    allowlisted: params.request.e2eAllowlisted,
    canonicalCollisions,
    deviceLinkedAccounts,
    ipLinkedAccounts,
    burstSignups,
    bannedLinkedAccounts: bannedLinkedAccounts as number,
    hostingIp: isHostingIp(ipPrefix) || isHostingIp(params.request.ip),
    sharedDisplayNameAccounts,
  }
}

/**
 * Plain JSON copy for Prisma `Json` columns. Interfaces (e.g. `SignupRiskSignal`)
 * don't satisfy Prisma's `InputJsonValue` index-signature check, and the stored
 * value is already JSON-safe.
 */
function toJsonValue(value: unknown): any {
  return JSON.parse(JSON.stringify(value))
}

/** Store the assessment and the canonical email on the user row. */
export async function recordSignupRiskAssessment(params: {
  userId: string
  email: string
  name?: string | null
  provider: SignupProvider
  request: SignupRequestInfo
  result: SignupRiskResult
  /** Overrides `result.decision` (used when verification changes the outcome). */
  decision?: string
}): Promise<void> {
  const emailCanonical = canonicalizeEmail(params.email)
  const nameCanonical = normalizeDisplayName(params.name)
  const payload = {
    score: params.result.score,
    band: params.result.band,
    decision: params.decision ?? params.result.decision,
    signals: toJsonValue({
      items: params.result.signals,
      provider: params.provider,
      disposableDomain: params.result.disposableDomain,
      blockedDomain: params.result.blockedDomain,
      randomLocalPart: params.result.randomLocalPart,
      allowlisted: params.result.allowlisted,
      domain: emailDomain(params.email),
      country: params.request.country,
    }),
    ip: params.request.ip,
    ipPrefix: params.request.ipPrefix,
    country: params.request.country,
    deviceId: params.request.deviceId,
    emailCanonical,
  }
  await prisma.$transaction([
    prisma.user.update({
      where: { id: params.userId },
      // `nameCanonical` only when the account has a usable name: a re-score
      // with no name must not wipe the one the trial link check matches on.
      data: { emailCanonical, ...(nameCanonical ? { nameCanonical } : {}) },
    }),
    prisma.signupRiskAssessment.upsert({
      where: { userId: params.userId },
      create: { userId: params.userId, ...payload },
      update: payload,
    }),
  ])
}

export const SIGNUP_RISK_BACKFILL_WINDOW_DAYS = 7
export const SIGNUP_RISK_BACKFILL_BATCH = 200

/**
 * Bounded, idempotent sweep that scores accounts created in the last
 * SIGNUP_RISK_BACKFILL_WINDOW_DAYS days that have no SignupRiskAssessment row.
 *
 * Uses bare userId lookups against `signupRiskAssessment` (no User relation —
 * that relation does not exist and would throw PrismaClientValidationError as
 * in SHO-459). Returns the number of accounts scored.
 */
export async function runSignupRiskBackfill(options: { now?: Date; batchSize?: number } = {}): Promise<number> {
  const now = options.now ?? new Date()
  const batchSize = options.batchSize ?? SIGNUP_RISK_BACKFILL_BATCH
  const windowStart = new Date(now.getTime() - SIGNUP_RISK_BACKFILL_WINDOW_DAYS * 24 * 60 * 60 * 1000)

  // Find recent users.
  const recentUsers = await prisma.user.findMany({
    where: { createdAt: { gte: windowStart } },
    select: { id: true, email: true, name: true, emailVerified: true },
    take: batchSize,
    orderBy: { createdAt: 'asc' },
  })
  if (recentUsers.length === 0) return 0

  // Find which of those already have an assessment (bare userId query — no relation).
  const scoredIds = new Set(
    (
      await prisma.signupRiskAssessment.findMany({
        where: { userId: { in: recentUsers.map((u) => u.id) } },
        select: { userId: true },
      })
    ).map((r) => r.userId),
  )

  const unscored = recentUsers.filter((u) => !scoredIds.has(u.id))
  if (unscored.length === 0) return 0

  let scored = 0
  for (const user of unscored) {
    try {
      await assessNewSignup({
        userId: user.id,
        email: user.email,
        name: user.name,
        provider: 'credential', // unknown at backfill time; least-trusted default
        emailVerified: Boolean(user.emailVerified),
        headers: null,
        now,
      })
      scored++
    } catch (err: any) {
      console.error(`[signup-risk] backfill_failed userId=${user.id}`, err?.message ?? err)
    }
  }
  if (scored > 0) {
    console.log(`[signup-risk] backfill scored ${scored}/${unscored.length} unscored accounts`)
  }
  return scored
}

/** Score a new signup end to end: collect, score, persist. */
export async function assessNewSignup(params: {
  userId: string
  email: string
  name?: string | null
  provider: SignupProvider
  emailVerified: boolean
  headers: HeaderSource
  now?: Date
}): Promise<SignupRiskResult> {
  const request = readSignupRequestInfo(params.headers)
  const features = await collectSignupRiskFeatures({
    userId: params.userId,
    email: params.email,
    name: params.name,
    provider: params.provider,
    emailVerified: params.emailVerified,
    request,
    now: params.now,
  })
  const result = scoreSignupRisk(features)
  await recordSignupRiskAssessment({
    userId: params.userId,
    email: params.email,
    name: params.name,
    provider: params.provider,
    request,
    result,
  })
  // Every network the account has been seen on is what the trial link check
  // matches later (SHO-693). Best-effort: a failed write logs and returns.
  await recordAccountNetworkSighting({ userId: params.userId, request, source: 'signup' })
  return result
}
