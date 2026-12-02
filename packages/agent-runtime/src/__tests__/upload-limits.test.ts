// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — the runtime's per-attachment cap reads one switch.
 *
 * An explicit `MAX_CHAT_ATTACHMENT_BYTES` always wins (an operator can still
 * bound a local pod); without one, local mode has no cap and cloud keeps the
 * 2 GB default.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { DEFAULT_MAX_CHAT_ATTACHMENT_BYTES, maxChatAttachmentBytes } from '../upload-attachments'

const originalLocal = process.env.SHOGO_LOCAL_MODE
const originalMax = process.env.MAX_CHAT_ATTACHMENT_BYTES

afterEach(() => {
  if (originalLocal === undefined) delete process.env.SHOGO_LOCAL_MODE
  else process.env.SHOGO_LOCAL_MODE = originalLocal
  if (originalMax === undefined) delete process.env.MAX_CHAT_ATTACHMENT_BYTES
  else process.env.MAX_CHAT_ATTACHMENT_BYTES = originalMax
})

describe('maxChatAttachmentBytes (SHO-627)', () => {
  test('cloud keeps the 2 GB default', () => {
    delete process.env.SHOGO_LOCAL_MODE
    delete process.env.MAX_CHAT_ATTACHMENT_BYTES
    expect(maxChatAttachmentBytes()).toBe(DEFAULT_MAX_CHAT_ATTACHMENT_BYTES)
    expect(maxChatAttachmentBytes()).toBe(2 * 1024 * 1024 * 1024)
  })

  test('local mode has no cap', () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    delete process.env.MAX_CHAT_ATTACHMENT_BYTES
    expect(maxChatAttachmentBytes()).toBe(Number.POSITIVE_INFINITY)
  })

  test('an explicit MAX_CHAT_ATTACHMENT_BYTES still caps a local runtime', () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    process.env.MAX_CHAT_ATTACHMENT_BYTES = String(10 * 1024 * 1024)
    expect(maxChatAttachmentBytes()).toBe(10 * 1024 * 1024)
  })

  test('an explicit MAX_CHAT_ATTACHMENT_BYTES wins on cloud too', () => {
    delete process.env.SHOGO_LOCAL_MODE
    process.env.MAX_CHAT_ATTACHMENT_BYTES = String(64 * 1024 * 1024)
    expect(maxChatAttachmentBytes()).toBe(64 * 1024 * 1024)
  })

  test('an unparseable override falls back to the mode default', () => {
    delete process.env.SHOGO_LOCAL_MODE
    process.env.MAX_CHAT_ATTACHMENT_BYTES = 'not-a-number'
    expect(maxChatAttachmentBytes()).toBe(DEFAULT_MAX_CHAT_ATTACHMENT_BYTES)
    process.env.SHOGO_LOCAL_MODE = 'true'
    expect(maxChatAttachmentBytes()).toBe(Number.POSITIVE_INFINITY)
  })
})
