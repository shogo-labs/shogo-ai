// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-635 acceptance wiring.
 *
 * The unit suites cover each piece: the ids, the StartTrial payload, the
 * consent gate, the Activated claim, the weekly buckets. What they cannot see is
 * whether the pieces are actually joined up — and every way this wiring fails is
 * silent (an event that stops being sent measures nothing and no unit goes red).
 * So this pins the joins, by reading narrow slices of the real files:
 *
 *  1. no code path sends `Subscribe` any more (AC1);
 *  2. the webhook sends StartTrial for a $0 trial and Purchase otherwise (AC2);
 *  3. the first-turn hook is at the insert point, not in each route (AC3);
 *  4. the shell hands the pixel id over and starts nothing itself (AC4/AC5);
 *  5. the consent endpoints are public and the weekly endpoint is admin-gated.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

/** The text between `start` and the next `end` after it, asserting both exist. */
function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from).toBeGreaterThan(-1)
  const to = source.indexOf(end, from + start.length)
  expect(to).toBeGreaterThan(from)
  return source.slice(from, to)
}

const tracking = read('../../../../mobile/lib/tracking.ts')
const checkout = read('../checkout-conversions.ts')
const shared = read('../../../../../packages/shared-app/src/lib/conversion-events.ts')
const server = read('../../server.ts')
const shells = [
  read('../../../../mobile/scripts/inject-analytics.js'),
  read('../../../../mobile/docker/shogo-runtime-env.sh'),
]

describe('AC1: Purchase is the only revenue event', () => {
  test('the browser sends no Subscribe and no predicted_ltv', () => {
    expect(tracking).not.toContain("fbq('track', 'Subscribe'")
    expect(tracking).not.toContain('predicted_ltv')
  })

  test('the server builds no Subscribe', () => {
    expect(checkout).not.toContain("eventName: 'Subscribe'")
    expect(shared).not.toContain('subscribeEventId')
  })
})

describe('AC2: StartTrial for a $0 trial checkout', () => {
  const checkoutBranch = slice(
    server,
    "      case 'checkout.session.completed': {",
    "      case 'invoice.payment_succeeded': {",
  )

  test('the completed-checkout branch sends StartTrial when the subscription is trialing', () => {
    expect(checkoutBranch).toContain('if (trialing)')
    expect(checkoutBranch).toContain('buildStartTrialEvent(')
    // The id itself is the builder's: `trial_<sessionId>`, the same one the
    // success page computes.
    expect(checkout).toContain('trialEventId(session.id)')
  })

  test('the success page fires the browser copy with the same id', () => {
    for (const file of [
      '../../../../mobile/app/(app)/billing.tsx',
      '../../../../mobile/components/layout/sidebar/AppSidebar.tsx',
      '../../../../mobile/app/(app)/new-workspace.tsx',
    ]) {
      const source = read(file)
      expect(source).toContain('trackTrialStart(')
      expect(source).toContain('trackPurchase(')
      // A trial must branch to StartTrial; an unconditional Purchase reports a
      // $0 trial as revenue.
      expect(source).toMatch(/\.trialing \|\| \w+\.amountPaid === 0\)/)
    }
  })
})

describe('AC3: Activated is hooked at the one chat-turn insert point', () => {
  test('the insert point fires it, not the routes', () => {
    const insertPoint = read('../../services/chat-user-message.ts')
    // The hook was renamed to `reportTurnConversions` when SHO-708 added
    // `Engaged` / `Returned` beside `Activated`; the wiring contract is the same.
    expect(insertPoint).toContain('reportTurnConversions(')
    for (const route of ['../../routes/project-chat.ts', '../../routes/workspace-chat.ts']) {
      expect(read(route)).not.toContain('reportActivatedConversion(')
      expect(read(route)).not.toContain('reportTurnConversions(')
    }
    // One module owns all three, and it is the one the insert point imports.
    const reporters = read('../turn-conversions.ts')
    expect(reporters).toContain('reportActivatedConversion(')
    expect(reporters).toContain('reportEngagedConversion(')
    expect(reporters).toContain('reportReturnedConversion(')
  })

  test('the route hands over the person and the request, so nothing is re-derived', () => {
    for (const route of ['../../routes/project-chat.ts', '../../routes/workspace-chat.ts']) {
      const source = read(route)
      const call = slice(source, 'persistUserMessageForTurn(', 'persistedUserMessage')
      expect(call).toContain('userId:')
      expect(call).toContain('clientIp:')
      expect(call).toContain('userAgent:')
    }
  })
})

describe('AC4/AC5: the shell never starts the pixel', () => {
  test('neither injection point inits, tracks or loads fbevents.js', () => {
    for (const shell of shells) {
      expect(shell).not.toContain("fbq('init'")
      expect(shell).not.toContain("fbq('track'")
      expect(shell).not.toContain('connect.facebook.net')
      expect(shell).not.toContain('facebook.com/tr')
      // It does hand over the id the app needs.
      expect(shell).toContain('__shogoFbPixelId')
    }
  })

  test('the app owns the gate, from the country endpoint', () => {
    const trackingGate = read('../../../../mobile/lib/ad-tracking.ts')
    expect(trackingGate).toContain('/api/analytics/region')
    expect(trackingGate).toContain("fbq('consent', 'revoke')")
    expect(trackingGate).toContain("fbq('consent', 'grant')")
    expect(trackingGate).toContain('connect.facebook.net')
  })
})

describe('AC5/AC6: the endpoints are gated correctly', () => {
  test('the region and consent endpoints are public, and exact', () => {
    const auth = read('../../middleware/auth.ts')
    expect(auth).toContain('/^\\/api\\/analytics\\/region$/,')
    expect(auth).toContain('/^\\/api\\/analytics\\/ad-consent$/,')
  })

  test('the weekly endpoint sits behind the marketing scope', () => {
    const admin = read('../../routes/admin.ts')
    expect(admin).toContain("'/conversions',")
    expect(admin).toContain("'/conversions/*',")
    expect(admin).toContain("router.get('/conversions/weekly'")
    expect(admin).toContain('buildWeeklyConversions(')
  })

  test('both currencies of the consent rule are the same list', () => {
    expect(shared).toContain('isAdConsentRequiredCountry')
    expect(shared).toContain('adConversionsAllowed')
    expect(read('../signup-attribution.ts')).toContain('adConversionsAllowed(')
    expect(read('../activated-event.ts')).toContain('adConversionsAllowed(')
  })
})
