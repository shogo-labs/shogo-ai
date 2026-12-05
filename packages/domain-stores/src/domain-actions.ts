// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Domain Actions
 *
 * High-level orchestration methods that coordinate multiple collections.
 * These wrap SDK collection CRUD with business logic.
 */

import { flow, getEnv } from "mobx-state-tree"
import type { IDomainStore, ISDKEnvironment } from "./domain"

interface MarketplaceInstallResponse {
  install?: { id: string }
  project?: { id: string; name?: string }
}

// ============================================================================
// Domain Action Helpers
// ============================================================================

/**
 * Star toggles in flight, keyed by `userId:projectId`, valued by the state the
 * toggle is heading for. A double tap fires two toggles before the first write
 * settles; the second used to see the first's optimistic row and delete it, so
 * the project ended up unstarred and the API answered "Project is already
 * starred" (SHO-437).
 */
const starTogglesInFlight = new Map<string, boolean>()

/**
 * The API answers a duplicate star with `{ error: { code: 'already_starred' } }`.
 * The SDK keeps the raw body in `details`, so the code is the reliable signal;
 * the message is the fallback for a body that lost its code.
 */
function isAlreadyStarredError(error: unknown): boolean {
  const e = error as
    | { details?: { error?: { code?: unknown } }; message?: unknown }
    | null
    | undefined
  if (e?.details?.error?.code === 'already_starred') return true
  return e?.message === 'Project is already starred'
}

/**
 * The API answers a member create for someone who is already in the scope with
 * `409 { error: { code: 'already_member' } }`. For an accept that is not a
 * failure: the membership the invitation was asking for already exists, so the
 * only thing left to do is consume the invitation (SHO-455).
 */
function isAlreadyMemberError(error: unknown): boolean {
  const e = error as
    | { details?: { error?: { code?: unknown } }; message?: unknown }
    | null
    | undefined
  if (e?.details?.error?.code === 'already_member') return true
  return e?.message === 'User is already a member'
}

/**
 * Create domain actions that can be attached to the store.
 * Call these from your components using the store instance.
 *
 * @example
 * ```tsx
 * const store = useSDKDomain()
 * const actions = createDomainActions(store)
 *
 * // Create workspace with owner membership
 * const workspace = await actions.createWorkspace("My Workspace", "Description", userId)
 * ```
 */
export function createDomainActions(store: IDomainStore) {
  return {
    // =========================================================================
    // Workspace Actions
    // =========================================================================

    /**
     * Create a workspace.
     *
     * The owner `Member` is the *server's* job: cloud creates it in
     * `workspaceHooks.afterCreate`, local in `createLocalWorkspace`. A second
     * `memberCollection.create` here used to duplicate it wherever no member
     * hook rejected the write (`already_member`) — which locally was everywhere,
     * so a new workspace showed two owner rows and double-counted toward the
     * owned-workspace count. Older servers that did not create the member are
     * tolerated the same way: no member write from the client at all.
     */
    createWorkspace: async (
      name: string,
      description: string | undefined,
      _userId: string
    ) => {
      const workspace = await store.workspaceCollection.create({
        name,
        // `WorkspaceModel.slug` is a required identifier-ish string, so the
        // optimistic insert throws without one. The server owns the real value
        // (local allocates its own; cloud's `beforeCreate` dedupes a provided
        // one) — this placeholder only has to be a legal slug-shaped string.
        slug: name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, ""),
        ...(description ? { description } : {}),
      })

      if (!workspace) {
        throw new Error("Failed to create workspace")
      }

      return workspace
    },

    /**
     * Update a workspace
     */
    updateWorkspace: async (
      workspaceId: string,
      changes: { name?: string; description?: string; trainingDataMode?: string }
    ) => {
      return store.workspaceCollection.update(workspaceId, changes)
    },

    /**
     * Delete a workspace (cascades to members, projects, etc. via API)
     */
    deleteWorkspace: async (workspaceId: string) => {
      return store.workspaceCollection.delete(workspaceId)
    },

    // =========================================================================
    // Project Actions
    // =========================================================================

    /**
     * Create a blank project in a workspace.
     *
     * The legacy templateId / templateSettings parameters were removed
     * when the templates surface was consolidated into the marketplace —
     * first-party templates are now real listings, so "create from
     * template" callers go through `installListing` below instead. Plain
     * blank-project creation (e.g. the home composer or the projects
     * page's "+ New project" button) stays here.
     *
     * `techStackId` is persisted into `settings.techStackId` so the DB
     * matches what the agent runtime actually seeds. The runtime defaults
     * to `react-app` for projects with no `techStackId`, so we record that
     * same default here — otherwise the Configuration screen reads
     * `settings.techStackId` as undefined and shows "None" even though the
     * workspace is running React/Vite.
     */
    createProject: async (
      name: string,
      workspaceId: string,
      description: string | undefined,
      userId: string,
      techStackId: string = 'react-app',
    ) => {
      const settings = JSON.stringify({
        activeMode: 'canvas',
        techStackId,
      })

      const project = await store.projectCollection.create({
        name,
        workspaceId,
        description,
        createdBy: userId,
        tier: "starter",
        status: "draft",
        accessLevel: "anyone",
        schemas: [],
        settings,
      })

      return project
    },

    /**
     * Install a marketplace listing into the given workspace. Hits
     * `POST /api/marketplace/:slug/install` and returns the new
     * `{ project }` so the caller can navigate into it.
     *
     * In local/desktop mode the API proxies the call to the cloud, so
     * this requires network access (the consolidation traded offline
     * template installs for a single source of truth).
     */
    installListing: async (
      slug: string,
      workspaceId: string,
    ): Promise<{ projectId: string; installId?: string } | null> => {
      const env = getEnv<ISDKEnvironment>(store)
      const res = await env.http.post<MarketplaceInstallResponse>(
        `/api/marketplace/${encodeURIComponent(slug)}/install`,
        { workspaceId },
      )
      const projectId = res.data?.project?.id
      if (!projectId) return null
      // Refresh the project collection so the navigator can find the
      // newly-installed project by id without a manual reload.
      await store.projectCollection
        .loadAll({ workspaceId })
        .catch(() => undefined)
      return { projectId, installId: res.data?.install?.id }
    },

    /**
     * Update a project
     */
    updateProject: async (
      projectId: string,
      changes: { name?: string; description?: string; status?: string; settings?: Record<string, unknown> }
    ) => {
      return store.projectCollection.update(projectId, changes)
    },

    /**
     * Delete a project
     */
    deleteProject: async (projectId: string) => {
      return store.projectCollection.delete(projectId)
    },

    /**
     * Move a project to a folder (or to root when folderId is null)
     */
    moveProjectToFolder: async (projectId: string, folderId: string | null) => {
      if (folderId) {
        // Moving to a specific folder - standard optimistic update
        return store.projectCollection.update(projectId, { folderId })
      }
      // Moving to root (remove from folder):
      // MST models use types.optional(types.string, "") so they can't accept null.
      // Use direct HTTP call to send null to the API, then reload to sync MST.
      const env = getEnv<ISDKEnvironment>(store)
      await env.http.patch(`/api/projects/${projectId}`, { folderId: null })
      return store.projectCollection.loadById(projectId)
    },

    // =========================================================================
    // Folder Actions
    // =========================================================================

    /**
     * Create a folder
     */
    createFolder: async (
      name: string,
      workspaceId: string,
      parentId: string | null
    ) => {
      // Build input without null values - MST models use types.optional(types.string, "")
      // for parentId, so null causes MST validation errors during optimistic updates
      const input: Record<string, any> = { name, workspaceId }
      if (parentId) {
        input.parentId = parentId
      }
      return store.folderCollection.create(input)
    },

    /**
     * Update a folder
     */
    updateFolder: async (folderId: string, changes: { name?: string }) => {
      return store.folderCollection.update(folderId, changes)
    },

    /**
     * Delete a folder
     */
    deleteFolder: async (folderId: string) => {
      return store.folderCollection.delete(folderId)
    },

    // =========================================================================
    // Invitation Actions
    // =========================================================================

    /**
     * Accept an invitation and create membership.
     * Pass invitationData when the invitation was loaded outside the
     * collection (e.g. received invitations fetched by email) so the
     * action has the data needed for membership creation.
     */
    acceptInvitation: async (
      invitationId: string,
      userId: string,
      invitationData?: { workspaceId: string; role: string; projectId?: string },
    ) => {
      // Ensure the invitation is in the local collection
      let invitation = store.invitationCollection.get(invitationId)
      if (!invitation) {
        await store.invitationCollection.loadById(invitationId)
        invitation = store.invitationCollection.get(invitationId)
      }

      const data = invitation ?? invitationData
      if (!data) {
        throw new Error("Invitation not found")
      }

      // Create the membership first, then consume the invitation. A refused
      // join (409 `trial_seat_limit`, SHO-422) must leave the invitation
      // pending: flipping it to accepted before the member exists burns the
      // invitee's only link and blocks the retry the error message asks for.
      //
      // `already_member` is not a failure here. The invitee may have joined
      // through another path (a second invite, an admin add, a replayed accept),
      // and the membership the invitation asks for is already in place — so
      // consume the invitation and report success instead of dead-ending on a
      // raw hook string (SHO-455).
      try {
        await store.memberCollection.create({
          userId,
          workspaceId: data.workspaceId,
          role: data.role as any,
          isBillingAdmin: false,
          ...(data.projectId ? { projectId: data.projectId } : {}),
        })
      } catch (error) {
        if (!isAlreadyMemberError(error)) throw error
      }

      await store.invitationCollection.update(invitationId, {
        status: "accepted",
      })

      return data
    },

    /**
     * Decline an invitation.
     * Loads the invitation into the collection first if not already present.
     */
    declineInvitation: async (invitationId: string) => {
      if (!store.invitationCollection.get(invitationId)) {
        await store.invitationCollection.loadById(invitationId)
      }
      return store.invitationCollection.update(invitationId, {
        status: "declined",
      })
    },

    // =========================================================================
    // Notification Actions
    // =========================================================================

    /**
     * Mark a notification as read
     */
    markNotificationRead: async (notificationId: string) => {
      return store.notificationCollection.update(notificationId, {
        readAt: Date.now(),
      })
    },

    // =========================================================================
    // Starred Project Actions
    // =========================================================================

    /**
     * Toggle star status for a project.
     *
     * Idempotent under a double tap: while a toggle for the same
     * user + project is in flight, a second call reports the state the first
     * is heading for and sends nothing. A star the server already has is the
     * outcome the caller wanted, not a failure (SHO-437).
     */
    toggleStarProject: async (projectId: string, userId: string, workspaceId?: string) => {
      const key = `${userId}:${projectId}`
      const inFlight = starTogglesInFlight.get(key)
      if (inFlight !== undefined) return inFlight

      const existing = store.starredProjectCollection.all.find(
        (s: any) => s.projectId === projectId && s.userId === userId
      )

      if (existing) {
        starTogglesInFlight.set(key, false)
        try {
          await store.starredProjectCollection.delete(existing.id)
          return false // unstarred
        } finally {
          starTogglesInFlight.delete(key)
        }
      }

      starTogglesInFlight.set(key, true)
      try {
        const wsId = workspaceId
          ?? store.projectCollection.all.find((p: any) => p.id === projectId)?.workspaceId
          ?? ''
        await store.starredProjectCollection.create({
          projectId,
          userId,
          workspaceId: wsId,
        })
        return true // starred
      } catch (error) {
        if (!isAlreadyStarredError(error)) throw error
        // The server already has this star (another device, or a collection
        // that had not loaded it). Refresh so the UI shows the real row; a
        // failed refresh must not turn a successful star into an error.
        try {
          await store.starredProjectCollection.loadAll({ userId })
        } catch {
          // Best effort — the star is on the server either way.
        }
        return true
      } finally {
        starTogglesInFlight.delete(key)
      }
    },

    // =========================================================================
    // Chat Actions
    // =========================================================================

    /**
     * Create a chat session
     */
    createChatSession: async (data: {
      inferredName: string
      contextType: "feature" | "project" | "general" | "workspace"
      contextId?: string
      name?: string
      phase?: string
    }) => {
      return store.chatSessionCollection.create(data)
    },

    /**
     * Update a chat session
     */
    updateChatSession: async (
      sessionId: string,
      changes: { name?: string; inferredName?: string; isPinned?: boolean; isArchived?: boolean }
    ) => {
      return store.chatSessionCollection.update(sessionId, changes)
    },

    /**
     * Delete a chat session (server + local store)
     */
    deleteChatSession: async (sessionId: string) => {
      return store.chatSessionCollection.delete(sessionId)
    },

    /**
     * Add a message to a chat session
     */
    addMessage: async (data: {
      sessionId: string
      role: "user" | "assistant"
      content: string
      imageData?: string
      parts?: string
      agent?: string
      model?: string
    }) => {
      return store.chatMessageCollection.create(data)
    },

    /**
     * Record a tool call log
     */
    recordToolCall: async (data: {
      sessionId: string
      toolName: string
      status: "streaming" | "executing" | "complete" | "error"
      args?: unknown
      result?: unknown
      duration?: number
      messageId?: string
    }) => {
      return store.toolCallLogCollection.create({
        chatSessionId: data.sessionId,
        toolName: data.toolName,
        status: data.status,
        args: data.args ? JSON.stringify(data.args) : undefined,
        result: data.result !== undefined ? JSON.stringify(data.result) : undefined,
        duration: data.duration,
        messageId: data.messageId,
      })
    },

    // =========================================================================
    // Member Actions
    // =========================================================================

    /**
     * Update a member's role
     */
    updateMemberRole: async (
      memberId: string,
      newRole: "owner" | "admin" | "member" | "viewer",
      _currentUserId: string
    ) => {
      return store.memberCollection.update(memberId, { role: newRole })
    },

    /**
     * Remove a member from workspace/project
     */
    removeMember: async (memberId: string, _currentUserId: string) => {
      return store.memberCollection.delete(memberId)
    },

    /**
     * Send an invitation
     */
    sendInvitation: async (data: {
      email: string
      role: "owner" | "admin" | "member" | "viewer"
      workspaceId?: string
      projectId?: string
    }) => {
      return store.invitationCollection.create({
        ...data,
        status: "pending",
        emailStatus: "not_sent",
        expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
      })
    },

    /**
     * Cancel/revoke an invitation
     */
    cancelInvitation: async (invitationId: string) => {
      return store.invitationCollection.update(invitationId, {
        status: "cancelled",
      })
    },

    // =========================================================================
    // Workspace Management Actions
    // =========================================================================

    /**
     * Delete workspace — members, projects, etc. are cascade-deleted by the DB.
     * Do NOT delete members before the workspace: the API beforeDelete hook
     * verifies the caller is still an owner/member, so removing your own
     * membership first causes a 400 "Access denied".
     */
    deleteWorkspaceWithMembers: async (workspaceId: string) => {
      return store.workspaceCollection.delete(workspaceId)
    },

    // =========================================================================
    // Billing Actions
    // =========================================================================

    /**
     * Create a Stripe checkout session and return the redirect URL.
     *
     * `trial` is three-state (SHO-692): omit it and the server starts the 7-day
     * trial when the buyer is eligible and the seats fit the cap, `true` asks
     * for the trial explicitly and `false` opts out ("or pay now").
     */
    createCheckoutSession: async (params: {
      workspaceId: string
      planId: string
      billingInterval: "monthly" | "annual"
      seats?: number
      userEmail?: string
      referralId?: string
      trial?: boolean
    }) => {
      const env = getEnv<ISDKEnvironment>(store)
      const res = await env.http.post<{ url?: string }>("/api/billing/checkout", params)
      return res.data
    },

    /**
     * Create a Stripe billing portal session and return the redirect URL
     */
    createPortalSession: async (workspaceId: string, returnUrl?: string) => {
      const env = getEnv<ISDKEnvironment>(store)
      const res = await env.http.post<{ url?: string }>(
        `/api/billing/portal?workspaceId=${encodeURIComponent(workspaceId)}`,
        returnUrl ? { returnUrl } : {},
      )
      return res.data
    },
  }
}

// Note: useDomainActions() React hook has been moved to @shogo/shared-app/domain
// to avoid circular dependency. Import it from there:
// import { useDomainActions } from '@shogo/shared-app/domain'
