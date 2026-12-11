// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One free trial per *person* (SHO-693).
 *
 * Every earlier trial guard keyed on something a farm changes for each
 * account: the card fingerprint, the user, and the IP/device stored on
 * `signup_risk_assessments` at **signup**. The Belarus ring took 9 trials from
 * 13 Gmail accounts with a new virtual card and a fresh VPS address each — and
 * then logged every one of them in from the same two addresses, which nothing
 * was recording.
 *
 * This module records every network an account is seen on (signup, session
 * creation, checkout) and answers one question for the trial code: is this
 * buyer the same person as someone who already redeemed a trial?
 *
 * Strong links (one is enough): a shared address or device from *any* sighting
 * on either side, the same canonical email, the same card fingerprint, or the
 * same cardholder name at the same billing postal code.
 *
 * Weak links (two different kinds): the same normalised display name, the same
 * email stem, the same cardholder name alone, a shared Link account email
 * (SHO-709 — a trial can be funded through Link with no card behind it), or a
 * signup/checkout address that belongs to a hosting provider.
 */

import { prisma } from '../lib/prisma'
import { canonicalizeEmail } from '../lib/email-canonical'
import { emailLocalPartStem, normalizeDisplayName } from '../lib/identity-keys'
import { isHostingIp } from '../config/hosting-ip'
import type { SignupRequestInfo } from './signup-risk.service'

/**
 * How far back a redemption can still link a new buyer. Long enough to cover a
 * farm's re-use of a network months later; short enough that a shared home or
 * office IP from last spring does not lock a household's second account out.
 */
export const TRIAL_LINK_WINDOW_DAYS = 90

/** A redemption blocked for seats is not a used trial, so it links nothing. */
const UNLINKABLE_STATUS = 'blocked_seat_limit'

export type TrialLinkKind =
  | 'shared_ip'
  | 'shared_device'
  | 'same_email'
  | 'same_card'
  | 'same_cardholder_postal'
  | 'shared_display_name'
  | 'shared_email_stem'
  | 'shared_cardholder_name'
  /** Two trials funded through Link with the same Link account email (SHO-709). */
  | 'shared_link_email'
  | 'hosting_ip'

const STRONG_KINDS: ReadonlySet<TrialLinkKind> = new Set([
  'shared_ip',
  'shared_device',
  'same_email',
  'same_card',
  'same_cardholder_postal',
])

export interface TrialLinkMatch {
  kind: TrialLinkKind
  userId: string
  workspaceId: string | null
}

export interface TrialIdentityVerdict {
  linked: boolean
  /** Why: every kind that fired, and the redemption each one matched. */
  evidence: {
    strong: TrialLinkKind[]
    weak: TrialLinkKind[]
    matches: TrialLinkMatch[]
  }
  /**
   * True when the only links are a shared address or device — the rule that
   * existed before this check (SHO-440). The trial code reports that case as
   * `network_trial_used` so an operator can tell the two apart.
   */
  networkOnly: boolean
}

/** A card as read from Stripe: everything needed to recognise the person. */
export interface TrialCardIdentity {
  fingerprint: string | null
  cardholderName: string | null
  billingCountry: string | null
  billingPostal: string | null
  /**
   * The Link account's email, when the trial was funded through Link (SHO-709).
   * A bare `link` payment method has no card behind it, so this — with the
   * name and postal code — is what can recognise the buyer on a second try.
   */
  linkEmail?: string | null
}

/** Normalise a cardholder name for comparison (`Acme Ltd.` == `ACME LTD`). */
export function normalizeCardholderName(name: string | null | undefined): string | null {
  if (!name) return null
  const normalised = name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return normalised || null
}

/** Strip formatting from a postal code so `SW1A 1AA` == `sw1a1aa`. */
export function normalizeBillingPostal(postal: string | null | undefined): string | null {
  if (!postal) return null
  const normalised = postal.toUpperCase().replace(/[^A-Z0-9]/g, '')
  return normalised || null
}

interface IdentityKeys {
  ipPrefixes: Set<string>
  deviceIds: Set<string>
  hostingIp: boolean
  emailCanonical: string | null
  emailStem: string | null
  displayName: string | null
  cardFingerprints: Set<string>
  cardholderNames: Set<string>
  cardholderPostals: Set<string>
  /** Link account emails this identity has been seen paying with (SHO-709). */
  linkEmails: Set<string>
}

function emptyKeys(): IdentityKeys {
  return {
    ipPrefixes: new Set(),
    deviceIds: new Set(),
    hostingIp: false,
    emailCanonical: null,
    emailStem: null,
    displayName: null,
    cardFingerprints: new Set(),
    cardholderNames: new Set(),
    cardholderPostals: new Set(),
    linkEmails: new Set(),
  }
}

interface RedemptionRow {
  userId: string
  workspaceId: string
  cardFingerprint: string | null
  cardholderName: string | null
  billingCountry: string | null
  billingPostal: string | null
  linkEvidence: unknown
}

/**
 * Build the identity keys for a set of accounts from what is already stored:
 * their network sightings, the signup assessment (a pre-sighting account has
 * one of those), the user row, and every redemption they own.
 */
async function loadIdentityKeys(
  userIds: string[],
  /** Only sightings that existed by this moment (the replay's "as of" cut). */
  asOf?: Date,
): Promise<Map<string, IdentityKeys>> {
  const keys = new Map<string, IdentityKeys>()
  for (const userId of userIds) keys.set(userId, emptyKeys())
  if (userIds.length === 0) return keys

  const [sightings, assessments, users, redemptions] = await Promise.all([
    prisma.accountNetworkSighting.findMany({
      where: {
        userId: { in: userIds },
        ...(asOf ? { firstSeenAt: { lte: asOf } } : {}),
      },
      select: { userId: true, ipPrefix: true, deviceId: true, hosting: true },
    }),
    prisma.signupRiskAssessment.findMany({
      where: { userId: { in: userIds } },
      select: { userId: true, ipPrefix: true, deviceId: true },
    }),
    prisma.user.findMany({
      where: { id: { in: userIds } },
      // `emailCanonical`/`nameCanonical` are cloud-only columns here; computing
      // the same normalisation from `email`/`name` keeps this path working on
      // the desktop client too (and matches what signup wrote anyway).
      select: { id: true, email: true, name: true },
    }),
    prisma.trialRedemption.findMany({
      where: { userId: { in: userIds } },
      select: {
        userId: true,
        workspaceId: true,
        cardFingerprint: true,
        cardholderName: true,
        billingCountry: true,
        billingPostal: true,
        linkEvidence: true,
      },
    }),
  ])

  for (const sighting of sightings) {
    const entry = keys.get(sighting.userId)
    if (!entry) continue
    if (sighting.ipPrefix) entry.ipPrefixes.add(sighting.ipPrefix)
    if (sighting.deviceId) entry.deviceIds.add(sighting.deviceId)
    if (sighting.hosting) entry.hostingIp = true
  }

  for (const assessment of assessments) {
    const entry = keys.get(assessment.userId)
    if (!entry) continue
    if (assessment.ipPrefix) {
      entry.ipPrefixes.add(assessment.ipPrefix)
      if (isHostingIp(assessment.ipPrefix)) entry.hostingIp = true
    }
    if (assessment.deviceId) entry.deviceIds.add(assessment.deviceId)
  }

  for (const user of users) {
    const entry = keys.get(user.id)
    if (!entry) continue
    entry.emailCanonical = canonicalizeEmail(user.email)
    entry.emailStem = emailLocalPartStem(user.email)
    entry.displayName = normalizeDisplayName(user.name)
  }

  for (const redemption of redemptions as RedemptionRow[]) {
    const entry = keys.get(redemption.userId)
    if (!entry) continue
    if (redemption.cardFingerprint) entry.cardFingerprints.add(redemption.cardFingerprint)
    const cardholder = normalizeCardholderName(redemption.cardholderName)
    if (cardholder) entry.cardholderNames.add(cardholder)
    const postal = normalizeBillingPostal(redemption.billingPostal)
    const country = redemption.billingCountry?.toUpperCase() ?? null
    if (cardholder && postal) entry.cardholderPostals.add(`${cardholder}|${country ?? ''}|${postal}`)
    // A trial paid through Link has no card fingerprint; the Link account email
    // recorded with it is the identity it can be recognised by (SHO-709).
    const linkEmail = linkEmailOf(redemption.linkEvidence)
    if (linkEmail) entry.linkEmails.add(linkEmail)
  }

  return keys
}

interface BuyerCardKeys {
  fingerprint: string | null
  cardholderName: string | null
  postalKey: string | null
  linkEmail: string | null
}

/**
 * The canonical Link email stored on a redemption (SHO-709). It lives in
 * `linkEvidence`, the Json column that already carries why a trial was
 * blocked — `{ linkEmail }` on a recorded trial is the one identity a Link-only
 * payment leaves behind, and reading it here keeps the column's single row per
 * workspace doing both jobs (no schema change).
 */
function linkEmailOf(linkEvidence: unknown): string | null {
  const value = (linkEvidence as { linkEmail?: unknown } | null)?.linkEmail
  return typeof value === 'string' && value ? canonicalizeEmail(value) : null
}

function cardKeysOf(card: TrialCardIdentity | null | undefined): BuyerCardKeys {
  if (!card) return { fingerprint: null, cardholderName: null, postalKey: null, linkEmail: null }
  const cardholderName = normalizeCardholderName(card.cardholderName)
  const postal = normalizeBillingPostal(card.billingPostal)
  const country = card.billingCountry?.toUpperCase() ?? null
  return {
    fingerprint: card.fingerprint ?? null,
    cardholderName,
    postalKey: cardholderName && postal ? `${cardholderName}|${country ?? ''}|${postal}` : null,
    linkEmail: card.linkEmail ? canonicalizeEmail(card.linkEmail) : null,
  }
}

/**
 * Does this buyer already have a trial under another account?
 *
 * `requests` are the networks this request knows about (the checkout it is
 * scoring, typically). `card` is the Stripe card when the caller has it — at
 * checkout there is no card yet, so the card links are only available from the
 * redemption's own row (recorded when an earlier trial started).
 */
export async function findTrialIdentityLink(params: {
  userId: string
  /**
   * The buyer's workspace, when there is one yet. `trialEligibility` is also
   * called before a workspace exists, so its own redemption is excluded for
   * the signup this buyer is about to create rather than for a row.
   */
  workspaceId?: string
  requests?: Array<SignupRequestInfo | null | undefined>
  card?: TrialCardIdentity | null
  windowDays?: number
  now?: Date
  /**
   * Judge the buyer as of this moment (the replay): only sightings and
   * redemptions that already existed are considered.
   */
  asOf?: Date
}): Promise<TrialIdentityVerdict> {
  const now = params.asOf ?? params.now ?? new Date()
  const windowDays = params.windowDays ?? TRIAL_LINK_WINDOW_DAYS
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000)

  const [buyerKeys, redemptions] = await Promise.all([
    loadIdentityKeys([params.userId], params.asOf).then((map) => map.get(params.userId) ?? emptyKeys()),
    prisma.trialRedemption.findMany({
      where: {
        userId: { not: params.userId },
        ...(params.workspaceId && { workspaceId: { not: params.workspaceId } }),
        status: { not: UNLINKABLE_STATUS },
        createdAt: { gte: since, lte: now },
      },
      select: { userId: true, workspaceId: true },
    }),
  ])

  const verdict: TrialIdentityVerdict = {
    linked: false,
    evidence: { strong: [], weak: [], matches: [] },
    networkOnly: false,
  }
  const otherUserIds = [...new Set(redemptions.map((row) => row.userId))]
  if (otherUserIds.length === 0) return verdict

  const workspaceOf = new Map<string, string>()
  for (const row of redemptions) {
    if (!workspaceOf.has(row.userId)) workspaceOf.set(row.userId, row.workspaceId)
  }

  // The request's own network counts even when no sighting has been written
  // for it yet (a checkout can be the first moment we see that address).
  for (const request of params.requests ?? []) {
    if (!request) continue
    if (request.ipPrefix) {
      buyerKeys.ipPrefixes.add(request.ipPrefix)
      if (isHostingIp(request.ipPrefix)) buyerKeys.hostingIp = true
    }
    if (request.deviceId) buyerKeys.deviceIds.add(request.deviceId)
    if (request.ip && isHostingIp(request.ip)) buyerKeys.hostingIp = true
  }
  const card = cardKeysOf(params.card)
  if (card.fingerprint) buyerKeys.cardFingerprints.add(card.fingerprint)
  if (card.cardholderName) buyerKeys.cardholderNames.add(card.cardholderName)
  if (card.postalKey) buyerKeys.cardholderPostals.add(card.postalKey)
  if (card.linkEmail) buyerKeys.linkEmails.add(card.linkEmail)

  const others = await loadIdentityKeys(otherUserIds, params.asOf)
  const strong = new Set<TrialLinkKind>()
  const weak = new Set<TrialLinkKind>()
  const matches: TrialLinkMatch[] = []

  const record = (kind: TrialLinkKind, userId: string) => {
    const bucket = STRONG_KINDS.has(kind) ? strong : weak
    if (bucket.has(kind)) return
    bucket.add(kind)
    matches.push({ kind, userId, workspaceId: workspaceOf.get(userId) ?? null })
  }

  for (const otherId of otherUserIds) {
    const other = others.get(otherId)
    if (!other) continue

    for (const ipPrefix of other.ipPrefixes) {
      if (buyerKeys.ipPrefixes.has(ipPrefix)) record('shared_ip', otherId)
    }
    for (const deviceId of other.deviceIds) {
      if (buyerKeys.deviceIds.has(deviceId)) record('shared_device', otherId)
    }
    if (buyerKeys.emailCanonical && other.emailCanonical === buyerKeys.emailCanonical) {
      record('same_email', otherId)
    }
    // Link emails sit next to the account email (SHO-709): the same address on
    // either side is the same person, whichever one Link knows them by.
    for (const linkEmail of buyerKeys.linkEmails) {
      if (other.emailCanonical === linkEmail) record('same_email', otherId)
      for (const otherLinkEmail of other.linkEmails) {
        if (otherLinkEmail === linkEmail) record('shared_link_email', otherId)
      }
    }
    if (buyerKeys.emailCanonical) {
      for (const otherLinkEmail of other.linkEmails) {
        if (otherLinkEmail === buyerKeys.emailCanonical) record('same_email', otherId)
      }
    }
    for (const fingerprint of other.cardFingerprints) {
      if (buyerKeys.cardFingerprints.has(fingerprint)) record('same_card', otherId)
    }
    for (const postalKey of other.cardholderPostals) {
      if (buyerKeys.cardholderPostals.has(postalKey)) record('same_cardholder_postal', otherId)
    }
    if (buyerKeys.displayName && other.displayName === buyerKeys.displayName) {
      record('shared_display_name', otherId)
    }
    if (buyerKeys.emailStem && other.emailStem === buyerKeys.emailStem) {
      record('shared_email_stem', otherId)
    }
    for (const cardholder of other.cardholderNames) {
      if (buyerKeys.cardholderNames.has(cardholder)) record('shared_cardholder_name', otherId)
    }
  }

  // The buyer signing up from a rented address is a weak link in its own
  // right: a farm rents a fresh VPS for each account. On its own it proves
  // nothing (plenty of developers sign up from one), so it only contributes a
  // kind — it counts when something else weak matches too.
  if (buyerKeys.hostingIp) {
    weak.add('hosting_ip')
    const bestMatch =
      matches.find((match) => !STRONG_KINDS.has(match.kind))?.userId ?? otherUserIds[0]
    matches.push({ kind: 'hosting_ip', userId: bestMatch, workspaceId: workspaceOf.get(bestMatch) ?? null })
  }

  verdict.evidence.strong = [...strong]
  verdict.evidence.weak = [...weak]
  verdict.evidence.matches = matches
  verdict.linked = strong.size > 0 || weak.size >= 2
  verdict.networkOnly =
    verdict.linked &&
    weak.size === 0 &&
    strong.size > 0 &&
    [...strong].every((kind) => kind === 'shared_ip' || kind === 'shared_device')
  return verdict
}

/** Where a sighting came from. */
export type SightingSource = 'signup' | 'session' | 'checkout'

/**
 * Record that an account was seen on a network. Best-effort by contract: it
 * logs and returns on failure, because a failed write must never block a
 * sign-in, a sign-up or a checkout.
 *
 * One row per (user, ipPrefix, deviceId): a repeat only moves `lastSeenAt`.
 * Rows outlive the session on purpose — signing out deletes `sessions`.
 */
export async function recordAccountNetworkSighting(params: {
  userId: string
  request: SignupRequestInfo | null | undefined
  source: SightingSource
  now?: Date
}): Promise<void> {
  const request = params.request
  if (!request) return
  const ipPrefix = request.ipPrefix
  const deviceId = request.deviceId
  if (!ipPrefix && !deviceId) return
  const now = params.now ?? new Date()
  const hosting = Boolean(request.ip && isHostingIp(request.ip)) || Boolean(ipPrefix && isHostingIp(ipPrefix))

  try {
    const existing = await prisma.accountNetworkSighting.findFirst({
      where: { userId: params.userId, ipPrefix: ipPrefix ?? null, deviceId: deviceId ?? null },
      select: { id: true, firstSeenAt: true },
    })
    if (existing) {
      await prisma.accountNetworkSighting.update({
        where: { id: existing.id },
        data: { ip: request.ip ?? undefined, hosting, lastSeenAt: now },
      })
      return
    }
    await prisma.accountNetworkSighting.create({
      data: {
        userId: params.userId,
        ip: request.ip ?? null,
        ipPrefix: ipPrefix ?? null,
        deviceId: deviceId ?? null,
        hosting,
        source: params.source,
        firstSeenAt: now,
        lastSeenAt: now,
      },
    })
  } catch (err: any) {
    console.warn(
      `[trial-identity] sighting write failed for ${params.userId} (${params.source}):`,
      err?.message ?? err,
    )
  }
}
