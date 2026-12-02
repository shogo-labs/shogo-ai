// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The wording of the channel membership notice — pure, no database.
 */

import { describe, expect, test } from 'bun:test'
import { addedMembersNoticeText, leftMembersNoticeText, membershipChannelLabel, removedMembersNoticeText } from '../services/conversation-membership-notice'

describe('membershipChannelLabel', () => {
  test('names a public channel the way Slack does', () => {
    expect(membershipChannelLabel('public', 'growth')).toBe('#growth')
  })

  test('marks a private channel', () => {
    expect(membershipChannelLabel('private', 'client-itau-col')).toBe('🔒 client-itau-col')
  })

  test('a group DM has no name to quote, and never says the literal "#channel"', () => {
    expect(membershipChannelLabel('group_dm', 'channel')).toBe('this conversation')
    expect(membershipChannelLabel('dm', 'channel')).toBe('this conversation')
  })
})

describe('addedMembersNoticeText', () => {
  test('a single person reads as Slack reads it', () => {
    expect(addedMembersNoticeText(['Swastik Ranjan'], 'Eby', '#growth'))
      .toBe('Swastik Ranjan was added to #growth by Eby.')
  })

  test('the private channel padlock survives into the sentence', () => {
    expect(addedMembersNoticeText(['Swastik Ranjan'], 'Eby', membershipChannelLabel('private', 'client-itau-col')))
      .toBe('Swastik Ranjan was added to 🔒 client-itau-col by Eby.')
  })

  test('two people collapse to "and 1 other", with a plural verb', () => {
    expect(addedMembersNoticeText(['Sam', 'Alex'], 'Eby', '#growth'))
      .toBe('Sam and 1 other were added to #growth by Eby.')
  })

  test('three or more keep the count right', () => {
    expect(addedMembersNoticeText(['Sam', 'Alex', 'Kim'], 'Eby', '#growth'))
      .toBe('Sam and 2 others were added to #growth by Eby.')
    expect(addedMembersNoticeText(['Sam', 'Alex', 'Kim', 'Jo'], 'Eby', '#growth'))
      .toBe('Sam and 3 others were added to #growth by Eby.')
  })

  test('no actor drops the attribution rather than inventing one', () => {
    expect(addedMembersNoticeText(['Sam'], null, '#growth')).toBe('Sam was added to #growth.')
  })
})

describe('removedMembersNoticeText', () => {
  test('names who removed whom, for the people who can still read the channel', () => {
    expect(removedMembersNoticeText(['Swastik Ranjan'], 'Eby', '#growth'))
      .toBe('Swastik Ranjan was removed from #growth by Eby.')
  })

  test('the private padlock survives into the sentence', () => {
    expect(removedMembersNoticeText(['Swastik Ranjan'], 'Eby', membershipChannelLabel('private', 'client-itau-col')))
      .toBe('Swastik Ranjan was removed from 🔒 client-itau-col by Eby.')
  })

  test('several people collapse the same way an add does', () => {
    expect(removedMembersNoticeText(['Sam', 'Alex'], 'Eby', '#growth'))
      .toBe('Sam and 1 other were removed from #growth by Eby.')
    expect(removedMembersNoticeText(['Sam', 'Alex', 'Kim'], 'Eby', '#growth'))
      .toBe('Sam and 2 others were removed from #growth by Eby.')
  })

  test('no actor drops the attribution rather than inventing one', () => {
    expect(removedMembersNoticeText(['Sam'], null, '#growth')).toBe('Sam was removed from #growth.')
  })
})

describe('leftMembersNoticeText', () => {
  test('a leave names nobody as the actor: leaving is your own act', () => {
    expect(leftMembersNoticeText(['Sam'], '#growth')).toBe('Sam left #growth.')
  })

  test('a private channel keeps its padlock', () => {
    expect(leftMembersNoticeText(['Sam'], membershipChannelLabel('private', 'client-itau-col')))
      .toBe('Sam left 🔒 client-itau-col.')
  })
})
