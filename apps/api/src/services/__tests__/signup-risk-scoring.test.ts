// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Pure scorer tests. No database: every input is an explicit feature set.
 */
import { describe, expect, test } from 'bun:test'
import {
  bandForScore,
  isBlockedEmailDomain,
  scoreSignupRisk,
  type SignupRiskFeatures,
} from '../signup-risk-scoring'
import { BLOCKED_EMAIL_DOMAINS, SIGNUP_RISK_WEIGHTS } from '../../config/signup-risk-config'
import { GENERATED_DISPOSABLE_DOMAINS } from '../../config/disposable-domains.generated'

function features(over: Partial<SignupRiskFeatures> = {}): SignupRiskFeatures {
  return {
    email: 'alice@company.io',
    provider: 'credential',
    emailVerified: false,
    allowlisted: false,
    canonicalCollisions: 0,
    deviceLinkedAccounts: 0,
    ipLinkedAccounts: 0,
    burstSignups: 0,
    ...over,
  }
}

describe('bandForScore', () => {
  test('score below medium is low, medium up to high, high at or above high', () => {
    expect(bandForScore(0)).toBe('low')
    expect(bandForScore(29)).toBe('low')
    expect(bandForScore(30)).toBe('medium')
    expect(bandForScore(59)).toBe('medium')
    expect(bandForScore(60)).toBe('high')
  })
})

describe('credit decisions for clean signups', () => {
  test('clean unverified credential signup gets the $2 initial stage, $8 on verification', () => {
    const r = scoreSignupRisk(features())
    expect(r.band).toBe('low')
    expect(r.decision).toBe('credit_initial')
    expect(r.initialCreditUsd).toBe(2)
    expect(r.verificationCreditUsd).toBe(8)
    expect(r.trialAllowed).toBe(true)
  })

  test('verified-at-signup account (Google) gets the full $10 now', () => {
    const r = scoreSignupRisk(features({ emailVerified: true, provider: 'social' }))
    expect(r.decision).toBe('credit_full')
    expect(r.initialCreditUsd).toBe(10)
    expect(r.verificationCreditUsd).toBe(0)
  })
})

describe('disposable and blocked domains', () => {
  test('disposable domain: no credit even though the band alone is only medium', () => {
    const r = scoreSignupRisk(features({ email: 'bob@yopmail.com' }))
    expect(r.disposableDomain).toBe(true)
    expect(r.score).toBe(SIGNUP_RISK_WEIGHTS.disposableDomain)
    expect(r.decision).toBe('no_credit')
    expect(r.initialCreditUsd).toBe(0)
    expect(r.verificationCreditUsd).toBe(0)
  })

  test('blocked domain (production abuse farm) is flagged and gets no credit', () => {
    const blocked = [...BLOCKED_EMAIL_DOMAINS][0]
    const email = `carol@${blocked}`
    expect(isBlockedEmailDomain(email)).toBe(true)
    const r = scoreSignupRisk(features({ email }))
    expect(r.blockedDomain).toBe(true)
    expect(r.decision).toBe('no_credit')
  })

  test('the disposable providers from the production report are rejected', () => {
    // The three domains the analytics report named as live signup farms.
    for (const email of ['a@ofags.com', 'b@maildrop.cc', 'c@mailnull.com']) {
      expect(isBlockedEmailDomain(email)).toBe(true)
    }
  })

  test('the 2026-11-18 API-key farm domains are rejected', () => {
    for (const d of ['euploading.com', 'arizarouter.dev', 'kalcer.dev', 'jublin.dev', 'gyukopo.dev', 'zekon.dev', 'dombasu.dev', 'rexhot.com', 'kasturi.cloud', 'satukataku.com']) {
      expect(isBlockedEmailDomain(`s0736omldaaaa@${d}`)).toBe(true)
    }
  })

  test('the 2026-11-20 hermes-key farm domains are rejected', () => {
    for (const d of ['10mail.info', 'mailpwr.com', 'pickmail.org', 'mailtowin.com', 'maximail.vip', 'mimimail.me', 'pickmemail.com', 'gacormail.com', 'gmailmu.my.id']) {
      expect(isBlockedEmailDomain(`vd5ihij2@${d}`)).toBe(true)
    }
  })

  test('a subdomain of a blocked provider is blocked too', () => {
    // Parent-walk matching: no entry exists for mail.mailinator.com.
    expect(isBlockedEmailDomain('ops@mail.mailinator.com')).toBe(true)
    expect(isBlockedEmailDomain('x@0-mail.com')).toBe(true)
  })

  test('the vendored community blocklist is consulted, beyond our own lists', () => {
    expect(GENERATED_DISPOSABLE_DOMAINS.size).toBeGreaterThan(1000)
    const sample = [...GENERATED_DISPOSABLE_DOMAINS].find((d) => !d.includes('.')) ?? '0-mail.com'
    expect(isBlockedEmailDomain(`someone@${sample}`)).toBe(true)
  })

  test('a real company domain is not blocked, even when a TLD looks similar', () => {
    expect(isBlockedEmailDomain('alice@company.io')).toBe(false)
    expect(isBlockedEmailDomain('bob@getodin.ai')).toBe(false)
    expect(isBlockedEmailDomain('no-at-sign')).toBe(false)
  })

  test('verification does not rescue a disposable domain', () => {
    const r = scoreSignupRisk(features({ email: 'dan@yopmail.com', emailVerified: true }))
    expect(r.decision).toBe('no_credit')
  })
})

describe('IP cluster weight is a tier, not additive', () => {
  test('one other account from the IP is still a 2-account cluster: +20', () => {
    const r = scoreSignupRisk(features({ ipLinkedAccounts: 1 }))
    expect(r.signals.map((s) => s.name)).toEqual(['ip_cluster_2plus'])
    expect(r.score).toBe(SIGNUP_RISK_WEIGHTS.ipCluster2)
  })

  test('three other accounts (4 total) is +40, not 20 + 20 + 20', () => {
    const r = scoreSignupRisk(features({ ipLinkedAccounts: 3 }))
    expect(r.signals.map((s) => s.name)).toEqual(['ip_cluster_4plus'])
    expect(r.score).toBe(SIGNUP_RISK_WEIGHTS.ipCluster4)
  })

  test('no other accounts from the IP adds nothing', () => {
    expect(scoreSignupRisk(features({ ipLinkedAccounts: 0 })).score).toBe(0)
  })
})

describe('bands and staged credit', () => {
  test('medium band with unverified email holds the credit until verification', () => {
    // 2-account IP cluster (+20) + a burst (+20) = 40 → medium.
    const r = scoreSignupRisk(features({ ipLinkedAccounts: 1, burstSignups: 1 }))
    expect(r.band).toBe('medium')
    expect(r.decision).toBe('credit_held')
    expect(r.initialCreditUsd).toBe(0)
    expect(r.verificationCreditUsd).toBe(10)
  })

  test('high band gets no credit and no trial', () => {
    // 4-account cluster (+40) + burst (+20) = 60 → high.
    const r = scoreSignupRisk(features({ ipLinkedAccounts: 3, burstSignups: 1 }))
    expect(r.band).toBe('high')
    expect(r.decision).toBe('no_credit')
    expect(r.trialAllowed).toBe(false)
  })

  test('a canonical email collision (another account with the same Gmail) is medium', () => {
    const r = scoreSignupRisk(features({ email: 'eve@gmail.com', canonicalCollisions: 1 }))
    expect(r.signals.map((s) => s.name)).toContain('canonical_email_collision')
    expect(r.band).toBe('medium')
  })

  test('a verified medium account gets the full $10 (verification clears the hold)', () => {
    const r = scoreSignupRisk(features({ ipLinkedAccounts: 1, burstSignups: 1, emailVerified: true }))
    expect(r.band).toBe('medium')
    expect(r.decision).toBe('credit_full')
    expect(r.initialCreditUsd).toBe(10)
  })
})

describe('allowlisted (e2e) signups', () => {
  test('score is zero and every penalty is ignored, even for a disposable domain', () => {
    const r = scoreSignupRisk(
      features({ email: 'e2e-x@mailnull.com', allowlisted: true, ipLinkedAccounts: 3, burstSignups: 1 }),
    )
    expect(r.score).toBe(0)
    expect(r.signals).toHaveLength(0)
    expect(r.allowlisted).toBe(true)
    expect(r.disposableDomain).toBe(false)
    expect(r.blockedDomain).toBe(false)
    expect(r.band).toBe('low')
    expect(r.decision).toBe('credit_initial')
  })
})

describe('trusted OAuth provider', () => {
  test('social sign-in lowers the score (never below zero)', () => {
    const r = scoreSignupRisk(features({ provider: 'social' }))
    expect(r.signals.map((s) => s.name)).toContain('trusted_oauth_provider')
    expect(r.score).toBe(0)
  })

  // SHO-440: the Nov 18 farm signed up through Google on one IP. The −15 used
  // to cancel the IP match, so three accounts on one address scored 0–5.
  test('a social sign-up with an IP cluster keeps the cluster weight and gets no discount', () => {
    const r = scoreSignupRisk(features({ provider: 'social', ipLinkedAccounts: 1 }))
    expect(r.signals.map((s) => s.name)).toContain('ip_cluster_2plus')
    expect(r.signals.map((s) => s.name)).not.toContain('trusted_oauth_provider')
    expect(r.score).toBe(20)
    expect(r.band).toBe('low')
  })

  test('a social sign-up on a 4+ account IP scores 40 (medium), not 25', () => {
    const r = scoreSignupRisk(features({ provider: 'social', ipLinkedAccounts: 3 }))
    expect(r.signals.map((s) => s.name)).toContain('ip_cluster_4plus')
    expect(r.score).toBe(40)
    expect(r.band).toBe('medium')
  })

  test('a device match also withholds the discount', () => {
    const r = scoreSignupRisk(features({ provider: 'social', deviceLinkedAccounts: 1 }))
    expect(r.signals.map((s) => s.name)).not.toContain('trusted_oauth_provider')
    expect(r.score).toBe(60)
    expect(r.band).toBe('high')
  })

  test('a clean social sign-up keeps the discount and the full credit', () => {
    const r = scoreSignupRisk(features({ provider: 'social', emailVerified: true }))
    expect(r.signals.map((s) => s.name)).toContain('trusted_oauth_provider')
    expect(r.score).toBe(0)
    expect(r.band).toBe('low')
    expect(r.decision).toBe('credit_full')
  })
})

// ===========================================================================
// SHO-693: a rented address and a repeated display name
// ===========================================================================

describe('scoreSignupRisk: hosting and shared display name (SHO-693)', () => {
  test('a hosting signup address adds hostingIp', () => {
    const result = scoreSignupRisk(features({ hostingIp: true }))
    expect(result.signals).toContainEqual({ name: 'hosting_ip', weight: SIGNUP_RISK_WEIGHTS.hostingIp })
  })

  test('a Google sign-up from a hosting address does not get the −15 (AC6)', () => {
    const result = scoreSignupRisk(features({ provider: 'social', emailVerified: true, hostingIp: true }))
    expect(result.signals.map((s) => s.name)).toContain('hosting_ip')
    expect(result.signals.map((s) => s.name)).not.toContain('trusted_oauth_provider')
    expect(result.score).toBe(SIGNUP_RISK_WEIGHTS.hostingIp)
  })

  test('a clean Google sign-up still gets the −15', () => {
    const result = scoreSignupRisk(features({ provider: 'social', emailVerified: true }))
    expect(result.signals.map((s) => s.name)).toContain('trusted_oauth_provider')
    expect(result.score).toBe(0)
  })

  test('two accounts with one name is shared_display_name_2plus, and it cancels the −15', () => {
    const result = scoreSignupRisk(features({ provider: 'social', emailVerified: true, sharedDisplayNameAccounts: 1 }))
    expect(result.signals).toContainEqual({
      name: 'shared_display_name_2plus',
      weight: SIGNUP_RISK_WEIGHTS.sharedDisplayName2,
    })
    expect(result.signals.map((s) => s.name)).not.toContain('trusted_oauth_provider')
  })

  test('four accounts with one name is the higher tier, not added on top', () => {
    const result = scoreSignupRisk(features({ sharedDisplayNameAccounts: 3 }))
    expect(result.signals).toContainEqual({
      name: 'shared_display_name_4plus',
      weight: SIGNUP_RISK_WEIGHTS.sharedDisplayName4,
    })
    expect(result.signals.map((s) => s.name)).not.toContain('shared_display_name_2plus')
  })

  test('no shared name and no hosting address adds nothing', () => {
    expect(scoreSignupRisk(features()).signals).toEqual([])
  })
})
