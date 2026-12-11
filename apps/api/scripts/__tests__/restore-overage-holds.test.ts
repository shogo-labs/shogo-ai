// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-694 — `restore-overage-holds.ts`: the plan it builds and the guarantee
 * that a dry run changes nothing while `--apply` is idempotent.
 */
import { describe, expect, test } from 'bun:test'
import {
  planOverageHolds,
  restoreOverageHolds,
  toOverageInvoice,
  type OverageHoldPlan,
  type OverageInvoice,
  type WalletHoldState,
} from '../restore-overage-holds'

const invoice = (over: Partial<OverageInvoice> = {}): OverageInvoice => ({
  id: 'in_1',
  status: 'open',
  workspaceId: 'ws-1',
  amountUsd: 25,
  hostedInvoiceUrl: 'https://pay.stripe.test/in_1',
  created: 100,
  ...over,
})

describe('toOverageInvoice', () => {
  test('keeps overage_block invoices and converts cents to USD', () => {
    expect(toOverageInvoice({
      id: 'in_9',
      status: 'uncollectible',
      total: 2500,
      created: 42,
      hosted_invoice_url: 'https://pay.stripe.test/in_9',
      metadata: { kind: 'overage_block', workspaceId: 'ws-1' },
    })).toEqual({
      id: 'in_9',
      status: 'uncollectible',
      workspaceId: 'ws-1',
      amountUsd: 25,
      hostedInvoiceUrl: 'https://pay.stripe.test/in_9',
      created: 42,
    })
  })

  test('ignores every other invoice kind', () => {
    expect(toOverageInvoice({ id: 'in_1', metadata: { kind: 'subscription' } })).toBeNull()
    expect(toOverageInvoice({ metadata: { kind: 'overage_block' } })).toBeNull()
  })
})

describe('planOverageHolds', () => {
  test('holds the newest open/void/uncollectible invoice per wallet', () => {
    const invoices = [
      invoice({ id: 'in_old', created: 10 }),
      invoice({ id: 'in_new', status: 'uncollectible', created: 30, amountUsd: 30 }),
      invoice({ id: 'in_paid', status: 'paid', created: 99 }),
    ]
    expect(planOverageHolds(invoices, [{ workspaceId: 'ws-1', overageOutstandingInvoiceId: null }])).toEqual([
      { workspaceId: 'ws-1', invoiceId: 'in_new', amountUsd: 30, invoiceUrl: 'https://pay.stripe.test/in_1' },
    ])
  })

  test('skips a wallet that already holds an invoice (idempotent)', () => {
    expect(planOverageHolds(
      [invoice()],
      [{ workspaceId: 'ws-1', overageOutstandingInvoiceId: 'in_1' }],
    )).toEqual([])
  })

  test('skips invoices with no workspace and workspaces with no wallet', () => {
    expect(planOverageHolds(
      [invoice({ workspaceId: null }), invoice({ id: 'in_2', workspaceId: 'ws-missing' })],
      [{ workspaceId: 'ws-1', overageOutstandingInvoiceId: null }],
    )).toEqual([])
  })
})

describe('restoreOverageHolds', () => {
  const build = (apply: boolean, wallets: WalletHoldState[]) => {
    const logged: string[] = []
    const writes: OverageHoldPlan[] = []
    const deps = {
      apply,
      listInvoices: async () => [invoice()],
      loadWallets: async () => wallets,
      setHold: async (hold: OverageHoldPlan) => {
        writes.push(hold)
        return true
      },
      log: (line: string) => logged.push(line),
    }
    return { deps, logged, writes }
  }

  test('a dry run lists what it would hold and writes nothing', async () => {
    const { deps, logged, writes } = build(false, [{ workspaceId: 'ws-1', overageOutstandingInvoiceId: null }])
    const result = await restoreOverageHolds(deps)
    expect(result.applied).toBe(0)
    expect(result.planned).toHaveLength(1)
    expect(writes).toEqual([])
    expect(logged.join('\n')).toContain('would hold ws-1 on in_1')
    expect(logged.join('\n')).toContain('dry run')
  })

  test('--apply writes the hold once and is a no-op on a re-run', async () => {
    const first = build(true, [{ workspaceId: 'ws-1', overageOutstandingInvoiceId: null }])
    expect((await restoreOverageHolds(first.deps)).applied).toBe(1)
    expect(first.writes).toHaveLength(1)

    const second = build(true, [{ workspaceId: 'ws-1', overageOutstandingInvoiceId: 'in_1' }])
    expect((await restoreOverageHolds(second.deps)).applied).toBe(0)
    expect(second.writes).toEqual([])
  })
})
