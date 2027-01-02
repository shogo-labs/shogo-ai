// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { verificationSecrets } from '../signing-secret-rotation'
import {
  deriveRuntimeToken,
  deriveThumbnailToken,
  deriveWebhookToken,
  poolBootstrapSecretCandidates,
  derivePoolBootstrapSecret,
  previousWebhookTokens,
  verifyRuntimeToken,
  verifyThumbnailToken,
} from '../runtime-token'
import { deriveWorkspaceRuntimeToken, verifyWorkspaceRuntimeToken } from '../workspace-runtime-token'
import { generatePreviewToken, verifyPreviewToken } from '../preview-token'
import { generateProxyToken, verifyProxyToken } from '../ai-proxy-token'
import { readRequesterTicket, signRequesterTicket } from '../requester-ticket'
import {
  learnLinkedinMemberHash,
  learnLinkedinMemberHashes,
  mintLearnCertificate,
  verifyLearnCertificate,
} from '../learn-token'
import { createStreamTicket, verifyStreamTicket } from '../meeting-stream-ticket'
import { rewriteAuthCookies, signAuthCookieValue } from '../../middleware/auth-cookie-rotation'
import { SYSTEM_PROJECT_ID, SYSTEM_WORKSPACE_ID } from '../system-proxy-ids'

const OLD = 'old-signing-secret-0123456789abcdef'
const NEW = 'new-signing-secret-fedcba9876543210'
const KEYS = ['AI_PROXY_SECRET', 'AI_PROXY_SYSTEM_SECRET', 'BETTER_AUTH_SECRET', 'PREVIEW_TOKEN_SECRET', 'LEARN_TOKEN_SECRET', 'SIGNING_SECRET_PREVIOUS']
let saved: Record<string, string | undefined>

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  process.env.BETTER_AUTH_SECRET = OLD
})

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

function rotate(previous: string | null) {
  process.env.BETTER_AUTH_SECRET = NEW
  if (previous === null) delete process.env.SIGNING_SECRET_PREVIOUS
  else process.env.SIGNING_SECRET_PREVIOUS = previous
}

describe('verificationSecrets', () => {
  it('puts the current secret first and skips blanks and duplicates', () => {
    process.env.SIGNING_SECRET_PREVIOUS = ` ${OLD} ,,${NEW}`
    expect(verificationSecrets(NEW)).toEqual([NEW, OLD])
  })
})

describe('tokens signed before a rotation', () => {
  it('runtime, workspace and thumbnail tokens verify only while the old secret is listed', () => {
    const runtime = deriveRuntimeToken('proj-1')
    const workspace = deriveWorkspaceRuntimeToken('ws-1')
    const thumbnail = deriveThumbnailToken('proj-1')

    rotate(OLD)
    expect(verifyRuntimeToken(runtime).ok).toBe(true)
    expect(verifyWorkspaceRuntimeToken(workspace).ok).toBe(true)
    expect(verifyThumbnailToken('proj-1', thumbnail)).toBe(true)
    expect(deriveRuntimeToken('proj-1')).not.toBe(runtime)

    rotate(null)
    expect(verifyRuntimeToken(runtime).ok).toBe(false)
    expect(verifyWorkspaceRuntimeToken(workspace).ok).toBe(false)
    expect(verifyThumbnailToken('proj-1', thumbnail)).toBe(false)
  })

  it('a token signed with a secret that was never listed is refused', () => {
    process.env.BETTER_AUTH_SECRET = 'someone-elses-secret-000000000000'
    const forged = deriveRuntimeToken('proj-1')
    rotate(OLD)
    expect(verifyRuntimeToken(forged).ok).toBe(false)
  })

  it('pods get the old webhook token and bootstrap secret as fallbacks', () => {
    const webhook = deriveWebhookToken('proj-1')
    const bootstrap = derivePoolBootstrapSecret('svc-1')
    rotate(OLD)
    expect(previousWebhookTokens('proj-1')).toBe(webhook)
    expect(poolBootstrapSecretCandidates('svc-1')).toEqual([derivePoolBootstrapSecret('svc-1'), bootstrap])
    rotate(null)
    expect(previousWebhookTokens('proj-1')).toBe('')
    expect(poolBootstrapSecretCandidates('svc-1')).toEqual([derivePoolBootstrapSecret('svc-1')])
  })

  it('preview, proxy and server proxy tokens verify while the old secret is listed', async () => {
    const preview = await generatePreviewToken('proj-1', 'user-1')
    const proxy = await generateProxyToken('proj-1', 'ws-1', 'user-1')
    const system = await generateProxyToken(SYSTEM_PROJECT_ID, SYSTEM_WORKSPACE_ID, undefined, 60 * 60 * 1000)

    rotate(OLD)
    expect((await verifyPreviewToken(preview))?.projectId).toBe('proj-1')
    expect((await verifyProxyToken(proxy))?.projectId).toBe('proj-1')
    expect((await verifyProxyToken(system))?.projectId).toBe(SYSTEM_PROJECT_ID)

    rotate(null)
    expect(await verifyPreviewToken(preview)).toBeNull()
    expect(await verifyProxyToken(proxy)).toBeNull()
    expect(await verifyProxyToken(system)).toBeNull()
  })

  it('HMAC tickets and learn certificates verify while the old secret is listed', () => {
    const ticket = signRequesterTicket({ projectId: 'proj-1', userId: 'user-1' })
    const stream = createStreamTicket({ workspaceId: 'ws-1', userId: 'user-1', recordingId: 'rec-1' })
    const cert = mintLearnCertificate({ userId: 'user-1', courseId: 'c-1', name: 'Ada', issuedAt: 1, score: 9, total: 10 })

    rotate(OLD)
    expect(readRequesterTicket(ticket)?.userId).toBe('user-1')
    expect(verifyStreamTicket(stream)?.recordingId).toBe('rec-1')
    expect(verifyLearnCertificate(cert)?.courseId).toBe('c-1')

    rotate(null)
    expect(readRequesterTicket(ticket)).toBeNull()
    expect(verifyStreamTicket(stream)).toBeNull()
    expect(verifyLearnCertificate(cert)).toBeNull()
  })

  it('a LinkedIn member keeps the handle stored before the rotation among its candidates', () => {
    const before = learnLinkedinMemberHash('member-1')
    rotate(OLD)
    const [current, ...earlier] = learnLinkedinMemberHashes('member-1')
    expect(current).toBe(learnLinkedinMemberHash('member-1'))
    expect(earlier).toEqual([before])
  })
})

describe('rewriteAuthCookies', () => {
  it('re-signs a session cookie signed with an old secret and drops the cache cookie', async () => {
    const oldSession = await signAuthCookieValue('tok-123', OLD)
    const header = `theme=dark; __Secure-shogo.session_token=${oldSession}; __Secure-shogo.session_data=stale`
    const out = await rewriteAuthCookies(header, 'shogo', NEW, [OLD])
    const resigned = await signAuthCookieValue('tok-123', NEW)
    expect(out?.header).toBe(`theme=dark; __Secure-shogo.session_token=${resigned}`)
    expect(out?.setCookies).toEqual([
      `__Secure-shogo.session_token=${resigned}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${60 * 60 * 24 * 30}`,
      '__Secure-shogo.session_data=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0',
    ])
  })

  it('leaves current and unknown signatures alone', async () => {
    const current = await signAuthCookieValue('tok-1', NEW)
    const forged = await signAuthCookieValue('tok-1', 'never-listed-secret-0000000000000')
    expect(await rewriteAuthCookies(`shogo.session_token=${current}; shogo.session_data=x`, 'shogo', NEW, [OLD])).toBeNull()
    expect(await rewriteAuthCookies(`shogo.session_token=${forged}`, 'shogo', NEW, [OLD])).toBeNull()
  })

  it('keeps a session-only cookie session-only', async () => {
    const session = await signAuthCookieValue('tok-1', OLD)
    const dontRemember = await signAuthCookieValue('true', OLD)
    const out = await rewriteAuthCookies(`shogo.session_token=${session}; shogo.dont_remember=${dontRemember}`, 'shogo', NEW, [OLD])
    expect(out?.setCookies.every((line) => !line.includes('Max-Age'))).toBe(true)
  })
})
