// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Email Service
 *
 * Server-side email service using @shogo-ai/sdk email module.
 * Sends transactional emails for invitations, notifications, etc.
 */

import { createEmail, createEmailOptional, type IEmailService } from '@shogo-ai/sdk/email/server'
import { renderPriceChangeEmail, type PriceChangeEmailParams } from './email-templates/price-change'
import { TRIAL_MAX_SEATS } from '../config/usage-plans'
import { isPlaceholderEmail } from '../lib/apple-placeholder-email'

const APP_NAME = process.env.APP_NAME || 'Shogo'

// Singleton email service instance
let emailService: IEmailService | null = null
let initialized = false

/**
 * Get or create the email service singleton.
 *
 * Uses environment variables for configuration:
 * - SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD (SMTP)
 * - AWS_REGION (SES)
 * - EMAIL_FROM or SMTP_FROM_EMAIL (sender address)
 *
 * Returns null if email is not configured (graceful degradation).
 */
export function getEmailService(): IEmailService | null {
  if (!initialized) {
    initialized = true
    emailService = createEmailOptional()

    if (emailService) {
      console.log('[Email] Service initialized successfully')
    } else {
      console.log('[Email] Service not configured - email features disabled')
    }
  }

  return emailService
}

/**
 * Check if email service is available
 */
export function isEmailConfigured(): boolean {
  const service = getEmailService()
  return service !== null && service.isConfigured()
}

/**
 * @internal Test-only — reset the module-scope singleton so the init
 * branch can be re-exercised. Lets unit tests cover both the configured
 * and unconfigured paths in a single bun-test process without forcing a
 * `?cb=` cache-bust module reload (which pollutes lcov with phantom
 * line entries for TypeScript-stripped type annotations).
 */
export function __resetEmailServiceForTesting(): void {
  emailService = null
  initialized = false
}

// ============================================================================
// Internal helper — all public functions delegate to this
// ============================================================================

const placeholderSkipsLogged = new Set<string>()

/** Sign in with Apple can leave an account on a placeholder address (SHO-735) — never mail it. */
function skipPlaceholderAddress(
  to: string,
  template: string,
): { success: false; error: string } | null {
  if (!isPlaceholderEmail(to)) return null
  const key = `${template}:${to.toLowerCase()}`
  if (!placeholderSkipsLogged.has(key)) {
    placeholderSkipsLogged.add(key)
    console.log(`[Email] skipped placeholder address (${template})`)
  }
  return { success: false, error: 'placeholder address' }
}

async function sendTemplateEmail(
  template: string,
  to: string,
  data: Record<string, unknown>,
  options: { headers?: Record<string, string> } = {},
): Promise<{ success: boolean; error?: string }> {
  const skipped = skipPlaceholderAddress(to, template)
  if (skipped) return skipped

  const email = getEmailService()

  if (!email) {
    console.warn(`[Email] ${template} email skipped - email not configured`)
    return { success: false, error: 'Email service not configured' }
  }

  try {
    const result = await email.sendTemplate({
      to,
      template,
      data: { ...data, appName: APP_NAME },
      ...(options.headers ? { headers: options.headers } : {}),
    })

    if (result.success) {
      console.log(`[Email] ${template} sent to ${to}`)
    } else {
      console.error(`[Email] Failed to send ${template} to ${to}:`, result.error)
    }

    return result
  } catch (error: any) {
    console.error(`[Email] Exception sending ${template} to ${to}:`, error)
    return { success: false, error: error.message }
  }
}

// ============================================================================
// Email Sending Functions
// ============================================================================

/**
 * Send a workspace invitation email
 */
export async function sendInvitationEmail(params: {
  to: string
  inviterName: string
  workspaceName: string
  role: string
  acceptUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('workspace-invite', params.to, {
    inviterName: params.inviterName,
    workspaceName: params.workspaceName,
    role: params.role,
    acceptUrl: params.acceptUrl,
  })
}

/**
 * Send a welcome email
 */
export async function sendWelcomeEmail(params: {
  to: string
  name: string
  loginUrl?: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('welcome', params.to, {
    name: params.name,
    ...(params.loginUrl ? { loginUrl: params.loginUrl } : {}),
  })
}

/**
 * Send a password reset email
 */
export async function sendPasswordResetEmail(params: {
  to: string
  name?: string
  resetUrl: string
  expiresIn?: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('password-reset', params.to, {
    ...(params.name ? { name: params.name } : {}),
    resetUrl: params.resetUrl,
    expiresIn: params.expiresIn || '1 hour',
  })
}

/**
 * Send an email verification email
 */
export async function sendEmailVerificationEmail(params: {
  to: string
  name?: string
  verifyUrl: string
  expiresIn?: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('email-verification', params.to, {
    ...(params.name ? { name: params.name } : {}),
    verifyUrl: params.verifyUrl,
    expiresIn: params.expiresIn || '24 hours',
  })
}

/**
 * Send a 6-digit sign-in code (SHO-613). The passwordless path for in-app
 * browsers, where Google's OAuth is refused and a magic link would land in a
 * different browser from the one the visitor is in.
 */
export async function sendVerificationCodeEmail(params: {
  to: string
  otp: string
  expiresIn?: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('email-otp', params.to, {
    otp: params.otp,
    expiresIn: params.expiresIn || '10 minutes',
  })
}

/**
 * Send a project invitation email
 */
export async function sendProjectInviteEmail(params: {
  to: string
  inviterName: string
  projectName: string
  workspaceName?: string
  role: string
  acceptUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('project-invite', params.to, {
    inviterName: params.inviterName,
    projectName: params.projectName,
    workspaceName: params.workspaceName,
    role: params.role,
    acceptUrl: params.acceptUrl,
  })
}

/**
 * Send an "invite accepted" notification to the inviter
 */
export async function sendInviteAcceptedEmail(params: {
  to: string
  inviteeName: string
  inviteeEmail: string
  resourceName: string
  resourceType?: string
  dashboardUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('invite-accepted', params.to, {
    inviteeName: params.inviteeName,
    inviteeEmail: params.inviteeEmail,
    resourceName: params.resourceName,
    resourceType: params.resourceType || 'workspace',
    dashboardUrl: params.dashboardUrl,
  })
}

/**
 * Send a plan upgraded confirmation email
 */
export async function sendPlanUpgradedEmail(params: {
  to: string
  workspaceName: string
  planName: string
  billingInterval?: string
  seats?: number
  includedUsdTotal?: string
  dashboardUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('plan-upgraded', params.to, {
    workspaceName: params.workspaceName,
    planName: params.planName,
    billingInterval: params.billingInterval || 'Monthly',
    seats: String(Math.max(1, Math.floor(params.seats ?? 1))),
    includedUsdTotal: params.includedUsdTotal || 'Unlimited',
    dashboardUrl: params.dashboardUrl,
  })
}

/**
 * Send the "your free trial ends soon" reminder. Triggered by Stripe's
 * `customer.subscription.trial_will_end` (about 3 days before the trial ends).
 * Requires a `trial-ending` template on the email provider.
 */
export async function sendTrialEndingEmail(params: {
  to: string
  workspaceName: string
  planName: string
  trialEndsAt: string
  dashboardUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('trial-ending', params.to, {
    workspaceName: params.workspaceName,
    planName: params.planName,
    trialEndsAt: params.trialEndsAt,
    dashboardUrl: params.dashboardUrl,
  })
}

/**
 * Tell the owner their trial checkout was cancelled because the card or account
 * already used a free trial, because the card is prepaid, or because it asked
 * for more seats than a trial may hold, so they can subscribe without one.
 * Nothing was charged. Requires a `trial-unavailable` template on the email
 * provider; `reason`/`reasonMessage` let it explain why.
 */
export async function sendTrialUnavailableEmail(params: {
  to: string
  workspaceName: string
  planName: string
  dashboardUrl: string
  /**
   * `blocked_duplicate_card` | `blocked_duplicate_user` |
   * `blocked_duplicate_network` | `blocked_prepaid_card` | `blocked_seat_limit` |
   * `blocked_linked_identity` for a trial, `solo_founder_prepaid` for a
   * refunded Solo Founder purchase.
   */
  reason?: string | null
  /** Override the subject/heading (the Solo Founder refund reuses this template). */
  subjectLine?: string
  heading?: string
  /** Override what the body says happened to the money. */
  chargeLine?: string
  /** Override the explanation body. */
  reasonMessage?: string
}): Promise<{ success: boolean; error?: string }> {
  const reasonMessage =
    params.reasonMessage ??
    (params.reason === 'solo_founder_prepaid'
      ? "Prepaid cards can't be used for the Solo Founder offer, so we cancelled the subscription and refunded your payment in full. You can buy it again with a credit or debit card."
      : params.reason === 'blocked_prepaid_card'
        ? "Free trials need a debit or credit card — prepaid cards can't start a trial. You can still upgrade with this card, or start the trial with a different card."
        : params.reason === 'blocked_seat_limit'
          ? `Free trials include up to ${TRIAL_MAX_SEATS} seats. Start a paid plan to add more, or start the trial again with ${TRIAL_MAX_SEATS} seats or fewer.`
          : params.reason === 'blocked_duplicate_network'
            ? "A free trial has already been started from this network. You can still subscribe without a trial."
            : params.reason === 'blocked_linked_identity'
              ? 'A free trial has already been used by an account linked to this one. You can still subscribe without a trial.'
              : 'This card or account has already used a free trial. You can still subscribe without a trial.')
  return sendTemplateEmail('trial-unavailable', params.to, {
    workspaceName: params.workspaceName,
    planName: params.planName,
    dashboardUrl: params.dashboardUrl,
    reason: params.reason ?? null,
    reasonMessage,
    ...(params.subjectLine
      ? { subjectLine: params.subjectLine }
      : { subjectLine: `Your ${params.workspaceName} trial could not be started` }),
    ...(params.heading ? { heading: params.heading } : {}),
    chargeLine:
      params.chargeLine ??
      (params.reason === 'solo_founder_prepaid'
        // The offer charged the card and then refunded it, so the trial copy
        // ("nothing was charged") would contradict the paragraph above it.
        ? 'We charged your card and refunded it in full.'
        : 'Nothing was charged.'),
  })
}

/**
 * Tell the owner that a duplicate subscription was cancelled and what came
 * back on the card (SHO-687). A workspace that bought two plans must be told
 * which one went, not left to notice a second charge on a statement.
 *
 * Reuses the `trial-unavailable` template: it is the template production has,
 * and the three things this notice needs to say — which plan, what happened to
 * the money, why — are exactly its fields.
 */
export async function sendDuplicateSubscriptionRefundEmail(params: {
  to: string
  workspaceName: string
  /** The cancelled plan, already displayed ("Business"). */
  cancelledPlanName: string
  /** Dollars refunded, already formatted ("$31.20"); null when nothing was owed. */
  refundedAmount: string | null
  dashboardUrl: string
}): Promise<{ success: boolean; error?: string }> {
  const kept = 'Your workspace keeps the newer plan — nothing else changed.'
  const reasonMessage = params.refundedAmount
    ? `A second plan had been bought for this workspace, so we cancelled the older ${params.cancelledPlanName} subscription and refunded the unused part of it. ${kept}`
    : `A second plan had been bought for this workspace, so we cancelled the older ${params.cancelledPlanName} subscription. There was no unused time left to refund. ${kept}`
  return sendTemplateEmail('trial-unavailable', params.to, {
    workspaceName: params.workspaceName,
    planName: params.cancelledPlanName,
    dashboardUrl: params.dashboardUrl,
    reason: 'duplicate_subscription',
    reasonMessage,
    subjectLine: `We cancelled a duplicate ${params.cancelledPlanName} subscription`,
    heading: 'We cancelled a duplicate subscription',
    chargeLine: params.refundedAmount
      ? `We refunded ${params.refundedAmount} to your card.`
      : 'Nothing was left to refund.',
  })
}

/**
 * Send a payment receipt email
 */
export async function sendPaymentReceiptEmail(params: {
  to: string
  workspaceName: string
  planName: string
  amount: string
  currency?: string
  invoiceDate: string
  invoiceUrl?: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('payment-receipt', params.to, {
    workspaceName: params.workspaceName,
    planName: params.planName,
    amount: params.amount,
    currency: params.currency || '$',
    invoiceDate: params.invoiceDate,
    ...(params.invoiceUrl ? { invoiceUrl: params.invoiceUrl } : {}),
  })
}

/**
 * Send the v2.5.0 price-change notice (SHO-339).
 *
 * One email per workspace owner / billing admin, sent by
 * `scripts/migrate-phase5-subscriptions.ts --send-notice`. Rendered by
 * `renderPriceChangeEmail` so the copy is snapshot-tested and can be previewed
 * to `.tmp/` on a dry run without sending anything.
 */
export async function sendPriceChangeEmail(
  params: PriceChangeEmailParams & { to: string },
): Promise<{ success: boolean; error?: string }> {
  const { subject, html, text } = renderPriceChangeEmail(params)
  return sendRenderedEmail({ to: params.to, subject, html, text })
}

/**
 * Send an already-rendered email body. Used by the migration script, which
 * renders its notices once (for the `.tmp/` preview) and then sends exactly
 * those.
 */
export async function sendRenderedEmail(params: {
  to: string
  subject: string
  html: string
  text?: string
}): Promise<{ success: boolean; error?: string }> {
  const skipped = skipPlaceholderAddress(params.to, 'rendered')
  if (skipped) return skipped

  const email = getEmailService()
  if (!email) {
    console.warn('[Email] price-change email skipped - email not configured')
    return { success: false, error: 'Email service not configured' }
  }
  try {
    const result = await email.send({
      to: params.to,
      subject: params.subject,
      html: params.html,
      ...(params.text ? { text: params.text } : {}),
    })
    if (result.success) {
      console.log(`[Email] price-change sent to ${params.to}`)
    } else {
      console.error(`[Email] Failed to send price-change to ${params.to}:`, result.error)
    }
    return result
  } catch (error: any) {
    console.error(`[Email] Exception sending price-change to ${params.to}:`, error)
    return { success: false, error: error.message }
  }
}

/** Backwards-compatible alias used by the migration script. */
export const sendEmailNotice = sendRenderedEmail

/**
 * Send a payment failed email
 */
export async function sendPaymentFailedEmail(params: {
  to: string
  workspaceName: string
  planName: string
  amount: string
  currency?: string
  retryUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('payment-failed', params.to, {
    workspaceName: params.workspaceName,
    planName: params.planName,
    amount: params.amount,
    currency: params.currency || '$',
    retryUrl: params.retryUrl,
  })
}

/**
 * Send a "confirm your payment" email when the customer's bank requires
 * authentication (3-D Secure / RBI e-mandate rules) before an off-session
 * charge can complete. `confirmUrl` is Stripe's hosted invoice page.
 */
export async function sendPaymentActionRequiredEmail(params: {
  to: string
  workspaceName: string
  planName: string
  amount: string
  currency?: string
  confirmUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('payment-action-required', params.to, {
    workspaceName: params.workspaceName,
    planName: params.planName,
    amount: params.amount,
    currency: params.currency || '$',
    confirmUrl: params.confirmUrl,
  })
}

/**
 * Send an on-demand usage (overage) charged email. Fired when a mid-cycle
 * overage block is invoiced so the charge never arrives unannounced.
 */
export async function sendOverageChargedEmail(params: {
  to: string
  workspaceName: string
  amount: string
  currency?: string
  periodOverageUsd: string
  invoiceUrl?: string
  manageUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('usage-overage-charged', params.to, {
    workspaceName: params.workspaceName,
    amount: params.amount,
    currency: params.currency || '$',
    periodOverageUsd: params.periodOverageUsd,
    manageUrl: params.manageUrl,
    ...(params.invoiceUrl ? { invoiceUrl: params.invoiceUrl } : {}),
  })
}

/**
 * Send a proactive "approaching usage limit" email (included usage nearly
 * exhausted, or nearing the configured spend cap). `limitLabel` selects the
 * wording, e.g. 'included usage' or 'spending cap'.
 */
export async function sendApproachingLimitEmail(params: {
  to: string
  workspaceName: string
  currency?: string
  usedUsd: string
  limitUsd: string
  limitLabel: string
  percentUsed: string
  manageUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('usage-approaching-limit', params.to, {
    workspaceName: params.workspaceName,
    currency: params.currency || '$',
    usedUsd: params.usedUsd,
    limitUsd: params.limitUsd,
    limitLabel: params.limitLabel,
    percentUsed: params.percentUsed,
    manageUrl: params.manageUrl,
  })
}

/**
 * Send the "your build is ready" lifecycle email (SHO-258 §4). At most one per
 * user per day — the caller enforces the frequency, not the template.
 *
 * `List-Unsubscribe` plus `List-Unsubscribe-Post` are set because this is the
 * one non-transactional message we send; Gmail/Yahoo require the header on
 * bulk senders and it makes the opt-out a one-click POST.
 */
export async function sendBuildReadyEmail(params: {
  to: string
  projectName: string
  summary: string
  projectUrl: string
  unsubscribeUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail(
    'build-ready',
    params.to,
    {
      projectName: params.projectName,
      summary: params.summary,
      projectUrl: params.projectUrl,
      unsubscribeUrl: params.unsubscribeUrl,
    },
    {
      headers: {
        'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    },
  )
}

/**
 * Send the "your agent is back" lifecycle email once per cap (SHO-258 §4),
 * when the exhausted 5-hour window reopens.
 */
export async function sendCreditsResetEmail(params: {
  to: string
  projectName: string
  resetAt: string
  continueUrl: string
  unsubscribeUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail(
    'credits-reset',
    params.to,
    {
      projectName: params.projectName,
      resetAt: params.resetAt,
      continueUrl: params.continueUrl,
      unsubscribeUrl: params.unsubscribeUrl,
    },
    {
      headers: {
        'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    },
  )
}

/**
 * Send the abandoned-checkout recovery email (SHO-615). Once per user per plan,
 * ever — the caller (the `checkout.session.expired` webhook) enforces that with
 * the lifecycle ledger, not this function.
 */
export async function sendAbandonedCheckoutEmail(params: {
  to: string
  planName: string
  /** "monthly" or "annual", spelled for the body. */
  intervalLabel: string
  /** "7-day trial" or "upgrade". */
  offerNoun: string
  resumeUrl: string
  unsubscribeUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail(
    'abandoned-checkout',
    params.to,
    {
      planName: params.planName,
      intervalLabel: params.intervalLabel,
      offerNoun: params.offerNoun,
      resumeUrl: params.resumeUrl,
      unsubscribeUrl: params.unsubscribeUrl,
    },
    {
      headers: {
        'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    },
  )
}

/**
 * Send the once-only "your idea is still waiting" nudge (SHO-615), 24h after a
 * signup that created no project. `prompt` quotes their onboarding idea when the
 * job recovered one; without it, the example-prompts variant goes out.
 */
export async function sendFirstBuildNudgeEmail(params: {
  to: string
  prompt: string | null
  examples: string[]
  continueUrl: string
  unsubscribeUrl: string
}): Promise<{ success: boolean; error?: string }> {
  const headers = {
    'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  }
  if (params.prompt) {
    return sendTemplateEmail(
      'first-build-nudge',
      params.to,
      {
        prompt: params.prompt,
        continueUrl: params.continueUrl,
        unsubscribeUrl: params.unsubscribeUrl,
      },
      { headers },
    )
  }
  const [example1 = '', example2 = '', example3 = ''] = params.examples
  return sendTemplateEmail(
    'first-build-nudge-examples',
    params.to,
    {
      example1,
      example2,
      example3,
      continueUrl: params.continueUrl,
      unsubscribeUrl: params.unsubscribeUrl,
    },
    { headers },
  )
}

/** The onboarding and upgrade emails that used to be Loops workflows. */
export type LifecycleTemplate =
  | 'drip-stuck-nudge'
  | 'drip-first-action'
  | 'drip-re-engagement'
  | 'drip-power-up'
  | 'conversion-usage-limit'
  | 'conversion-power-user'
  | 'conversion-win-back'

export async function sendLifecycleEmail(params: {
  template: LifecycleTemplate
  to: string
  data: Record<string, string>
  unsubscribeUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail(
    params.template,
    params.to,
    { ...params.data, unsubscribeUrl: params.unsubscribeUrl },
    {
      headers: {
        'List-Unsubscribe': `<${params.unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    },
  )
}

/**
 * Send a member joined notification email
 */
export async function sendMemberJoinedEmail(params: {
  to: string
  memberName: string
  memberEmail: string
  workspaceName: string
  role?: string
  dashboardUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('member-joined', params.to, {
    memberName: params.memberName,
    memberEmail: params.memberEmail,
    workspaceName: params.workspaceName,
    role: params.role || 'Editor',
    dashboardUrl: params.dashboardUrl,
  })
}

/**
 * Send a member removed notification email
 */
export async function sendMemberRemovedEmail(params: {
  to: string
  workspaceName: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('member-removed', params.to, {
    workspaceName: params.workspaceName,
  })
}

/**
 * Send an account deleted confirmation email
 */
export async function sendAccountDeletedEmail(params: {
  to: string
  name?: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('account-deleted', params.to, {
    name: params.name,
    email: params.to,
  })
}


/**
 * Send the daily channels digest (unread mentions, thread replies, and DMs)
 */
export async function sendChannelDigestEmail(params: {
  to: string
  workspaceName: string
  countLabel: string
  summary: string
  channelsUrl: string
  settingsUrl: string
}): Promise<{ success: boolean; error?: string }> {
  return sendTemplateEmail('channel-digest', params.to, {
    workspaceName: params.workspaceName,
    countLabel: params.countLabel,
    summary: params.summary,
    channelsUrl: params.channelsUrl,
    settingsUrl: params.settingsUrl,
  })
}
