// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The wording of the channel notice recording a membership change. Pure and
 * dependency-free so it can be unit tested without a database.
 */

/**
 * How a membership notice names the place it happened: Slack's `#channel`, a
 * padlock for the private ones, and "this conversation" for a group DM, which
 * has no name to quote. Without that last case a group DM fell back to the
 * literal `#channel`.
 */
export function membershipChannelLabel(kind: string, name: string): string {
  if (kind === 'private') return `🔒 ${name}`
  if (kind === 'public') return `#${name}`
  return 'this conversation'
}

/**
 * Who the line is about: one name, or the first of several plus a count —
 * "Sam", "Sam and 1 other", "Sam and 3 others".
 */
function knownNames(names: string[]): { who: string; verb: string } {
  const count = names.length
  return {
    who: count === 1 ? names[0] : `${names[0]} and ${count - 1} other${count === 2 ? '' : 's'}`,
    verb: count === 1 ? 'was' : 'were',
  }
}

/**
 * The channel line Slack posts when someone is added — "Sam was added to
 * #growth by Alex." Names arrive already resolved: this is a record of what
 * happened rather than a notification, so nothing here is a `<@u:…>` token and
 * `postMessage` keeps system mentions off, meaning no badge is raised.
 */
export function addedMembersNoticeText(addedNames: string[], actorName: string | null, channel: string): string {
  const { who, verb } = knownNames(addedNames)
  return actorName ? `${who} ${verb} added to ${channel} by ${actorName}.` : `${who} ${verb} added to ${channel}.`
}

/**
 * The line the people still in the channel keep when someone is removed —
 * "Sam was removed from #growth by Alex." The person removed can no longer
 * read this channel, so the attribution is for everyone who can: who took a
 * name off the list is as much a part of the record as who put it on.
 */
export function removedMembersNoticeText(removedNames: string[], actorName: string | null, channel: string): string {
  const { who, verb } = knownNames(removedNames)
  return actorName
    ? `${who} ${verb} removed from ${channel} by ${actorName}.`
    : `${who} ${verb} removed from ${channel}.`
}

/**
 * The line left behind when somebody leaves of their own accord — "Sam left
 * #growth." There is no second name to attribute: leaving is the actor's own
 * act, and saying so would read as somebody having been thrown out.
 */
export function leftMembersNoticeText(leftNames: string[], channel: string): string {
  return `${knownNames(leftNames).who} left ${channel}.`
}
