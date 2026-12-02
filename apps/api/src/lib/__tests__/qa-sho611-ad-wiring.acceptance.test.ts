/**
 * SHO-611 acceptance wiring (QA).
 *
 * The unit suites cover each piece on its own: the id builders, the CAPI
 * payload, the cookie parser, the attribution upsert. What they cannot see is
 * whether the server file wires those pieces together, and every failure mode
 * here is silent — a dropped call measures nothing and no test goes red. So
 * this pins the three joins that only the call site can get wrong:
 *
 *  1. the Stripe `checkout.session.completed` branch builds and sends the
 *     conversions, behind the no-secrets gate;
 *  2. `/api/billing/checkout` carries the browser's `_fbp`/`_fbc` onto the
 *     session metadata, which is the only channel the webhook has;
 *  3. every signup path (email and Google) reaches `recordSignupAttribution`
 *     with the request IP and user agent;
 *  4. the studio writes the attribution cookie from the ROOT layout, so a
 *     visitor is tagged before they reach the sign-up screen.
 *
 * Source scans, like the mobile `Lead` guard: narrow slices, so a reformat
 * elsewhere in the file cannot break them.
 */
import { describe, test, expect } from 'bun:test'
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

/** One route handler: from its registration to the next `app.<method>(`. */
function routeBody(source: string, registration: string): string {
  const from = source.indexOf(registration)
  expect(from).toBeGreaterThan(-1)
  const next = source.indexOf('\napp.', from + registration.length)
  return source.slice(from, next === -1 ? undefined : next)
}

describe('SHO-611 webhook wiring', () => {
  const server = read('../../server.ts')
  const checkoutBranch = slice(
    server,
    "      case 'checkout.session.completed': {",
    "      case 'invoice.payment_succeeded': {",
  )

  test('the completed-checkout branch builds and sends both vendors', () => {
    expect(checkoutBranch).toContain('buildCheckoutConversionEvents(')
    expect(checkoutBranch).toContain('sendMetaEvents(')
    expect(checkoutBranch).toContain('sendCometlyEvent(')
  })

  test('it does no work unless a vendor is actually configured', () => {
    expect(checkoutBranch).toContain('isMetaCapiConfigured()')
    expect(checkoutBranch).toContain('isCometlyConfigured()')
  })

  test('both checkout routes put the browser cookies on the session metadata', () => {
    // A buyer can start from the plan page or from "new workspace"; both build
    // their own metadata, and the webhook has no other source of the click id.
    for (const route of [
      "app.post('/api/billing/checkout'",
      "app.post('/api/billing/workspace-checkout'",
    ]) {
      const handler = routeBody(server, route)
      expect(handler).toContain('const metadata: Record<string, string> = {')
      expect(handler).toContain('metaBrowserCookies(')
    }
  })
})

describe('SHO-611 signup wiring', () => {
  const auth = read('../../auth.ts')
  const userCreated = slice(auth, 'after: async (user', '[Attribution] signup attribution on signup failed')

  test('every new user, email or Google, records attribution with IP and UA', () => {
    expect(userCreated).toContain('recordSignupAttribution({')
    expect(userCreated).toContain('method: signupProviderFromPath(')
    expect(userCreated).toContain('clientIp:')
    expect(userCreated).toContain('userAgent:')
  })
})

describe('SHO-611 studio cookie wiring', () => {
  test('the root layout captures attribution, so /sign-in visitors get the cookie', () => {
    const rootLayout = read('../../../../mobile/app/_layout.tsx')
    expect(rootLayout).toContain('captureAttribution(')
  })
})
