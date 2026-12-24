// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Map an OpenAI `safety_identifier` back to the user or workspace it was set
 * for (SHO-731). OpenAI reports usage against the identifier, never the user,
 * so this recomputes the HMAC for every `User.id` and `Workspace.id` and
 * prints the match.
 *
 * Read-only. Run with the same secret chain the proxy uses:
 *
 *   bun apps/api/scripts/find-safety-identifier.ts sid_...
 */
import { prisma } from '../src/lib/prisma'
import { openaiSafetyIdentifierForSubject } from '../src/lib/openai-safety-identifier'

export interface SafetyIdentifierMatch {
  kind: 'user' | 'workspace'
  id: string
  safetyIdentifier: string
}

export async function findSafetyIdentifier(
  sid: string,
  db: {
    user: { findMany(args: { select: { id: true } }): Promise<Array<{ id: string }>> }
    workspace: { findMany(args: { select: { id: true } }): Promise<Array<{ id: string }>> }
  },
): Promise<SafetyIdentifierMatch | null> {
  const target = sid.trim()
  const users = await db.user.findMany({ select: { id: true } })
  for (const user of users) {
    if (openaiSafetyIdentifierForSubject(`u:${user.id}`) === target) {
      return { kind: 'user', id: user.id, safetyIdentifier: target }
    }
  }
  const workspaces = await db.workspace.findMany({ select: { id: true } })
  for (const workspace of workspaces) {
    if (openaiSafetyIdentifierForSubject(`w:${workspace.id}`) === target) {
      return { kind: 'workspace', id: workspace.id, safetyIdentifier: target }
    }
  }
  return null
}

async function main() {
  const sids = process.argv.slice(2).filter(Boolean)
  if (sids.length === 0) {
    console.error('Usage: bun apps/api/scripts/find-safety-identifier.ts <sid> [<sid> ...]')
    process.exit(1)
  }
  for (const sid of sids) {
    const match = await findSafetyIdentifier(sid, prisma as any)
    if (match) {
      console.log(`[safety-identifier] ${sid} → ${match.kind} ${match.id}`)
    } else {
      console.log(`[safety-identifier] ${sid} → no matching user or workspace`)
    }
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[safety-identifier] failed:', err)
    process.exit(1)
  })
}
