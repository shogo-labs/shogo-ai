// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { createElement, forwardRef } from 'react'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Comprehensive `react-native` mock, shared by the process-wide preload
 * (`test/testing-library.ts`) and every per-file `mock.module('react-native',
 * ...)` override.
 *
 * Bun's `mock.module` *replaces* a module rather than merging with an
 * already-registered mock, so a per-file override that returns a hand-picked
 * subset (say, just `{ Platform, View, Text, TextInput }` for the one
 * component the test renders) silently strips every other export for the
 * rest of that file's module graph -- including exports the test author
 * never touched, needed by whatever else the component under test happens
 * to pull in transitively. That has broken ChatInput's tests three separate
 * times, each on a different, unrelated member:
 *   - `Appearance`  (read by `react-native-css-interop`'s color-scheme code)
 *   - `Easing` + `Animated.{View,Text,FlatList,Image,ScrollView,SectionList}`
 *     (read by `@legendapp/motion`, which `@gluestack-ui`'s Modal uses)
 *   - `Keyboard` + `AccessibilityInfo` (read directly by
 *     `@gluestack-ui/core`'s `ModalContent`)
 * All three crashed at MODULE LOAD time -- before any test assertion runs --
 * as an "Unhandled error between tests", not a normal test failure.
 *
 * `createReactNativeMock(overrides)` is the fix: start from this full
 * surface and layer a file's specific needs (`Platform.OS`, a custom
 * `TextInput`, …) on top, instead of replacing the whole module. New
 * transitive dependencies only need to be added once, here.
 */

function flattenStyle(style: unknown): Record<string, unknown> | undefined {
  if (style == null || style === false) return undefined
  if (Array.isArray(style)) {
    const out: Record<string, unknown> = {}
    for (const item of style) {
      const flat = flattenStyle(item)
      if (flat) Object.assign(out, flat)
    }
    return Object.keys(out).length ? out : undefined
  }
  if (typeof style === 'object') return style as Record<string, unknown>
  return undefined
}

const passthroughHost = (tag: string) =>
  forwardRef(function HostShim(props: Record<string, unknown>, ref: React.Ref<HTMLDivElement>) {
    const { children, style, ...rest } = props as {
      children?: React.ReactNode
      style?: unknown
    }
    return createElement(
      tag,
      { ...rest, ref, style: flattenStyle(style), 'data-rn-shim': props['testID'] ?? undefined },
      children,
    )
  })

/**
 * A pressable host for the DOM: `onPress` has no DOM equivalent, so the shim
 * wires it to `click` — otherwise `fireEvent.click` on a row does nothing and a
 * test cannot reach the handler it means to exercise.
 */
const pressableHost = (tag: string) =>
  forwardRef(function PressableShim(props: Record<string, unknown>, ref: React.Ref<HTMLDivElement>) {
    const { children, style, onPress, onLongPress: _onLongPress, ...rest } = props as {
      children?: React.ReactNode
      style?: unknown
      onPress?: () => void
      onLongPress?: () => void
    }
    return createElement(
      tag,
      {
        ...rest,
        ref,
        style: flattenStyle(style),
        onClick: onPress,
        'data-rn-shim': props['testID'] ?? undefined,
      },
      children,
    )
  })

export const reactNativeMockBase = {
  Platform: {
    OS: 'web',
    Version: 0,
    isPad: false,
    isTV: false,
    select: <T,>(spec: { web?: T; default?: T }) => (spec.web !== undefined ? spec.web : spec.default),
  },
  StyleSheet: {
    create: <T,>(s: T) => s,
    flatten: (s: unknown) => s,
    hairlineWidth: 1,
    absoluteFill: {},
    absoluteFillObject: {},
  },
  Dimensions: {
    get: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
    addEventListener: () => ({ remove: () => {} }),
  },
  Appearance: {
    getColorScheme: () => 'light',
    addChangeListener: () => ({ remove: () => {} }),
  },
  // `CollapsibleToolGroup` / `ThinkingWidget` read this directly (not via
  // `Appearance`) to pick scroll-fade gradient colors. Mocking it here
  // (rather than per-file) matters more than usual: once a file's
  // `mock.module('react-native', ...)` registers a shape WITHOUT this key,
  // a later file's `mock.module` call adding it back can lose to Bun's
  // module cache for that shared specifier — surfacing as a bogus
  // "Export named 'useColorScheme' not found in module react-native/index.js"
  // (the REAL, un-mocked file) instead of a clean override. Keeping every
  // transitive export in this ONE base object sidesteps that entirely.
  useColorScheme: () => 'light',
  // Reached through `expo-audio` once a graph imports the voice-note player's
  // engine; a component graph that touches it must not fall through to the
  // real module.
  LogBox: {
    ignoreLogs: () => {},
    ignoreAllLogs: () => {},
    warn: () => {},
    error: () => {},
  },
  Easing: {
    linear: (t: number) => t,
    ease: (t: number) => t,
    circle: (t: number) => t,
    cubic: (t: number) => t * t * t,
    bezier: (_x1: number, _y1: number, _x2: number, _y2: number) => (t: number) => t,
    back:
      (_s = 1.5) =>
      (t: number) =>
        t,
    inOut:
      (fn: (t: number) => number) =>
      (t: number) =>
        fn(t),
    out:
      (fn: (t: number) => number) =>
      (t: number) =>
        1 - fn(1 - t),
  },
  Keyboard: {
    addListener: () => ({ remove: () => {} }),
    dismiss: () => {},
  },
  PixelRatio: {
    get: () => 1,
    getFontScale: () => 1,
    getPixelSizeForLayoutSize: (n: number) => n,
    roundToNearestPixel: (n: number) => n,
  },
  View: passthroughHost('div'),
  Text: passthroughHost('span'),
  TextInput: passthroughHost('input'),
  ScrollView: passthroughHost('div'),
  // Pull-to-refresh renders nothing on its own; a screen that uses it only
  // needs the export to exist so the module graph links.
  RefreshControl: () => null,
  Pressable: pressableHost('button'),
  TouchableOpacity: pressableHost('button'),
  TouchableHighlight: pressableHost('button'),
  TouchableWithoutFeedback: passthroughHost('div'),
  FlatList: passthroughHost('div'),
  SafeAreaView: passthroughHost('div'),
  KeyboardAvoidingView: passthroughHost('div'),
  Modal: passthroughHost('div'),
  ActivityIndicator: passthroughHost('div'),
  Image: passthroughHost('img'),
  Animated: {
    View: passthroughHost('div'),
    Text: passthroughHost('span'),
    Image: passthroughHost('img'),
    ScrollView: passthroughHost('div'),
    FlatList: passthroughHost('div'),
    SectionList: passthroughHost('div'),
    Value: class {
      setValue() {}
      addListener() {
        return 'id'
      }
      removeListener() {}
      removeAllListeners() {}
      interpolate() {
        return this
      }
    },
    timing: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
    delay: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
    spring: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
    sequence: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
    parallel: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
    loop: () => ({ start: () => {}, stop: () => {}, reset: () => {} }),
    createAnimatedComponent: <T,>(c: T) => c,
  },
  NativeModules: {},
  NativeEventEmitter: class {
    addListener() {
      return { remove: () => {} }
    }
    removeAllListeners() {}
  },
  DeviceEventEmitter: {
    addListener: () => ({ remove: () => {} }),
    emit: () => {},
  },
  Linking: {
    openURL: () => Promise.resolve(),
    canOpenURL: () => Promise.resolve(false),
    addEventListener: () => ({ remove: () => {} }),
  },
  InteractionManager: {
    runAfterInteractions: (cb: () => void) => {
      cb()
      return { cancel: () => {} }
    },
  },
  UIManager: {
    measureInWindow: () => {},
    measure: () => {},
    setLayoutAnimationEnabledExperimental: () => {},
  },
  // `react-native-svg` (transitive dep of `lucide-react-native`) destructures
  // `Touchable.Mixin` at module load. Provide an empty mixin so its module
  // evaluation doesn't throw.
  Touchable: {
    Mixin: {},
    TOUCH_TARGET_DEBUG: false,
    renderDebugView: () => null,
  },
  // Same story as `Touchable` above: `react-native-svg` reads the key set of
  // `PanResponder.create({}).panHandlers` at module load, so this has to
  // return the real handler names rather than a bare object.
  PanResponder: {
    create: () => ({
      panHandlers: {
        onStartShouldSetResponder: () => false,
        onMoveShouldSetResponder: () => false,
        onResponderGrant: () => {},
        onResponderMove: () => {},
        onResponderRelease: () => {},
        onResponderTerminate: () => {},
        onResponderTerminationRequest: () => true,
        onStartShouldSetResponderCapture: () => false,
        onMoveShouldSetResponderCapture: () => false,
        onResponderReject: () => {},
        onResponderStart: () => {},
        onResponderEnd: () => {},
      },
    }),
  },
  StatusBar: passthroughHost('div'),
  useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
  // Misc named exports referenced by Expo / RN-svg / lucide transitively at
  // module-load time.
  TurboModuleRegistry: {
    getEnforcing: () => ({}),
    get: () => null,
  },
  NativeAppEventEmitter: {
    addListener: () => ({ remove: () => {} }),
  },
  findNodeHandle: () => null,
  requireNativeComponent: () => passthroughHost('div'),
  processColor: (c: unknown) => c,
  LayoutAnimation: {
    configureNext: () => {},
    Presets: { spring: {}, easeInEaseOut: {}, linear: {} },
    Types: {},
    Properties: {},
    create: () => ({}),
  },
  AppRegistry: {
    registerComponent: () => {},
    runApplication: () => {},
  },
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => {} }),
  },
  BackHandler: {
    addEventListener: () => ({ remove: () => {} }),
    removeEventListener: () => {},
    exitApp: () => {},
  },
  AccessibilityInfo: {
    addEventListener: () => ({ remove: () => {} }),
    isScreenReaderEnabled: () => Promise.resolve(false),
    isReduceMotionEnabled: () => Promise.resolve(false),
  },
  PermissionsAndroid: {
    PERMISSIONS: {},
    RESULTS: {},
    request: () => Promise.resolve('granted'),
    check: () => Promise.resolve(true),
  },
  ActionSheetIOS: {
    showActionSheetWithOptions: () => {},
    showShareActionSheetWithOptions: () => {},
  },
  Alert: { alert: () => {} },
  Share: { share: () => Promise.resolve({ action: 'dismissed' }) },
  Settings: {
    get: () => undefined,
    set: () => {},
    watchKeys: () => 0,
    clearWatch: () => {},
  },
  Vibration: { vibrate: () => {}, cancel: () => {} },
  I18nManager: {
    isRTL: false,
    doLeftAndRightSwapInRTL: true,
    allowRTL: () => {},
    forceRTL: () => {},
    swapLeftAndRightInRTL: () => {},
    getConstants: () => ({ isRTL: false, doLeftAndRightSwapInRTL: true }),
  },
  UIIManager: {},
}

/**
 * Layer per-file overrides on top of the full mock instead of replacing it.
 *
 * `Platform` and `Animated` get their own shallow merge on top of the
 * top-level one: a caller overriding `Platform: { OS: "ios" }` wants a
 * different OS, not to strip `Platform.select`/`Platform.Version` — the
 * same "replace instead of merge" trap this file exists to avoid, one
 * level down.
 */
export function createReactNativeMock(overrides: Partial<typeof reactNativeMockBase> & Record<string, unknown> = {}) {
  return {
    ...reactNativeMockBase,
    ...overrides,
    Platform: { ...reactNativeMockBase.Platform, ...(overrides.Platform as object | undefined) },
    Animated: { ...reactNativeMockBase.Animated, ...(overrides.Animated as object | undefined) },
  }
}

/**
 * Every physical copy of `react-native` a module in this repo can reach.
 *
 * Bun's isolated store holds more than one (one per peer-resolution variant),
 * and a workspace package resolves its own: `@shogo/shared-ui` imports the copy
 * that hangs off the repo root, not the one `apps/mobile` gets. Mocking the
 * specifier and `require.resolve('react-native')` therefore only covers this
 * app's copy, and a component that imports `cn` from
 * `@shogo/shared-ui/primitives` parsed the real Flow source — `Unexpected
 * typeof` at `react-native/index.js:27`, at module load, in every suite that
 * mocks react-native and nothing else (15 of them when `ShareFileViewer`
 * joined the markdown graph; SHO-490).
 *
 * The same trap bites a plain `Platform.OS` read: a third-party package
 * (`@better-auth/expo`) resolves its own copy, keeps seeing `OS === 'web'` and
 * silently takes the browser path. Mock every copy, not the one you imported.
 */
export function reactNativeCopies(extraDirs: string[] = []): string[] {
  const repoRoot = resolve(import.meta.dir, '../../..')
  const from = [repoRoot, resolve(import.meta.dir, '../..'), ...extraDirs]
  try {
    for (const entry of readdirSync(resolve(repoRoot, 'packages'), { withFileTypes: true })) {
      if (entry.isDirectory()) from.push(resolve(repoRoot, 'packages', entry.name))
    }
  } catch {
    // No packages dir (a single-app checkout): the two roots above are enough.
  }
  const copies = new Set<string>()
  for (const dir of from) {
    try {
      copies.add(require.resolve('react-native', { paths: [dir] }))
    } catch {
      // That package has no react-native of its own — nothing to mock.
    }
  }
  return [...copies]
}

/**
 * An `Animated` shim that keeps the one rule the inert mock above drops: a
 * value a `useNativeDriver: true` animation has moved to the native side
 * throws if a later JS-driven animation starts on it (RN 0.86
 * `Libraries/Animated/animations/Animation.js:66`).
 *
 * `@legendapp/motion` picks the driver on every render from the keys it
 * animates and keeps one `Animated.Value` per key for the life of the
 * component, so a component that adds a JS-only key (height, width, margin,
 * colour) to a value it already animated natively crashes on device and
 * passes silently under the inert mock. Pass this in as
 * `createReactNativeMock({ Animated: createStrictAnimated().Animated })` to
 * make that class of bug fail a test.
 *
 * Violations are recorded, not thrown: the throw happens inside a
 * `requestAnimationFrame` callback, where a test cannot catch it. Assert
 * `violations` is empty.
 */
export function createStrictAnimated() {
  const violations: string[] = []

  class StrictValue {
    __isNative = false
    __value: number
    constructor(value: number) {
      this.__value = value
    }
    setValue(value: number) {
      this.__value = value
    }
    __getValue() {
      return this.__value
    }
    addListener() {
      return 'id'
    }
    removeListener() {}
    removeAllListeners() {}
    interpolate() {
      return this
    }
  }

  const animation = (value: StrictValue, config: { useNativeDriver?: boolean; toValue?: number }) => ({
    start(cb?: () => void) {
      if (config.useNativeDriver) {
        value.__isNative = true
      } else if (value.__isNative) {
        violations.push(
          'Attempting to run JS driven animation on animated node that has been moved to "native" earlier by starting an animation with `useNativeDriver: true`',
        )
      }
      if (typeof config.toValue === 'number') value.__value = config.toValue
      cb?.()
    },
    stop() {},
    reset() {},
  })

  const resolveStyle = (style: unknown): Record<string, unknown> | undefined => {
    const flat = flattenStyle(style)
    if (!flat) return undefined
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(flat)) {
      out[key] =
        value && typeof value === 'object' && '__getValue' in (value as object)
          ? (value as StrictValue).__getValue()
          : value
    }
    return out
  }

  const AnimatedView = forwardRef(function AnimatedViewShim(
    props: Record<string, unknown>,
    ref: React.Ref<HTMLDivElement>,
  ) {
    const { children, style, ...rest } = props as { children?: React.ReactNode; style?: unknown }
    return createElement('div', { ...rest, ref, style: resolveStyle(style) }, children)
  })

  return {
    violations,
    Animated: {
      View: AnimatedView,
      Text: AnimatedView,
      Image: AnimatedView,
      ScrollView: AnimatedView,
      FlatList: AnimatedView,
      SectionList: AnimatedView,
      Value: StrictValue,
      timing: (value: StrictValue, config: { useNativeDriver?: boolean; toValue?: number }) =>
        animation(value, config),
      spring: (value: StrictValue, config: { useNativeDriver?: boolean; toValue?: number }) =>
        animation(value, config),
      sequence: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
      parallel: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {}, reset: () => {} }),
      loop: () => ({ start: () => {}, stop: () => {}, reset: () => {} }),
      createAnimatedComponent: <T,>(c: T) => c,
    },
  }
}
