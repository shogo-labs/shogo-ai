#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Create the Stripe objects the India-only intro offer needs.
 *
 *   bun scripts/create-india-intro-offer.ts             # dry run (test mode)
 *   bun scripts/create-india-intro-offer.ts --apply     # create / reactivate
 *
 * Three objects, each idempotent on the key checkout resolves:
 *
 *  1. The product `shogo_basic_india` — the INR plan's product, fixed id.
 *  2. The monthly price `india_basic_monthly_v1`: ₹699 (`unit_amount` 69900,
 *     `currency: 'inr'`, `recurring.interval: 'month'`). Checkout bills it and
 *     the ₹600-off-once coupon makes the first invoice ₹99.
 *  3. The coupon `india-intro-600-off-1mo`: `amount_off` ₹600, `duration:
 *     'once'`, `currency: 'inr'`, metadata `offer: india_intro`.
 *
 * Nothing here touches a live account unless the key in the environment is a
 * live key *and* `--live` is passed. The script never creates a price in the
 * wrong currency and never edits a price or coupon by hand: a mismatch is
 * reported, because Stripe has no edit for either.
 *
 * Test and live are separate runs: the coupon and price ids are the same, so a
 * test-mode run stamps over nothing in live (the two accounts are separate).
 */

import Stripe from 'stripe'
import { provisionIntroOffer } from '../apps/api/src/services/intro-offer-provisioning'

const OFFER = 'india_intro' as const

const apply = process.argv.includes('--apply')
const live = process.argv.includes('--live')

const key = process.env.STRIPE_SECRET_KEY
if (!key) {
  console.error('STRIPE_SECRET_KEY is not set')
  process.exit(1)
}
if (key.startsWith('sk_live_') && !live) {
  console.error('This looks like a live key. Re-run with --live to touch the live account.')
  process.exit(1)
}
if (!key.startsWith('sk_live_') && live) {
  console.error('--live was passed but the key is not a live key.')
  process.exit(1)
}

const stripe = new Stripe(key, { apiVersion: (process.env.STRIPE_API_VERSION ?? '2025-10-29.clover') as any })
const mode = key.startsWith('sk_live_') ? 'LIVE' : 'TEST'

async function main() {
  console.log(`[india-intro] ${mode}${apply ? '' : ' (dry run — pass --apply to write)'}`)
  const report = await provisionIntroOffer(stripe as any, { offer: OFFER, apply })
  for (const line of report.log) console.log(line)
  console.log('')
  console.log('product:', report.product ? `${report.product.id} (${report.product.action})` : '(none)')
  for (const price of report.prices) {
    console.log(
      `price ${price.lookupKey}: ${price.priceId ?? '(would be created)'} — ${price.amountMinor} ${price.currency}/month (${price.action})`,
    )
  }
  console.log('coupon:', report.coupon ? `${report.coupon.id} (${report.coupon.action})` : '(none)')
  if (report.coupon?.action === 'mismatch' || report.prices.some((p) => p.action === 'mismatch')) {
    process.exit(2)
  }
  if (!apply) console.log('\nNothing was written. Re-run with --apply.')
}

main().catch((err) => {
  console.error('[india-intro] failed:', err?.message ?? err)
  process.exit(1)
})
