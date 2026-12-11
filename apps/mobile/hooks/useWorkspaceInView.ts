// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `useWorkspaceInView()` — the workspace on screen (SHO-130). A workspace
 * hosted on a paired desktop is the selected cloud workspace like any other
 * (SHO-285); this only adds where its agent runs.
 */
import { useMemo } from 'react'
import { useIsRemoteSource } from '@shogo/shared-app/domain'
import { useActiveWorkspace } from './useActiveWorkspace'
import { useHostTunnelWake } from './useHostTunnelWake'
import { workspaceInView, type WorkspaceInView } from '../lib/workspace-in-view'

export type { WorkspaceInView }

export function useWorkspaceInView(): WorkspaceInView | null {
  const cloud = useActiveWorkspace()
  const cloudId = cloud?.id ?? null
  const cloudName = cloud?.name ?? null
  const cloudKind = cloud?.kind ?? null
  const hostInstanceId = (cloud as { hostInstanceId?: string | null } | null)?.hostInstanceId || null
  // A hosted workspace's runtime is on that desktop, so opening the workspace
  // starts waking its tunnel here — before the first plans or files read asks
  // for it (SHO-538). Every surface derives the workspace in view from this one
  // hook, so the wake is asked for once, wherever the workspace is opened. The
  // same answer says whether the machine is away (SHO-689).
  const host = useHostTunnelWake(hostInstanceId, cloudId)
  return useMemo(() => {
    const view = workspaceInView(
      cloudId ? { id: cloudId, name: cloudName, kind: cloudKind, hostInstanceId } : null,
    )
    if (!view || view.host !== 'machine') return view
    return {
      ...view,
      hostPresence: host?.presence ?? null,
      hostName: host?.name ?? null,
      hostLastSeenAt: host?.lastSeenAt ?? null,
      hostIsOwner: host?.isOwner ?? false,
    }
  }, [cloudId, cloudName, cloudKind, hostInstanceId, host])
}

export interface WorkspaceDataScope {
  /** The workspace whose rows a list shows; `null` while none is selected. */
  workspaceId: string | null
  /**
   * A remote desktop (Remote Control) reports its rows under workspace ids the
   * cloud doesn't know, so its lists stay unscoped.
   */
  everyWorkspace: boolean
}

/** What a list of workspace data (projects, tasks, activity) is scoped to. */
export function useWorkspaceDataScope(): WorkspaceDataScope {
  const inView = useWorkspaceInView()
  const isRemoteSource = useIsRemoteSource()
  const workspaceId = inView?.id ?? null
  const everyWorkspace = isRemoteSource
  return useMemo(() => ({ workspaceId, everyWorkspace }), [workspaceId, everyWorkspace])
}
