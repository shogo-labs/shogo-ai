// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Signing-secret rotation.
 *
 * Tokens are always minted with the current secret. Every verifier also
 * accepts tokens signed with any secret in `SIGNING_SECRET_PREVIOUS`
 * (comma-separated), so sessions, running pods and links already handed out
 * keep working until they refresh.
 *
 * API pods restart one at a time, so rotate in two deploys:
 *   1. Keep the secret, add the new one: `SIGNING_SECRET_PREVIOUS=<new>`.
 *   2. Swap: secret `<new>`, `SIGNING_SECRET_PREVIOUS=<old>`.
 * Every pod then accepts both at every point of the rollout. Remove the
 * variable once the window has passed: until then the old secret still
 * verifies.
 *
 * Import-free on purpose, like `signing-secret-guard.ts`: the token modules
 * are mocked with partial surfaces across the test suite.
 */

export function previousSigningSecrets(): string[] {
  return (process.env.SIGNING_SECRET_PREVIOUS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** `current` followed by any previous secrets, in the order verifiers should try them. */
export function verificationSecrets(current: string): string[] {
  return [current, ...previousSigningSecrets().filter((s) => s !== current)]
}
