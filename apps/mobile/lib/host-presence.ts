// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Where a hosted workspace's machine is, learned from the one call every member
 * already makes (SHO-689).
 *
 * `GET /api/machines` lists only the viewer's own machines, so a teammate saw
 * every hosted workspace's host as "offline" (`host?.presence ?? 'offline'`) —
 * a lie whenever the machine was up. The answer to `request-connect` is
 * authorised for the machine's owner *and* for a member opening a workspace it
 * hosts, and it now carries the host's name and presence, so it is the one
 * place both kinds of viewer can read the truth from.
 *
 * The answer is kept in this small store rather than per-hook state: the
 * workspace in view, the banner and the switcher badge all read it, and they
 * must agree. It holds no subscriptions of its own — the polling hook owns
 * those — and it is plain data, so a screen can be tested without React.
 */

import type { MachinePresence, WorkspaceHostInfo } from './workspace-entries'

/** What `request-connect` says about the machine serving a workspace. */
export interface HostPresenceReport {
  instanceId: string
  /** The machine's name, e.g. "DrPathak". Null when the answer had none. */
  name: string | null
  presence: MachinePresence
  /** ISO timestamp of its last heartbeat, when it has one. */
  lastSeenAt: string | null
  /**
   * True when the viewer is the machine's owner. Only the owner can bring it
   * back or move the workspace to cloud, so only the owner is told how.
   */
  isOwner: boolean
}

const reports = new Map<string, HostPresenceReport>()
const listeners = new Set<() => void>()

/**
 * A stable array for `useSyncExternalStore`: it compares the snapshot by
 * identity, so rebuilding the list on every read would re-render forever.
 */
let version = 0
let snapshotVersion = -1
let snapshot: HostPresenceReport[] = []

function notify(): void {
  version += 1
  for (const listener of listeners) listener()
}

function sameReport(a: HostPresenceReport, b: HostPresenceReport): boolean {
  return (
    a.presence === b.presence &&
    a.name === b.name &&
    a.lastSeenAt === b.lastSeenAt &&
    a.isOwner === b.isOwner
  )
}

/**
 * Remember what a machine answered. A repeat of the same answer keeps the
 * existing object, so a poll every 90 s does not re-render every reader.
 */
export function recordHostPresence(report: HostPresenceReport): void {
  const previous = reports.get(report.instanceId)
  if (previous && sameReport(previous, report)) return
  reports.set(report.instanceId, report)
  notify()
}

/** The latest answer for one machine, or null when nothing has answered yet. */
export function hostPresenceFor(instanceId: string | null | undefined): HostPresenceReport | null {
  if (!instanceId) return null
  return reports.get(instanceId) ?? null
}

/** Every machine this window has an answer for. */
export function knownHostPresence(): HostPresenceReport[] {
  return [...reports.values()]
}

/** The same list, identity-stable between changes — for `useSyncExternalStore`. */
export function hostPresenceSnapshot(): HostPresenceReport[] {
  if (snapshotVersion !== version) {
    snapshot = [...reports.values()]
    snapshotVersion = version
  }
  return snapshot
}

export function subscribeHostPresence(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Test seam: forget what was learned, so a case starts from nothing. */
export function _resetHostPresenceForTests(): void {
  reports.clear()
  notify()
}

/**
 * The switcher's host list with the tunnel answers filled in.
 *
 * `/machines` is authoritative for the machines this viewer owns — it polls
 * every 30 s and covers machines no workspace in view names. The tunnel answers
 * are the only source for a teammate, who owns none of them, so they fill the
 * gaps and never override a row the API answered for.
 */
export function mergeHostPresence(
  base: WorkspaceHostInfo[],
  tunnelReports: HostPresenceReport[] = knownHostPresence(),
): WorkspaceHostInfo[] {
  if (tunnelReports.length === 0) return base
  const known = new Set(base.map((host) => host.instanceId))
  const extra = tunnelReports
    .filter((report) => !known.has(report.instanceId))
    .map((report) => ({
      instanceId: report.instanceId,
      hostname: report.name ?? 'Your computer',
      presence: report.presence,
      lastSeenAt: report.lastSeenAt,
    }))
  return extra.length === 0 ? base : [...base, ...extra]
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * "3 Dec, 00:37" in the reader's own time zone — the banner's "offline since".
 *
 * Hand-formatted rather than `Intl.DateTimeFormat`: this runs on Hermes builds
 * where the ICU data may be missing, and a wrong-format date is worse than a
 * plain one. Null for a machine with no heartbeat at all.
 */
export function formatOfflineSince(lastSeenAt: string | null | undefined): string | null {
  if (!lastSeenAt) return null
  const at = new Date(lastSeenAt)
  if (Number.isNaN(at.getTime())) return null
  return `${at.getDate()} ${MONTHS[at.getMonth()]}, ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** Read the `host` block out of a `request-connect` answer, if it has one. */
export function hostReportFromAnswer(
  answer: unknown,
  instanceId: string,
): HostPresenceReport | null {
  const host = (answer as { host?: Record<string, unknown> } | null)?.host
  if (!host || typeof host !== 'object') return null
  const presence = host.presence
  if (presence !== 'online' && presence !== 'heartbeat' && presence !== 'offline') return null
  const name = typeof host.name === 'string' && host.name.trim() ? host.name : null
  const lastSeenAt = typeof host.lastSeenAt === 'string' ? host.lastSeenAt : null
  return { instanceId, name, presence, lastSeenAt, isOwner: host.isOwner === true }
}
