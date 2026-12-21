# Billing runbook — overage eligibility and invoice holds (SHO-694)

Overage ("on-demand usage") is a **paid-account feature**. A workspace may spend
it only when every one of these holds, decided in one place
(`resolveOverageEligibility` in `apps/api/src/services/billing.service.ts`):

1. its Stripe subscription is `active` — `trialing` is not enough (a trial's
   first invoice is $0, so the overage block would be the card's first charge),
2. `Subscription.firstPaidAt` is set — a real (non-$0) invoice has been paid,
3. a payment method is on file (subscription default → customer
   `invoice_settings.default_payment_method`; cached per workspace for 10 min;
   a Stripe error fails closed),
4. no overage block is invoiced but unpaid.

A grant-only paid workspace (no subscription) keeps its capped behaviour
(`GRANT_ONLY_OVERAGE_HARD_LIMIT_USD`), and desktop (`SHOGO_LOCAL_MODE`) is
unlimited and never calls Stripe.

Refusals surface as `overage_requires_paid_plan` (reasons 1–3) or
`overage_payment_pending` (reason 4). The old `overage_requires_payment` string
is still recognised by clients but is no longer emitted.

## Turning overage on

`POST /api/billing/usage-based-pricing` returns **409**
`{ code: "overage_requires_paid_plan", reason, message }` when a workspace tries
to switch overage **on** while ineligible (`reason` is one of `trialing`,
`subscription_not_active`, `no_paid_invoice`, `no_payment_method`,
`unpaid_overage_invoice`). Turning it **off**, and editing the cap while it is
already on, are always allowed.

Existing wallets are not migrated: a trial's stored `overageEnabled = true`
simply reports `overageActive = false` (with `overageBlockedReason`) until the
account becomes eligible, then it works with no user action.

## A defaulted overage invoice keeps overage paused

`invoice.voided` and `invoice.marked_uncollectible` **do not** clear the hold
(`usage_wallets.overageOutstandingInvoiceId`). Releasing it would let a
defaulted block run up another one. `reconcileOutstandingOverage` (the
cross-region settle called from the balance preflight) clears the hold only when
Stripe reports the invoice `paid`.

An `uncollectible` invoice can still be paid in Stripe; that clears the hold
through `invoice.payment_succeeded` as before. A `void` invoice can never be
paid, so overage stays paused until a super-admin releases it:

```
POST /api/admin/workspaces/:workspaceId/overage/release
  body: { "invoiceId": "in_…" }   // optional; defaults to the current hold
```

It is super-admin only and deliberately not an agent tool. It logs the actor and
never marks the block as paid (the trust ladder does not advance).

## Restoring holds a default already released

Before SHO-694 the void/uncollectible webhook released the hold, so some
workspaces that defaulted on a block are currently spending overage again.
Backfill them with:

```
# dry run (default) — prints every wallet it would hold, changes nothing
bun apps/api/scripts/restore-overage-holds.ts

# write the holds
REGION_ID=us-ashburn-1 bun apps/api/scripts/restore-overage-holds.ts --apply
```

- It lists Stripe invoices with `metadata.kind = overage_block` and status
  `open`, `void` or `uncollectible`, takes each workspace's newest one, and
  holds it **only if the wallet has no current hold** — so re-running is a
  no-op.
- Writes go through the routed provision op (`setOverageHold`), so an EU-home
  wallet is written in its home region.
- The region guard refuses `--apply` outside `us-ashburn-1` unless `--force`.
- Run the dry run against staging before applying it to production; never run it
  from CI.
