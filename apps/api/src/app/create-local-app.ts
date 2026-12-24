// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { prisma } from '../lib/prisma'
import { createRuntimeManager, setRuntimeManager } from '../lib/runtime'
import { machineSyncSeqHeader } from '../lib/machine-sync/local-sync'
import { createApp } from './create-app'
import { deriveApiProfile } from './profile'
import { runtimeRoutes } from '../routes/runtime'
import { localAgentProxyRoutes } from '../routes/local-agent-proxy'
import { localTerminalRoutes } from '../routes/local-terminal'
import { localIdeRoutes } from '../routes/local-ide'
import { localPreviewRoutes } from '../routes/local-preview'
import { localWorkspaceRoutes } from '../routes/local-workspaces'
import { localThumbnailRoutes } from '../routes/local-thumbnail'
import { localProjectMetadataRoutes } from '../routes/local-project-metadata'
import { localHeartbeatRoutes } from '../routes/local-heartbeat'
import { localFilesRoutes } from '../routes/local-files'
import { slidesViewerRoutes } from '../routes/slides-viewer'
import { documentViewerRoutes } from '../routes/document-viewer'
import { externalPreviewRoutes } from '../routes/external-preview'
import { projectExportImportRoutes } from '../routes/project-export-import'
import { projectChatRoutes } from '../routes/project-chat'
import { workspaceChatRoutes } from '../routes/workspace-chat'
import { workspaceAgentRoutes, sessionAuthorize } from '../routes/workspace-agent'
import { workspaceExportRoutes } from '../routes/workspace-export'
import { workspaceDeletionRoutes } from '../routes/workspace-deletion'
import { workspaceMoveRoutes } from '../routes/workspace-moves'
import { workspaceMeetingRoutes, sharedMeetingRoutes } from '../routes/workspace-meetings'
import { conversationRoutes } from '../routes/conversations'
import { workBoardRoutes } from '../routes/work-boards'
import { mailRoutes } from '../routes/mail'
import { configureConversationAgentDispatcher, settleOrphanedAgentReplies } from '../services/conversation-agent-dispatcher'
import { sweepDeadTurnsOnLocalBoot } from '../services/chat-turn-state.service'
import { scriptedAgentInvokeFromEnv } from '../services/conversation-agent-script'
import { createAgentTaskRoutes } from '../routes/agent-tasks'
import { diagnosticsRoutes } from '../../../../packages/shared-runtime/src/diagnostics'
import { testsRoutes } from '../routes/tests'
import { securityRoutes } from '../routes/security'
import { databaseRoutes } from '../routes/database'
import { checkpointRoutes } from '../routes/checkpoints'
import { aiProxyRoutes } from '../routes/ai-proxy'
import { aiLiveRoutes } from '../routes/ai-live'
import { voiceRoutes } from '../routes/voice'
import { voiceMediaRoutes } from '../routes/voice-media'
import { rbacRoutes } from '../routes/rbac'
import { chatRoutes } from '../routes/chat'
import { createChatMessageEditRoutes } from '../routes/chat-message-edits'
import { createChatMessageFeedbackRoutes, createChatSessionFeedbackRoutes } from '../routes/chat-message-feedback'
import { createChatSessionForkRoutes } from '../routes/chat-session-fork'
import { chatQueuedMessageActionsRoutes } from '../routes/chat-queued-message-actions'
import { agentWakeRoutes } from '../routes/agent-wakes'
import { toolsProxyRoutes } from '../routes/tools-proxy'
import { socialEventRoutes, socialRoutes } from '../routes/social'
import { techStackRoutes } from '../routes/tech-stacks'
import { apiKeyRoutes } from '../routes/api-keys'
import { mcpRoutes } from '../routes/mcp'
import { integrationRoutes } from '../routes/integrations'
import { projectAuthConfigRoutes } from '../routes/project-auth-config'
import { localAuthRoutes } from '../routes/local-auth'
import { localUserRoutes } from '../routes/local-user'
import { localProjectsRoutes } from '../routes/local-projects'
import { localRemoteHostsRoutes } from '../routes/local-remote-hosts'
import { localLogsRoutes } from '../routes/local-logs'
import { localMachineRoutes } from '../routes/local-machine'
import { meetingRoutes } from '../routes/meetings'
import { historyRoutes } from '../routes/history'
import { chatMentionRoutes } from '../routes/chat-mentions'
import { scopedAnalyticsRoutes } from '../routes/scoped-analytics'
import { costAnalyticsRoutes } from '../routes/cost-analytics'
import { HOSTED_ANALYTICS_PATHS, hostedAnalyticsUpstream } from '../routes/local-hosted-analytics'
import { localSystemRoutes } from '../routes/local-system'
import { cloudWorkspaceListMiddleware, localCloudWorkspaceRoutes } from '../routes/local-cloud-proxy'
import { localPlatformRoutes } from '../routes/local-platform'
import { localPublishRoutes } from '../routes/local-publish'
import { localSharedFileRoutes } from '../routes/local-shared-files'
import { localFileReadRoutes } from '../routes/local-file-read'
import { resolveLocalSharedFileTarget } from '../lib/local-shared-file-target'
import { marketplaceRoutes } from '../routes/marketplace'
import { appActionsRoutes } from '../routes/app-actions'
import { _resetAgentModelDefaultsCache, _resetUpstreamCredentialCache } from '../lib/federated-upstream'
import { createLocalGeneratedRoutes } from '../generated/local-routes'
import { runtimeInternalRoutes } from '../routes/internal-runtime-routes'
import { authenticateRuntimeToken } from '../routes/internal-runtime-auth'
import { authenticateHostedForward } from '../lib/cross-workspace'

const VITE_PORT = Number(process.env.VITE_PORT || 8081)

export interface LocalAppBundle {
  app: ReturnType<typeof createApp>
  runtimeManager: ReturnType<typeof createRuntimeManager>
  workspacesDir: string
  resetCaches(): void
}

async function getAuthUserId(c: any): Promise<string | null> {
  const resolved = c.get('auth')
  return resolved?.isAuthenticated && resolved.userId ? resolved.userId : null
}

/**
 * Compose the desktop API without starting a listener or bootstrapping the DB.
 *
 * Keeping composition separate makes route parity testable and lets the
 * Electron entrypoint own process lifecycle and WebSocket upgrades.
 */
export function createLocalApp(): LocalAppBundle {
  const workspacesDir = process.env.WORKSPACES_DIR || `${process.cwd()}/workspaces`
  const runtimeManager = createRuntimeManager()
  setRuntimeManager(runtimeManager)

  const app = createApp({
    profile: deriveApiProfile(),
    vitePort: VITE_PORT,
    health: (c) => c.json({ ok: true, redis: { healthy: true, latencyMs: 0, degraded: false } }),
  })

  // Stamps `x-shogo-sync-seq` on this process's mutations so the cloud can wait
  // for the machine copy to catch up before answering the Studio (SHO-185).
  // Registered first, so it wraps every route below.
  app.use('/api/*', machineSyncSeqHeader())

  app.route('/api', localPlatformRoutes())
  app.route('/api', localSystemRoutes())
  app.use('/api/workspaces', cloudWorkspaceListMiddleware)
  app.route(
    '/api',
    localCloudWorkspaceRoutes({
      resolveUserId: getAuthUserId,
      resolveUserEmail: async (id) =>
        (await prisma.user.findUnique({ where: { id }, select: { email: true } }))?.email ?? null,
    }),
  )
  app.route('/', localSharedFileRoutes({ workspacesDir }))
  app.route('/', localFileReadRoutes())
  app.route('/api/local/projects', localProjectsRoutes())
  // Publishing from the desktop (SHO-245): build in the project's local
  // runtime, upload to Shogo Cloud, host it on {subdomain}.shogo.one. Mounted
  // before `/api/internal` so the agent's `publish` tool (which posts to
  // /api/internal/projects/:id/publish) is answered here instead of 404ing —
  // that 404 was the whole bug.
  app.route('/api', localPublishRoutes())
  // Runtime → API callbacks (trust, checkpoints, plans, workspace agent and
  // members, ...). Without them "Trust folder" never reaches the agent and
  // folder-linked repos stay read-only.
  app.route(
    '/api/internal',
    runtimeInternalRoutes({
      // A call the cloud forwards here because the workspace is hosted on this
      // desktop arrives with no runtime token — only the tunnel's own headers
      // (SHO-493). `authenticateHostedForward` accepts exactly that, on exactly
      // one path shape, and nothing else.
      authenticate: async (c, projectId) =>
        (await authenticateHostedForward(c, projectId)) ?? (await authenticateRuntimeToken(c, projectId)),
      loadProjectLifecycle: () => import('../services/project-lifecycle.service'),
      loadAgentCall: () => import('../services/agent-call.service'),
      resolveSharedFileTarget: (scope) => resolveLocalSharedFileTarget({ ...scope, workspacesDir }),
    }),
  )
  app.route('/api/local', localLogsRoutes())
  app.route('/api/local', localMachineRoutes())
  app.route('/api/local', localRemoteHostsRoutes({ runtimeManager }))
  app.route('/api', localAuthRoutes())
  app.route('/api', localUserRoutes())
  app.route('/', meetingRoutes)

  app.route('/api', runtimeRoutes({ runtimeManager, workspacesDir }))
  app.route('/api', localAgentProxyRoutes({ runtimeManager }))
  app.route('/api', localTerminalRoutes({ runtimeManager, workspacesDir }))
  app.route('/api', localIdeRoutes())
  app.route('/api', localPreviewRoutes({ runtimeManager }))
  app.route('/api', localWorkspaceRoutes({ runtimeManager, workspacesDir }))
  app.route('/api', localThumbnailRoutes())
  app.route('/api', localProjectMetadataRoutes())
  app.route('/api', localHeartbeatRoutes())
  app.route('/api', localFilesRoutes({ workspacesDir }))
  // The slides viewer page (SHO-426). Mounted here as well as in the cloud
  // composer so a deck previews the same on desktop as it does in the browser.
  app.route('/api/viewers', slidesViewerRoutes())
  // The document viewer page (SHO-467). Same pattern: desktop must match cloud.
  app.route('/api/viewers', documentViewerRoutes())
  app.route('/api/projects', externalPreviewRoutes())
  // Project export (.shogo / source .zip) and import. The slim-local refactor
  // moved this behind the cloud-only lazy island in server.ts, so desktop
  // answered 404 until it was mounted here. It reads workspace files straight
  // from disk when not running in Kubernetes.
  app.route('/api/projects', projectExportImportRoutes())
  app.route('/api', projectChatRoutes({ runtimeManager }))
  app.route('/api', workspaceChatRoutes({ resolveUserId: getAuthUserId, runtimeManager }))
  app.route('/api', workspaceAgentRoutes({ authorize: sessionAuthorize(getAuthUserId) }))
  // Workspace-level export/import — the desktop must answer this too, or the
  // "Backup & export" tab works in the cloud and 404s locally.
  app.route('/api/workspaces', workspaceExportRoutes())
  // The delete dialog's "what disappears" payload, files included (SHO-688):
  // cloud mounts the same handler without the disk walk.
  app.route('/api/workspaces', workspaceDeletionRoutes({ workspacesDir }))
  // A move is driven from the desktop in both directions, so the desktop needs
  // its own copy of the whole surface (`/plan`, `/serve/*`, `/receive/*`).
  app.route('/api/workspace-moves', workspaceMoveRoutes())
  app.route('/api', workspaceMeetingRoutes({ authorize: sessionAuthorize(getAuthUserId) }))
  app.route('/api', sharedMeetingRoutes())
  const scriptedChannelAgents = scriptedAgentInvokeFromEnv()
  configureConversationAgentDispatcher({ runtimeManager, ...(scriptedChannelAgents ? { invoke: scriptedChannelAgents } : {}) })
  // The previous process's turns are gone: every runtime was killed on boot. Clear
  // them before settling replies, or `settleOrphanedAgentReplies` reads their fresh
  // heartbeats as live and skips exactly the replies it exists for (SHO-274).
  void sweepDeadTurnsOnLocalBoot()
    .catch((err) => console.warn('[ChatTurnState] could not sweep dead turns on boot:', err?.message ?? err))
    .then(() =>
      // One process writes every reply here, so any placeholder still marked running was cut off by a restart.
      settleOrphanedAgentReplies(),
    )
    .catch((err) => console.warn('[Channels] could not settle interrupted replies:', err?.message ?? err))
  // Frames whose turn nobody can recover any more (a session deleted mid-turn,
  // an app closed before recovery ran) are swept by `runTurnFrameSweep`, which
  // starts a minute after boot — never here. On a large backlog the delete used
  // to block the event loop past the desktop's health window, so the API was
  // killed mid-sweep on every relaunch (SHO-482).
  app.route('/api', conversationRoutes({ resolveUserId: getAuthUserId }))
  app.route('/api', workBoardRoutes({ resolveUserId: getAuthUserId }))
  // The Shogo MCP server (SHO-724) — same path, same key, on the desktop's own
  // API origin. A key minted on this install works against this route.
  app.route('/api/mcp', mcpRoutes())
  app.route('/api', mailRoutes({ resolveUserId: getAuthUserId }))
  app.post('/api/webhooks/livekit', async (c) => {
    const { handleLiveKitWebhook } = await import('../services/huddle.service')
    const result = await handleLiveKitWebhook({ rawBody: await c.req.text(), authorization: c.req.header('authorization') })
    return c.json(result.body, result.status)
  })
  app.route('/api', createAgentTaskRoutes({ runtimeManager }))
  app.route('/api', historyRoutes({ resolveUserId: getAuthUserId }))
  app.route('/api', chatMentionRoutes({ resolveUserId: getAuthUserId }))
  // Usage and Cost Optimizer on the desktop. server.ts mounts these for cloud
  // only; without these two lines every local analytics call 404s.
  //
  // A paired desktop that forwards its AI traffic reads these from the cloud
  // instead (SHO-590 §C): the cloud meters the forward calls, so its ledger is
  // the one true answer on both surfaces. The gate runs ahead of the routes and
  // falls through untouched for an unpaired or BYOK install.
  for (const path of HOSTED_ANALYTICS_PATHS) app.use(path, hostedAnalyticsUpstream())
  app.route('/api', scopedAnalyticsRoutes())
  app.route('/api', costAnalyticsRoutes())
  app.route('/api', diagnosticsRoutes({ workspacesDir }))
  app.route('/api', testsRoutes({ workspacesDir }))
  app.route('/api', securityRoutes({ workspacesDir }))
  app.route('/api', databaseRoutes({ workspacesDir }))
  app.route('/api', checkpointRoutes({ workspacesDir }))
  app.route('/api', projectAuthConfigRoutes())
  app.route('/api', aiProxyRoutes())
  app.route('/api', aiLiveRoutes())
  app.route('/api', voiceRoutes())
  // The desktop composer must serve hosted TTS too. `server.ts` (cloud) mounts
  // this next to `voiceRoutes()`, but this composer is the one desktop boots
  // (`entry.ts` → `local-server.ts` → `createLocalApp()`), so without it
  // `POST /api/voice/tts` — and with it every pod-shaped TTS call that the SDK
  // proxy forwards here — 404s on desktop.
  //
  // `voiceMediaRoutes()` is the *single* owner of the hosted media paths
  // (`/voice/tts`, `/voice/music`, `/voice/op/*`): `voiceRoutes()` registers
  // none of them, so mounting both here does not duplicate a route (SHO-73).
  app.route('/api', voiceMediaRoutes())
  app.route('/api', rbacRoutes())
  app.route('/api', chatRoutes())
  app.route('/api', toolsProxyRoutes())
  // Social management: the desktop owns its own account/post rows and forwards
  // every Zernio call to the cloud relay inside services/social/client.ts.
  app.route('/api', socialRoutes({ resolveUserId: getAuthUserId }))
  // Relayed Zernio events for a local scope: the cloud verified and routed
  // them, and this applies them here, idempotent on the provider's event id.
  app.route(
    '/api',
    socialEventRoutes({
      authorize: async (c) => {
        const identity = await authenticateRuntimeToken(c)
        if (!identity) return null
        return identity.kind === 'workspace' ? { workspaceId: identity.workspaceId } : {}
      },
    }),
  )
  app.route('/api', techStackRoutes())
  app.route('/api', apiKeyRoutes())
  // Settings > Integrations is shown on desktop; the routes forward to cloud
  // when SHOGO_API_KEY is set.
  app.route('/api', integrationRoutes())
  // `marketplaceRoutes()` already branches on `SHOGO_LOCAL_MODE` internally
  // (reads served from the local DB, writes proxied to Shogo Cloud when a
  // key is connected) — it just wasn't mounted here, so every
  // `/api/marketplace/*` call 404'd in local/desktop mode even though the
  // sidebar always shows the Marketplace nav item.
  app.route('/api/marketplace', marketplaceRoutes())
  app.route('/api/v1', appActionsRoutes())
  app.route('/api/chat-messages', createChatMessageEditRoutes())
  app.route('/api/chat-queued-messages', chatQueuedMessageActionsRoutes())
  // The queue of team-chat wakes waiting behind a live reply (SHO-167).
  app.route('/api', agentWakeRoutes({ resolveUserId: getAuthUserId }))
  app.route('/api/chat-messages', createChatMessageFeedbackRoutes())
  app.route('/api/chat-sessions', createChatSessionFeedbackRoutes())
  app.route('/api/chat-sessions', createChatSessionForkRoutes())
  app.route('/api', createLocalGeneratedRoutes(prisma as any))

  return {
    app,
    runtimeManager,
    workspacesDir,
    resetCaches() {
      _resetAgentModelDefaultsCache()
      _resetUpstreamCredentialCache()
    },
  }
}
