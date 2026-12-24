// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-483: a keychain that cannot be read made SecureStore's synchronous read
 * throw out of every authenticated request (Sentry SHOGO-IOS-Y,
 * `getValueWithKeySync` failed, from getAgentImageSource).
 *
 * SHO-728: `@better-auth/expo` 1.7 does all of its cookie traffic through the
 * ASYNC half of SecureStore, so that half needs the same tolerance — one throw
 * inside the plugin's `onSuccess` failed the sign-in that had already
 * succeeded on the server.
 *
 * Run: cd apps/mobile && bun test lib/__tests__/auth-client-secure-store.test.ts
 */
import { describe, expect, test } from "bun:test"
import { tolerantSecureStore, type KeychainStore } from "../auth-client"

const unavailable = (): never => {
  throw new Error("FunctionCallException: the keychain is locked")
}

const lockedKeychain: KeychainStore = {
  getItem: unavailable,
  setItem: unavailable,
  getItemAsync: async () => unavailable(),
  setItemAsync: async () => unavailable(),
  deleteItemAsync: async () => unavailable(),
}

/** The real module's surface over one map. */
function memoryKeychain(): KeychainStore & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    getItemAsync: async (key) => values.get(key) ?? null,
    setItemAsync: async (key, value) => void values.set(key, value),
    deleteItemAsync: async (key) => void values.delete(key),
  }
}

describe("tolerantSecureStore", () => {
  test("a locked keychain reads as no cookie on the sync path", () => {
    const store = tolerantSecureStore(lockedKeychain)
    expect(() => store.getItem("shogo_cookie")).not.toThrow()
    expect(store.getItem("shogo_cookie")).toBeNull()
    expect(() => store.setItem("shogo_cookie", "{}")).not.toThrow()
  })

  test("a locked keychain reads as no cookie on the async path", async () => {
    const store = tolerantSecureStore(lockedKeychain)
    await expect(store.getItemAsync("shogo_cookie")).resolves.toBeNull()
    await expect(store.setItemAsync("shogo_cookie", "{}")).resolves.toBeUndefined()
    await expect(store.deleteItemAsync("shogo_cookie")).resolves.toBeUndefined()
  })

  test("a readable keychain passes values through on both paths", async () => {
    const store = tolerantSecureStore(memoryKeychain())
    store.setItem("shogo_cookie", '{"a":1}')
    expect(store.getItem("shogo_cookie")).toBe('{"a":1}')
    await store.setItemAsync("shogo_cookie", '{"b":2}')
    await expect(store.getItemAsync("shogo_cookie")).resolves.toBe('{"b":2}')
    await store.deleteItemAsync("shogo_cookie")
    await expect(store.getItemAsync("shogo_cookie")).resolves.toBeNull()
  })
})
