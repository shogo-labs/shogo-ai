// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Restore overage holds that a defaulted invoice released (SHO-694).
 *
 * Before SHO-694, an `invoice.voided` / `invoice.marked_uncollectible` webhook
 * cleared the workspace's overage hold, so a defaulted $25 block let the
 * workspace run up another one. The webhook no longer releases the hold; this
 * script backfills the holds that were already dropped.
 *
 * It lists Stripe invoices with `metadata.kind = overage_block` and status
 * `open`, `void` or `uncollectible`, and for each wallet with **no** current
 * hold sets the hold to that workspace's newest such invoice through the routed
 * provision path (`setOverageHold`), so an EU-home wallet is written in its home
 * region.
 *
 * Idempotent: wallets that already hold an invoice are skipped, so a re-run
 * after `--apply` changes nothing.
 *
 * Usage:
 *   bun apps/api/scripts/restore-overage-holds.ts                 # dry run (default)
 *   bun apps/api/scripts/restore-overage-holds.ts --apply         # write the holds
 *   bun apps/api/scripts/restore-overage-holds.ts --apply --force # skip the region guard
 */

const PRIMARY_REGION = 'us-ashburn-1'

/** One overage_block invoice as the planner needs it. */
export interface OverageInvoice {
  id: string
  /** `open` | `void` | `uncollectible` */
  status: string
  /** `metadata.workspaceId`; null when the metadata is missing or malformed. */
  workspaceId: string | null
  amountUsd: number
  hostedInvoiceUrl: string | null
  /** Unix seconds; used to pick the newest invoice per workspace. */
  created: number
}

export interface OverageHoldPlan {
  workspaceId: string
  invoiceId: string
  amountUsd: number
  invoiceUrl: string | null
}

export interface WalletHoldState {
  workspaceId: string
  overageOutstandingInvoiceId: string | null
}

const HOLD_STATUSES = new Set(['open', 'void', 'uncollectible'])

/**
 * The holds this run would restore: one per wallet that has none, taken from
 * that workspace's newest open/void/uncollectible overage invoice. Wallets that
 * already hold an invoice, and invoices with no workspace, are skipped.
 */
export function planOverageHolds(
  invoices: OverageInvoice[],
  wallets: WalletHoldState[],
): OverageHoldPlan[] {
  const byWorkspace = new Map<string, WalletHoldState>()
  for (const wallet of wallets) byWorkspace.set(wallet.workspaceId, wallet)

  const newest = new Map<string, OverageInvoice>()
  for (const invoice of invoices) {
    if (!invoice.workspaceId || !HOLD_STATUSES.has(invoice.status)) continue
    if (!byWorkspace.has(invoice.workspaceId)) continue
    const current = newest.get(invoice.workspaceId)
    if (!current || invoice.created > current.created) newest.set(invoice.workspaceId, invoice)
  }

  const plans: OverageHoldPlan[] = []
  for (const [workspaceId, invoice] of newest) {
    const wallet = byWorkspace.get(workspaceId)
    if (!wallet || wallet.overageOutstandingInvoiceId) continue
    plans.push({
      workspaceId,
      invoiceId: invoice.id,
      amountUsd: invoice.amountUsd,
      invoiceUrl: invoice.hostedInvoiceUrl,
    })
  }
  return plans
}

export interface RestoreOverageHoldsDeps {
  apply: boolean
  /** Every candidate overage_block invoice, paged. */
  listInvoices: () => Promise<OverageInvoice[]>
  /** Current hold state for the given workspaces (missing rows are unknown wallets). */
  loadWallets: (workspaceIds: string[]) => Promise<WalletHoldState[]>
  /** Write one hold; returns false when the wallet already held one. */
  setHold: (hold: OverageHoldPlan) => Promise<boolean>
  log: (line: string) => void
}

export interface RestoreOverageHoldsResult {
  planned: OverageHoldPlan[]
  applied: number
}

export async function restoreOverageHolds(
  deps: RestoreOverageHoldsDeps,
): Promise<RestoreOverageHoldsResult> {
  const invoices = await deps.listInvoices()
  const workspaceIds = [...new Set(invoices.map((i) => i.workspaceId).filter((id): id is string => !!id))]
  const wallets = workspaceIds.length > 0 ? await deps.loadWallets(workspaceIds) : []
  const planned = planOverageHolds(invoices, wallets)

  deps.log(`[restore-overage-holds] mode=${deps.apply ? 'apply' : 'dry-run'}`)
  deps.log(`  candidate overage_block invoices: ${invoices.length}`)
  deps.log(`  wallets needing a hold: ${planned.length}`)

  let applied = 0
  for (const hold of planned) {
    if (!deps.apply) {
      deps.log(`  would hold ${hold.workspaceId} on ${hold.invoiceId} ($${hold.amountUsd.toFixed(2)})`)
      continue
    }
    const held = await deps.setHold(hold)
    deps.log(`  ${held ? 'held' : 'skipped (hold already set)'} ${hold.workspaceId} on ${hold.invoiceId}`)
    if (held) applied += 1
  }

  if (!deps.apply && planned.length > 0) {
    deps.log('\n[restore-overage-holds] dry run — re-run with --apply to write these holds.')
  }
  return { planned, applied }
}

interface StripeInvoiceLike {
  id?: string
  status?: string
  total?: number | null
  amount_due?: number | null
  created?: number
  hosted_invoice_url?: string | null
  metadata?: Record<string, string | undefined> | null
}

/** Convert a Stripe invoice into the planner's shape (cents → USD). */
export function toOverageInvoice(invoice: StripeInvoiceLike): OverageInvoice | null {
  if (!invoice?.id) return null
  const kind = invoice.metadata?.kind
  if (kind !== 'overage_block') return null
  const cents = typeof invoice.total === 'number'
    ? invoice.total
    : typeof invoice.amount_due === 'number'
      ? invoice.amount_due
      : 0
  return {
    id: invoice.id,
    status: invoice.status ?? 'open',
    workspaceId: invoice.metadata?.workspaceId ?? null,
    amountUsd: Math.round(cents) / 100,
    hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
    created: invoice.created ?? 0,
  }
}

async function listStripeOverageInvoices(stripe: any): Promise<OverageInvoice[]> {
  const out: OverageInvoice[] = []
  for (const status of HOLD_STATUSES) {
    let page: string | undefined
    do {
      const result = await stripe.invoices.search({
        query: `metadata['kind']:'overage_block' AND status:'${status}'`,
        limit: 100,
        ...(page ? { page } : {}),
      })
      for (const invoice of result?.data ?? []) {
        const parsed = toOverageInvoice(invoice as StripeInvoiceLike)
        if (parsed) out.push(parsed)
      }
      page = result?.has_more ? result.next_page : undefined
    } while (page)
  }
  return out
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const apply = args.has('--apply')
  const force = args.has('--force')

  const region = process.env.REGION_ID || null
  if (apply && region && region !== PRIMARY_REGION && !force) {
    console.error(
      `[restore-overage-holds] Refusing to apply: REGION_ID=${region} is not the primary ${PRIMARY_REGION}.\n` +
        'Run this against the US primary (the provision path routes each hold to its wallet\'s home region), ' +
        'or pass --force if you really mean to.',
    )
    process.exit(1)
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY
  if (!stripeKey) {
    console.error('[restore-overage-holds] STRIPE_SECRET_KEY is required to list overage invoices.')
    process.exit(1)
  }

  const { default: Stripe } = await import('stripe') as unknown as {
    default: new (key: string, opts?: unknown) => any
  }
  const stripe = new Stripe(stripeKey)
  const { prisma } = await import('../src/lib/prisma')
  const billing = await import('../src/services/billing.service')

  const result = await restoreOverageHolds({
    apply,
    listInvoices: () => listStripeOverageInvoices(stripe),
    loadWallets: async (workspaceIds) => {
      const rows = await prisma.usageWallet.findMany({
        where: { workspaceId: { in: workspaceIds } },
        select: { workspaceId: true, overageOutstandingInvoiceId: true },
      })
      return rows
    },
    setHold: (hold) => billing.setOverageHold(hold.workspaceId, {
      invoiceId: hold.invoiceId,
      amountUsd: hold.amountUsd,
      invoiceUrl: hold.invoiceUrl,
    }),
    log: (line) => console.log(line),
  })

  if (apply) console.log(`[restore-overage-holds] holds written: ${result.applied}`)
  process.exit(0)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[restore-overage-holds] failed:', err)
    process.exit(1)
  })
}
