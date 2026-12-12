// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one place a plan price is turned into money a buyer recognises
 * (SHO-709).
 *
 * `GET /api/billing/regional-pricing` converts our USD list prices at Stripe's
 * fee-inclusive FX rate, so its numbers are what Checkout will present. Every
 * plan surface — the billing page's cards, the new-workspace page, the plan
 * comparison rows, the billing summary — reads the same response through this
 * hook and prints it with one formatter, so a surface can no longer show USD
 * (or a cheaper converted figure) while the others show the real local price.
 *
 * A USD visitor gets exactly what those screens showed before: `$8`.
 */

import { useEffect, useMemo, useState } from 'react'
import { useDomainHttp } from '../contexts/domain'
import { api, type RegionalIntroOffer, type RegionalPricingResponse } from './api'
import { formatCurrencyPrice, formatUsd } from './billing-config'

/**
 * The `~` says "this is a conversion" — Stripe prices the presentment amount
 * itself (it can round to a price point and the rate moves before the next
 * renewal), so an exact figure would be a promise we cannot keep.
 */
export function formatRegionalPrice(
  usd: number,
  pricing: RegionalPricingResponse | null | undefined,
): string {
  if (!pricing?.currency?.code || pricing.currency.code === 'USD') return formatUsd(usd)
  const rate = typeof pricing.rate === 'number' && pricing.rate > 0 ? pricing.rate : 1
  return `~${formatCurrencyPrice(usd * rate, pricing.currency)}`
}

/**
 * One fetch for the whole app. Billing, new-workspace, the plan rows and the
 * summary card all mount on the same session, and the response only changes
 * when the FX cache does (24h), so there is no reason to ask four times.
 */
let cache: RegionalPricingResponse | null = null
let inflight: Promise<RegionalPricingResponse | null> | null = null

type Http = ReturnType<typeof useDomainHttp>

function loadRegionalPricing(http: Http): Promise<RegionalPricingResponse | null> {
  if (cache) return Promise.resolve(cache)
  if (!inflight) {
    inflight = api
      .getRegionalPricing(http)
      .then((data) => {
        if (data?.currency?.code) cache = data
        return data ?? null
      })
      .catch(() => null)
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

export interface RegionalPricing {
  /** The raw response; `null` until it arrives (or if the API is unreachable). */
  pricing: RegionalPricingResponse | null
  /**
   * True only when the buyer is quoted in a currency other than USD. Every
   * surface that says "prices shown in <currency>" or offers a converted
   * figure gates on this, so a USD visitor sees the page exactly as before
   * (which is why the response is remembered for USD too — see the doc above).
   */
  isLocalCurrency: boolean
  /** A plan price in the buyer's currency, or `$x` for a USD visitor. */
  formatPrice: (usd: number) => string
  /** Country-driven copy to show before Checkout; `null` when there is none. */
  recurringCardWarning: string | null
  /**
   * The paid intro offers this country may buy (today: the India-only ₹99 first
   * month). Empty where there is none, so an offer surface renders from server
   * data instead of a price the app guessed.
   */
  offers: RegionalIntroOffer[]
  /** The offer with this key, or null when it is not sold here. */
  offer: (key: string) => RegionalIntroOffer | null
}

export function useRegionalPricing(): RegionalPricing {
  const http = useDomainHttp()
  const [pricing, setPricing] = useState<RegionalPricingResponse | null>(cache)

  useEffect(() => {
    let cancelled = false
    loadRegionalPricing(http)
      .then((data) => {
        if (!cancelled && data) setPricing(data)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [http])

  return useMemo(() => {
    const offers = pricing?.offers ?? []
    return {
      pricing,
      isLocalCurrency: !!pricing?.currency?.code && pricing.currency.code !== 'USD',
      formatPrice: (usd: number) => formatRegionalPrice(usd, pricing),
      recurringCardWarning: pricing?.notices?.recurringCardWarning ?? null,
      offers,
      offer: (key: string) => offers.find((o) => o.key === key) ?? null,
    }
  }, [pricing])
}

export function _resetRegionalPricingCacheForTests(): void {
  cache = null
  inflight = null
}
