// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { expect, test, type Page, type Route } from "./fixtures"
import { makeTestUser, signUpAndOnboard } from "./helpers"

/**
 * QA acceptance for SHO-734 — an offer link works for an account that already
 * exists.
 *
 * The offer used to be acted on only inside first-time onboarding
 * (`CloudOnboarding`), so an already-onboarded user who followed
 * `/sign-up?offer=india_intro` (or `/?offer=india_intro`) went `/` → `/(app)`
 * and the offer was dropped. The front door now sends them to `/billing` with
 * the offer, where the existing auto-checkout runs.
 *
 * Stripe is never called: `/api/billing/checkout` is intercepted and answered
 * with a stub URL, so the assertions are on the request the client sends
 * (`offer`, `planId`, `billingInterval`, `entry`) and on the navigation.
 *
 *   E2E_TARGET_URL=https://studio.staging.shogo.ai \
 *     npx playwright test --config e2e/playwright.config.ts qa-sho734-offer-link-existing-user
 */

test.setTimeout(240_000)

const CHECKOUT_POST = /\/api\/billing\/checkout(\?|$)/
const CHECKOUT_STUB = /\/qa734-checkout-stub/

/**
 * Answers `/api/billing/checkout` at the browser: records the body and sends
 * the page to a stub URL this test owns, so no live Checkout session is made.
 */
async function stubCheckout(page: Page): Promise<Array<Record<string, unknown>>> {
  const calls: Array<Record<string, unknown>> = []
  await page.route(CHECKOUT_POST, async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue()
    calls.push(route.request().postDataJSON() as Record<string, unknown>)
    const origin = new URL(page.url()).origin
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ url: `${origin}/qa734-checkout-stub`, sessionId: "cs_qa734" }),
    })
  })
  return calls
}

/**
 * Waits for `/` to land an existing account on the workspace agent (SHO-4: `/`
 * is the agent on an empty chat; the "What are we building" builder is at
 * `/home`).
 */
async function expectHome(page: Page): Promise<void> {
  const composer = page
    .getByRole("textbox", { name: "Chat message input" })
    .filter({ visible: true })
    .first()
  await expect(composer).toBeVisible({ timeout: 60_000 })
  expect(new URL(page.url()).pathname).not.toBe("/billing")
}

/** Asserts the one checkout the link started, with the offer's own shape. */
function expectOfferCheckout(call: Record<string, unknown> | undefined): void {
  expect(call).toMatchObject({
    planId: "basic",
    billingInterval: "monthly",
    offer: "india_intro",
    entry: "offer_link",
  })
}

test.describe("SHO-734 an offer link for an existing account", () => {
  test.describe.configure({ mode: "serial" })

  // AC1/AC2 — `/sign-up?offer=` on an account that already onboarded reaches
  // the offer checkout, and the offer is consumed once.
  test("an already-onboarded user on `/sign-up?offer=india_intro` lands on billing and starts the offer checkout", async ({ page }) => {
    const user = makeTestUser("OfferLinkSignup")
    await signUpAndOnboard(page, user)

    const checkouts = await stubCheckout(page)

    await page.goto("/sign-up?offer=india_intro")

    // The auth layout hands a signed-in visitor to `/`, which now goes to
    // billing with the offer instead of home.
    await page.waitForURL(/\/billing(\?|$)/, { timeout: 60_000 })
    await expect.poll(() => checkouts.length, { timeout: 60_000 }).toBe(1)
    expectOfferCheckout(checkouts[0])

    // The offer asks Checkout for a monthly Basic session and the client lets
    // the browser leave for the (stubbed) session URL.
    await page.waitForURL(CHECKOUT_STUB, { timeout: 60_000 })
    expect(checkouts[0]).toMatchObject({ seats: 1 })

    // AC2 — the offer was acted on once. Loading `/` again is home, not another
    // billing bounce and not a second checkout.
    await page.goto("/")
    await expectHome(page)
    await page.waitForTimeout(4_000)
    expect(checkouts.length).toBe(1)
  })

  // AC1 — `/` itself is the link a customer is given; the dash spelling is
  // accepted too, and the session records the normalised key.
  test("an already-onboarded user on `/?offer=india-intro` lands on billing and starts the offer checkout", async ({ page }) => {
    const user = makeTestUser("OfferLinkRoot")
    await signUpAndOnboard(page, user)

    const checkouts = await stubCheckout(page)

    await page.goto("/?offer=india-intro")

    await page.waitForURL(/\/billing(\?|$)/, { timeout: 60_000 })
    await expect.poll(() => checkouts.length, { timeout: 60_000 }).toBe(1)
    expectOfferCheckout(checkouts[0])

    await page.waitForURL(CHECKOUT_STUB, { timeout: 60_000 })

    await page.goto("/")
    await expectHome(page)
    await page.waitForTimeout(4_000)
    expect(checkouts.length).toBe(1)
  })

  // AC1 — an unknown offer is not an offer: the person goes home as before.
  test("an unknown offer on `/` goes home and starts no checkout", async ({ page }) => {
    const user = makeTestUser("OfferLinkUnknown")
    await signUpAndOnboard(page, user)

    const checkouts = await stubCheckout(page)

    await page.goto("/?offer=free_forever")
    await expectHome(page)
    await page.waitForTimeout(4_000)
    expect(checkouts.length).toBe(0)
  })

  // AC2 — a stored `offer` left behind by build-first onboarding is not a link.
  // Opening `/` on a device that has one in localStorage stays home.
  test("a stored leftover offer does not bounce `/` to billing", async ({ page }) => {
    const user = makeTestUser("OfferLinkStored")
    await signUpAndOnboard(page, user)

    const checkouts = await stubCheckout(page)

    await page.evaluate(() => {
      window.localStorage.setItem(
        "shogo_signup_intent",
        JSON.stringify({ offer: "india_intro", capturedAt: Date.now() }),
      )
    })
    await page.goto("/")

    await expectHome(page)
    await page.waitForTimeout(4_000)
    expect(checkouts.length).toBe(0)
  })
})
