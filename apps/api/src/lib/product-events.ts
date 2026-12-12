// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Server-side product events: invites and chat messages today.
 *
 * Invites are sent from Settings, the project access panel, onboarding team
 * setup, the sidebar and agent tools, so the API is the one place that sees
 * all of them. Chat turns are seen in the project-chat route, which serves
 * web, desktop and mobile alike. Each event goes to Loops (drip campaigns)
 * and to PostHog when `POSTHOG_API_KEY` is set. The PostHog `distinct_id` is
 * the user id, which the app passes to `posthog.identify`, so these land on
 * the same person as client events.
 *
 * Analytics must never break the request: nothing here throws or waits long.
 */
import { createHash } from 'node:crypto'
import { trackEvent as loopsTrackEvent } from '../services/loops.service'

export const INVITE_EVENTS = {
  SENT: 'invite_sent',
  LINK_CREATED: 'invite_link_created',
  ACCEPTED: 'invite_accepted',
} as const

/** `direct` = an existing user added to a project without an invitation. */
export type InviteMethod = 'email' | 'link' | 'direct'

export interface InviteEventInput {
  method: InviteMethod
  workspaceId?: string | null
  projectId?: string | null
  role?: string | null
  invitationId?: string | null
  inviteLinkId?: string | null
  invitedBy?: string | null
  /** invite_link_created: the link was also emailed to someone. */
  emailed?: boolean
}

const POSTHOG_TIMEOUT_MS = 3_000

export function inviteEventProperties(input: InviteEventInput): Record<string, string | boolean> {
  const props: Record<string, string | boolean | null | undefined> = {
    method: input.method,
    scope: input.projectId ? 'project' : 'workspace',
    role: input.role,
    workspace_id: input.workspaceId,
    project_id: input.projectId,
    invitation_id: input.invitationId,
    invite_link_id: input.inviteLinkId,
    invited_by: input.invitedBy,
    emailed: input.emailed,
  }
  // Loops rejects null event properties.
  return Object.fromEntries(
    Object.entries(props).filter(([, v]) => v !== null && v !== undefined && v !== ''),
  ) as Record<string, string | boolean>
}

async function capturePostHog(
  distinctId: string,
  event: string,
  properties: Record<string, unknown>,
  opts?: { uuid?: string; timestamp?: Date },
): Promise<void> {
  const apiKey = process.env.POSTHOG_API_KEY
  if (!apiKey) return
  const host = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/+$/, '')
  try {
    const res = await fetch(`${host}/capture/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        event,
        distinct_id: distinctId,
        properties: { ...properties, $lib: 'shogo-api' },
        timestamp: (opts?.timestamp ?? new Date()).toISOString(),
        ...(opts?.uuid ? { uuid: opts.uuid } : {}),
      }),
      signal: AbortSignal.timeout(POSTHOG_TIMEOUT_MS),
    })
    if (!res.ok) console.warn(`[ProductEvents] PostHog ${event} → ${res.status}`)
  } catch (err: any) {
    console.warn(`[ProductEvents] PostHog ${event} failed: ${err?.message ?? err}`)
  }
}

export async function captureProductEvent(
  userId: string | null | undefined,
  event: string,
  properties: Record<string, string | boolean>,
): Promise<void> {
  if (!userId) return
  await Promise.all([
    loopsTrackEvent(userId, event, properties).catch((err: any) =>
      console.warn(`[ProductEvents] Loops ${event} failed: ${err?.message ?? err}`),
    ),
    capturePostHog(userId, event, properties),
  ])
}

/** Fire-and-forget: the caller's response does not wait on analytics. */
export function trackInviteEvent(
  userId: string | null | undefined,
  event: (typeof INVITE_EVENTS)[keyof typeof INVITE_EVENTS],
  input: InviteEventInput,
): Promise<void> {
  return captureProductEvent(userId, event, inviteEventProperties(input)).catch(() => {})
}

/**
 * One chat turn by a real user. The project-chat route is the single server
 * call site, so this covers web, desktop and mobile without client tracking.
 * The runtime's `system` token is not a person and is never counted.
 * Fire-and-forget: the chat response does not wait on analytics.
 */
export function trackChatMessageEvent(
  userId: string | null | undefined,
  projectId: string,
): Promise<void> {
  if (!userId || userId === 'system') return Promise.resolve()
  return captureProductEvent(userId, 'chat_message_sent', { project_id: projectId }).catch(() => {})
}

/**
 * Billing funnel events, server-side so every surface (web, desktop, the
 * in-app browsers Meta ads open in) reports them the same way and an ad
 * blocker cannot hide a sale. `offer` is `basic_intro`, `solo_founder` or
 * `none`, so PostHog can split an offer from the trial on one funnel.
 */
export const BILLING_EVENTS = {
  CHECKOUT_STARTED: 'checkout_started',
  SUBSCRIPTION_STARTED: 'subscription_started',
  /** A free trial's first paid invoice: the trial became revenue. */
  TRIAL_CONVERTED: 'trial_converted',
} as const

const ATTRIBUTION_PROPERTY_KEYS: Record<string, string> = {
  utmSource: 'utm_source',
  utmCampaign: 'utm_campaign',
  utmContent: 'utm_content',
  utmTerm: 'utm_term',
  intentTag: 'intent_tag',
  funnel: 'funnel',
  sourceTag: 'source_tag',
}

/** The checkout attribution metadata (camelCase) as event properties. */
export function billingAttributionProperties(
  metadata: Record<string, string | null | undefined> | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [from, to] of Object.entries(ATTRIBUTION_PROPERTY_KEYS)) {
    const value = metadata?.[from]
    if (typeof value === 'string' && value) out[to] = value
  }
  return out
}

/** The buyer's stored sign-up attribution, as the same property names. */
export interface SignupAttributionLike {
  utmSource?: string | null
  utmCampaign?: string | null
  utmContent?: string | null
  utmTerm?: string | null
  signupIntentTag?: string | null
  funnel?: string | null
  sourceTag?: string | null
}

/**
 * `trial_converted` properties. A trial's first paid invoice carries no
 * checkout metadata, so its attribution comes from the buyer's sign-up row,
 * the same first touch the checkout was stamped with.
 */
export function trialConvertedProperties(input: {
  amountPaid: number
  currency: string | null | undefined
  zeroDecimal: boolean
  planId: string | null | undefined
  subscriptionId: string
  invoiceId: string | null | undefined
  workspaceId: string
  attribution: SignupAttributionLike | null | undefined
}): Record<string, string | number> {
  const a = input.attribution
  return {
    plan: input.planId ?? '',
    value: input.amountPaid / (input.zeroDecimal ? 1 : 100),
    currency: (input.currency ?? 'usd').toUpperCase(),
    subscription_id: input.subscriptionId,
    invoice_id: input.invoiceId ?? '',
    workspace_id: input.workspaceId,
    ...billingAttributionProperties({
      utmSource: a?.utmSource,
      utmCampaign: a?.utmCampaign,
      utmContent: a?.utmContent,
      utmTerm: a?.utmTerm,
      intentTag: a?.signupIntentTag,
      funnel: a?.funnel,
      sourceTag: a?.sourceTag,
    }),
  }
}

/**
 * A stable PostHog event uuid from a Stripe id, so a webhook redelivery (or the
 * webhook and verify-checkout both firing) lands as one event, not two.
 */
export function billingEventUuid(event: string, key: string): string {
  const hex = createHash('sha256').update(`${event}:${key}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Fire-and-forget. With `dedupeKey` (a Stripe session id) and the Stripe
 * object's own `timestamp`, a redelivered webhook sends the identical event
 * (same uuid, same time), which PostHog stores once.
 */
export function trackBillingEvent(
  userId: string | null | undefined,
  event: (typeof BILLING_EVENTS)[keyof typeof BILLING_EVENTS],
  properties: Record<string, string | number | boolean | null | undefined>,
  opts?: { dedupeKey?: string; timestamp?: Date },
): Promise<void> {
  if (!userId) return Promise.resolve()
  const clean = Object.fromEntries(
    Object.entries(properties).filter(([, v]) => v !== null && v !== undefined && v !== ''),
  ) as Record<string, string | number | boolean>
  const loopsProps = Object.fromEntries(
    Object.entries(clean).map(([k, v]) => [k, typeof v === 'number' ? String(v) : v]),
  ) as Record<string, string | boolean>
  return Promise.all([
    loopsTrackEvent(userId, event, loopsProps).catch((err: any) =>
      console.warn(`[ProductEvents] Loops ${event} failed: ${err?.message ?? err}`),
    ),
    capturePostHog(userId, event, clean, {
      ...(opts?.dedupeKey ? { uuid: billingEventUuid(event, opts.dedupeKey) } : {}),
      ...(opts?.timestamp ? { timestamp: opts.timestamp } : {}),
    }),
  ]).then(() => {}).catch(() => {})
}
