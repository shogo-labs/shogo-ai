// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-735: an Apple account with no shared email lives on a placeholder
 * address (`@apple-id.invalid`). Nothing may ever be mailed to it or synced
 * to Loops — the guards live at the send points, so every caller is covered.
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

const templateSends: Array<{ to: string; template: string }> = []
const renderedSends: Array<{ to: string }> = []

mock.module('@shogo-ai/sdk/email/server', () => {
  const service = {
    isConfigured: () => true,
    sendTemplate: async (args: { to: string; template: string }) => {
      templateSends.push({ to: args.to, template: args.template })
      return { success: true }
    },
    send: async (args: { to: string }) => {
      renderedSends.push({ to: args.to })
      return { success: true }
    },
  }
  return { createEmail: () => service, createEmailOptional: () => service }
})

const origNodeEnv = process.env.NODE_ENV
const origLoopsKey = process.env.LOOPS_API_KEY
process.env.LOOPS_API_KEY = 'test-loops-key'
process.env.NODE_ENV = 'production'

const email = await import('../email.service')
const loops = await import('../loops.service')

const PLACEHOLDER = '001234.abcdef@apple-id.invalid'

const loopCalls: Array<{ url: string; body: any }> = []
const realFetch = globalThis.fetch

beforeEach(() => {
  templateSends.length = 0
  renderedSends.length = 0
  loopCalls.length = 0
  globalThis.fetch = (async (input: any, init?: any) => {
    loopCalls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null })
    return new Response('{}', { status: 200 })
  }) as any
})

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('email.service placeholder guard', () => {
  test('never sends welcome, invitation, verification or reset mail to a placeholder', async () => {
    const results = await Promise.all([
      email.sendWelcomeEmail({ to: PLACEHOLDER, name: 'A' }),
      email.sendInvitationEmail({
        to: PLACEHOLDER,
        inviterName: 'B',
        workspaceName: 'WS',
        role: 'member',
        acceptUrl: 'https://x/y',
      }),
      email.sendEmailVerificationEmail({ to: PLACEHOLDER, verifyUrl: 'https://x/v' }),
      email.sendPasswordResetEmail({ to: PLACEHOLDER, resetUrl: 'https://x/r' }),
      email.sendRenderedEmail({ to: PLACEHOLDER, subject: 'S', html: '<p>x</p>' }),
    ])
    expect(templateSends).toHaveLength(0)
    expect(renderedSends).toHaveLength(0)
    expect(results.every((r) => r.success === false)).toBe(true)
  })

  test('a real address still sends', async () => {
    const res = await email.sendWelcomeEmail({ to: 'person@example.com', name: 'P' })
    expect(res.success).toBe(true)
    expect(templateSends).toHaveLength(1)
  })
})

describe('loops.service placeholder guard', () => {
  test('identifyUser skips a placeholder contact', async () => {
    await loops.identifyUser('u-1', { email: PLACEHOLDER })
    expect(loopCalls).toHaveLength(0)
  })

  test('trackEvent skips an event carrying a placeholder address', async () => {
    await loops.trackEvent('u-1', 'signup', { email: PLACEHOLDER })
    expect(loopCalls).toHaveLength(0)
  })

  test('identifyUser and trackEvent still reach Loops for a real address', async () => {
    await loops.identifyUser('u-2', { email: 'person@example.com' })
    await loops.trackEvent('u-2', 'signup', { email: 'person@example.com' })
    expect(loopCalls).toHaveLength(2)
    expect(loopCalls[0]!.url).toContain('/contacts/create')
    expect(loopCalls[1]!.url).toContain('/events/send')
  })
})

afterAll(() => {
  process.env.NODE_ENV = origNodeEnv
  if (origLoopsKey === undefined) delete process.env.LOOPS_API_KEY
  else process.env.LOOPS_API_KEY = origLoopsKey
})
