// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Testing Library preload. Runs after `dom-setup.ts` (see bunfig.toml).
 *
 * Three jobs:
 *   1. Stub `react-native`. Bun can't parse the Flow types in
 *      `react-native/index.js`, and `Bun.plugin onResolve` doesn't fire
 *      for runtime imports (oven-sh/bun#21380). The components we test
 *      under happy-dom are web-mode, so `Platform.OS === 'web'` is the
 *      only RN surface they need. `./react-native-mock` provides a
 *      comprehensive shim covering `Platform`, `StyleSheet`, and the
 *      primitive components used across the app; non-trivial RN behavior
 *      (Animated, gesture handlers, …) is intentionally absent —
 *      components that need those should be tested via extracted pure
 *      logic, not under RTL. Per-file `mock.module('react-native', ...)`
 *      overrides should build on `createReactNativeMock()` rather than
 *      replacing the module outright — see that file's header comment.
 *   2. Extend Bun's `expect` with jest-dom matchers.
 *   3. Register an RTL `cleanup()` hook so `render()` results don't leak
 *      between tests.
 */
import { afterEach, expect, mock } from 'bun:test'
import * as matchers from '@testing-library/jest-dom/matchers'
import { cleanup } from '@testing-library/react'
import { resolve } from 'node:path'
import { reactNativeCopies, reactNativeMockBase } from './react-native-mock'

const Platform = reactNativeMockBase.Platform

mock.module('react-native', () => reactNativeMockBase)
mock.module(require.resolve('react-native'), () => reactNativeMockBase)
for (const copy of reactNativeCopies()) {
  mock.module(copy, () => reactNativeMockBase)
}
mock.module('react-native/Libraries/Utilities/codegenNativeComponent', () => ({
  default: () => reactNativeMockBase.View,
}))
mock.module('react-native/Libraries/Utilities/codegenNativeCommands', () => ({
  default: () => ({}),
}))
// The gesture-handler package imports React Native's native renderer at module
// load time. These tests run under happy-dom, so passthrough host views cover
// the gesture wrapper surface without evaluating native code.
mock.module('react-native-gesture-handler', () => ({
  GestureHandlerRootView: reactNativeMockBase.View,
  PanGestureHandler: reactNativeMockBase.View,
  PinchGestureHandler: reactNativeMockBase.View,
  State: { ACTIVE: 4 },
}))

// `lucide-react-native` pulls in `react-native-svg`, which in turn does
// real native module resolution that we can't satisfy in happy-dom. The
// IDE Terminal only uses these icons for visual decoration, so swap
// every export for a tiny passthrough. Names are enumerated in the stub
// so ESM static `import { X, Y } from 'lucide-react-native'` resolves.
import * as lucideStub from './stubs/lucide-react-native'
import * as svgStub from './stubs/react-native-svg'
mock.module('lucide-react-native', () => lucideStub)
// Also key the mock on the resolved file. A bare specifier only matches
// importers that resolve it exactly as this preload does; anything reaching
// the same package by another route (a workspace package with its own
// node_modules link) would otherwise load the real CJS build, whose named
// exports Bun's ESM interop cannot see — surfacing as a bogus
// "Export named 'Plus' not found".
mock.module(require.resolve('lucide-react-native'), () => lucideStub)

// The real `react-native-svg` cannot be evaluated here: it imports Flow-typed
// React Native internals that Bun's parser rejects. A dozen app components
// import it directly, so an unstubbed copy failed suites that render no SVG at
// all.
mock.module('react-native-svg', () => svgStub)

// `lib/buddy-assets` is 120 static `require('…​.webp')` calls, which Metro turns
// into asset ids and Bun simply cannot resolve. Mock the resolved file so any
// suite that renders a buddy gets stable numbers instead of a load error.
import * as buddyAssetsStub from './stubs/buddy-assets'
mock.module(resolve(import.meta.dir, '../lib/buddy-assets.ts'), () => buddyAssetsStub)

// `expo-image` is a native view: its module graph reaches Flow-typed React
// Native internals that Bun's parser rejects. Every buddy render and every list
// avatar goes through it, so an unstubbed copy failed each suite that rendered
// one. The stub renders an <img> carrying the source.
import * as expoImageStub from './stubs/expo-image'
mock.module('expo-image', () => expoImageStub)
mock.module(require.resolve('expo-image'), () => expoImageStub)

// `@sentry/react-native` cannot be evaluated under happy-dom: its graph reaches
// Flow-typed React Native internals and evaluates `Easing.in(Easing.quad)` at
// load time. `contexts/auth.tsx` reports auth failures to Sentry (SHO-414) and
// is reachable from `hooks/useWorkspaceUser`, so an unstubbed copy failed every
// suite whose graph touched auth. Tests that assert on a report override this
// with their own spy.
import * as sentryStub from './stubs/sentry-react-native'
mock.module('@sentry/react-native', () => sentryStub)

// `expo-secure-store` and the better-auth Expo plugin trigger native
// module resolution at module-load time. Tests don't exercise auth, so
// stub the storage out to avoid pulling in `expo-modules-core` etc.
//
// The PLUGIN is deliberately not stubbed (SHO-728). It was, and that is why a
// 1.7 upgrade that needs `getItemAsync` on the storage wrapper shipped green:
// every suite asserted against `expoClient: () => ({})`. It loads fine here —
// `react-native` is the mock above (`Platform.OS === 'web'`, so it skips its
// AppState/network listeners) and the only native module it touches at import
// is `expo-constants`, which warns and returns null. The real contract test is
// `lib/__tests__/native-auth-cookie.contract.test.ts`.
//
// This fake mirrors the REAL surface, not just the part today's code happens to
// call: SHO-728 shipped because it had only the async trio while the app passed
// `expo-secure-store` itself to a plugin that needs both halves, and every unit
// test was happy. A fake that cannot express the real module cannot catch the
// next wrapper that drops a method.
mock.module('expo-haptics', () => ({
  impactAsync: () => Promise.resolve(),
  notificationAsync: () => Promise.resolve(),
  selectionAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}))
// `expo-blur` resolves its native view through `expo-modules-core`, which is
// intentionally unavailable in the happy-dom test environment. Use the
// existing host-view shim so iOS-specific tests can render components that
// contain the backdrop without pulling in native view managers.
mock.module('expo-blur', () => ({
  BlurView: reactNativeMockBase.View,
  BlurTargetView: reactNativeMockBase.View,
}))
mock.module('expo-glass-effect', () => ({
  GlassView: reactNativeMockBase.View,
  GlassContainer: reactNativeMockBase.View,
  isLiquidGlassAvailable: () => false,
  isGlassEffectAPIAvailable: () => false,
}))
/**
 * `expo-secure-store`'s whole surface, sync and async, over one in-memory map.
 * The real module has both halves and decodes/encodes `value` as a string, so a
 * wrap that forwards only some of them fails here instead of in production.
 */
const secureStoreValues = new Map<string, string>()
mock.module('expo-secure-store', () => ({
  getItem: (key: string) => secureStoreValues.get(key) ?? null,
  setItem: (key: string, value: string) => void secureStoreValues.set(key, value),
  deleteItem: (key: string) => void secureStoreValues.delete(key),
  getItemAsync: async (key: string) => secureStoreValues.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void secureStoreValues.set(key, value),
  deleteItemAsync: async (key: string) => void secureStoreValues.delete(key),
  isAvailableAsync: async () => true,
  WHEN_UNLOCKED: 0,
  AFTER_FIRST_UNLOCK: 1,
}))
// The better-auth Expo plugin is stubbed for the unit suite. Its real module
// body loads `expo-linking`, whose scheme table calls `Platform.select` at
// import time and needs a native module — neither exists under happy-dom, and a
// hundred suites import `lib/auth-client` transitively.
//
// The stub is faithful to the surface, because the app builds its client with
// it: `getCookie` and `storageAdapter` are the two the app calls. The REAL
// contract (1.7 chunking over SecureStore) is pinned in its own process, with
// no preload to shadow it:
//   lib/__tests__/native-auth-cookie.contract.test.ts
//   lib/__tests__/fixtures/native-auth-cookie-contract.ts
mock.module('@better-auth/expo/client', () => ({
  expoClient: () => ({}),
  getSetCookie: (_header: string, prev?: string) => prev ?? '{}',
  getCookie: (jar: string) => {
    let parsed: Record<string, { value?: unknown; expires?: string | null }> = {}
    try {
      parsed = JSON.parse(jar) ?? {}
    } catch {
      return ''
    }
    return Object.entries(parsed)
      .filter(([, cookie]) => !cookie?.expires || new Date(cookie.expires) >= new Date())
      .map(([name, cookie]) => `${name}=${String(cookie?.value ?? '')}`)
      .join('; ')
  },
  normalizeCookieName: (name: string) => name.replace(/:/g, '_'),
  storageAdapter: (storage: {
    getItem: (key: string) => string | null
    setItem: (key: string, value: string) => unknown
    getItemAsync?: (key: string) => Promise<string | null>
    setItemAsync?: (key: string, value: string) => Promise<unknown>
  }) => ({
    getItem: (name: string) => storage.getItem(name.replace(/:/g, '_')),
    setItem: (name: string, value: string) => storage.setItem(name.replace(/:/g, '_'), value),
    getItemAsync: (name: string) =>
      storage.getItemAsync ? storage.getItemAsync(name.replace(/:/g, '_')) : Promise.resolve(storage.getItem(name.replace(/:/g, '_'))),
    setItemAsync: async (name: string, value: string) => {
      if (storage.setItemAsync) return storage.setItemAsync(name.replace(/:/g, '_'), value)
      return storage.setItem(name.replace(/:/g, '_'), value)
    },
  }),
}))
mock.module('expo-modules-core', () => ({
  EventEmitter: class {
    addListener() { return { remove: () => {} } }
    removeAllListeners() {}
    emit() {}
  },
  NativeModulesProxy: {},
  requireNativeModule: () => ({}),
  requireOptionalNativeModule: () => null,
  requireNativeViewManager: () => null,
  registerWebModule: () => ({}),
  Platform: { OS: 'web' },
  SharedObject: class {},
  SharedRef: class {},
  CodedError: class extends Error {},
  UnavailabilityError: class extends Error {},
  NativeModule: class {
    addListener() {}
    removeListeners() {}
  },
  uuid: { v4: () => 'test-uuid' },
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
}))

mock.module('expo-image-picker', () => ({
  PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
  // Mirrors the real module: picker options name a preset by its enum value.
  VideoExportPreset: {
    Passthrough: 0,
    LowQuality: 1,
    MediumQuality: 2,
    HighestQuality: 3,
    H264_640x480: 4,
    H264_960x540: 5,
    H264_1280x720: 6,
    H264_1920x1080: 7,
    H264_3840x2160: 8,
    HEVC_1920x1080: 9,
    HEVC_3840x2160: 10,
  },
  launchImageLibraryAsync: async () => ({ canceled: true, assets: [] }),
  launchCameraAsync: async () => ({ canceled: true, assets: [] }),
  requestCameraPermissionsAsync: async () => ({ granted: false }),
  requestMediaLibraryPermissionsAsync: async () => ({ granted: false }),
}))

mock.module(require.resolve('../lib/native-attachment-picker'), () => ({
  executeNativeAttachAction: () => {},
}))

// Replace `agent-fetch` with a global handler ref. Tests assign a
// handler via `installAgentFetchMock(handler)`. The default handler
// throws so missing setup fails loudly instead of leaking real
// requests. We resolve the module path absolutely so Bun's
// mock.module matches every relative-import variant in the SUT.
type AgentFetchHandler = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g = globalThis as any
g.__shogoAgentFetchHandler ??= async () => {
  throw new Error('agentFetch called without a test handler installed')
}
const agentFetchPath = require.resolve('../lib/agent-fetch')
mock.module(agentFetchPath, () => ({
  agentFetch: (input: RequestInfo | URL, init?: RequestInit) =>
    (g.__shogoAgentFetchHandler as AgentFetchHandler)(input, init),
  // A download streamed by `expo-file-system` takes headers instead of a
  // `RequestInit`; under test there is no session to attach (SHO-434).
  nativeAuthHeaders: () => ({}),
  // The platform half of the same rule (SHO-564): web asks the browser for
  // its cookies, native carries the session in a header and keeps the jar out.
  authedCredentials: () => (Platform.OS === 'web' ? 'include' : 'omit'),
  authedFetchInit: (init: RequestInit = {}) => ({
    ...init,
    headers: { ...((init.headers as Record<string, string> | undefined) ?? {}) },
    credentials: Platform.OS === 'web' ? 'include' : 'omit',
  }),
}))

// `authed-event-source` transitively loads `auth-client` → `better-auth`
// which trips on `EXPO_PUBLIC_API_URL` being unset under test. The hook
// always lets callers override the EventSource constructor for tests, so
// the only thing we lose by stubbing this is the production cookie path —
// which we don't exercise here.
const authedEventSourcePath = require.resolve('../lib/authed-event-source')
mock.module(authedEventSourcePath, () => ({
  createAuthedEventSource: (url: string) => new EventSource(url),
}))

expect.extend(matchers as never)

afterEach(() => {
  cleanup()
})
