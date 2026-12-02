// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The name of the computer a workspace runs on, for the sentence a file the
 * runtime cannot serve shows: "This file is on Russell's MacBook, outside its
 * workspace. Open it there" (SHO-630).
 *
 * `GET /machines` reports every paired desktop with the cloud workspaces it is
 * registered in, so one read answers "which machine hosts this workspace"
 * without the workspace collection — and without making this small,
 * error-only module own the domain stores.
 *
 * The list is read once and shared, never polled: a machine name is a courtesy
 * in a message, not a reason to keep asking. `useWorkspaceHosts` is the polling
 * hook for the switcher's presence badge; this is deliberately not it.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { agentFetch } from '../../lib/agent-fetch'
import { API_URL } from '../../lib/api-url'

const TTL_MS = 60_000

/** One machine as `/machines` groups it: a host and the workspaces it holds. */
interface MachineHost {
  name: string
  workspaceIds: Set<string>
}

let hosts: MachineHost[] = []
let loadedAt = 0
let inflight: Promise<void> | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function loadHosts(): void {
  if (inflight || (loadedAt > 0 && Date.now() - loadedAt < TTL_MS)) return
  if (!API_URL) return
  inflight = (async () => {
    try {
      const res = await agentFetch(`${API_URL}/api/machines`)
      if (!res.ok) return
      const body = (await res.json().catch(() => null)) as
        | { machines?: Array<{ name?: string; workspaces?: Array<{ id?: string }> }> }
        | null
      const next: MachineHost[] = []
      for (const machine of body?.machines ?? []) {
        if (!machine?.name) continue
        const workspaceIds = new Set(
          (machine.workspaces ?? [])
            .map((workspace) => workspace?.id)
            .filter((id): id is string => !!id),
        )
        next.push({ name: machine.name, workspaceIds })
      }
      hosts = next
      loadedAt = Date.now()
      notify()
    } catch {
      // No name is still an answer: the generic sentence says what to do.
    } finally {
      inflight = null
    }
  })()
}

/** Test seam: forget the cached machines. */
export function _resetSharedFileHostNamesForTests(): void {
  hosts = []
  loadedAt = 0
  inflight = null
  notify()
}

export function useSharedFileHostName(workspaceId: string | null | undefined): string | null {
  const machines = useSyncExternalStore(subscribe, () => hosts, () => hosts)
  useEffect(() => {
    loadHosts()
  }, [])
  if (!workspaceId) return null
  return machines.find((machine) => machine.workspaceIds.has(workspaceId))?.name ?? null
}
