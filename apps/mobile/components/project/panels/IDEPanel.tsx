// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Platform, View, Text } from 'react-native'
import { Code2 } from 'lucide-react-native'

const Workbench = lazy(() =>
  import('./ide/Workbench').then((mod) => ({ default: mod.Workbench })),
)
import { sdkFsFor } from './ide/workspace/sdkFs'
import { DesktopFs, getDesktopFsBridge, isFolderLinkedProject } from './ide/workspace/desktopFs'
import type { WorkspaceService } from './ide/workspace/types'
import { agentFetch } from '../../../lib/agent-fetch'

type IdePrimarySideBarPosition = 'left' | 'right'

interface IDEPanelProps {
  visible: boolean
  projectId: string
  /** The project's workspace — a cloud workspace keeps the cloud drop cap (SHO-627). */
  workspaceId?: string | null
  projectName?: string | null
  agentUrl?: string | null
  isExternalProject?: boolean
  folderPath?: string | null
  remoteHostId?: string | null
  primarySideBarPosition?: IdePrimarySideBarPosition
  /** File to open once the Workbench's file tree is ready. `nonce` re-opens the same path. */
  requestedFile?: { path: string; nonce: number; line?: number; column?: number } | null
}

/**
 * Web-only IDE tab. The Workbench is built on Monaco + plain DOM so it only
 * works on react-native-web — on native iOS/Android we render a placeholder
 * that points users at a desktop browser.
 *
 * File ops (list, read, write, rename, delete, mkdir, search) flow through
 * AgentClient against the project's per-project agentUrl. Terminal and git
 * are rendered as "backend-pending" placeholders until the agent-runtime
 * exposes those routes (follow-up phase).
 *
 * In Shogo Desktop, this IDE tab remains the in-app editing surface while
 * its header can open/focus the managed external Shogo-IDE window.
 */
export function IDEPanel({
  visible,
  projectId,
  workspaceId,
  projectName,
  agentUrl,
  isExternalProject,
  folderPath,
  remoteHostId,
  primarySideBarPosition = 'left',
  requestedFile = null,
}: IDEPanelProps) {
  // SdkFs is always-on: it's the canonical backend for writes, search, and
  // SSE subscriptions even when the desktop IPC fast-path is available
  // (DesktopFs wraps and delegates to it). Memo keeps the AgentClient +
  // its in-flight read map alive across re-renders.
  const sdkService = useMemo(
    () => (agentUrl ? sdkFsFor(agentUrl, `project/${projectId}`, agentFetch) : null),
    [agentUrl, projectId],
  )

  // Desktop fast-path: on first mount, ask the Electron preload bridge
  // whether this project has a resolvable managed workspace root. If yes,
  // wrap SdkFs in DesktopFs so reads + tree listing skip the loopback HTTP
  // round-trip to agent-runtime. If no (web build, cloud mode, or external
  // folder-bound project), fall through to plain SdkFs.
  const folderLinked = isFolderLinkedProject({ isExternalProject, folderPath, remoteHostId })
  const [agentService, setAgentService] = useState<WorkspaceService | null>(sdkService)
  const [desktopWorkspaceRoot, setDesktopWorkspaceRoot] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    setAgentService(sdkService)
    setDesktopWorkspaceRoot(undefined)
    const bridge = getDesktopFsBridge()
    // A folder-linked project's content is the user's folder, not
    // `workspaces/<id>`. That managed dir can still exist (older builds
    // seeded a template there), so asking the bridge would make the IDE
    // read one tree and write another. Stay on scoped SdkFs.
    if (!bridge || folderLinked) {
      setDesktopWorkspaceRoot(null)
      return
    }
    let cancelled = false
    void bridge.resolveWorkspace(projectId, { isExternalProject, folderPath, remoteHostId })
      .then((res) => {
        if (cancelled) return
        const root = res.ok && res.root ? res.root : null
        setDesktopWorkspaceRoot(root)
        if (root && sdkService) {
          setAgentService(
            new DesktopFs(bridge, root, sdkService, `project/${projectId} (desktop-fast-path)`),
          )
        }
      })
      .catch(() => {
        if (!cancelled) setDesktopWorkspaceRoot(null)
      })
    return () => { cancelled = true }
  }, [sdkService, projectId, folderLinked, isExternalProject, folderPath, remoteHostId])

  // Once the IDE tab has been opened for this project, keep the Workbench
  // mounted (just hidden) so switching to Canvas and back doesn't throw away
  // open tabs, unsaved edits, the expanded tree and Monaco models.
  const [openedFor, setOpenedFor] = useState<string | null>(visible ? projectId : null)
  useEffect(() => {
    if (visible) setOpenedFor(projectId)
  }, [visible, projectId])
  const keepMounted = visible || openedFor === projectId

  if (Platform.OS !== 'web') {
    if (!visible) return null
    return (
      <View className="flex-1 items-center justify-center p-6 bg-background">
        <Code2 size={32} color="#0078d4" />
        <Text className="text-foreground text-sm font-semibold mt-3">
          IDE requires a desktop browser
        </Text>
        <Text className="text-muted-foreground text-xs mt-1.5 text-center max-w-[320px]">
          The full code editor is built on Monaco (DOM-only). Open this project
          in Chrome or Edge on your desktop to use the IDE tab.
        </Text>
      </View>
    )
  }

  if (!agentService) {
    if (!visible) return null
    return (
      <View className="flex-1 items-center justify-center p-6 bg-background">
        <Text className="text-foreground text-sm font-semibold">Starting the project agent…</Text>
        <Text className="text-muted-foreground text-xs mt-1.5 text-center max-w-[300px]">
          The editor opens as soon as the agent is reachable. This usually takes a few seconds.
        </Text>
      </View>
    )
  }

  // Keep the lightweight service setup alive, but do not mount Monaco or the
  // Workbench until the user actually opens the IDE tab.
  if (!keepMounted) return null

  return (
    <View style={{ flex: 1, minHeight: 0, display: visible ? 'flex' : 'none' }}>
      <div style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={null}>
        <Workbench
          key={projectId}
          agentService={agentService}
          agentLabel={projectName || `project/${projectId}`}
          projectId={projectId}
          workspaceId={workspaceId}
          paneVisible={visible}
          agentUrl={agentUrl ?? undefined}
          fetchImpl={agentFetch}
          isExternalProject={isExternalProject}
          folderPath={folderPath}
          remoteHostId={remoteHostId}
          primarySideBarPosition={primarySideBarPosition}
          requestedFile={requestedFile}
        />
        </Suspense>
      </div>
    </View>
  )
}
