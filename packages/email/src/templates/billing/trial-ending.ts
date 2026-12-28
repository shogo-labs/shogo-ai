// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import type { EmailTemplate } from '../../types.js'
import { EMAIL_CONSTANTS, wrapInLayout } from '../_layout.js'

/** Sent on Stripe's `trial_will_end`, about three days before the first charge. */
export const trialEndingTemplate: EmailTemplate<{
  workspaceName: string
  planName: string
  trialEndsAt: string
  dashboardUrl: string
  appName: string
}> = {
  name: 'trial-ending',
  subject: 'Your {{appName}} trial ends on {{trialEndsAt}}',
  html: wrapInLayout(`
    <h1 class="email-h1">Your free trial ends soon</h1>
    <p class="email-text">
      The <strong>{{planName}}</strong> trial for <strong>{{workspaceName}}</strong>
      ends on <strong>{{trialEndsAt}}</strong>. After that the subscription is
      charged to the payment method on file.
    </p>
    <a href="{{dashboardUrl}}" class="email-btn">Review your plan</a>
    <p class="email-muted">
      You can change or cancel the plan from billing before the trial ends.
    </p>
  `),
  defaults: {
    appName: EMAIL_CONSTANTS.APP_NAME,
  },
}
