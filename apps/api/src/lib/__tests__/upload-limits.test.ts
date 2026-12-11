// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — one switch decides whether this API has an upload ceiling.
 *
 * Local mode (the desktop, docker self-host) stores uploads on the machine the
 * person is using, so every kind resolves to "no limit". Cloud keeps the
 * numbers, including a cloud team workspace opened from the desktop: that goes
 * through the cloud API.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { formatUploadLimit, uploadLimitBytes, type UploadKind } from '../upload-limits'

const MB = 1024 * 1024
const KINDS: UploadKind[] = ['conversation-file', 'agent-attachment', 'agent-reply-media']

const original = process.env.SHOGO_LOCAL_MODE

afterEach(() => {
  if (original === undefined) delete process.env.SHOGO_LOCAL_MODE
  else process.env.SHOGO_LOCAL_MODE = original
})

describe('uploadLimitBytes (SHO-627)', () => {
  it('has no ceiling in local mode, for every kind', () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    for (const kind of KINDS) expect(uploadLimitBytes(kind)).toBeNull()
  })

  it('keeps the 500 MB cloud ceiling when local mode is off', () => {
    delete process.env.SHOGO_LOCAL_MODE
    for (const kind of KINDS) expect(uploadLimitBytes(kind)).toBe(500 * MB)
  })

  it('reads the flag at call time, not import time', () => {
    delete process.env.SHOGO_LOCAL_MODE
    expect(uploadLimitBytes('conversation-file')).toBe(500 * MB)
    process.env.SHOGO_LOCAL_MODE = 'true'
    expect(uploadLimitBytes('conversation-file')).toBeNull()
  })

  it('formats the number a 413 quotes', () => {
    expect(formatUploadLimit(50 * MB)).toBe('50 MB')
    expect(formatUploadLimit(500 * MB)).toBe('500 MB')
    expect(formatUploadLimit(1.5 * MB)).toBe('1.5 MB')
  })
})
