// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/** Every template name the API sends must exist, or the send fails at runtime. */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { allTemplates } from '../templates/index.js'

const source = readFileSync(new URL('../../../../apps/api/src/services/email.service.ts', import.meta.url), 'utf8')
const registered = new Set(allTemplates.map((t) => t.name))

describe('API email templates', () => {
  it('registers every name email.service sends', () => {
    const names = [
      ...source.matchAll(/sendTemplateEmail\(\s*'([a-z0-9-]+)'/g),
      ...source.matchAll(/^  \| '([a-z0-9-]+)'$/gm),
    ].map((m) => m[1]!)
    expect(names.length).toBeGreaterThan(20)
    expect(names.filter((n) => !registered.has(n))).toEqual([])
  })
})
