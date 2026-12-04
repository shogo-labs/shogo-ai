// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-687 AC6 — the duplicate-subscription sweep's dry run.
 *
 * The sweep is what finds the workspaces already paying twice from before the
 * guard existed (`9873c02d` was one). Its dry run must be exactly that: a
 * report. This drives the script's own `findDuplicates` with a Stripe fake and
 * a seeded row set, and proves it (a) lists a workspace with two live
 * subscriptions with their ids, customers, plans, amounts and dates, (b) says
 * which one the DB row tracks, and (c) mutates nothing at all.
 *
 * Run: bun test apps/api/src/__tests__/sho687-duplicate-subscription-sweep.test.ts
 */
import { describe, expect, test } from 'bun:test'
import {
  findDuplicates,
  findDuplicateWorkspaces,
  type StripeSubscriptionLike,
  type TrackedRow,
} from '../../scripts/find-duplicate-subscriptions'

const DAY = 24 * 60 * 60
const NOW = Math.floor(Date.now() / 1000)

function subscription(over: Partial<StripeSubscriptionLike> & { id: string; created: number }): StripeSubscriptionLike {
  return {
    status: 'active',
    customer: 'cus_x',
    metadata: {},
    items: {
      data: [{ id: `si_${over.id}`, quantity: 1, price: { id: 'price_business_monthly', unit_amount: 1600 } }],
    },
    ...over,
  }
}

/** Stripe's list result, as the script pages it. */
function page(data: StripeSubscriptionLike[]) {
  return { data, has_more: false }
}

describe('SHO-687 the sweep reports a workspace paying twice', () => {
  test('the dry run lists both live subs, the tracked one, and writes nothing', async () => {
    const older = subscription({
      id: 'sub_older',
      customer: 'cus_old',
      created: NOW - 30 * DAY,
      items: {
        data: [{ id: 'si_o', quantity: 1, price: { id: 'price_basic_annual', unit_amount: 7800 } }],
      },
      metadata: { workspaceId: 'ws_dup', planId: 'basic' },
    })
    const newer = subscription({
      id: 'sub_newer',
      customer: 'cus_new',
      created: NOW - 2 * DAY,
      items: {
        data: [{ id: 'si_n', quantity: 2, price: { id: 'price_business_monthly', unit_amount: 1600 } }],
      },
      metadata: { workspaceId: 'ws_dup', planId: 'business' },
    })
    // A healthy workspace with one live sub must not be reported.
    const healthy = subscription({
      id: 'sub_fine',
      created: NOW - DAY,
      metadata: { workspaceId: 'ws_fine', planId: 'business' },
    })
    // And neither should subscriptions with no workspace to attribute them to.
    const untagged = subscription({ id: 'sub_untagged', created: NOW - DAY, metadata: {} })

    const rows: TrackedRow[] = [
      { workspaceId: 'ws_dup', stripeSubscriptionId: 'sub_older', planId: 'basic', status: 'active' },
      { workspaceId: 'ws_fine', stripeSubscriptionId: 'sub_fine', planId: 'business', status: 'active' },
    ]

    const calls: string[] = []
    const stripe = {
      subscriptions: {
        list: async (params: any) => {
          calls.push(`list:${params?.status}`)
          return page([older, newer, healthy, untagged]) as any
        },
        // Anything below would be a write: the dry run must never reach them.
        cancel: async (id: string) => {
          calls.push(`cancel:${id}`)
          return { id }
        },
        retrieve: async (id: string) => {
          calls.push(`retrieve:${id}`)
          return {}
        },
      },
      invoices: {
        list: async (params: any) => {
          calls.push(`invoices.list:${params?.subscription}`)
          return { data: [] }
        },
      },
      refunds: {
        create: async (params: any) => {
          calls.push('refunds.create')
          return { id: 're_1' }
        },
      },
    }

    const duplicates = await findDuplicates({
      stripe: stripe as any,
      loadRows: async (workspaceIds) => rows.filter((row) => workspaceIds.includes(row.workspaceId)),
    })

    expect(duplicates).toHaveLength(1)
    const [workspace] = duplicates
    expect(workspace.workspaceId).toBe('ws_dup')
    expect(workspace.trackedSubscriptionId).toBe('sub_older')
    // Newest first, and the tracked flag is on the row's subscription.
    expect(workspace.subscriptions.map((s) => s.id)).toEqual(['sub_newer', 'sub_older'])
    expect(workspace.subscriptions.find((s) => s.id === 'sub_newer')).toMatchObject({
      customer: 'cus_new',
      plan: 'business',
      amountCents: 3200,
      tracked: false,
    })
    expect(workspace.subscriptions.find((s) => s.id === 'sub_older')).toMatchObject({
      customer: 'cus_old',
      plan: 'basic',
      amountCents: 7800,
      tracked: true,
    })

    // The dry run only read Stripe.
    expect(calls).toEqual(['list:all'])
  })

  test('a non-live subscription is not counted as a second plan', () => {
    const live = subscription({ id: 'sub_live', created: NOW - DAY, metadata: { workspaceId: 'ws' } })
    const dead = subscription({ id: 'sub_dead', created: NOW - 2 * DAY, status: 'canceled', metadata: { workspaceId: 'ws' } })
    const expired = subscription({ id: 'sub_exp', created: NOW - 3 * DAY, status: 'incomplete_expired', metadata: { workspaceId: 'ws' } })

    expect(findDuplicateWorkspaces([live, dead, expired], [])).toHaveLength(0)
    // `unpaid`, `incomplete` and `paused` are still money owed.
    const owed = subscription({ id: 'sub_owed', created: NOW - 4 * DAY, status: 'unpaid', metadata: { workspaceId: 'ws' } })
    expect(findDuplicateWorkspaces([live, owed], [])).toHaveLength(1)
  })

  test('a workspace with no DB row is reported (the row cannot name a winner)', () => {
    const a = subscription({ id: 'sub_a', created: NOW - DAY, metadata: { workspaceId: 'ws_orphan' } })
    const b = subscription({ id: 'sub_b', created: NOW - 2 * DAY, metadata: { workspaceId: 'ws_orphan' } })

    const [duplicate] = findDuplicateWorkspaces([a, b], [])
    expect(duplicate.trackedSubscriptionId).toBeNull()
    expect(duplicate.subscriptions.every((s) => s.tracked === false)).toBe(true)
  })
})
