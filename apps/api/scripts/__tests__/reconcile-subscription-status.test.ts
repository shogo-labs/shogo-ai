// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-686 — the reconcile run has to catch the rows the old period read wrote.
 *
 * Every webhook and checkout path read `current_period_end` off the subscription
 * (which Stripe removed in `2025-03-31.basil`) and fell back to `now + 30 days`,
 * so an annual row was stored with a one-month period and a monthly row had its
 * renewal date moved on every update. The dry run must list exactly those rows
 * and write nothing; `--apply` must write the item's real period and the price's
 * interval.
 */

import { describe, expect, test } from 'bun:test'
import {
  planRowReconcile,
  reconcileSubscriptions,
  type ReconcileRow,
} from '../reconcile-subscription-status'
import cloverEvent from '../../src/__tests__/fixtures/stripe/customer.subscription.updated.clover.json'

const cloverSub = cloverEvent.data.object as any

/** The licensed (annual) item — the only place clover puts the period. */
const licensedItem = (cloverSub.items.data as any[]).find((i) => i.price?.recurring?.usage_type === 'licensed')!
const REAL_START = new Date(licensedItem.current_period_start * 1000)
const REAL_END = new Date(licensedItem.current_period_end * 1000)
/** What the bug wrote: `now + 30 days` from the period start (2027-01-02). */
const WRONG_END = new Date(REAL_START.getTime() + 30 * 24 * 60 * 60 * 1000)

function subscriptionRow(overrides: Partial<ReconcileRow> = {}): ReconcileRow & { stripeSubscriptionId: string } {
  return {
    id: 'row_1',
    workspaceId: 'ws_01HQ8Z9r4mB2c7Yd6tKpVnXe',
    planId: 'business',
    status: 'active',
    billingInterval: 'monthly',
    currentPeriodStart: REAL_START,
    currentPeriodEnd: WRONG_END,
    stripeSubscriptionId: 'sub_1UiTWkAp5PDuxitpQq3cB1rL',
    ...overrides,
  }
}

function fakeDb(rows: any[], instanceRows: any[] = []) {
  const writes: Array<{ table: string; args: any }> = []
  return {
    writes,
    db: {
      subscription: {
        findMany: async () => rows,
        update: async (args: any) => {
          writes.push({ table: 'subscription', args })
          return args
        },
      },
      instanceSubscription: {
        findMany: async () => instanceRows,
        update: async (args: any) => {
          writes.push({ table: 'instance_subscription', args })
          return args
        },
      },
    },
  }
}

const stripeFor = (sub: any) => ({ subscriptions: { retrieve: async (_id: string) => sub } })

describe('planRowReconcile', () => {
  test('flags an annual row stored with a one-month period and a monthly interval', () => {
    const { status, billing } = planRowReconcile(subscriptionRow(), 'subscription', cloverSub)
    expect(status).toBeNull()
    expect(billing).toMatchObject({
      id: 'row_1',
      planId: 'business',
      intervalFrom: 'monthly',
      intervalTo: 'annual',
      periodEndFrom: WRONG_END.toISOString(),
      periodEndTo: REAL_END.toISOString(),
    })
  })

  test('leaves a correct row alone', () => {
    const row = subscriptionRow({
      billingInterval: 'annual',
      currentPeriodStart: REAL_START,
      currentPeriodEnd: REAL_END,
    })
    expect(planRowReconcile(row, 'subscription', cloverSub)).toEqual({ status: null, billing: null })
  })

  test('never overwrites the stored period with a derived one', () => {
    const noPeriod = { id: 'sub_x', status: 'active', items: { data: [] } }
    const { billing } = planRowReconcile(
      subscriptionRow({ billingInterval: 'annual', currentPeriodEnd: REAL_END }),
      'subscription',
      noPeriod as any,
    )
    expect(billing).toBeNull()
  })
})

describe('reconcileSubscriptions', () => {
  test('dry run lists the mismatch and writes nothing', async () => {
    const { db, writes } = fakeDb([subscriptionRow()])
    const lines: string[] = []
    const summary = await reconcileSubscriptions({
      stripe: stripeFor(cloverSub),
      db: db as any,
      log: (l) => lines.push(l),
    })

    expect(summary.checked).toBe(1)
    expect(summary.billingChanges).toHaveLength(1)
    expect(summary.billingChanges[0].periodEndTo).toBe(REAL_END.toISOString())
    expect(writes).toHaveLength(0)
    expect(lines.join('\n')).toContain('dry run')
  })

  test('--apply writes the item period and the price interval', async () => {
    const { db, writes } = fakeDb([subscriptionRow()])
    const summary = await reconcileSubscriptions({
      stripe: stripeFor(cloverSub),
      db: db as any,
      apply: true,
      log: () => {},
    })

    expect(summary.billingChanges).toHaveLength(1)
    expect(writes).toHaveLength(1)
    expect(writes[0]).toEqual({
      table: 'subscription',
      args: {
        where: { id: 'row_1' },
        data: {
          billingInterval: 'annual',
          currentPeriodStart: REAL_START,
          currentPeriodEnd: REAL_END,
        },
      },
    })
  })

  test('backfills InstanceSubscription rows through the same helper', async () => {
    const { db, writes } = fakeDb(
      [],
      [
        {
          id: 'isub_1',
          workspaceId: 'ws_instance',
          instanceSize: 'large',
          status: 'active',
          billingInterval: 'monthly',
          currentPeriodStart: REAL_START,
          currentPeriodEnd: WRONG_END,
          stripeSubscriptionId: 'sub_instance',
        },
      ],
    )
    const summary = await reconcileSubscriptions({
      stripe: stripeFor(cloverSub),
      db: db as any,
      apply: true,
      log: () => {},
    })

    expect(summary.billingChanges).toHaveLength(1)
    expect(summary.billingChanges[0]).toMatchObject({ table: 'instance_subscription', planId: 'large' })
    expect(writes[0].table).toBe('instance_subscription')
    expect(writes[0].args.data.currentPeriodEnd).toEqual(REAL_END)
  })

  test('a canceled subscription in Stripe still moves the row status', async () => {
    const { db, writes } = fakeDb([subscriptionRow()])
    const summary = await reconcileSubscriptions({
      stripe: stripeFor({ ...cloverSub, status: 'canceled' }),
      db: db as any,
      apply: true,
      log: () => {},
    })

    expect(summary.statusChanges).toEqual([
      expect.objectContaining({ id: 'row_1', from: 'active', to: 'canceled' }),
    ])
    expect(writes[0].args.data).toMatchObject({ status: 'canceled', cancelAtPeriodEnd: false })
  })
})
