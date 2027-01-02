// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { mark as csMark } from "../lib/cold-start-timing";
csMark("root:layout:module-load");
import "../polyfills";
import "../lib/monaco-cancellation-silencer";
csMark("root:layout:after-polyfills");
import "../lib/devtools";
import "../global.css";
csMark("root:layout:after-global-css");
import "../lib/icon-interop";
import "../lib/animated-interop";

import { useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import {
  DarkTheme,
  DefaultTheme,
  Stack,
  ThemeProvider as NavigationThemeProvider,
} from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useColorScheme } from "react-native";

import { GluestackUIProvider } from "@/components/ui/gluestack-ui-provider";
import { AuthProvider } from "../contexts/auth";
import { ActiveInstanceProvider } from "../contexts/active-instance";
import { ChatForkNotices } from "../components/chat/ChatForkNotices";
import { usePlatformConfig } from "../lib/platform-config";
import { InstanceOfflineWatcher } from "../components/instance/InstanceOfflineWatcher";
import { PostHogProvider } from "../contexts/posthog";
import { ThemeProvider, useTheme, resolveThemeMode } from "../contexts/theme";
import { nativePhoneCanvas } from "../lib/native-phone-layout";
import { AccentThemeProvider } from "../contexts/accent-theme";
import { AppearanceProvider } from "../contexts/appearance";
import { BuddyLookProvider } from "../contexts/buddy-look";
import { RootErrorBoundary } from "../components/RootErrorBoundary";
import { loadTelemetryAfterFirstPaint } from "../lib/telemetry";
import { ShareFileHost } from "../components/chat/share-file-context";
import { UpdateBanner } from "../components/UpdateBanner";
import { LocalApiStatusBanner } from "../components/LocalApiStatusBanner";
import { GlobalDictationListener } from "../components/dictation/GlobalDictationListener";
import { captureAttribution } from "../lib/attribution";
import { bootstrapAdTracking, initPixelAdvancedMatching } from "../lib/ad-tracking";
import { AdConsentBanner } from "../components/consent/AdConsentBanner";
import { useAuth } from "../contexts/auth";
import { captureSignupIntent, setFreshOffer } from "../lib/signup-intent";
import { setPendingLicenseCode } from "../lib/pending-license";
import * as ExpoLinking from "expo-linking";
import { useWhatsNew } from "../lib/whats-new/use-whats-new";
import { WhatsNewModal } from "../components/whats-new/WhatsNewModal";
import { isIslandWindow } from "../components/island/types";
import { getHuddleHostBridge } from "../lib/desktop-huddle";
import { EnvironmentBadge } from "../components/layout/EnvironmentBadge";
import { hydrateAuthSessionCache } from "../lib/auth-session-cache";


// Sign-up intent (`?prompt=`, `?plan=`, `?template=`, …) is captured during
// the first render below — see `lib/signup-intent.ts` for why it cannot wait
// for an effect.

// Capture a license-key redeem code from the deep link before the (app)
// auth guard can redirect an unauthenticated user to sign-in (which drops
// the query param). The home screen consumes it once the user is signed in
// and has a workspace. See lib/pending-license.ts.
function useCaptureRedeemDeepLink() {
  const nativeUrl = ExpoLinking.useURL();
  useEffect(() => {
    if (Platform.OS === "web") {
      if (typeof window === "undefined") return;
      const params = new URLSearchParams(window.location.search);
      const code = params.get("redeem");
      // Leave the param in place so the billing screen's own
      // useLocalSearchParams read keeps working for signed-in direct
      // visits; we only mirror it into storage as a signup-detour backup.
      if (code) setPendingLicenseCode(code);
      return;
    }
    if (!nativeUrl) return;
    const code = ExpoLinking.parse(nativeUrl).queryParams?.redeem;
    if (typeof code === "string" && code) setPendingLicenseCode(code);
  }, [nativeUrl]);
}

/**
 * An offer link opened on the app (`shogo://?offer=india_intro`,
 * `shogo://sign-up?offer=india_intro`, SHO-734).
 *
 * The web capture (`captureSignupIntent`) is a no-op on native, so the fresh
 * offer is read straight from the deep link and kept in memory only — native
 * has neither localStorage nor a cookie. It runs during render, before the
 * front door routes, because `app/index.tsx` decides on its first frame; and
 * `useLinkingURL` gives the launch URL synchronously (a cold start included),
 * where `useURL` only fills it in after an effect. `shogo://billing?offer=…`
 * already reaches billing and is left alone.
 */
function useCaptureOfferDeepLink() {
  const url = ExpoLinking.useLinkingURL();
  const handled = useRef<string | null>(null);
  if (Platform.OS === "web" || !url || url === handled.current) return;
  handled.current = url;
  const parsed = ExpoLinking.parse(url);
  const offer = parsed.queryParams?.offer;
  if (typeof offer !== "string" || !offer) return;
  const route = `${parsed.hostname ?? ""}${parsed.path ?? ""}`.replace(/^\/+|\/+$/g, "");
  if (route === "" || route === "sign-up" || route === "sign-in") setFreshOffer(offer);
}

function AuthenticatedAppShell({
  statusBarScheme,
}: {
  statusBarScheme: "light" | "dark";
}) {
  const whatsNew = useWhatsNew();
  const { user: adUser } = useAuth();
  const platformConfig = usePlatformConfig();
  // Until `/api/config` has answered, assume remote access is on: the pre-load
  // default is `false`, and treating that as off would drop a stored selection
  // on every boot (SHO-755).
  const remoteAccessEnabled =
    !platformConfig.configLoaded || platformConfig.features.remoteAccess;
  // Meta pixel: consent first, then load + init (SHO-635). The injected
  // index.html snippet only defines the `fbq` stub — nothing is fetched or
  // sent until this has a country and a choice.
  useEffect(() => {
    void bootstrapAdTracking();
  }, []);
  // Advanced matching once we know who is signed in (and again after a
  // session restore), so browser events carry em + external_id.
  useEffect(() => {
    initPixelAdvancedMatching({ email: adUser?.email, userId: adUser?.id });
  }, [adUser?.id, adUser?.email]);
  // The desktop island overlay renders only its own route: app-wide banners
  // and modals would draw into the transparent notch window.
  const island = isIslandWindow();
  // The huddle window is a bare call surface too: no app banners or modals.
  const bare = island || getHuddleHostBridge() !== null;

  // Every navigator paints this behind its screens. The library default is a
  // light grey, which shows as a white band along the edges of a sliding page
  // (and around the dock) in dark mode.
  const canvas = nativePhoneCanvas(statusBarScheme === "dark");
  const navigationTheme = useMemo(() => {
    const base = statusBarScheme === "dark" ? DarkTheme : DefaultTheme;
    return {
      ...base,
      colors: { ...base.colors, background: canvas, card: canvas },
    };
  }, [statusBarScheme, canvas]);

  const tree = (
    <ActiveInstanceProvider remoteAccessEnabled={remoteAccessEnabled}>
      {bare ? null : (
        <>
          <InstanceOfflineWatcher />
          <ChatForkNotices />
          <GlobalDictationListener />
          <UpdateBanner />
          <LocalApiStatusBanner />
          <AdConsentBanner />
          <WhatsNewModal
            release={whatsNew.release}
            visible={whatsNew.visible}
            onDismiss={whatsNew.dismiss}
          />
          <StatusBar style={statusBarScheme === "dark" ? "light" : "dark"} />
        </>
      )}
      {/* The island reads the look from its snapshot instead. */}
      <BuddyLookProvider enabled={!island}>
        {/* Fallback for a file link clicked on a screen with no side pane: it
            opens the app's own viewer instead of a browser tab. */}
        <ShareFileHost>
          <Stack
            screenOptions={{
              headerShown: false,
              lazy: true,
              contentStyle: Platform.OS === "web" ? undefined : { backgroundColor: canvas },
            }}
          >
            <Stack.Screen name="index" />
            <Stack.Screen name="(auth)" />
            <Stack.Screen name="invite/[token]" />
            <Stack.Screen name="invitations/[id]/accept" />
            <Stack.Screen name="m/[token]" />
            <Stack.Screen name="(onboarding)" />
            <Stack.Screen name="(app)" />
            <Stack.Screen name="(admin)" />
            <Stack.Screen name="huddle" />
            <Stack.Screen name="huddle/join/[token]" />
            <Stack.Screen
              name="island"
              options={{ contentStyle: { backgroundColor: "transparent" } }}
            />
          </Stack>
        </ShareFileHost>
        {!bare && <EnvironmentBadge />}
      </BuddyLookProvider>
    </ActiveInstanceProvider>
  );
  // Web and desktop keep the navigation library's own theme.
  return Platform.OS === "web" ? (
    tree
  ) : (
    <NavigationThemeProvider value={navigationTheme}>{tree}</NavigationThemeProvider>
  );
}

function RootLayoutInner() {
  csMark("root:layout:render");
  // Read `?prompt=` / `?plan=` / `?template=` during the first render, not in
  // an effect: the `/sign-up` → `/sign-in` redirect happens in this same tick
  // and a redirect rebuilds the href, dropping the query string. Lazy state
  // initializer = exactly once, synchronously, before any route renders.
  useState(captureSignupIntent);
  // The device's own session, read before the first tree so `AuthProvider` can
  // paint a signed-in launch instead of holding a spinner for `get-session`
  // (SHO-580). One storage read, already in flight from module load.
  // The browser passes no cache to `AuthProvider` (its cookie jar answers
  // synchronously), so only native waits for this one storage read.
  const [sessionCacheLoaded, setSessionCacheLoaded] = useState(Platform.OS === "web");
  useEffect(() => {
    if (Platform.OS === "web") return;
    let mounted = true;
    void hydrateAuthSessionCache().finally(() => {
      if (mounted) setSessionCacheLoaded(true);
    });
    return () => {
      mounted = false;
    };
  }, []);
  useEffect(() => {
    csMark("root:layout:mounted");
  }, []);
  useEffect(() => {
    captureAttribution();
  }, []);
  useCaptureRedeemDeepLink();
  useCaptureOfferDeepLink();
  const systemColorScheme = useColorScheme();
  const { theme, isLoaded } = useTheme();

  const statusBarScheme = resolveThemeMode(theme, systemColorScheme);

  if (!isLoaded || !sessionCacheLoaded) return null;

  return (
    <GluestackUIProvider mode={theme}>
      <PostHogProvider>
        <AuthProvider>
          <AuthenticatedAppShell statusBarScheme={statusBarScheme} />
        </AuthProvider>
      </PostHogProvider>
    </GluestackUIProvider>
  );
}

// The error reporter is ~1.6 MB and nothing on the first screen writes to it,
// so it loads once that screen has painted, not in the boot's first idle window
// (where it went out ahead of the screen's own route chunk — SHO-717).
// Whatever fails before then is buffered and replayed.
loadTelemetryAfterFirstPaint();

function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <RootErrorBoundary>
        <ThemeProvider>
          <AppearanceProvider>
            <AccentThemeProvider>
              <RootLayoutInner />
            </AccentThemeProvider>
          </AppearanceProvider>
        </ThemeProvider>
      </RootErrorBoundary>
    </GestureHandlerRootView>
  );
}

export default RootLayout;
