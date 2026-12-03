// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The ad-tracking cookie banner (SHO-635).
 *
 * Only ever shown to a visitor the API says is in the EEA/UK/CH and who has not
 * answered yet — `bootstrapAdTracking()` owns that decision, this component just
 * paints it. Accept starts the pixel; decline stops asking. Either way the
 * choice is remembered and rides along on the sign-up POST, so the server knows
 * too and skips its Conversions API sends for a visitor who said no.
 */
import { useEffect, useState } from 'react'
import { Platform, Pressable, Text, View } from 'react-native'
import { acceptAdConsent, declineAdConsent, getAdTrackingState, subscribeAdTracking } from '../../lib/ad-tracking'

export function AdConsentBanner() {
  const [visible, setVisible] = useState(() => getAdTrackingState().bannerVisible)

  useEffect(() => {
    if (Platform.OS !== 'web') return
    return subscribeAdTracking((next) => setVisible(next.bannerVisible))
  }, [])

  if (Platform.OS !== 'web' || !visible) return null

  return (
    <View
      testID="shogo-ad-consent-banner"
      accessibilityRole="alert"
      className="absolute left-3 right-3 bottom-3 z-50 rounded-2xl border border-border bg-card p-4 shadow-lg md:left-auto md:right-4 md:w-96"
    >
      <Text className="text-sm font-semibold text-foreground">Cookies for ad measurement</Text>
      <Text className="mt-1 text-xs leading-5 text-muted-foreground">
        We use Meta and Google pixels to measure which ads bring people to Shogo. They stay off
        until you accept.
      </Text>
      <View className="mt-3 flex-row items-center justify-end gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Decline ad cookies"
          onPress={() => declineAdConsent()}
          className="rounded-lg px-3 py-2 active:bg-muted"
        >
          <Text className="text-xs font-semibold text-muted-foreground">Decline</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Accept ad cookies"
          onPress={() => acceptAdConsent()}
          className="rounded-lg bg-primary px-3 py-2 active:opacity-90"
        >
          <Text className="text-xs font-semibold text-primary-foreground">Accept</Text>
        </Pressable>
      </View>
    </View>
  )
}
