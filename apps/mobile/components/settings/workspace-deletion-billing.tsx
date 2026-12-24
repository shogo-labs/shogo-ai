// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The billing part of the delete-workspace confirmation (SHO-688).
 *
 * A workspace can be on a paid plan when its owner deletes it. The delete
 * cancels that plan in Stripe immediately, so the dialog has to say what is
 * being cancelled, when it would have renewed, and that unused time is not
 * refunded automatically — before the owner types the workspace name, not
 * afterwards in a support email.
 *
 * Kept out of the settings screen so it can be rendered and asserted on its own
 * (the screen needs the whole domain store to mount).
 */

import { Text, View } from 'react-native'
import type { WorkspaceDeletionBillingPreview } from '../../lib/api'

function formatRenewal(iso: string | null): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** "Business plan · annual · 3 seats · renews Dec 3, 2027" */
export function billingSubscriptionSummary(
  subscription: WorkspaceDeletionBillingPreview['subscriptions'][number],
): string {
  const details: string[] = []
  if (subscription.billingInterval) details.push(subscription.billingInterval)
  if (subscription.seats && subscription.seats > 0) {
    details.push(`${subscription.seats} ${subscription.seats === 1 ? 'seat' : 'seats'}`)
  }
  const renewal = formatRenewal(subscription.currentPeriodEnd)
  if (subscription.status === 'trialing') {
    details.push('trial')
  } else if (renewal) {
    details.push(`renews ${renewal}`)
  }
  if (subscription.cancelAtPeriodEnd) details.push('already set to cancel')
  return details.length > 0 ? `${subscription.label} · ${details.join(' · ')}` : subscription.label
}

/** True when the delete would cancel at least one live Stripe subscription. */
export function hasDeletionBilling(billing: WorkspaceDeletionBillingPreview | null | undefined): boolean {
  return (billing?.subscriptions?.length ?? 0) > 0
}

/** The confirm button's label: the delete also cancels a plan when there is one. */
export function workspaceDeletionConfirmLabel(
  billing: WorkspaceDeletionBillingPreview | null | undefined,
): string {
  return hasDeletionBilling(billing) ? 'Cancel plan and delete' : 'Delete workspace'
}

export function WorkspaceDeletionBillingNotice({
  billing,
}: {
  billing: WorkspaceDeletionBillingPreview | null | undefined
}) {
  if (!hasDeletionBilling(billing)) return null
  const subscriptions = billing!.subscriptions

  return (
    <View
      testID="workspace-deletion-billing"
      className="gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3"
    >
      {subscriptions.map((subscription) => (
        <Text
          key={subscription.stripeSubscriptionId}
          testID={`workspace-deletion-billing-${subscription.kind}`}
          className="text-xs font-semibold text-foreground"
        >
          {billingSubscriptionSummary(subscription)}
        </Text>
      ))}
      <Text className="text-xs text-muted-foreground">
        {subscriptions.some((subscription) => subscription.status === 'trialing')
          ? 'Deleting this workspace ends your trial now. You will not be charged.'
          : `Deleting this workspace cancels ${
              subscriptions.length === 1 ? 'it' : 'them'
            } now. You will not be charged again. Unused time is not refunded automatically; email support@shogo.ai if you need a refund.`}
      </Text>
      {billing!.stripeConfigured === false && (
        <Text testID="workspace-deletion-billing-unavailable" className="text-xs text-destructive">
          Billing is not connected on this device. Cancel the plan in Billing before deleting, or the
          delete will be refused.
        </Text>
      )}
    </View>
  )
}
