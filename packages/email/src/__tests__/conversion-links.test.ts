// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The conversion emails' CTAs have to point at params the billing page
 * actually reads (SHO-662). `?plan=` was dead — the page reads `?trial=` (start
 * the $0 trial) and `?checkout=` (the paid checkout) — so an email could only
 * ever land someone on a plain billing page.
 *
 * Nothing sends these templates yet; this keeps them right for when a sender
 * is wired, and is copy-only: no caller is added here.
 */
import { describe, expect, test } from 'bun:test'
import {
  conversionPowerUserTemplate,
  conversionUsageLimitTemplate,
} from '../templates/lifecycle/conversion'

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]!)
}

const billingHrefs = (html: string) => hrefs(html).filter((href) => href.includes('/billing'))
const rawHrefs = (html: string) => hrefs(html).map((href) => href.replace(/&amp;/g, '&'))

describe('conversion usage-limit email', () => {
  test('the primary CTA starts the 7-day free trial', () => {
    const html = conversionUsageLimitTemplate.html
    expect(billingHrefs(html)).toContain('{{appUrl}}/billing?trial=business')
    expect(html).toContain('Start your 7-day free trial')
  })

  test('the secondary CTA opens the paid checkout', () => {
    expect(billingHrefs(conversionUsageLimitTemplate.html)).toContain(
      '{{appUrl}}/billing?checkout=business',
    )
  })

  test('no dead ?plan= param is left', () => {
    for (const href of rawHrefs(conversionUsageLimitTemplate.html)) {
      expect(href).not.toContain('plan=')
    }
  })
})

describe('conversion power-user email', () => {
  test('the CTA opens the paid checkout, not a dead ?plan= param', () => {
    const hrefs = rawHrefs(conversionPowerUserTemplate.html)
    expect(hrefs).toContain('{{appUrl}}/billing?checkout=business')
    for (const href of hrefs) expect(href).not.toContain('plan=')
  })
})
