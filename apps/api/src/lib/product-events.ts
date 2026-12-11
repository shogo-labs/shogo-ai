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
        timestamp: new Date().toISOString(),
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
