// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One cookie out of a request's `Cookie` header.
 *
 * Lives on its own so the two attribution readers can share it without
 * importing each other: `signup-intent` needs it, and `signup-attribution`
 * needs `signup-intent` to store the sign-up intent tag (SHO-683).
 */

/** The decoded value of `name`, or null when the header does not carry it. */
export function parseCookieHeader(header: string, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    if (part.slice(0, eq).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(eq + 1).trim())
    } catch {
      return part.slice(eq + 1).trim()
    }
  }
  return null
}
