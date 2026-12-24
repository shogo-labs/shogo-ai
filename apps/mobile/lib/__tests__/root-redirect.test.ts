// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * `/` must hand its query string to the `(app)` group (SHO-300): the workspace
 * agent chat writes `?chatSessionId=X` so a reload, a second tab or Back can
 * reopen the running chat, and the redirect used to drop it.
 */

import { describe, expect, test } from "bun:test"
import { appRedirectHref, offerRedirectHref, onboardingRedirectHref } from "../root-redirect"

test("a chat session in the URL survives the redirect", () => {
  expect(appRedirectHref({ chatSessionId: "sess_123" })).toEqual({
    pathname: "/(app)",
    params: { chatSessionId: "sess_123" },
  })
})

test("the parameters the landing understands survive with the chat session", () => {
  expect(appRedirectHref({ chatSessionId: "s", embed: "ide" })).toEqual({
    pathname: "/(app)",
    params: { chatSessionId: "s", embed: "ide" },
  })
})

// `workspace=` and `file=` are the guarded file-link arrival (SHO-284): the
// sidebar and `useFileLinkArrival` decide, once the workspace list is known,
// whether a link may move the person. Forwarding them through `/` would hand
// every page load to that flow, so the redirect leaves them alone.
test("a workspace or file param is not forwarded", () => {
  expect(
    appRedirectHref({
      chatSessionId: "s",
      workspace: "11111111-2222-3333-4444-555555555555",
      file: "proj-1/E2E-REPORT.md",
    }),
  ).toEqual({ pathname: "/(app)", params: { chatSessionId: "s" } })
})

test("a repeated parameter keeps all of its values", () => {
  expect(appRedirectHref({ chatSessionId: ["first", "second"] })).toEqual({
    pathname: "/(app)",
    params: { chatSessionId: ["first", "second"] },
  })
})

test("an empty value is not forwarded", () => {
  expect(appRedirectHref({ chatSessionId: "", embed: [] })).toBe("/(app)")
})

test("a plain arrival redirects with no params", () => {
  expect(appRedirectHref({})).toBe("/(app)")
  expect(appRedirectHref(undefined)).toBe("/(app)")
})

// SHO-613: the sign-up intent keys (`plan`, `trial`, `prompt`, `utm_*`) are part
// of the destination too — an Instagram ad is followed through `/` into
// onboarding, and losing them there is what made an ad unfollowable end to end.
test("the sign-up intent survives the redirect into the app", () => {
  expect(
    appRedirectHref({ plan: "pro", trial: "14", prompt: "hi", utm_source: "ig" }),
  ).toEqual({
    pathname: "/(app)",
    params: { plan: "pro", trial: "14", prompt: "hi", utm_source: "ig" },
  })
})

test("the sign-up intent survives the redirect into onboarding", () => {
  expect(
    onboardingRedirectHref({
      utm_source: "ig",
      utm_medium: "paid",
      utm_campaign: "launch",
      utm_content: "story",
      utm_term: "build",
      plan: "pro",
    }),
  ).toEqual({
    pathname: "/(onboarding)",
    params: {
      utm_source: "ig",
      utm_medium: "paid",
      utm_campaign: "launch",
      utm_content: "story",
      utm_term: "build",
      plan: "pro",
    },
  })
})

test("the intent keys are not the ones the arrival flow guards", () => {
  // `workspace` and `file` still must not ride along (SHO-284).
  expect(
    onboardingRedirectHref({ plan: "pro", workspace: "11111111-2222-3333-4444-555555555555" }),
  ).toEqual({ pathname: "/(onboarding)", params: { plan: "pro" } })
})

test("a plain onboarding arrival has no params", () => {
  expect(onboardingRedirectHref({})).toBe("/(onboarding)")
  expect(onboardingRedirectHref(undefined)).toBe("/(onboarding)")
})

// SHO-734: an offer link is for an existing account too — a signed-in,
// onboarded user goes to the billing page's offer checkout, not home.
describe("offerRedirectHref", () => {
  const web = { platform: "web", localMode: false }
  const target = { pathname: "/(app)/billing", params: { offer: "india_intro", entry: "offer_link" } }

  test("an offer in the URL goes to the offer checkout", () => {
    expect(offerRedirectHref({ params: { offer: "india_intro" }, ...web })).toEqual(target)
  })

  test("the dash spelling is the same offer", () => {
    expect(offerRedirectHref({ params: { offer: "india-intro" }, ...web })).toEqual(target)
  })

  test("react-native may hand the param over as an array", () => {
    expect(offerRedirectHref({ params: { offer: ["india_intro", "basic_intro"] }, ...web })).toEqual(target)
  })

  test("a fresh offer captured on this load (native deep link) counts too", () => {
    expect(offerRedirectHref({ params: {}, freshOffer: "india_intro", ...web })).toEqual(target)
  })

  test("the URL param wins over the captured one", () => {
    expect(
      offerRedirectHref({ params: { offer: "basic_intro" }, freshOffer: "india_intro", ...web }),
    ).toEqual({ pathname: "/(app)/billing", params: { offer: "basic_intro", entry: "offer_link" } })
  })

  test("an unknown offer is not an offer", () => {
    expect(offerRedirectHref({ params: { offer: "free_forever" }, ...web })).toBeNull()
    expect(offerRedirectHref({ params: { offer: "free_forever" }, freshOffer: "india_intro", ...web })).toEqual(target)
    expect(offerRedirectHref({ params: {}, freshOffer: "free_forever", ...web })).toBeNull()
  })

  test("nothing to act on is home as usual", () => {
    expect(offerRedirectHref({ params: {}, ...web })).toBeNull()
    expect(offerRedirectHref({ params: { plan: "basic", trial: "1" }, ...web })).toBeNull()
    expect(offerRedirectHref({ params: undefined, freshOffer: null, ...web })).toBeNull()
  })

  test("iOS is left out: an in-app purchase cannot sell the Stripe offer", () => {
    expect(offerRedirectHref({ params: { offer: "india_intro" }, platform: "ios", localMode: false })).toBeNull()
    expect(
      offerRedirectHref({ params: {}, freshOffer: "india_intro", platform: "ios", localMode: false }),
    ).toBeNull()
  })

  test("Android is in: the checkout opens in the browser sheet", () => {
    expect(offerRedirectHref({ params: { offer: "india_intro" }, platform: "android", localMode: false })).toEqual(target)
  })

  test("a desktop/local API has no intro offers", () => {
    expect(offerRedirectHref({ params: { offer: "india_intro" }, platform: "web", localMode: true })).toBeNull()
  })

  test("a link that names a chat or an embed is not an offer link", () => {
    expect(offerRedirectHref({ params: { offer: "india_intro", chatSessionId: "sess_1" }, ...web })).toBeNull()
    expect(offerRedirectHref({ params: { offer: "india_intro", embed: "ide" }, ...web })).toBeNull()
  })

  test("the return from a Checkout is not a new offer link", () => {
    // `cancelUrl` / `successUrl` carry the offer back to `/`; bouncing into a
    // second Checkout would loop a cancelled purchase.
    expect(
      offerRedirectHref({ params: { offer: "india_intro", checkout: "canceled" }, ...web }),
    ).toBeNull()
    expect(
      offerRedirectHref({ params: { offer: "india_intro", checkout: "success", session_id: "cs_1" }, ...web }),
    ).toBeNull()
    expect(offerRedirectHref({ params: { offer: "india_intro", session_id: "cs_1" }, ...web })).toBeNull()
  })
})
