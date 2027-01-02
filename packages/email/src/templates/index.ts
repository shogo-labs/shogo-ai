// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shogo Email Templates
 *
 * All Shogo-branded transactional email templates.
 * Uses <style> blocks with CSS classes — no inline styles.
 */

export { wrapInLayout, EMAIL_CONSTANTS, DARK_STYLE_OVERRIDES } from './_layout.js'

// Auth
export { welcomeTemplate } from './auth/welcome.js'
export { passwordResetTemplate } from './auth/password-reset.js'
export { emailVerificationTemplate } from './auth/email-verification.js'
export { emailOtpTemplate } from './auth/email-otp.js'

// Invitations
export { workspaceInviteTemplate } from './invitation/workspace-invite.js'
export { projectInviteTemplate } from './invitation/project-invite.js'
export { inviteAcceptedTemplate } from './invitation/invite-accepted.js'

// Billing
export { planUpgradedTemplate } from './billing/plan-upgraded.js'
export { paymentReceiptTemplate } from './billing/payment-receipt.js'
export { paymentFailedTemplate } from './billing/payment-failed.js'
export { paymentActionRequiredTemplate } from './billing/payment-action-required.js'
export { usageOverageChargedTemplate } from './billing/usage-overage-charged.js'
export { usageApproachingLimitTemplate } from './billing/usage-approaching-limit.js'
export { trialUnavailableTemplate } from './billing/trial-unavailable.js'
export { trialEndingTemplate } from './billing/trial-ending.js'

// Workspace
export { memberJoinedTemplate } from './workspace/member-joined.js'
export { channelDigestTemplate } from './workspace/channel-digest.js'
export { memberRemovedTemplate } from './workspace/member-removed.js'
export { accountDeletedTemplate } from './workspace/account-deleted.js'

// Lifecycle — Drip
export {
  dripWelcomeTemplate,
  dripQuickWinTemplate,
  dripStuckNudgeTemplate,
  dripFirstActionTemplate,
  dripSocialProofTemplate,
  dripReEngagementTemplate,
  dripPowerUpTemplate,
  dripHeartbeatTemplate,
} from './lifecycle/drip.js'

// Lifecycle — Activation
export { buildReadyTemplate } from './lifecycle/build-ready.js'
export { creditsResetTemplate } from './lifecycle/credits-reset.js'
export { abandonedCheckoutTemplate } from './lifecycle/abandoned-checkout.js'
export {
  firstBuildNudgeTemplate,
  firstBuildNudgeExamplesTemplate,
} from './lifecycle/first-build-nudge.js'

// Lifecycle — Conversion
export {
  conversionUsageLimitTemplate,
  conversionPowerUserTemplate,
  conversionWinBackTemplate,
} from './lifecycle/conversion.js'

// ─── Registry ────────────────────────────────────────────

import type { EmailTemplate } from '../types.js'
import { EmailTemplateRegistry } from '../templates.js'

import { welcomeTemplate } from './auth/welcome.js'
import { passwordResetTemplate } from './auth/password-reset.js'
import { emailVerificationTemplate } from './auth/email-verification.js'
import { emailOtpTemplate } from './auth/email-otp.js'
import { workspaceInviteTemplate } from './invitation/workspace-invite.js'
import { projectInviteTemplate } from './invitation/project-invite.js'
import { inviteAcceptedTemplate } from './invitation/invite-accepted.js'
import { planUpgradedTemplate } from './billing/plan-upgraded.js'
import { paymentReceiptTemplate } from './billing/payment-receipt.js'
import { paymentFailedTemplate } from './billing/payment-failed.js'
import { paymentActionRequiredTemplate } from './billing/payment-action-required.js'
import { usageOverageChargedTemplate } from './billing/usage-overage-charged.js'
import { usageApproachingLimitTemplate } from './billing/usage-approaching-limit.js'
import { trialUnavailableTemplate } from './billing/trial-unavailable.js'
import { trialEndingTemplate } from './billing/trial-ending.js'
import { memberJoinedTemplate } from './workspace/member-joined.js'
import { channelDigestTemplate } from './workspace/channel-digest.js'
import { memberRemovedTemplate } from './workspace/member-removed.js'
import { accountDeletedTemplate } from './workspace/account-deleted.js'
import {
  dripWelcomeTemplate,
  dripQuickWinTemplate,
  dripStuckNudgeTemplate,
  dripFirstActionTemplate,
  dripSocialProofTemplate,
  dripReEngagementTemplate,
  dripPowerUpTemplate,
  dripHeartbeatTemplate,
} from './lifecycle/drip.js'
import { buildReadyTemplate } from './lifecycle/build-ready.js'
import { creditsResetTemplate } from './lifecycle/credits-reset.js'
import { abandonedCheckoutTemplate } from './lifecycle/abandoned-checkout.js'
import {
  firstBuildNudgeTemplate,
  firstBuildNudgeExamplesTemplate,
} from './lifecycle/first-build-nudge.js'
import {
  conversionUsageLimitTemplate,
  conversionPowerUserTemplate,
  conversionWinBackTemplate,
} from './lifecycle/conversion.js'

export const allTemplates: EmailTemplate[] = [
  welcomeTemplate,
  passwordResetTemplate,
  emailVerificationTemplate,
  emailOtpTemplate,
  workspaceInviteTemplate,
  projectInviteTemplate,
  inviteAcceptedTemplate,
  planUpgradedTemplate,
  paymentReceiptTemplate,
  paymentFailedTemplate,
  paymentActionRequiredTemplate,
  usageOverageChargedTemplate,
  usageApproachingLimitTemplate,
  trialUnavailableTemplate,
  trialEndingTemplate,
  memberJoinedTemplate,
  memberRemovedTemplate,
  channelDigestTemplate,
  accountDeletedTemplate,
  // Lifecycle — Drip
  dripWelcomeTemplate,
  dripQuickWinTemplate,
  dripStuckNudgeTemplate,
  dripFirstActionTemplate,
  dripSocialProofTemplate,
  dripReEngagementTemplate,
  dripPowerUpTemplate,
  dripHeartbeatTemplate,
  // Lifecycle — Activation
  buildReadyTemplate,
  creditsResetTemplate,
  abandonedCheckoutTemplate,
  firstBuildNudgeTemplate,
  firstBuildNudgeExamplesTemplate,
  // Lifecycle — Conversion
  conversionUsageLimitTemplate,
  conversionPowerUserTemplate,
  conversionWinBackTemplate,
]

/**
 * Create a template registry pre-loaded with all Shogo templates.
 */
export function createShogoTemplateRegistry(): EmailTemplateRegistry {
  const registry = new EmailTemplateRegistry()
  for (const template of allTemplates) {
    registry.register(template)
  }
  return registry
}
