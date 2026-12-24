// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from 'bun:test'
import { appleNoEmailPlaceholder, isPlaceholderEmail } from '../apple-placeholder-email'

describe('appleNoEmailPlaceholder', () => {
  test('derives a stable address from the Apple sub', () => {
    expect(appleNoEmailPlaceholder('001234.abcdef1234567890.1234')).toBe(
      '001234.abcdef1234567890.1234@apple-id.invalid',
    )
  })

  test('lowercases and strips characters outside [a-z0-9.]', () => {
    expect(appleNoEmailPlaceholder('ABC_def+gh/IJ@kl')).toBe('abcdefghijkl@apple-id.invalid')
  })

  test('never returns an empty local part', () => {
    const fromSymbols = appleNoEmailPlaceholder('+++')
    expect(fromSymbols).toBe('2b2b2b@apple-id.invalid')
    expect(appleNoEmailPlaceholder('')).toBe('unknown@apple-id.invalid')
  })

  test('caps the local part at 64 characters', () => {
    const email = appleNoEmailPlaceholder('a'.repeat(100))
    expect(email.indexOf('@')).toBe(64)
    expect(email.endsWith('@apple-id.invalid')).toBe(true)
  })
})

describe('isPlaceholderEmail', () => {
  test('matches the placeholder domain only', () => {
    expect(isPlaceholderEmail(appleNoEmailPlaceholder('001234.abc'))).toBe(true)
    expect(isPlaceholderEmail('SOMEONE@APPLE-ID.INVALID')).toBe(true)
    expect(isPlaceholderEmail('someone@example.com')).toBe(false)
    expect(isPlaceholderEmail('apple-id.invalid')).toBe(false)
    expect(isPlaceholderEmail('someone@apple-id.invalid.example.com')).toBe(false)
    expect(isPlaceholderEmail('')).toBe(false)
    expect(isPlaceholderEmail(null)).toBe(false)
    expect(isPlaceholderEmail(undefined)).toBe(false)
  })
})
