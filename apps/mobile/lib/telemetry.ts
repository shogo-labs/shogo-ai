// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Sentry, one hop behind the first screen (SHO-705 §D).
 *
 * Importing `@sentry/react-native` used to put its whole module graph in the
 * eager bundle — core, browser, conventions, replay and feedback, ~1.5 MB of a
 * 9.3 MB `__common` — even though nothing on the first screen reports to it.
 * The SDK is imported on demand instead, once the first screen has painted, and a
 * call made before it arrives is buffered and replayed, so an early failure is
 * still reported rather than lost.
 *
 * A build with no DSN has nothing to send: it never downloads the SDK.
 */
import { Platform } from 'react-native'
import { getActiveEnvKey, telemetryEnvFor } from './env-override'
import { getRuntimeAppEnv } from './runtime-env'
import { afterFirstPaint } from './first-paint'
import {
  currentDeviceProfile,
  isDeliberateTelemetry,
  isExpectedClientError,
  isNoiseEvent,
  isVirtualAndroidDevice,
  transientTransportMessage,
} from './sentry-noise-filter'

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

type SentryModule = typeof import('@sentry/react-native')
type Deferred = (sentry: SentryModule) => void

/** Reports made before the SDK lands. Oldest dropped first; a boot makes few. */
const MAX_DEFERRED = 50
let deferred: Deferred[] = []
let loaded: SentryModule | null = null
let loading: Promise<void> | null = null
let disabled = false

function run(task: Deferred): void {
  if (disabled) return
  if (loaded) {
    task(loaded)
    return
  }
  if (deferred.length >= MAX_DEFERRED) deferred.shift()
  deferred.push(task)
}

/**
 * How long a screen that never marks first paint (sign-in, onboarding, an
 * error page) waits before the SDK loads anyway.
 */
export const TELEMETRY_BACKSTOP_MS = 10_000

/**
 * Loads the SDK behind the first screen (SHO-717).
 *
 * An idle callback scheduled at module scope is not "behind the boot": the
 * browser's first idle window opens the moment `__common` has run, before the
 * session is known and before the router asks for the screen's own chunk. The
 * ~1.6 MB SDK chunk went out first and the 25 KB `[conversationId]` chunk
 * queued behind it, so a cold channel open sat blank for seconds longer. It
 * now waits for the first painted screen (then one idle window), with a
 * backstop for screens that never mark one. Returns a cancel function.
 */
export function loadTelemetryAfterFirstPaint(
  backstopMs: number = TELEMETRY_BACKSTOP_MS,
  idle: (cb: () => void) => void = whenIdle,
): () => void {
  let settled = false
  let cancelPaint: () => void = () => {}
  const start = () => {
    if (settled) return
    settled = true
    clearTimeout(backstop)
    cancelPaint()
    idle(() => void loadTelemetry())
  }
  const backstop = setTimeout(start, backstopMs)
  cancelPaint = afterFirstPaint(start)
  return () => {
    settled = true
    clearTimeout(backstop)
    cancelPaint()
  }
}

function whenIdle(cb: () => void): void {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
    .requestIdleCallback
  if (typeof ric === 'function') ric(cb, { timeout: 2_000 })
  else setTimeout(cb, 0)
}

/**
 * Starts the SDK. The root layout calls it through
 * `loadTelemetryAfterFirstPaint`, so it never competes with the screen a
 * person is waiting for; calling it directly loads at once.
 */
export function loadTelemetry(): Promise<void> {
  if (loading) return loading
  if (!sentryDsn) {
    disabled = true
    deferred = []
    loading = Promise.resolve()
    return loading
  }
  loading = import('@sentry/react-native')
    .then((Sentry) => {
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
      })
      loaded = Sentry
      const queued = deferred
      deferred = []
      for (const task of queued) task(Sentry)
    })
    .catch(() => {
      disabled = true
    })
  return loading
}

export function captureException(error: unknown, context?: Record<string, unknown>): void {
  run((sentry) => sentry.captureException(error, context as never))
}

export function captureMessage(message: string, context?: Record<string, unknown>): void {
  run((sentry) => sentry.captureMessage(message, context as never))
}

export function addBreadcrumb(breadcrumb: Record<string, unknown>): void {
  run((sentry) => sentry.addBreadcrumb(breadcrumb as never))
}
