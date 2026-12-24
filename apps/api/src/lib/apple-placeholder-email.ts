// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Placeholder address for Sign in with Apple identities whose ID token carries
 * no `email` claim (SHO-735).
 *
 * `.invalid` is reserved by RFC 2606, so the address can never be delivered.
 * It is derived from Apple's `sub`, so it is unique per Apple ID and can never
 * collide with another user's real address.
 */

const PLACEHOLDER_DOMAIN = 'apple-id.invalid'

export function appleNoEmailPlaceholder(sub: string): string {
  let local = (sub ?? '').toLowerCase().replace(/[^a-z0-9.]/g, '')
  if (!local) {
    local = Buffer.from(sub ?? '', 'utf8').toString('hex') || 'unknown'
  }
  return `${local.slice(0, 64)}@${PLACEHOLDER_DOMAIN}`
}

export function isPlaceholderEmail(email: string | null | undefined): boolean {
  if (!email) return false
  const at = email.lastIndexOf('@')
  if (at < 0) return false
  return email.slice(at + 1).toLowerCase() === PLACEHOLDER_DOMAIN
}
