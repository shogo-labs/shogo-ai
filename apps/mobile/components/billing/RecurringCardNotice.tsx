// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one line a buyer in a country whose banks refuse recurring card charges
 * reads before Checkout (SHO-709).
 *
 * The copy is the API's (`GET /api/billing/regional-pricing` →
 * `notices.recurringCardWarning`), so no screen carries a country list of its
 * own; a country with no warning renders nothing at all.
 */
import { View, Text } from 'react-native'
import { CreditCard } from 'lucide-react-native'

export function RecurringCardNotice({ message }: { message: string | null | undefined }) {
  if (!message) return null
  return (
    <View
      className="mb-4 flex-row items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3"
      testID="recurring-card-notice"
    >
      <CreditCard size={14} className="mt-0.5 text-amber-600" />
      <Text className="flex-1 text-xs leading-5 text-foreground">{message}</Text>
    </View>
  )
}
