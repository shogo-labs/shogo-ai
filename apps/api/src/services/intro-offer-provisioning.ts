// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Create the Stripe objects an intro offer needs, idempotently.
 *
 * The script (`scripts/create-india-intro-offer.ts`) is the operator's entry
 * point; this module is the part worth testing, so the tests drive it with a
 * fake Stripe client and never touch the network or a real account.
 *
 * Three rules, because this runs against a live business:
 *
 *  - **Reads unless asked to write.** Without `apply` it only reads: it prints
 *    exactly what would be created. Tests assert that nothing is created.
 *  - **Idempotent on a stable key.** The coupon has a fixed id, the product a
 *    fixed id, and each price a fixed `lookup_key` — the same keys checkout
 *    resolves at request time. Re-running is a no-op, as is two operators
 *    running it at once.
 *  - **Never edit what Stripe cannot edit.** Prices and coupons are immutable.
 *    A price with the right lookup key but a different amount is deactivated and
 *    replaced; a coupon whose amount disagrees is reported, not rewritten, so
 *    nobody "fixes" a discount silently.
 */

import type Stripe from 'stripe'
import {
  INTRO_OFFERS,
  introOfferCouponParams,
  introOfferPlans,
  type IntroOfferKey,
} from '../config/intro-offers'

/** The Stripe surface provisioning needs: read, then create or deactivate. */
export interface ProvisioningStripe {
  products: {
    retrieve(id: string): Promise<{ id: string; active?: boolean }>
    create(params: Stripe.ProductCreateParams): Promise<{ id: string }>
    update(id: string, params: Stripe.ProductUpdateParams): Promise<{ id: string }>
  }
  prices: {
    list(params: {
      lookup_keys: string[]
      active?: boolean
      limit?: number
    }): Promise<{ data: Array<{ id: string; unit_amount: number | null; currency: string; type: string; recurring?: { interval?: string } | null }> }>
    create(params: Stripe.PriceCreateParams): Promise<{ id: string }>
    update(id: string, params: Stripe.PriceUpdateParams): Promise<{ id: string }>
  }
  coupons: {
    retrieve(id: string): Promise<{
      id: string
      amount_off?: number | null
      currency?: string | null
      duration?: string
      duration_in_months?: number | null
      valid?: boolean
    }>
    create(params: Stripe.CouponCreateParams): Promise<{ id: string }>
  }
}

export type ProvisioningAction =
  | 'exists'
  | 'created'
  | 'would_create'
  | 'reactivated'
  | 'deactivated'
  | 'mismatch'

export interface ProvisionedPrice {
  plan: string
  lookupKey: string
  /** The id in Stripe, or the id that would be created. */
  priceId: string | null
  amountMinor: number
  currency: string
  action: ProvisioningAction
}

export interface ProvisionIntroOfferReport {
  offer: IntroOfferKey
  /** False for a dry run: nothing was written. */
  applied: boolean
  product: { id: string | null; action: ProvisioningAction } | null
  prices: ProvisionedPrice[]
  coupon: { id: string; action: ProvisioningAction } | null
  /** Operator-facing lines, in the order they happened. */
  log: string[]
}

function isMissing(err: any): boolean {
  return err?.code === 'resource_missing' || err?.statusCode === 404 || err?.raw?.code === 'resource_missing'
}

/**
 * Provision one offer. `apply: false` is a dry run: reads only, no writes.
 *
 * Returns what it found and did, so the CLI can print it and the tests can
 * assert on it without scraping stdout.
 */
export async function provisionIntroOffer(
  stripe: ProvisioningStripe,
  options: { offer: IntroOfferKey; apply: boolean },
): Promise<ProvisionIntroOfferReport> {
  const { offer, apply } = options
  const spec = INTRO_OFFERS[offer]
  const log: string[] = []
  const report: ProvisionIntroOfferReport = {
    offer,
    applied: apply,
    product: null,
    prices: [],
    coupon: null,
    log,
  }

  let productId: string | null = null
  if (spec.product) {
    try {
      const existing = await stripe.products.retrieve(spec.product.id)
      productId = existing.id
      if (existing.active === false) {
        log.push(`product ${existing.id}: inactive, reactivating`)
        if (apply) await stripe.products.update(existing.id, { active: true })
        report.product = { id: existing.id, action: apply ? 'reactivated' : 'would_create' }
      } else {
        log.push(`product ${existing.id}: exists`)
        report.product = { id: existing.id, action: 'exists' }
      }
    } catch (err: any) {
      if (!isMissing(err)) throw err
      log.push(`product ${spec.product.id}: creating ${spec.product.name}`)
      productId = apply
        ? (await stripe.products.create({ id: spec.product.id, name: spec.product.name })).id
        : spec.product.id
      report.product = { id: productId, action: apply ? 'created' : 'would_create' }
    }
  }

  for (const plan of introOfferPlans(offer)) {
    const lookupKey = spec.priceLookupKey[plan]
    if (!lookupKey) continue
    const amountMinor = spec.plans[plan]!.renewalMinor
    const found = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 10 })
    const matching = found.data.find(
      (price) =>
        price.unit_amount === amountMinor &&
        price.currency === spec.currency &&
        price.type === 'recurring' &&
        price.recurring?.interval === 'month',
    )
    if (matching) {
      log.push(`price ${lookupKey}: exists as ${matching.id}`)
      report.prices.push({
        plan,
        lookupKey,
        priceId: matching.id,
        amountMinor,
        currency: spec.currency,
        action: 'exists',
      })
      continue
    }
    for (const stale of found.data) {
      log.push(`price ${lookupKey}: ${stale.id} does not match the current price; deactivating`)
      if (apply) await stripe.prices.update(stale.id, { active: false })
    }
    log.push(`price ${lookupKey}: ${apply ? 'creating' : 'would create'} ${amountMinor} ${spec.currency}/month`)
    if (!apply) {
      report.prices.push({
        plan,
        lookupKey,
        priceId: null,
        amountMinor,
        currency: spec.currency,
        action: 'would_create',
      })
      continue
    }
    if (!productId) throw new Error(`${offer} needs a product to create its price`)
    const created = await stripe.prices.create({
      product: productId,
      currency: spec.currency,
      unit_amount: amountMinor,
      recurring: { interval: 'month' },
      lookup_key: lookupKey,
      nickname: `${spec.product?.name ?? offer} monthly`,
      metadata: { offer },
    })
    report.prices.push({
      plan,
      lookupKey,
      priceId: created.id,
      amountMinor,
      currency: spec.currency,
      action: 'created',
    })
  }

  const couponParams = introOfferCouponParams(offer) as Stripe.CouponCreateParams
  try {
    const existing = await stripe.coupons.retrieve(spec.couponId)
    const matches =
      existing.amount_off === couponParams.amount_off &&
      existing.currency === couponParams.currency &&
      existing.duration === couponParams.duration &&
      (existing.duration !== 'repeating' || existing.duration_in_months === couponParams.duration_in_months)
    if (matches && existing.valid !== false) {
      log.push(`coupon ${spec.couponId}: exists`)
      report.coupon = { id: existing.id, action: 'exists' }
    } else {
      // Coupons cannot be edited. Say so instead of pretending the discount is right.
      log.push(
        `coupon ${spec.couponId}: exists but does not match (${couponParams.amount_off} ${couponParams.currency} ${couponParams.duration}). Delete it in Stripe and re-run.`,
      )
      report.coupon = { id: existing.id, action: 'mismatch' }
    }
  } catch (err: any) {
    if (!isMissing(err)) throw err
    log.push(
      `coupon ${spec.couponId}: ${apply ? 'creating' : 'would create'} ${couponParams.amount_off} ${couponParams.currency} ${couponParams.duration}`,
    )
    report.coupon = apply
      ? { id: (await stripe.coupons.create(couponParams)).id, action: 'created' }
      : { id: spec.couponId, action: 'would_create' }
  }

  return report
}
