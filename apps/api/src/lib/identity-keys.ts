// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The pieces of a person that survive a new account (SHO-693).
 *
 * A farm changes the address, the card and often the mailbox per account, but
 * the person behind them leaves a name, an address stem and a cardholder name.
 * These helpers turn those into comparable keys. They are pure and shared by
 * signup scoring, the trial link check and the replay script, so all three
 * agree on what "the same name" means.
 */

import { emailLocalPartWithoutTag } from './email-canonical'

/**
 * Normalised display name: NFKC, lowercased, whitespace collapsed. Returns
 * null unless at least two tokens remain, so "Alex" never links two accounts
 * but "Alex Morgan" does. A single-token name is too common to be evidence.
 */
export function normalizeDisplayName(name: string | null | undefined): string | null {
  if (!name) return null
  const normalised = name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  if (!normalised) return null
  const tokens = normalised.split(' ')
  if (tokens.length < 2) return null
  return tokens.join(' ')
}

/**
 * The local part of an email with digits, dots, underscores and dashes
 * stripped: `vadim.chudin91` and `vadimchudin` both become `vadimchudin`.
 * Needs 5 characters to count — shorter stems collide on real names, and a
 * colliding stem on its own is only ever a weak link.
 */
export function emailLocalPartStem(email: string | null | undefined): string | null {
  if (!email || !email.includes('@')) return null
  const stem = emailLocalPartWithoutTag(email).replace(/[\d._-]/g, '')
  return stem.length >= 5 ? stem : null
}
