// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-735: an Apple account with no shared email lives on a placeholder
 * address (`@apple-id.invalid`). Nothing may ever be mailed to it — the guards live at the send points, so every caller is covered.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'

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

const email = await import('../email.service')

const PLACEHOLDER = '001234.abcdef@apple-id.invalid'

beforeEach(() => {
  templateSends.length = 0
  renderedSends.length = 0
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
