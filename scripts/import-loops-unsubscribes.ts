// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One-off: copy unsubscribes from a Loops export into `lifecycleEmailOptOutAt`
 * before the Loops account is closed.
 *
 *   bun scripts/import-loops-unsubscribes.ts unsubscribed.txt          # dry run
 *   bun scripts/import-loops-unsubscribes.ts unsubscribed.txt --apply
 *
 * The file holds one email address per line. Accounts on a paid plan are
 * skipped: the app marked them unsubscribed in Loops itself on upgrade, so the
 * flag says nothing about what they asked for.
 */
import { readFileSync } from 'node:fs'
import { prisma } from '../apps/api/src/lib/prisma'
import { getEffectivePlanId } from '../apps/api/src/services/billing.service'

const [file, flag] = process.argv.slice(2)
if (!file) throw new Error('usage: import-loops-unsubscribes.ts <emails.txt> [--apply]')

const emails = readFileSync(file, 'utf8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line.includes('@'))

const counts = { optOut: 0, paid: 0, unknown: 0 }
for (const email of emails) {
  const user = await prisma.user.findFirst({
    where: { email: email.toLowerCase() },
    select: { id: true, members: { select: { workspaceId: true } } },
  })
  if (!user) {
    counts.unknown += 1
    continue
  }
  const workspaces = user.members.flatMap((m) => (m.workspaceId ? [m.workspaceId] : []))
  const plans = await Promise.all(workspaces.map((id) => getEffectivePlanId(id)))
  if (plans.some((plan) => plan !== 'free')) {
    counts.paid += 1
    continue
  }
  counts.optOut += 1
  if (flag === '--apply') {
    await prisma.user.updateMany({
      where: { id: user.id, lifecycleEmailOptOutAt: null },
      data: { lifecycleEmailOptOutAt: new Date() },
    })
  }
}
console.log(flag === '--apply' ? 'applied' : 'dry run', counts)
await prisma.$disconnect()
