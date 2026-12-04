// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { prisma } from '../lib/prisma'
import type { SignupRequestInfo } from './signup-risk.service'
import * as billingService from './billing.service'
import * as trialService from './trial.service'

export type BusinessTrialStatus =
  | { action: 'manage_existing_plan'; workspace: { id: string; name: string }; plan: { planId: string; status: string } }
  | { action: 'select_workspace'; workspaces: Array<{ id: string; name: string; kind: 'personal' | 'team' }> }
  | { action: 'create_workspace' }
  | { action: 'ineligible'; reason: 'already_used' | 'existing_subscription' | 'risk_review'; workspace?: { id: string; name: string } }

/**
 * Chooses the only place a Business trial may start for one authenticated
 * account. The caller must use this result again at Checkout time.
 */
export async function getBusinessTrialStatus(params: {
  userId: string
  request?: SignupRequestInfo
}): Promise<BusinessTrialStatus> {
  const memberships = await prisma.member.findMany({
    where: { userId: params.userId, workspaceId: { not: null }, projectId: null },
    select: { workspaceId: true, role: true, isBillingAdmin: true },
  })
  const managedWorkspaceIds = [...new Set(
    memberships
      .filter((member) => billingService.canManageBilling(member))
      .map((member) => member.workspaceId)
      .filter((workspaceId): workspaceId is string => typeof workspaceId === 'string'),
  )]
  const resolvedBillingWorkspaceIds = await Promise.all(
    managedWorkspaceIds.map((workspaceId) => billingService.resolveBillingWorkspaceId(workspaceId)),
  )
  const billingWorkspaceIds = [...new Set(resolvedBillingWorkspaceIds)]
  const [workspaces, subscriptions, priorRedemption] = await Promise.all([
    managedWorkspaceIds.length
      ? prisma.workspace.findMany({ where: { id: { in: managedWorkspaceIds } }, select: { id: true, name: true, kind: true } })
      : [],
    billingWorkspaceIds.length
      ? prisma.subscription.findMany({
          where: { workspaceId: { in: billingWorkspaceIds } },
          select: { workspaceId: true, planId: true, status: true },
        })
      : [],
    prisma.trialRedemption.findFirst({
      where: { userId: params.userId },
      orderBy: { updatedAt: 'desc' },
      select: { workspaceId: true, status: true },
    }),
  ])
  const workspaceDetails = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
  const managedWorkspaceForBilling = new Map<string, string>()
  managedWorkspaceIds.forEach((workspaceId, index) => {
    managedWorkspaceForBilling.set(resolvedBillingWorkspaceIds[index], workspaceId)
  })

  const liveSubscription = subscriptions.find((subscription) =>
    ['active', 'trialing', 'past_due'].includes(subscription.status),
  )
  if (liveSubscription) {
    const workspaceId = managedWorkspaceForBilling.get(liveSubscription.workspaceId) ?? liveSubscription.workspaceId
    return {
      action: 'manage_existing_plan',
      workspace: { id: workspaceId, name: workspaceDetails.get(workspaceId)?.name ?? 'your workspace' },
      plan: { planId: liveSubscription.planId, status: liveSubscription.status },
    }
  }

  // A cancelled or paused paid workspace may be reactivated from Billing, but
  // it must not receive a fresh trial in a newly-created workspace.
  if (subscriptions.length > 0) {
    const subscription = subscriptions[0]
    const workspaceId = managedWorkspaceForBilling.get(subscription.workspaceId) ?? subscription.workspaceId
    return {
      action: 'ineligible',
      reason: 'existing_subscription',
      workspace: { id: workspaceId, name: workspaceDetails.get(workspaceId)?.name ?? 'your workspace' },
    }
  }

  if (priorRedemption && priorRedemption.status !== 'blocked_seat_limit') {
    const workspaceId = priorRedemption.workspaceId
    return {
      action: 'ineligible',
      reason: 'already_used',
      workspace: { id: workspaceId, name: workspaceDetails.get(workspaceId)?.name ?? 'your workspace' },
    }
  }

  const eligibleWorkspaces = (await Promise.all(managedWorkspaceIds.map(async (workspaceId) => {
    const eligibility = await trialService.trialEligibility({
      userId: params.userId,
      workspaceId,
      planId: 'business',
      request: params.request,
    })
    if (!eligibility.eligible) return null
    const workspace = workspaceDetails.get(workspaceId)
    return {
      id: workspaceId,
      name: workspace?.name ?? 'Untitled workspace',
      kind: workspace?.kind === 'personal' ? 'personal' : 'team',
    }
  }))).filter((workspace): workspace is { id: string; name: string; kind: 'personal' | 'team' } => workspace !== null)
  if (eligibleWorkspaces.length > 0) return { action: 'select_workspace', workspaces: eligibleWorkspaces }

  const eligibility = await trialService.trialEligibility({
    userId: params.userId,
    workspaceId: null,
    planId: 'business',
    request: params.request,
  })
  if (eligibility.eligible) return { action: 'create_workspace' }
  return {
    action: 'ineligible',
    reason: eligibility.reason === 'existing_subscription'
      ? 'existing_subscription'
      : eligibility.reason === 'risk_review'
        ? 'risk_review'
        : 'already_used',
  }
}
