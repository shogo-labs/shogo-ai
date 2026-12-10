// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-686: every paid path saves the subscription item's real
 * billing period and the price's real interval.
 *
 * The helpers (`subscriptionPeriodOf`, `billingIntervalOf`) are unit-tested, but
 * the bug was in the **call sites**: six inline reads in `server.ts`, plus the
 * two writers in `billing-summary.service.ts`, each read the top-level
 * `current_period_end` that our pinned API version (`2026-01-28.clover`) does
 * not send, and fell back to `now + 30 days`. A helper-level test cannot see a
 * call site that was missed, so these assertions read the sources the API
 * actually boots from — the same approach `lib/__tests__/request-body-limit.test.ts`
 * (SHO-661) uses for the body cap. `server.ts` is a 12k-line route module with
 * import-time side effects, so importing it in a test is not an option.
 *
 * Every assertion here fails against `origin/main` (`07d6fc94f`), where the six
 * paths still read `subscription.current_period_end` and wrote
 * `now + (30 * 24 * 60 * 60 * 1000)`.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const apiRoot = join(import.meta.dir, '..', '..')
const read = (file: string) => readFileSync(join(apiRoot, file), 'utf8')

const countOf = (haystack: string, needle: string) => haystack.split(needle).length - 1

/** One route handler: from its `app.post('<route>'` to the next registration. */
function routeBody(source: string, route: string): string {
  const start = source.indexOf(`app.post('${route}'`)
  if (start === -1) throw new Error(`route not found in server.ts: ${route}`)
  const rest = source.slice(start + 1)
  const next = rest.search(/\napp\.(post|get|put|patch|delete)\(/)
  return next === -1 ? rest : rest.slice(0, next)
}

describe('SHO-686 — the real paid paths read the period off the subscription item', () => {
  const server = read('src/server.ts')

  it('never reads the subscription-level period (clover sends it on the items)', () => {
    expect(countOf(server, 'current_period_start')).toBe(0)
    expect(countOf(server, 'current_period_end')).toBe(0)
  })

  it('never falls back to now + 30 days', () => {
    expect(countOf(server, '30 * 24 * 60 * 60 * 1000')).toBe(0)
  })

  it('verify-checkout (the buyer’s return trip) uses the shared reader', () => {
    const body = routeBody(server, '/api/billing/verify-checkout')
    expect(countOf(body, 'subscriptionPeriodOf(')).toBe(1)
  })

  it('the subscription webhook uses the shared reader on all four of its paths', () => {
    const body = routeBody(server, '/api/webhooks/stripe')
    // subscription.created/updated (plan), same event (instance add-on),
    // checkout.session.completed (instance add-on), checkout.session.completed (plan)
    expect(countOf(body, 'subscriptionPeriodOf(')).toBe(4)
    // The plan path's interval comes from the price, then metadata, then the row.
    expect(countOf(body, 'billingIntervalOf(')).toBe(1)
  })

  it('an unresolvable subscription is logged instead of silently skipped', () => {
    const body = routeBody(server, '/api/webhooks/stripe')
    expect(body).toContain('warnIfUnresolvedSubscription(')
  })

  it('billing-summary’s plan change and cancel keep the item period, or the stored one', () => {
    const summary = read('src/services/billing-summary.service.ts')
    expect(countOf(summary, 'subscriptionPeriodOf(')).toBe(2)
    // No raw field reads: those are the shape that always missed on clover.
    expect(countOf(summary, 'current_period_')).toBe(0)
    // Both writers keep the stored value when a derived period is all Stripe
    // sent: plan change (start + end) and cancel (end).
    expect(countOf(summary, "period.source === 'derived'")).toBe(3)
  })

  it('the phase-5 migration shares the one period reader instead of its own copy', () => {
    const migrate = read('scripts/migrate-phase5-subscriptions.ts')
    expect(countOf(migrate, 'subscriptionPeriodOf(')).toBe(1)
    expect(countOf(migrate, 'billingIntervalOf(')).toBe(1)
    expect(migrate).toContain("period.source === 'derived'")
  })

  it('the reconcile script backfills period and interval through the same helpers', () => {
    const reconcile = read('scripts/reconcile-subscription-status.ts')
    expect(countOf(reconcile, 'subscriptionPeriodOf(')).toBeGreaterThan(0)
    expect(countOf(reconcile, 'billingIntervalOf(')).toBeGreaterThan(0)
    // Read Stripe through the API's pinned version, or `--apply` writes the
    // shape the API no longer reads.
    expect(reconcile).toContain('new Stripe(key, { apiVersion: STRIPE_API_VERSION })')
  })
})
