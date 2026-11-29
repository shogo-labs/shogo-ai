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

import { useEffect, useMemo, useState } from "react";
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
import * as Sentry from "@sentry/react-native";

// Per-platform Sentry DSNs. Each native binary / web bundle only ever has
// one of these populated (Metro inlines `process.env.EXPO_PUBLIC_*` at
// bundle time, and the workflows only set the relevant one), so this is
// effectively a compile-time switch — the others resolve to `undefined`.
//
//   ios          -> shogo-ios     (set by .github/workflows/ios.yml)
//   android      -> shogo-android (set by .github/workflows/android.yml)
//   web (mobile) -> javascript-react (set by apps/mobile/Dockerfile via deploy.yml)
//   web (desktop renderer) -> shogo-desktop (set by desktop-release-*.yml,
//                              sourced from SHOGO_DESKTOP_SENTRY_DSN)
const rawSentryDsn = Platform.select({
  ios: process.env.EXPO_PUBLIC_SENTRY_DSN_IOS,
  android: process.env.EXPO_PUBLIC_SENTRY_DSN_ANDROID,
  default: process.env.EXPO_PUBLIC_SENTRY_DSN_WEB,
});

// Metro inlines `process.env.EXPO_PUBLIC_*` at bundle time, so whatever value
// lives in the CI secret (or a developer's shell) is frozen into the JS for
// the lifetime of that build. If the secret is ever a placeholder like `-`,
// `disabled`, or stray whitespace, the React-Native Sentry SDK rejects it at
// init time with `Invalid Sentry Dsn` and lands in an unhealthy state for the
// rest of the session. Accept only values that parse as the DSN shape
// `@sentry/*` actually expects (`https://<publicKey>@<host>/<projectId>`);
// everything else is treated as "Sentry disabled".
function isValidSentryDsn(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const u = new URL(value);
    return (
      (u.protocol === "https:" || u.protocol === "http:") &&
      !!u.hostname &&
      !!u.username &&
      u.pathname !== "" &&
      u.pathname !== "/"
    );
  } catch {
    return false;
  }
}

const sentryDsn = isValidSentryDsn(rawSentryDsn) ? rawSentryDsn : undefined;

if (rawSentryDsn && !sentryDsn && __DEV__) {
  console.warn(
    `[sentry] Ignoring malformed DSN (${JSON.stringify(rawSentryDsn)}); Sentry disabled.`,
  );
}
import { GluestackUIProvider } from "@/components/ui/gluestack-ui-provider";
import { AuthProvider } from "../contexts/auth";
import { ActiveInstanceProvider } from "../contexts/active-instance";
import { InstanceOfflineWatcher } from "../components/instance/InstanceOfflineWatcher";
import { PostHogProvider } from "../contexts/posthog";
import { ThemeProvider, useTheme, resolveThemeMode } from "../contexts/theme";
import { nativePhoneCanvas } from "../lib/native-phone-layout";
import { AccentThemeProvider } from "../contexts/accent-theme";
import { AppearanceProvider } from "../contexts/appearance";
import { BuddyLookProvider } from "../contexts/buddy-look";
import { BuddySnapshotHost } from "../components/team-chat/BuddySnapshotHost";
import { RootErrorBoundary } from "../components/RootErrorBoundary";
import { ShareFileHost } from "../components/chat/share-file-context";
import { UpdateBanner } from "../components/UpdateBanner";
import { LocalApiStatusBanner } from "../components/LocalApiStatusBanner";
import { GlobalDictationListener } from "../components/dictation/GlobalDictationListener";
import { captureAttribution } from "../lib/attribution";
import { bootstrapAdTracking, initPixelAdvancedMatching } from "../lib/ad-tracking";
import { AdConsentBanner } from "../components/consent/AdConsentBanner";
import { useAuth } from "../contexts/auth";
import { captureSignupIntent } from "../lib/signup-intent";
import { setPendingLicenseCode } from "../lib/pending-license";
import * as ExpoLinking from "expo-linking";
import { useWhatsNew } from "../lib/whats-new/use-whats-new";
import { WhatsNewModal } from "../components/whats-new/WhatsNewModal";
import { isIslandWindow } from "../components/island/types";
import { getHuddleHostBridge } from "../lib/desktop-huddle";
import { EnvironmentBadge } from "../components/layout/EnvironmentBadge";
import { getActiveEnvKey, telemetryEnvFor } from "../lib/env-override";
import { hydrateAuthSessionCache } from "../lib/auth-session-cache";
import { getRuntimeAppEnv } from "../lib/runtime-env";

import {
  currentDeviceProfile,
  isDeliberateTelemetry,
  isExpectedClientError,
  isNoiseEvent,
  isVirtualAndroidDevice,
  transientTransportMessage,
} from "../lib/sentry-noise-filter";

Sentry.init({
  dsn: sentryDsn,
  environment: telemetryEnvFor(getActiveEnvKey(), getRuntimeAppEnv()),
  release: process.env.EXPO_PUBLIC_BUILD_HASH || "dev",
  // Sentry matches an event to its uploaded source maps by release + dist.
  // Left unset, the native SDK reports the binary's build number
  // (CFBundleVersion / versionCode), which never equals the `--dist ios` /
  // `--dist android` the CI uploads with — so every JS event came back
  // `js_no_source` with raw `main.jsbundle:<line>` frames (SHO-290). Pin it to
  // the platform, the same value both the IPA and the OTA uploads use.
  dist: Platform.OS === "web" ? undefined : Platform.OS,
  tracesSampleRate: 0.2,
  enabled: !!sentryDsn,
  // Web symbolication fix. `@sentry/react-native` installs a `RewriteFrames`
  // integration that rewrites every frame's filename to `app:///<file>` — a
  // native-bundle convention (Hermes / `index.android.bundle`) that is
  // meaningless on web. On web it actively breaks symbolication: the Metro
  // serializer injects Debug IDs into `globalThis._sentryDebugIds` keyed by the
  // *real* bundle URL (`https://…/_expo/static/js/web/index-<hash>.js`), and
  // core's `applyDebugIds` matches those against each frame's filename to build
  // `event.debug_meta`. Once RewriteFrames has changed the filenames to
  // `app:///index-<hash>.js`, that match fails and events ship with
  // `debug_meta.images: []` → Sentry has no Debug ID to look up the uploaded
  // source maps, so production_web stacks stay minified. Dropping the rewrite
  // on web keeps frame filenames aligned with the injected Debug IDs; native
  // builds keep the integration (they need `app:///`).
  integrations: (defaultIntegrations) =>
    Platform.OS === "web"
      ? defaultIntegrations.filter((i) => i.name !== "RewriteFrames")
      : defaultIntegrations,
  // Drop unhandled promise rejections whose "reason" was a non-Error value
  // (e.g. `Promise.reject(new Event(...))` from third-party libs, or string
  // rejections from Stripe / posthog). They show up in Sentry as a single
  // empty `<unknown>` issue with no stack trace, no breadcrumbs that we
  // can act on, and just inflate the issue count. If a real bug ever
  // rejects with a non-Error, we'll still see breadcrumbs / network in
  // adjacent issues.
  beforeSend(event, hint) {
    // Drop high-volume non-actionable noise (preview iframe, transient
    // backend/network, browser-extension DOM races). See triage plan Tier 2.
    if (isNoiseEvent(event)) {
      // A dropped connection is not a defect, but it is the context a later
      // real failure needs: keep it as a breadcrumb the way the 4xx path below
      // does, so the next event from this session carries the trail (SHO-566).
      const dropped = transientTransportMessage(event);
      if (dropped) {
        Sentry.addBreadcrumb({
          category: "network",
          level: "warning",
          message: `connection dropped: ${dropped}`,
        });
      }
      return null;
    }

    // A virtual Android device — Play's pre-launch report robot, or an x86_64
    // emulator — is not a person using the app. Its events (a sheet it backs
    // out of, Test Lab's 504s) are about the sandbox, so they are dropped for
    // every issue rather than filtered one message at a time (SHO-527). Play
    // Console's own pre-launch report still shows the robot's findings.
    if (isVirtualAndroidDevice(currentDeviceProfile())) return null;

    const reason = hint?.originalException as unknown;

    // A 4xx ShogoError / AuthRequestError is the API refusing a request the
    // person made — a wrong password, a duplicate star, a permission the
    // account does not have, a project that was deleted. The screen already
    // shows the message; as a Sentry error it buries real defects under
    // expected outcomes (SHO-437). Keep a breadcrumb so a later failure still
    // carries the trail. Deliberate telemetry captures are never dropped.
    if (!isDeliberateTelemetry(event) && isExpectedClientError(reason)) {
      const err = reason as { status?: number; code?: string; message?: string };
      Sentry.addBreadcrumb({
        category: "http",
        level: "info",
        message: `expected ${err.status} ${err.code ?? ""}`.trim(),
        data: { status: err.status, code: err.code, message: err.message },
      });
      return null;
    }

    const isPlainEventReason =
      typeof reason !== "undefined" &&
      reason !== null &&
      !(reason instanceof Error) &&
      typeof (reason as { stack?: unknown }).stack !== "string";
    const hasUsableStack = !!event.exception?.values?.some(
      (v) => (v.stacktrace?.frames?.length ?? 0) > 0,
    );
    if (isPlainEventReason && !hasUsableStack) return null;
    return event;
  },
});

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

function AuthenticatedAppShell({
  statusBarScheme,
}: {
  statusBarScheme: "light" | "dark";
}) {
  const whatsNew = useWhatsNew();
  const { user: adUser } = useAuth();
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
    <ActiveInstanceProvider>
      {bare ? null : (
        <>
          <InstanceOfflineWatcher />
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
        {/* Draws agent avatars on native; renders nothing on web or in the island. */}
        {!bare && <BuddySnapshotHost />}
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

export default Sentry.wrap(RootLayout);
