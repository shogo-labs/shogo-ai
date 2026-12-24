// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Types shared by the workspace-move service, its routes and the desktop UI.
 *
 * A move is the same job in both directions: the desktop is always the driver
 * (`move.direction` only says which side reads and which side writes), so every
 * type here is direction-agnostic.
 */

import type { RequiredCredential } from '../../lib/export-secrets'

/**
 * The workspace's own root travels as a pseudo-project with this id.
 *
 * Its directory is `<base>/.workspace-roots/<workspaceId>`, not `<base>/<id>`
 * like a project, so anything that turns a `projectId` into a path must go
 * through `moveDirFor` rather than joining the id onto the base itself.
 */
export const WORKSPACE_ROOT_ID = '__workspace_root__'

export type MoveDirection = 'desktop_to_cloud' | 'cloud_to_desktop'

/**
 * `paused` is a status, not a phase: the job keeps its cursors and resumes from
 * them. `handover` is the last phase before `done` — schedules and triggers are
 * written disabled at the target and enabled at the source by "Switch over".
 */
export type MoveStatus =
  | 'planning'
  | 'records'
  | 'files'
  | 'handover'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled'

export type MoveSelection =
  | { mode: 'all' }
  | { mode: 'selected'; conversationIds: string[]; projectIds: string[] }

/** One row group a move will carry, after the selection closure ran. */
export interface MovePlanModel {
  model: string
  rows: number
}

/** How one project's code travels. */
export type ProjectMoveMode = 'copy' | 'git-relink'

export interface ProjectGitState {
  remote: string
  branch: string
  /** Files with uncommitted changes (staged, unstaged or untracked). */
  dirty: number
  /** Commits on the branch that the remote does not have. */
  unpushed: number
}

export interface MovePlanProject {
  /** Source project id. */
  id: string
  name: string
  /**
   * The name this project lands under when the target already has one with the
   * same name (`Name (2)`). Only set for a move into an existing workspace; a
   * new target can never collide.
   */
  targetName?: string
  mode: ProjectMoveMode
  /** Folder-linked projects only: where the checkout lives on the source. */
  folderPath?: string
  git?: ProjectGitState
  /**
   * The project's own git history (SHO-695). A managed project carries its repo
   * with it; a folder-linked one re-clones from its remote. `travels: false` is
   * stated in the plan's warnings, never dropped silently.
   */
  history?: { commits: number; travels: boolean } | null
  files: number
  bytes: number
  /** Bytes the ignore rules kept out of the move. */
  bytesIgnored: number
  filesIgnored: number
}

/**
 * What the driver has to know about a target that already exists, before it can
 * plan a move into it (SHO-631).
 *
 * The receiving instance is the only side that can answer this: the desktop
 * cannot see the cloud's workspaces. `plan.ts` therefore takes this snapshot as
 * input rather than reading it, and both callers (the UI route and an agent)
 * go through the same `describeTargetWorkspace` helper.
 */
export interface MoveTargetSnapshot {
  workspaceId: string
  name: string
  /** Where the target runs, for the picker's list. */
  region?: string | null
  /** Bytes the target already holds, from its latest storage measurement. */
  usedBytes: number
  /**
   * The tier's storage allowance. Since SHO-423 it is an **allowance**, not a
   * wall: bytes above it are billed as GB-months, and storage is refused only
   * when the workspace cannot pay. Absent from an older cloud.
   */
  allowanceBytes?: number | null
  /**
   * The effective cap, or null when the workspace can pay for the overage.
   * Old desktops already read null as "no cap" (`plan.ts`), which is what lets
   * the cloud-side fix unblock them without a desktop update (SHO-695).
   */
  limitBytes: number | null
  /** Why the allowance is a hard cap after all — the bucket gate's own answer. */
  storageRefusal?: MoveStorageRefusal | null
  /** The rate an overage is billed at, for the plan's wording. */
  usdPerGbMonth?: number | null
  /** Project names already in the target, so the plan can show the renames. */
  projectNames: string[]
}

/**
 * The storage gate's refusal, carried verbatim from the bucket (SHO-695).
 *
 * The move reuses `checkBucketUploadAllowed` rather than inventing a second
 * storage rule, so the wording and the Billing link are the bucket's own: one
 * rule reads one way wherever a user meets it.
 */
export interface MoveStorageRefusal {
  /** `UsageBlockReason` from the bucket gate. */
  reason: string
  message: string
  billingUrl: string
}

export interface MovePlan {
  direction: MoveDirection
  source: { workspaceId: string; name: string; kind: string }
  /**
   * No `instanceSize`: the target workspace is created with its own default,
   * exactly like a normal create, and a move never sets a runtime size (SHO-256).
   *
   * `workspaceId` + `existing` are set when the move lands in a workspace the
   * user already has (SHO-631) rather than minting `<source> (moved)`.
   */
  target: { workspaceId?: string; name: string; existing?: boolean }
  selection: {
    mode: MoveSelection['mode']
    conversations: Array<{ id: string; name: string; kind: string }>
    projects: Array<{ id: string; name: string }>
  }
  models: MovePlanModel[]
  totals: {
    models: number
    rows: number
    files: number
    bytes: number
    filesIgnored: number
    bytesIgnored: number
  }
  projects: MovePlanProject[]
  ignores: { rules: string[]; files: number; bytes: number }
  quota: {
    limitBytes: number | null
    usedBytes: number
    neededBytes: number
    ok: boolean
    /** The tier allowance the overage is measured against (SHO-695). */
    allowanceBytes?: number | null
    /** Bytes this move adds above that allowance, billed as storage. */
    overageBytes?: number
    /** Set only when the target cannot pay for the overage: the bucket's words. */
    storageRefusal?: MoveStorageRefusal | null
    usdPerGbMonth?: number | null
  }
  /** What the user has to reconnect at the target; nothing secret travels. */
  credentials: RequiredCredential[]
  /** Schedules and triggers that arrive disabled. */
  handover: { schedules: number; triggers: number }
  warnings: string[]
}

/** Per-phase cursors, so a restart resumes instead of starting over. */
export interface MoveProgress {
  records?: { model: string; cursor: number }
  files?: { projectId: string; cursor: number }
  handover?: { done: boolean }
  /** Things the target could not make durable, said once and kept for the UI. */
  notices?: string[]
}

export interface MoveHandoverState {
  /** Source state of every schedule/trigger, keyed by the derived target id. */
  schedules: Array<{ targetId: string; sourceId: string; name: string; enabled: boolean; projectId?: string | null }>
  triggers: Array<{ targetId: string; sourceId: string; name: string; enabled: boolean; projectId?: string | null }>
  switchedOverAt?: string
}

/** A row as it travels: source ids already rewritten to their derived targets. */
export type MoveRow = Record<string, any>

export interface MoveRecordChunk {
  model: string
  rows: MoveRow[]
  cursor: number
  done: boolean
}

export interface MoveFileEntry {
  path: string
  bytes: number
  sha256: string
}

export interface MoveFileManifest {
  projectId: string
  entries: MoveFileEntry[]
  /** Bytes and files the ignore rules kept out. */
  ignored: { files: number; bytes: number }
}

export class WorkspaceMoveError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    /** Machine-readable detail the client shows or links to (e.g. a billing URL). */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'WorkspaceMoveError'
  }
}
