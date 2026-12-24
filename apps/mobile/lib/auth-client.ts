// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { Linking, Platform } from 'react-native'
import { addBreadcrumb } from '../lib/telemetry'
import { createAuthClient } from '@shogo/shared-app/auth'
import { createAuthClient as createBetterAuthClient } from 'better-auth/react'
import type { BetterFetch } from 'better-auth/react'
import { emailOTPClient } from 'better-auth/client/plugins'
import {
  expoClient,
  getCookie as cookieFromJar,
  getSetCookie,
  normalizeCookieName,
  storageAdapter,
} from '@better-auth/expo/client'
import * as SecureStore from 'expo-secure-store'
import {
  readStoredSessionToken,
  watchOAuthRedirectCookie,
  withOAuthRedirectCapture,
} from './android-oauth-redirect'
import { API_URL } from './api-url'
import { authStoragePrefixFor, getActiveEnvKey } from './env-override'

function normalizeCookieHeader(cookie: string | null | undefined): string | null {
  if (!cookie) return null
  const normalized = cookie
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('; ')
  return normalized || null
}

/**
 * The methods SecureStore has, sync and async. The async trio is not optional:
 * `@better-auth/expo` 1.7 (SEC-7) reads and writes every cookie through
 * `getItemAsync` / `setItemAsync` / `updateItemAsync`, so a wrapper without
 * them threw `undefined is not a function` on every request (Sentry
 * SHOGO-IOS-1F, SHO-728).
 */
export interface KeychainStore {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  getItemAsync: (key: string) => Promise<string | null>
  setItemAsync: (key: string, value: string) => Promise<void>
  deleteItemAsync: (key: string) => Promise<void>
}

/**
 * SecureStore's synchronous calls throw when the keychain cannot be read —
 * after a reboot before first unlock, or while the app wakes in the background
 * (`FunctionCallException: Calling the 'getValueWithKeySync' function has
 * failed`, Sentry SHOGO-IOS-Y). Every request reads the session cookie through
 * this store, so a throw here took down whatever happened to be fetching (an
 * avatar, the notification bell). An unreadable keychain reads as "no cookie"
 * for that one call instead.
 *
 * The async calls are tolerated the same way: a failed read is `null`, a failed
 * write is logged and swallowed. Both matter now that the plugin does all of
 * its cookie traffic asynchronously — one throw inside its `onSuccess` hook
 * would fail the sign-in that had already succeeded on the server.
 */
export function tolerantSecureStore(store: KeychainStore) {
  return {
    getItem(key: string): string | null {
      try {
        return store.getItem(key)
      } catch (err) {
        console.warn('[auth] SecureStore read failed:', err)
        return null
      }
    },
    setItem(key: string, value: string): void {
      try {
        store.setItem(key, value)
      } catch (err) {
        console.warn('[auth] SecureStore write failed:', err)
      }
    },
    async getItemAsync(key: string): Promise<string | null> {
      try {
        return await store.getItemAsync(key)
      } catch (err) {
        console.warn('[auth] SecureStore async read failed:', err)
        return null
      }
    },
    async setItemAsync(key: string, value: string): Promise<void> {
      try {
        await store.setItemAsync(key, value)
      } catch (err) {
        console.warn('[auth] SecureStore async write failed:', err)
      }
    },
    async deleteItemAsync(key: string): Promise<void> {
      try {
        await store.deleteItemAsync(key)
      } catch (err) {
        console.warn('[auth] SecureStore delete failed:', err)
      }
    },
  }
}

const COOKIE_PREFIX = 'shogo'

/**
 * The plugin's storage prefix for the active environment. Every cookie the
 * plugin keeps lives under `${authStoragePrefixFor(env)}_…`, so the sync
 * reader below has to resolve the same prefix the client was built with.
 */
function sessionCookieKey(): string {
  return `${authStoragePrefixFor(getActiveEnvKey())}_cookie`
}

/**
 * The session cookie to put on a native request, read synchronously.
 *
 * `@better-auth/expo` 1.7 made the client's own `getCookie()` async, and our
 * callers are all synchronous (a `fetch` init, a `<WebView>` source, a stop
 * beacon). Reading the jar here instead keeps them synchronous *and* correct:
 * `storageAdapter` is the plugin's own reader, so it understands the 1.7 chunk
 * format (`<key>` holds a `\x01ba-chunks:` marker, the value lives in
 * `<key>.<n>`), and `getCookie` / `normalizeCookieHeader` turn
 * `{ name: { value, expires } }` into a `Cookie` header string.
 *
 * Null means "no usable session on this device" — web, an unreadable keychain,
 * or a jar whose cookies have all expired. Callers must never get a Promise
 * here: a non-string in a `Cookie` header is what made `expo/fetch` throw
 * `ArgumentCastException: The 2nd argument cannot be cast to type
 * NativeRequestInit` on `/home` and on push registration (SHO-728).
 */
export function nativeSessionCookie(): string | null {
  if (Platform.OS === 'web') return null
  try {
    const jar = storageAdapter(tolerantSecureStore(SecureStore)).getItem(sessionCookieKey())
    return normalizeCookieHeader(cookieFromJar(jar ?? '{}'))
  } catch (err) {
    console.warn('[auth] could not read the session cookie:', err)
    return null
  }
}

function createMobileAuthClient() {
  if (Platform.OS === 'web') {
    return createAuthClient({
      baseURL: API_URL!,
      basePath: '/api/auth',
    })
  }

  const storagePrefix = authStoragePrefixFor(getActiveEnvKey())
  const storage = tolerantSecureStore(SecureStore)
  // The plugin chunks any value over its storage limit and reads it back
  // through this adapter, so the OAuth capture below has to speak the same
  // format as the client rather than poking the raw key.
  const managedStorage = storageAdapter(storage)
  const cookiePrefix = COOKIE_PREFIX
  const client = createBetterAuthClient({
    baseURL: API_URL!,
    basePath: '/api/auth',
    plugins: [
      expoClient({
        scheme: 'shogo',
        storagePrefix,
        cookiePrefix,
        storage,
      }),
      // Passwordless email sign-in (SHO-613), same plugin as the web client in
      // `@shogo/shared-app/auth` — the API's `emailOTP` plugin serves both.
      emailOTPClient(),
    ],
  })

  // Every native social sign-in says whether the sheet handed back to the app
  // (SHO-527). Android additionally has to catch the deep link itself, because
  // the plugin's AppState race can drop it (SHO-483).
  return withOAuthRedirectCapture(client, {
    platform: Platform.OS,
    readSessionToken: () =>
      readStoredSessionToken({
        storage: managedStorage,
        storagePrefix,
        cookiePrefix,
        normalizeCookieName,
      }),
    watch: Platform.OS === 'android'
      ? () =>
          watchOAuthRedirectCookie({
            linking: Linking,
            storage: managedStorage,
            storagePrefix,
            scheme: 'shogo',
            getSetCookie,
            normalizeCookieName,
          })
      : undefined,
    // A dismissal, not a failure: a breadcrumb keeps the trail for the next
    // real error without filing an issue for someone tapping back.
    onSheetClosed: ({ platform, sheetMs }) => {
      addBreadcrumb({
        category: 'auth',
        level: 'info',
        message: 'auth.oauth_sheet_closed',
        data: { platform, sheetMs },
      })
    },
  })
}

export const authClient = createMobileAuthClient()
const authFetch: BetterFetch = authClient.$fetch

/**
 * Native auto-sign-in must use Better Auth's client fetcher so expoClient can
 * persist the returned session cookies in SecureStore. React Native's global
 * fetch does not maintain a browser-style cookie jar.
 */
export async function autoSignInLocally(): Promise<void> {
  if (Platform.OS === 'web') {
    const response = await fetch(`${API_URL}/api/local/auto-sign-in`, {
      method: 'POST',
      credentials: 'include',
    })
    if (!response.ok) throw new Error(`Auto-sign-in returned ${response.status}`)
    return
  }

  const result = await authFetch<{ ok?: boolean }>(`${API_URL}/api/local/auto-sign-in`, {
    method: 'POST',
  })
  if (result?.error) {
    throw new Error(result.error.message || 'Local auto-sign-in failed')
  }
}
