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
  applyDuplicates,
  findDuplicates,
  findDuplicateWorkspaces,
  type CustomerOwner,
  type DuplicateWorkspace,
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
      loadRows: async ({ workspaceIds }) => rows.filter((row) => workspaceIds.includes(row.workspaceId)),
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

/**
 * QA round 1, F1: 13 of the 75 live subscriptions on prod carry no
 * `workspaceId` metadata — including the surviving subscription of the
 * 9873c02d case — so grouping on metadata alone reported "none" on the very day
 * the case was found. A subscription must resolve through the row that names
 * it, then through the row (or billing account) that names its customer.
 */
describe('SHO-687 the sweep attributes subscriptions that carry no metadata', () => {
  test('a sub with no metadata resolves through the row that names its subscription id', () => {
    const older = subscription({ id: 'sub_untagged_old', customer: 'cus_a', created: NOW - 3 * DAY, metadata: {} })
    const newer = subscription({ id: 'sub_tagged_new', customer: 'cus_b', created: NOW - DAY, metadata: { workspaceId: 'ws_dup' } })
    const rows: TrackedRow[] = [
      {
        workspaceId: 'ws_dup',
        stripeSubscriptionId: 'sub_untagged_old',
        stripeCustomerId: 'cus_a',
        planId: 'basic',
        status: 'active',
      },
    ]

    const [duplicate] = findDuplicateWorkspaces([older, newer], rows)
    expect(duplicate.workspaceId).toBe('ws_dup')
    expect(duplicate.subscriptions.map((s) => s.id)).toEqual(['sub_tagged_new', 'sub_untagged_old'])
    expect(duplicate.trackedSubscriptionId).toBe('sub_untagged_old')
  })

  test('the 9873c02d shape: two subs, no metadata, two customers, one workspace', () => {
    // The real case: Basic annual on `cus_VdX1…`, Business monthly 15 hours
    // later on `cus_VdlH…`, neither carrying `workspaceId`.
    const basic = subscription({
      id: 'sub_1UcFy3',
      customer: 'cus_VdX1',
      created: NOW - 30 * DAY,
      metadata: {},
      items: { data: [{ id: 'si_b', quantity: 1, price: { id: 'price_basic_annual', unit_amount: 7800 } }] },
    })
    const business = subscription({
      id: 'sub_1UcTlh',
      customer: 'cus_VdlH8',
      created: NOW - 2 * DAY,
      metadata: {},
      items: { data: [{ id: 'si_n', quantity: 1, price: { id: 'price_business_monthly', unit_amount: 1600 } }] },
    })
    // The row tracks the newer Business sub on its own customer.
    const rows: TrackedRow[] = [
      {
        workspaceId: 'ws_9873c02d',
        stripeSubscriptionId: 'sub_1UcTlh',
        stripeCustomerId: 'cus_VdlH8',
        planId: 'business',
        status: 'active',
      },
    ]
    // The older Basic sub's customer is only known to the billing account.
    const customerOwners: CustomerOwner[] = [
      { stripeCustomerId: 'cus_VdX1', workspaceId: 'ws_9873c02d' },
    ]

    const duplicates = findDuplicateWorkspaces([basic, business], rows, customerOwners)
    expect(duplicates).toHaveLength(1)
    expect(duplicates[0].workspaceId).toBe('ws_9873c02d')
    expect(duplicates[0].subscriptions.map((s) => s.id)).toEqual(['sub_1UcTlh', 'sub_1UcFy3'])
    expect(duplicates[0].trackedSubscriptionId).toBe('sub_1UcTlh')
  })

  test('the DB loader is asked for the ids and customers it needs to attribute', async () => {
    const seen: Array<{ workspaceIds: string[]; subscriptionIds: string[]; customerIds: string[] }> = []
    const stripe = {
      subscriptions: {
        list: async () => page([
          subscription({ id: 'sub_tagged', customer: 'cus_t', created: NOW - DAY, metadata: { workspaceId: 'ws' } }),
          subscription({ id: 'sub_bare', customer: 'cus_b', created: NOW - 2 * DAY, metadata: {} }),
        ]) as any,
      },
    }

    await findDuplicates({
      stripe: stripe as any,
      loadRows: async (query) => {
        seen.push(query)
        return []
      },
      loadCustomerOwners: async (customerIds) =>
        customerIds.includes('cus_b') ? [{ stripeCustomerId: 'cus_b', workspaceId: 'ws' }] : [],
    })

    expect(seen).toHaveLength(1)
    expect(seen[0].subscriptionIds).toEqual(['sub_tagged', 'sub_bare'])
    expect(seen[0].customerIds.sort()).toEqual(['cus_b', 'cus_t'])
    expect(seen[0].workspaceIds).toEqual(['ws'])
  })
})

/**
 * QA round 1, F1: `--apply` left the winner's row unwritten when the workspace
 * tracked nothing (`trackedSubscriptionId: null`) and stopped after the first
 * loser on a workspace with three live subscriptions.
 */
describe('SHO-687 --apply retires every extra and writes the winner', () => {
  function duplicateOf(over: Partial<DuplicateWorkspace> & { workspaceId: string }): DuplicateWorkspace {
    return {
      trackedSubscriptionId: null,
      trackedStatus: null,
      subscriptions: [],
      ...over,
    }
  }

  function sub(id: string, created: number, plan: string) {
    return { id, customer: `cus_${id}`, plan, amountCents: 1600, created, tracked: false }
  }

  function applyStripe() {
    const calls: string[] = []
    return {
      calls,
      stripe: {
        subscriptions: {
          retrieve: async (id: string) => {
            calls.push(`retrieve:${id}`)
            return {}
          },
          cancel: async (id: string) => {
            calls.push(`cancel:${id}`)
            return { id }
          },
        },
        invoices: {
          list: async () => {
            calls.push('invoices.list')
            return { data: [] }
          },
        },
        refunds: {
          create: async () => {
            calls.push('refunds.create')
            return { id: 're_1' }
          },
        },
      } as any,
    }
  }

  test('writes the winner even when the row tracked nothing, and retires every loser', async () => {
    const { stripe, calls } = applyStripe()
    const writes: Array<{ workspaceId: string; id: string; supersedes: string | null }> = []
    const notified: string[] = []

    await applyDuplicates({
      stripe,
      duplicates: [
        duplicateOf({
          workspaceId: 'ws_three',
          trackedSubscriptionId: null,
          subscriptions: [sub('sub_new', NOW, 'business'), sub('sub_mid', NOW - DAY, 'pro'), sub('sub_old', NOW - 2 * DAY, 'basic')],
        }),
      ],
      writeRow: async (workspaceId, id, supersedes) => {
        writes.push({ workspaceId, id, supersedes })
      },
      notify: async ({ workspaceId }) => {
        notified.push(workspaceId)
      },
    })

    // Both extras cancelled (not just the first), and the winner's row written.
    expect(calls.filter((c) => c.startsWith('cancel:'))).toEqual(['cancel:sub_mid', 'cancel:sub_old'])
    expect(writes).toEqual([{ workspaceId: 'ws_three', id: 'sub_new', supersedes: null }])
    expect(notified).toHaveLength(2)
  })

  test('passes the tracked sub as `supersedes` so a live row may be repointed, and does not rewrite a row already on the winner', async () => {
    const { stripe } = applyStripe()
    const writes: Array<{ id: string; supersedes: string | null }> = []

    await applyDuplicates({
      stripe,
      duplicates: [
        duplicateOf({
          workspaceId: 'ws_row_old',
          trackedSubscriptionId: 'sub_old',
          trackedStatus: 'active',
          subscriptions: [sub('sub_new', NOW, 'business'), sub('sub_old', NOW - DAY, 'basic')],
        }),
        duplicateOf({
          workspaceId: 'ws_row_new',
          trackedSubscriptionId: 'sub_new2',
          trackedStatus: 'active',
          subscriptions: [sub('sub_new2', NOW, 'business'), sub('sub_dead', NOW - DAY, 'basic')],
        }),
      ],
      writeRow: async (_workspaceId, id, supersedes) => {
        writes.push({ id, supersedes })
      },
      notify: async () => {},
    })

    // Only the workspace whose row was on the loser is repointed — and it names
    // the sub it is replacing, which `syncFromStripe` requires over a live row.
    expect(writes).toEqual([{ id: 'sub_new', supersedes: 'sub_old' }])
  })
})
