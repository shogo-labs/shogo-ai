// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The reward row and its Shogo credit, written together in the wallet
 * workspace's home region (SHO-573, corrected by SHO-639).
 *
 * `learn_rewards` is the proof of the post and `shogo_credit_grants` is the
 * money, so they land in one transaction or not at all: a reward with no credit
 * or credit with no proof of the post are both worse failures than a retry.
 *
 * Only the wallet workspace's home region may write either row, so this runs
 * from `POST /api/internal/shogo-credit` (`op: 'learn_reward'`) when the
 * callback was served somewhere else. It deliberately has no routing of its
 * own — a forwarded write must never forward again.
 */

import { prisma } from '../lib/prisma'
import { grantShogoCredit } from './shogo-credit.service'
import type { LearnRewardRow, NewLearnReward } from './learn-reward.service'

/** A reward row as it travels between regions: dates as ISO strings. */
export type LearnRewardGrantReply = {
  reward: Omit<LearnRewardRow, 'createdAt'> & { createdAt: string }
  created: boolean
}

/**
 * Insert the reward and grant its credit, in the caller's region.
 *
 * `(userId, courseId)` and `(linkedinMemberHash, courseId)` are unique, so a
 * racing callback gets `P2002` and reads the row that already paid instead of
 * paying twice. The credit is guarded in `grantShogoCredit` as well, so calling
 * this outside the home region throws `ShogoCreditNotInHomeRegionError` and
 * writes nothing.
 */
export async function grantLearnRewardLocal(input: NewLearnReward): Promise<LearnRewardGrantReply> {
  try {
    const reward = await prisma.$transaction(async (tx) => {
      const row = await tx.learnReward.create({ data: input })
      await grantShogoCredit(
        {
          workspaceId: row.workspaceId,
          amountUsd: row.amountUsd,
          source: 'learn_reward',
          sourceRef: row.id,
          expiresAt: null,
        },
        tx,
      )
      return row
    })
    return { reward: serializeLearnReward(reward), created: true }
  } catch (err: any) {
    if (err?.code !== 'P2002') throw err
    // A racing callback got there first; that claim already paid.
    const existing = await prisma.learnReward.findUnique({
      where: { userId_courseId: { userId: input.userId, courseId: input.courseId } },
    })
    if (!existing) throw err
    return { reward: serializeLearnReward(existing), created: false }
  }
}

function serializeLearnReward(row: {
  id: string
  userId: string
  courseId: string
  amountUsd: number
  workspaceId: string
  linkedinMemberHash: string
  linkedinPostUrn: string
  status: string
  createdAt: Date
}): LearnRewardGrantReply['reward'] {
  return { ...row, createdAt: row.createdAt.toISOString() }
}
