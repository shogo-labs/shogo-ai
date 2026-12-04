// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

export const BUSINESS_TRIAL_DAYS = 7

export type BusinessTrialStep = 'email' | 'payment' | 'activating' | 'active'

export function isBusinessTrialEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}

export function businessTrialWorkspaceName(email: string): string {
  const owner = email.trim().split('@')[0]?.replace(/[._+-]+/g, ' ').trim()
  return owner ? `${owner}'s workspace` : 'My workspace'
}

export function businessTrialWorkspaceTitle(workspace: { name: string; kind: 'personal' | 'team' }): string {
  if (workspace.kind === 'personal') return 'Personal workspace'
  const name = workspace.name.trim()
  return /^(?:.+\s+personal|.+['’]s\s+workspace)$/i.test(name) ? 'Team workspace' : name || 'Team workspace'
}

export function businessTrialWorkspaceDescription(kind: 'personal' | 'team'): string {
  return kind === 'personal'
    ? 'Private to you. Only you can access this workspace.'
    : 'Shared with team members. The Business plan and billing apply to this workspace.'
}

export function isBusinessTrialActivePlan(plan: { planId?: string; status?: string | null } | null | undefined): boolean {
  return plan?.planId === 'business' && plan.status === 'trialing'
}
