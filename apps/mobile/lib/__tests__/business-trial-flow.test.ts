// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import {
  BUSINESS_TRIAL_DAYS,
  businessTrialWorkspaceDescription,
  businessTrialWorkspaceName,
  businessTrialWorkspaceTitle,
  isBusinessTrialActivePlan,
  isBusinessTrialEmail,
} from '../business-trial-flow'

describe('business trial local flow', () => {
  test('requires a plausible email before continuing', () => {
    expect(isBusinessTrialEmail('ada@example.com')).toBe(true)
    expect(isBusinessTrialEmail('not-an-email')).toBe(false)
  })

  test('keeps the seven-day offer and the workspace name', () => {
    expect(BUSINESS_TRIAL_DAYS).toBe(7)
    expect(businessTrialWorkspaceName('ada.lovelace@example.com')).toBe("ada lovelace's workspace")
  })

  test('uses plain workspace types while keeping meaningful team names', () => {
    expect(businessTrialWorkspaceTitle({ name: 'User Personal', kind: 'personal' })).toBe('Personal workspace')
    expect(businessTrialWorkspaceTitle({ name: "User's Workspace", kind: 'team' })).toBe('Team workspace')
    expect(businessTrialWorkspaceTitle({ name: 'Acme Studio', kind: 'team' })).toBe('Acme Studio')
    expect(businessTrialWorkspaceDescription('personal')).toContain('Only you')
    expect(businessTrialWorkspaceDescription('team')).toContain('team members')
  })

  test('uses the Stripe-synced Business trial state as the activation gate', () => {
    expect(isBusinessTrialActivePlan({ planId: 'business', status: 'trialing' })).toBe(true)
    expect(isBusinessTrialActivePlan({ planId: 'business', status: 'active' })).toBe(false)
    expect(isBusinessTrialActivePlan({ planId: 'free', status: null })).toBe(false)
  })
})
