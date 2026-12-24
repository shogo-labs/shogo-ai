// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * intro-offer-report.ts
 *
 * The readout for an intro offer: opens → paid → UPI vs card, per IST day, plus
 * the card trial it replaced over the same length of time before the window
 * (SHO-727). Same service the admin route uses
 * (`src/services/intro-offer-report.service.ts`), so the two cannot disagree.
 *
 * Usage:
 *   STRIPE_SECRET_KEY=sk_live_… DATABASE_URL=postgres://… \
 *   bun apps/api/scripts/intro-offer-report.ts \
 *     --offer india_intro --country IN --from 2026-12-13 --to 2026-12-26
 *
 * Both dates are inclusive IST calendar days. With no `--from`/`--to` it
 * reports the last 14 days ending yesterday, which is the two-week readout
 * Russell asked for.
 *
 * Read-only: it lists Checkout Sessions and reads attribution rows. It never
 * writes to Stripe or the database.
 */

import Stripe from 'stripe'
import { prisma } from '../src/lib/prisma'
import { STRIPE_API_VERSION } from '../src/lib/stripe-helpers'
import { introOfferReport, istDayWindow, type IntroOfferReport } from '../src/services/intro-offer-report.service'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

/** `YYYY-MM-DD`, `days` before the given day. */
function daysBefore(ymd: string, days: number): string {
  const start = new Date(`${ymd}T00:00:00Z`)
  start.setUTCDate(start.getUTCDate() - days)
  return start.toISOString().slice(0, 10)
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '—'
}

function print(report: IntroOfferReport): void {
  const { window, totals, daily, byEntry, baseline } = report
  console.log(
    `\n${window.offer} · ${window.country} · ${window.from.toISOString()} → ${window.to.toISOString()} (IST days)\n`,
  )
  console.log('day         opened  users  paid  upi  card  other  pay-rate')
  for (const row of daily) {
    console.log(
      [
        row.day.padEnd(11),
        String(row.opened).padStart(6),
        String(row.openedUsers).padStart(6),
        String(row.paid).padStart(5),
        String(row.paidBy.upi).padStart(4),
        String(row.paidBy.card).padStart(5),
        String(row.paidBy.other).padStart(6),
        pct(row.paid, row.opened).padStart(9),
      ].join(' '),
    )
  }
  console.log(
    [
      'TOTAL'.padEnd(11),
      String(totals.opened).padStart(6),
      String(totals.openedUsers).padStart(6),
      String(totals.paid).padStart(5),
      String(totals.paidBy.upi).padStart(4),
      String(totals.paidBy.card).padStart(5),
      String(totals.paidBy.other).padStart(6),
      pct(totals.paid, totals.opened).padStart(9),
    ].join(' '),
  )

  const entries = Object.entries(byEntry).sort((a, b) => b[1].opened - a[1].opened)
  if (entries.length) {
    console.log('\nby entry point')
    for (const [entry, row] of entries) {
      console.log(`  ${entry.padEnd(20)} ${String(row.opened).padStart(5)} opens  ${String(row.paid).padStart(4)} paid  ${pct(row.paid, row.opened).padStart(7)}`)
    }
  }

  const upiShare = pct(totals.paidBy.upi, totals.paid)
  console.log(`\nUPI share of the payments: ${upiShare}`)
  console.log(
    `Baseline (card trials from ${baseline.from.toISOString()} → ${baseline.to.toISOString()}): ` +
      `${baseline.opened} opened → ${baseline.trialStarted} started → ${baseline.paidAfterTrial} paid after trial` +
      ` (${pct(baseline.trialStarted, baseline.opened)} start rate, ${pct(baseline.paidAfterTrial, baseline.opened)} of opens paid)\n`,
  )
}

const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10)
const toYmd = arg('to') ?? daysBefore(today, 1)
const fromYmd = arg('from') ?? daysBefore(toYmd, 13)
const offer = arg('offer') ?? 'india_intro'
const country = (arg('country') ?? 'IN').toUpperCase()

if (!process.env.STRIPE_SECRET_KEY) {
  console.error('STRIPE_SECRET_KEY is required (live key for a production readout).')
  process.exit(1)
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION })

const report = await introOfferReport({
  stripe,
  prisma,
  offer,
  country,
  ...istDayWindow(fromYmd, toYmd),
})
print(report)
process.exit(0)
