// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { expect, test, type Page, type Route } from "./fixtures"
import { buildPromptInput, makeTestUser, markSignupAsE2e, onboardToBuildPrompt, type TestUser } from "./helpers"

/**
 * QA acceptance for SHO-662 — the trial a pricing link promised survives
 * build-first onboarding and is offered when the first build finishes.
 *
 * What only a real browser plus a real account can prove:
 *
 *   AC1  `/sign-up?plan=business&trial=1` + a typed idea builds first, and the
 *        offer card appears once that turn completes, with the plan the pricing
 *        page carried (a keepPlanOffer the server really wrote).
 *   AC3  the card is absent before the turn finishes and after a turn the person
 *        stopped, is absent in a different chat session, and "Not now" clears
 *        it for good — client copy *and* the account's copy.
 *   AC5  on a trial-eligible account each plan card has exactly one primary
 *        action (the trial) plus an "or pay now" link.
 *   AC6  `/billing?trial=business` → Checkout → browser Back lands on `/billing`
 *        with no query and creates no second Checkout session.
 *
 * The build turn is answered at the browser (`window.fetch` patched to emit the
 * same `data-turn-complete` frames the real transport sends), because this card
 * changes what happens *after* a turn, not the turn. Stripe is never called:
 * `/api/billing/checkout` is stubbed, so the assertions are on the request the
 * client sends (`trial: true`, the plan) and on the navigation; the server-side
 * `trialDays` / `metadata.trial` fields are covered by the API unit tests.
 *
 *   E2E_TARGET_URL=http://localhost:8182 SHOGO_E2E_BOOTSTRAP_SECRET=… \
 *     npx playwright test --config e2e/playwright.config.ts qa-sho662-trial-funnel
 */

test.setTimeout(420_000)

const CHECKOUT_POST = /\/api\/billing\/checkout(\?|$)/
const CHAT_POST = /^\/api\/(workspaces|projects)\/[^/]+\/chat(\?|$)/
const MESSAGES_GET = /\/api\/chat-messages/
const INTENT_GET = "/api/onboarding/intent"

const BUSINESS_IDEA = "A booking page for my salon with a price list"
const STOPPED_IDEA = "A recipe box I can share with my sister"
const OTHER_SESSION_MESSAGE = "What else can you do?"

type Mode = "complete" | "never-finishes"

interface TurnPatch {
  /** Stream the reply quickly and finish the turn. */
  complete: string[]
  /** Stream forever: the spec presses Stop, so the turn is user-stopped. */
  stop: string[]
}

/** Fills and submits the sign-up form wherever it is showing. */
async function submitSignUp(page: Page, user: TestUser): Promise<void> {
  await page.getByRole("tab", { name: "Sign Up" }).click()
  await page.getByPlaceholder("you@example.com").fill(user.email)
  await page.getByPlaceholder(/Create a password/).fill(user.password)
  await page.getByText("Sign Up", { exact: true }).last().click()
  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), { timeout: 30_000 })
}

/**
 * Answers every chat turn at the browser: the frames below are the ones the
 * resume-replay transport parses (`start`/`text-delta`/`data-turn-complete`),
 * so the panel's own completion handling is what runs.
 *
 * A prompt containing a marker in `stop` streams without ever finishing, so the
 * spec can press Stop and get a genuinely user-stopped turn.
 */
async function patchTurns(page: Page, markers: TurnPatch): Promise<void> {
  await page.addInitScript(
    ({ markers, chatPost }) => {
      const originalFetch = window.fetch.bind(window)
      const encoder = new TextEncoder()
      const frame = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`
      const reply = (messageId: string, text: string, turnId: string, done: boolean) => {
        const frames = [
          frame({ type: "start", messageId }),
          frame({ type: "start-step" }),
          frame({ type: "text-start", id: `${messageId}-t` }),
          ...text.split(" ").map((word, index) =>
            frame({
              type: "text-delta",
              id: `${messageId}-t`,
              delta: index === 0 ? word : ` ${word}`,
            }),
          ),
          frame({ type: "text-end", id: `${messageId}-t` }),
          frame({ type: "finish-step" }),
        ]
        if (done) {
          frames.push(
            frame({
              type: "data-turn-complete",
              data: { turnId, status: "completed", lastSeq: 1, completedAt: Date.now() },
            }),
            frame({ type: "finish", finishReason: "stop" }),
          )
        }
        return frames
      }

      /** Spreads the frames out so the panel really renders a streaming turn. */
      const stream = (frames: string[], gapMs: number, onEnd?: () => void) =>
        new Response(
          new ReadableStream({
            start(controller) {
              let index = 0
              let timer: ReturnType<typeof setInterval> | null = null
              const push = () => {
                if (index >= frames.length) {
                  if (timer) clearInterval(timer)
                  timer = null
                  try {
                    controller.close()
                  } catch {
                    // already cancelled by Stop
                  }
                  onEnd?.()
                  return
                }
                controller.enqueue(encoder.encode(frames[index]))
                index += 1
              }
              push()
              if (gapMs > 0) timer = setInterval(push, gapMs)
            },
            cancel() {
              // The panel's Stop aborts the fetch: nothing else to close.
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              "X-Turn-Id": "turn_qa662",
              "X-Turn-Status": "active",
              "Access-Control-Expose-Headers": "X-Turn-Id, X-Last-Seq, X-Turn-Status",
            },
          },
        )

      const patched = async (input: any, init?: RequestInit): Promise<Response> => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
        const url = new URL(rawUrl, window.location.href)
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
        if (method === "POST" && new RegExp(chatPost).test(url.pathname)) {
          const body = typeof init?.body === "string" ? init.body : ""
          const endless = markers.stop.some((marker) => body.includes(marker))
          if (endless) return stream(reply("msg_qa662_stop", "working on it", "turn_stop", false), 120)
          return stream(reply("msg_qa662_ok", markers.complete.join(" "), "turn_ok", true), 90)
        }
        return originalFetch(input, init)
      }
      window.fetch = patched as typeof window.fetch
    },
    { markers, chatPost: CHAT_POST.source },
  )
}

/** `/sign-up?…` redirects to `/sign-in` and keeps the query, as the site does. */
async function signUpFromPricingLink(page: Page, user: TestUser, query: string): Promise<void> {
  await markSignupAsE2e(page)
  await page.goto(`/sign-up?${query}`)
  await submitSignUp(page, user)
}

/** Onboarding → type an idea → Start building. Returns when the agent opens. */
async function startFirstBuild(page: Page, user: TestUser, idea: string): Promise<void> {
  expect(await onboardToBuildPrompt(page, user.name)).toBe(true)
  const input = buildPromptInput(page)
  await expect(input).toBeVisible({ timeout: 60_000 })
  await input.fill(idea)
  await page.getByText("Start building", { exact: true }).click()
  await page.waitForURL(/\/agent(\?|$)/, { timeout: 120_000 })
}

/**
 * The API origin. Same-origin on a hosted environment; a separate port when the
 * spec runs against a locally booted cloud-mode stack (`E2E_API_URL`).
 */
function apiBase(page: Page): string {
  return process.env.E2E_API_URL ?? new URL(page.url()).origin
}

/** The account's own copy of the sign-up intent, straight from the API. */
async function serverIntent(page: Page): Promise<any> {
  const res = await page.request.get(`${apiBase(page)}${INTENT_GET}`)
  expect(res.ok(), `GET ${INTENT_GET} → ${res.status()}`).toBe(true)
  const body = (await res.json()) as { data?: { intent?: unknown } }
  return body.data?.intent ?? null
}

const OFFER_CARD = '[data-testid="trial-offer-card"]'
const TURN_GET = /\/api\/(?:workspaces|projects)\/[^/]+\/chat\/[^/]+\/turn(\?|$)/

/**
 * Serves the transcript a real finished turn leaves behind: a prompt row and an
 * assistant row stamped `data-turn-timing` with a `completedAt`, which is how
 * history says "this turn finished" on a reload (the same marker the live
 * stream's `data-turn-complete` writes).
 */
async function serveFinishedTranscript(page: Page): Promise<void> {
  await page.route(MESSAGES_GET, async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue()
    const sessionId = new URL(route.request().url()).searchParams.get("sessionId") ?? "qa662"
    const now = Date.now()
    const row = (id: string, role: string, text: string, createdAt: number, parts: unknown[]) => ({
      id,
      sessionId,
      role,
      content: text,
      parts: JSON.stringify(parts),
      createdAt,
    })
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        items: [
          row("m-qa662-reply", "assistant", "Here is your booking page.", now, [
            { type: "text", text: "Here is your booking page." },
            { type: "data-turn-timing", data: { completedAt: now } },
          ]),
          row("m-qa662-prompt", "user", BUSINESS_IDEA, now - 1, [
            { type: "text", text: BUSINESS_IDEA },
          ]),
        ],
        total: 2,
      }),
    })
  })
  await page.route(TURN_GET, async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "completed", turnId: "turn_ok" }),
    })
  })
}

test.describe("SHO-662 trial at the end of the first build", () => {
  test.describe.configure({ mode: "serial" })

  test("AC1/AC5/AC6: a business trial sign-up builds first, is offered its trial, and Back from Checkout lands on plain billing", async ({ page, context }) => {
    const user = makeTestUser("TrialOffer")
    const checkouts: Array<Record<string, unknown>> = []

    await patchTurns(page, { complete: ["Your salon booking page is live."], stop: [] })
    await signUpFromPricingLink(page, user, "plan=business&trial=1")

    // The build starts by itself: no checkout in front of it.
    await startFirstBuild(page, user, BUSINESS_IDEA)
    await expect(page).toHaveURL(/chatSessionId=/)

    // The server kept exactly { plan, trial } and dropped the prompt.
    await expect
      .poll(async () => await serverIntent(page), { timeout: 30_000 })
      .toEqual({ plan: "business", trial: true })

    // AC1: the offer appears once the turn finishes, with the carried plan.
    const card = page.locator(OFFER_CARD)
    await expect(card).toBeVisible({ timeout: 120_000 })
    await expect(card).toContainText("Your first build is done")
    await expect(card).toContainText("7-day free trial of Business")

    // AC5: on this trial-eligible account each card has one primary action.
    const billingPage = await context.newPage()
    await billingPage.goto("/billing")
    const basicCard = billingPage.getByTestId("plan-card-basic")
    const businessCard = billingPage.getByTestId("plan-card-business")
    await expect(basicCard.getByText("Start 7-day free trial")).toHaveCount(1)
    await expect(basicCard.getByTestId("plan-basic-pay-now")).toBeVisible()
    await expect(basicCard.getByText("Get Basic")).toHaveCount(0)
    await expect(businessCard.getByText("Start 7-day free trial")).toHaveCount(1)
    await expect(businessCard.getByTestId("plan-business-pay-now")).toBeVisible()
    await expect(businessCard.getByText("Upgrade to Business")).toHaveCount(0)
    await billingPage.close()

    // Strip any Checkout to a URL we control: the request is what is asserted.
    await page.route(CHECKOUT_POST, async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue()
      checkouts.push(route.request().postDataJSON() as Record<string, unknown>)
      const origin = new URL(page.url()).origin
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ url: `${origin}/qa662-checkout-stub` }),
      })
    })

    // AC1: the trial is what the card starts — Business, trial, $0 session.
    await card.getByText("Start 7-day free trial").click()
    await page.waitForURL(/\/billing\?trial=business/, { timeout: 60_000 })
    await expect.poll(() => checkouts.length, { timeout: 60_000 }).toBe(1)
    expect(checkouts[0]).toMatchObject({ planId: "business", trial: true })

    // AC6: Checkout → Back lands on billing with no query, and does not re-fire.
    await page.waitForURL(/qa662-checkout-stub/, { timeout: 60_000 })
    await page.goBack()
    await page.waitForURL(/\/billing(\?|$)/, { timeout: 60_000 })
    expect(new URL(page.url()).search).toBe("")
    await page.waitForTimeout(4_000)
    expect(checkouts.length).toBe(1)

    // The offer is spent: reload leaves no card behind.
    expect(await serverIntent(page)).toBeNull()
  })

  test("AC3: a stopped first build is not a finished build — no offer card", async ({ page }) => {
    const user = makeTestUser("TrialStopped")

    await patchTurns(page, { complete: ["never used"], stop: [STOPPED_IDEA] })
    await signUpFromPricingLink(page, user, "plan=basic&trial=1")
    await startFirstBuild(page, user, STOPPED_IDEA)

    // The turn is still streaming: the card must not be up yet.
    await expect(page.locator(OFFER_CARD)).toHaveCount(0)
    const stop = page.locator('[data-testid="stop-streaming"], [aria-label="Stop"]').first()
    await stop.click({ timeout: 60_000 })

    // A stopped turn is not a finished first build, now or after a reload.
    await page.waitForTimeout(5_000)
    await expect(page.locator(OFFER_CARD)).toHaveCount(0)
    await page.reload()
    await page.waitForTimeout(5_000)
    await expect(page.locator(OFFER_CARD)).toHaveCount(0)
  })

  test("AC3: the card is only in onboarding's session, and \"Not now\" clears it for good", async ({ page }) => {
    const user = makeTestUser("TrialDismiss")
    const sessionUrl = { value: "" }

    await patchTurns(page, { complete: ["Here is your booking page."], stop: [] })
    await signUpFromPricingLink(page, user, "plan=business&trial=1")
    await startFirstBuild(page, user, BUSINESS_IDEA)
    sessionUrl.value = page.url()

    const card = page.locator(OFFER_CARD)
    await expect(card).toBeVisible({ timeout: 120_000 })

    // A reload reads the same finished turn from history (the marker a real
    // turn writes), so the offer survives it until it is acted on.
    await serveFinishedTranscript(page)

    // Another chat session has no offer, even after a turn of its own finishes.
    const workspaceId = await page.evaluate(() => window.localStorage.getItem("shogo:active-workspace-id"))
    expect(workspaceId, "the app knows its active workspace").toBeTruthy()
    const created = await page.request.post(`${apiBase(page)}/api/workspaces/${workspaceId}/sessions`, {
      data: { inferredName: "qa662 other session" },
    })
    expect(created.ok(), `create session → ${created.status()}`).toBe(true)
    const otherSessionId = ((await created.json()) as { session?: { id?: string } }).session?.id
    expect(otherSessionId).toBeTruthy()

    await page.goto(`/agent?chatSessionId=${otherSessionId}`)
    const composer = page.locator('[data-testid$="composer-input"]').first()
    await expect(composer).toBeVisible({ timeout: 60_000 })
    await composer.fill(OTHER_SESSION_MESSAGE)
    await composer.press("Enter")
    await page.waitForTimeout(8_000)
    await expect(page.locator(OFFER_CARD)).toHaveCount(0)

    // Back in onboarding's session the offer is still owed.
    await page.goto(sessionUrl.value)
    await expect(card).toBeVisible({ timeout: 120_000 })

    // "Not now" removes it for good: here, after a reload, and on the account.
    await card.getByText("Not now").click()
    await expect(page.locator(OFFER_CARD)).toHaveCount(0)
    await expect.poll(async () => await serverIntent(page), { timeout: 30_000 }).toBeNull()

    await page.reload()
    await page.waitForTimeout(6_000)
    await expect(page.locator(OFFER_CARD)).toHaveCount(0)
  })
})
