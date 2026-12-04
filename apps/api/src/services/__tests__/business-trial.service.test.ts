// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { beforeEach, describe, expect, mock, test } from 'bun:test'

let memberships: any[] = []
let workspaces: any[] = []
let subscriptions: any[] = []
let redemptions: any[] = []
let eligibilityByWorkspace = new Map<string, { eligible: boolean; reason?: any }>()

mock.module('../../lib/prisma', () => ({
  prisma: {
    member: { findMany: async () => memberships },
    workspace: { findMany: async () => workspaces },
    subscription: { findMany: async () => subscriptions },
    trialRedemption: { findFirst: async ({ where }: any) => redemptions.find((redemption) => redemption.userId === where.userId) ?? null },
  },
}))
mock.module('../billing.service', () => ({
  canManageBilling: (member: any) => member.role === 'owner' || member.role === 'admin' || member.isBillingAdmin === true,
  resolveBillingWorkspaceId: async (workspaceId: string) => workspaceId,
}))
mock.module('../trial.service', () => ({
  trialEligibility: async ({ workspaceId }: { workspaceId: string | null }) =>
    eligibilityByWorkspace.get(workspaceId ?? 'new') ?? { eligible: true },
}))

const { getBusinessTrialStatus } = await import('../business-trial.service')

beforeEach(() => {
  memberships = []
  workspaces = []
  subscriptions = []
  redemptions = []
  eligibilityByWorkspace = new Map()
})

describe('getBusinessTrialStatus', () => {
  test('sends an active-plan manager to Billing', async () => {
    memberships = [{ workspaceId: 'ws-paid', role: 'owner', isBillingAdmin: false }]
    workspaces = [{ id: 'ws-paid', name: 'Paid workspace', kind: 'team' }]
    subscriptions = [{ workspaceId: 'ws-paid', planId: 'business', status: 'active' }]

    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({
      action: 'manage_existing_plan',
      workspace: { id: 'ws-paid', name: 'Paid workspace' },
      plan: { planId: 'business', status: 'active' },
    })
  })

  test('selects the manager’s eligible Free workspace', async () => {
    memberships = [{ workspaceId: 'ws-free', role: 'owner', isBillingAdmin: false }]
    workspaces = [{ id: 'ws-free', name: 'Free workspace', kind: 'team' }]

    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({
      action: 'select_workspace',
      workspaces: [{ id: 'ws-free', name: 'Free workspace', kind: 'team' }],
    })
  })

  test('returns every eligible Free workspace so the manager can choose', async () => {
    memberships = [
      { workspaceId: 'ws-one', role: 'owner', isBillingAdmin: false },
      { workspaceId: 'ws-two', role: 'admin', isBillingAdmin: false },
    ]
    workspaces = [
      { id: 'ws-one', name: 'User Personal', kind: 'personal' },
      { id: 'ws-two', name: "User's Workspace", kind: 'team' },
    ]

    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({
      action: 'select_workspace',
      workspaces: [
        { id: 'ws-one', name: 'User Personal', kind: 'personal' },
        { id: 'ws-two', name: "User's Workspace", kind: 'team' },
      ],
    })
  })

  test('creates a workspace only for an eligible account without a managed workspace', async () => {
    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({ action: 'create_workspace' })

    eligibilityByWorkspace.set('new', { eligible: false, reason: 'already_used' })
    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({ action: 'ineligible', reason: 'already_used' })
  })

  test('does not let a cancelled paid workspace receive another trial', async () => {
    memberships = [{ workspaceId: 'ws-old', role: 'admin', isBillingAdmin: false }]
    workspaces = [{ id: 'ws-old', name: 'Old workspace', kind: 'team' }]
    subscriptions = [{ workspaceId: 'ws-old', planId: 'basic', status: 'canceled' }]

    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({
      action: 'ineligible',
      reason: 'existing_subscription',
      workspace: { id: 'ws-old', name: 'Old workspace' },
    })
  })

  test('returns a previously trialed workspace when the owner comes back', async () => {
    memberships = [{ workspaceId: 'ws-tried', role: 'owner', isBillingAdmin: false }]
    workspaces = [{ id: 'ws-tried', name: 'Trial workspace', kind: 'team' }]
    redemptions = [{ userId: 'u-1', workspaceId: 'ws-tried', status: 'blocked_duplicate_card' }]

    expect(await getBusinessTrialStatus({ userId: 'u-1' })).toEqual({
      action: 'ineligible',
      reason: 'already_used',
      workspace: { id: 'ws-tried', name: 'Trial workspace' },
    })
  })
})
