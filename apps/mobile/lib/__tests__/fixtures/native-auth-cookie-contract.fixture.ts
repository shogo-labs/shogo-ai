// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The real `@better-auth/expo` 1.7 storage contract, in its own process.
 *
 * Run by `lib/__tests__/native-auth-cookie.contract.test.ts` through
 * `Bun.spawnSync`, with no `bunfig.toml` preload. The preload has to stub the
 * plugin (its `expo-linking` import needs native modules no test environment
 * has) and a preload mock cannot be undone inside a test file — so the only way
 * to exercise the REAL package is a process where it was never stubbed.
 *
 * What it proves (and what 2.7.6 got wrong):
 *   - 1.7 writes every cookie through `setItemAsync` / `getItemAsync` on a
 *     managed, chunking adapter, so a wrapper with only the sync pair loses the
 *     session (Sentry SHOGO-IOS-1F: `undefined is not a function`);
 *   - `nativeSessionCookie()` reads that chunked jar back synchronously, as a
 *     `Cookie` header string, and never as a Promise;
 *   - a locked keychain reads as "no cookie" instead of throwing.
 *
 * Runs as a `bun test` file (mock.module is only honoured there) with the
 * package's `bunfig.toml` preload out of the picture — the wrapper starts it
 * from the repo root:
 *
 *   bun --no-env-file test apps/mobile/lib/__tests__/fixtures/native-auth-cookie-contract.fixture.ts
 */
import { mock, test } from "bun:test"
import { readdirSync } from "node:fs"
import { resolve } from "node:path"

// iOS: `nativeSessionCookie()` is a no-op on web, and the plugin picks its code
// path from `Platform.OS` at import time.
const iosMock = {
  Platform: {
    OS: "ios",
    Version: 0,
    isPad: false,
    isTV: false,
    select: (spec: Record<string, unknown>) => (spec.ios !== undefined ? spec.ios : spec.default),
  },
  Linking: { addEventListener: () => ({ remove() {} }), createURL: (p: string) => `shogo://${p}` },
  AppState: { addEventListener: () => ({ remove() {} }) },
}
mock.module("react-native", () => iosMock)
for (const copy of reactNativeCopiesInStore()) mock.module(copy, () => iosMock)

/**
 * Every physical copy of `react-native` in the store. A third-party package
 * (`@better-auth/expo`) resolves its own — and there is more than one version in
 * here — so mocking the bare specifier is not enough.
 */
function reactNativeCopiesInStore(): string[] {
  const repoRoot = resolve(import.meta.dir, "../../../../..")
  const found = new Set<string>([require.resolve("react-native")])
  const store = resolve(repoRoot, "node_modules/.bun")
  for (const entry of readdirSync(store)) {
    if (!entry.startsWith("react-native@")) continue
    const pkg = resolve(store, entry, "node_modules/react-native")
    found.add(resolve(pkg, "index.js"))
    found.add(pkg)
  }
  return [...found]
}
// `expo-constants` (pulled in by the plugin) requires `expo-modules-core`, which
// imports React Native's TurboModuleRegistry — neither exists off-device.
mock.module("expo-modules-core", () => ({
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
  Platform: { OS: "ios" },
  SharedObject: class {},
  SharedRef: class {},
  CodedError: class extends Error {},
  UnavailabilityError: class extends Error {},
  NativeModule: class {
    addListener() {}
    removeListeners() {}
  },
  uuid: { v4: () => "test-uuid" },
  PermissionStatus: { GRANTED: "granted", DENIED: "denied", UNDETERMINED: "undetermined" },
}))
;(globalThis as { __DEV__?: boolean }).__DEV__ = false
import * as sentryStub from "../../../test/stubs/sentry-react-native"
mock.module("@sentry/react-native", () => sentryStub)

mock.module("expo-linking", () => ({
  createURL: (path: string) => `shogo://${path}`,
  addEventListener: () => ({ remove() {} }),
  getInitialURL: async () => null,
}))
mock.module("expo-constants", () => ({
  __esModule: true,
  default: { expoConfig: { scheme: "shogo" } },
  expoConfig: { expoConfig: { scheme: "shogo" }, scheme: "shogo" },
}))

/** The real `expo-secure-store` surface over a map this script controls. */
const keychain = new Map<string, string>()
let keychainLocked = false
const guard = () => {
  if (keychainLocked) throw new Error("FunctionCallException: the keychain is locked")
}
mock.module("expo-secure-store", () => ({
  getItem: (key: string) => (guard(), keychain.get(key) ?? null),
  setItem: (key: string, value: string) => (guard(), void keychain.set(key, value)),
  deleteItem: (key: string) => (guard(), void keychain.delete(key)),
  getItemAsync: async (key: string) => (guard(), keychain.get(key) ?? null),
  setItemAsync: async (key: string, value: string) => (guard(), void keychain.set(key, value)),
  deleteItemAsync: async (key: string) => (guard(), void keychain.delete(key)),
  isAvailableAsync: async () => true,
  WHEN_UNLOCKED: 0,
  AFTER_FIRST_UNLOCK: 1,
}))

const failures: string[] = []
function check(what: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    console.log(`ok   ${what}`)
    return
  }
  console.log(`FAIL ${what}${detail === undefined ? "" : ` — ${String(detail)}`}`)
  failures.push(what)
}

test("the 1.7 storage contract holds over our SecureStore wrapper", async () => {
const { storageAdapter } = await import("@better-auth/expo/client")
const SecureStore = await import("expo-secure-store")
const { nativeSessionCookie, tolerantSecureStore } = await import("../../auth-client")
const { authedFetchInit } = await import("../../authed-fetch-init")
const { authStoragePrefixFor, getActiveEnvKey } = await import("../../env-override")

const JAR_KEY = `${authStoragePrefixFor(getActiveEnvKey())}_cookie`
/** Well over the plugin's 1800-byte storage chunk, so 1.7 has to split the jar. */
const SESSION_TOKEN = "s".repeat(2600)
const JAR = JSON.stringify({
  "__Secure-shogo.session_token": { value: SESSION_TOKEN, expires: null },
  "__Secure-shogo.session_data": { value: "opaque", expires: null },
})

const managed = () => storageAdapter(tolerantSecureStore(SecureStore))

// 1. The adapter persists a chunked jar through our wrapper, and reads it back.
await managed().setItemAsync(JAR_KEY, JAR)
const base = keychain.get(JAR_KEY)
check("the base key holds a chunk marker", typeof base === "string" && base.startsWith("\u0001ba-chunks:"), base?.slice(0, 24))
check("the first chunk carries the value", (keychain.get(`${JAR_KEY}.0.0`) ?? "").includes(SESSION_TOKEN.slice(0, 64)))
check("the adapter reads the whole jar back (sync)", managed().getItem(JAR_KEY) === JAR)
check("the adapter reads the whole jar back (async)", (await managed().getItemAsync(JAR_KEY)) === JAR)

// 2. The app's one synchronous reader turns it into a header string.
const cookie = nativeSessionCookie()
check("nativeSessionCookie() returns a string", typeof cookie === "string", typeof cookie)
check("…carrying the session token", (cookie ?? "").includes(`__Secure-shogo.session_token=${SESSION_TOKEN}`))
check("…and the second cookie", (cookie ?? "").includes("__Secure-shogo.session_data=opaque"))

// 3. Every native authed request gets that string, never a Promise.
const headers = authedFetchInit({ method: "GET" }).headers as Record<string, string>
check("authedFetchInit puts a string Cookie header on the request", typeof headers.Cookie === "string", typeof headers.Cookie)
check("…the same value", headers.Cookie === cookie)
check("…and credentials: omit", authedFetchInit().credentials === "omit")

// 4. No session reads as null, and no header is attached.
await SecureStore.deleteItemAsync(JAR_KEY)
check("an empty keychain reads as null", nativeSessionCookie() === null)
check("…and attaches no Cookie header", (authedFetchInit().headers as Record<string, string>).Cookie === undefined)

// 5. A locked keychain is a "no cookie" for one call, not a thrown request.
await managed().setItemAsync(JAR_KEY, JAR)
keychainLocked = true
let threw = false
let lockedValue: string | null = "unset"
try {
  lockedValue = nativeSessionCookie()
} catch {
  threw = true
}
keychainLocked = false
check("a locked keychain does not throw", !threw)
check("…and reads as no cookie", lockedValue === null, lockedValue)

// 6. What shipped before this fix: a wrapper without the async half. The
// adapter logs and drops the write, so nothing is ever persisted — the exact
// production failure, with no error to notice.
const written: Array<[string, string]> = []
const syncOnly = storageAdapter({
  getItem: () => null,
  setItem: (key: string, value: string) => void written.push([key, value]),
} as never)
await syncOnly.setItemAsync(JAR_KEY, JAR)
check("a sync-only wrapper persists nothing", written.length === 0, JSON.stringify(written))
check("…and reads back null", syncOnly.getItem(JAR_KEY) === null)

if (failures.length > 0) throw new Error(`${failures.length} contract check(s) failed: ${failures.join("; ")}`)
console.log("all contract checks passed")
})
