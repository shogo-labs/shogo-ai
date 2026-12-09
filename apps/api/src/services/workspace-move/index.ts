// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Orchestration for a workspace move: the row, the job, and the two switches.
 *
 * The desktop is always the driver, in both directions, because the cloud
 * cannot reach a laptop. So the job row lives on the desktop's database, the
 * remote end is always Shogo Cloud (addressed with the signed-in `SHOGO_API_KEY`
 * — the same credential the cloud-content sync uses), and `direction` decides
 * only which end is read and which is written.
 *
 * A job is fire-and-forget from the request that starts it, but it is not
 * lost if the process dies: `kickMove` restarts any row that says it is running
 * with no job in this process, and every phase resumes from its cursor.
 */

import { prisma } from '../../lib/prisma'
import { getShogoCloudUrl } from '../../lib/cloud-urls'
import { hostedWorkspacesResolveHere } from '../../lib/cloud-topology'
import { buildHandover, readHandover, switchBack, switchOver } from './handover'
import {
  HttpMoveSource,
  HttpMoveTarget,
  HttpMoveTargets,
  LocalMoveSource,
  LocalMoveTarget,
  type MoveSource,
  type MoveTarget,
} from './link'
import { buildMovePlan, collectMoveRows, normaliseSelection } from './plan'
import { describeTargetWorkspace, listMoveTargets, type MoveTargetSummary } from './receive'
import { runMove } from './runner'
import type {
  MoveDirection,
  MovePlan,
  MoveProgress,
  MoveSelection,
  MoveStatus,
  MoveTargetSnapshot,
} from './types'
import { WorkspaceMoveError } from './types'

const running = new Map<string, Promise<void>>()

export interface MoveEndpoints {
  source: MoveSource
  target: MoveTarget
  /** True when this process is the side that holds the remote credential. */
  remote: 'cloud' | 'desktop'
}

/**
 * The remote source for planning, when the workspace lives on the other side.
 * A plan runs before the move row exists, so there is no id yet; the source
 * only needs the URL and the key.
 *
 * The URL is the **cloud**, never `SHOGO_API_URL`. A signed-in desktop sets
 * `SHOGO_API_URL` to its own local API (the app addresses itself), so reading
 * it here pointed every "remote" call back at the same process: a
 * cloud→desktop move planned from the desktop's own — empty — database, moved
 * nothing, and reported `done`. `getShogoCloudUrl()` is the one place that
 * knows which cloud this instance talks to.
 */
function planningRemote(): HttpMoveSource | undefined {
  const apiUrl = getShogoCloudUrl()
  const apiKey = process.env.SHOGO_API_KEY
  if (!apiUrl || !apiKey) return undefined
  return new HttpMoveSource({ apiUrl, apiKey, moveId: '' })
}

function remoteOptions(moveId: string) {
  const apiUrl = getShogoCloudUrl()
  const apiKey = process.env.SHOGO_API_KEY
  if (!apiUrl || !apiKey) {
    throw new WorkspaceMoveError(
      'A move needs a signed-in Shogo Cloud account. Sign in from Shogo Desktop and try again.',
      412,
      'workspace_move_not_signed_in',
    )
  }
  return { apiUrl, apiKey, moveId }
}

/** The cloud link the destination picker and its plan use, when signed in. */
function cloudMoveClient(): HttpMoveTargets | null {
  const apiUrl = getShogoCloudUrl()
  const apiKey = process.env.SHOGO_API_KEY
  if (!apiUrl || !apiKey) return null
  return new HttpMoveTargets({ apiUrl, apiKey })
}

/** Why a destination list is empty, when it is empty because the lookup failed. */
export interface MoveTargetsFailure {
  code: string
  message: string
}

export interface MoveTargetsOutcome {
  targets: MoveTargetSummary[]
  /**
   * Set only when the list could not be looked up. `targets` is then `[]` and
   * the caller must say *this*, not "no workspace was found": the difference
   * between "you own none" and "we could not ask" is the difference between a
   * dead end and a fix (SHO-682).
   */
  error: MoveTargetsFailure | null
}

/** No cloud credential on this desktop: it has never signed in, or it signed out. */
const NOT_SIGNED_IN: MoveTargetsFailure = {
  code: 'cloud_not_signed_in',
  message: 'Sign in to Shogo Cloud to see the workspaces you can move into.',
}

/**
 * The workspaces the caller could land a move in (SHO-631, SHO-682).
 *
 * Whoever **holds** the destinations answers. This instance holds them when it
 * is the cloud itself (`hostedWorkspacesResolveHere()`): a cloud API process has
 * no `SHOGO_API_KEY`, so asking "the cloud" from the cloud answered `[]` — the
 * empty picker SHO-631's QA flagged and SHO-682 still hit on cloud web. On a
 * desktop the cloud holds them, so the desktop asks its own cloud with the
 * device key, and a lookup that fails is reported instead of being flattened
 * into an empty list.
 */
export async function moveTargetsFor(input: {
  requesterId: string
  direction: MoveDirection
}): Promise<MoveTargetsOutcome> {
  if (input.direction === 'desktop_to_cloud') {
    if (hostedWorkspacesResolveHere()) {
      try {
        return { targets: await listMoveTargets(prisma, input.requesterId), error: null }
      } catch (err) {
        return { targets: [], error: describeTargetsFailure(err) }
      }
    }
    const cloud = cloudMoveClient()
    if (!cloud) return { targets: [], error: NOT_SIGNED_IN }
    try {
      return { targets: await cloud.list(), error: null }
    } catch (err) {
      return { targets: [], error: describeTargetsFailure(err) }
    }
  }
  try {
    return { targets: await listMoveTargets(prisma, input.requesterId), error: null }
  } catch (err) {
    return { targets: [], error: describeTargetsFailure(err) }
  }
}

/**
 * The cloud's own words when it refused the list — it knows whether the key is
 * dead, the account lost its admin role, or it is simply down, and the picker
 * can only repeat what it is given.
 */
function describeTargetsFailure(err: unknown): MoveTargetsFailure {
  if (err instanceof WorkspaceMoveError && err.code === 'workspace_move_remote_failed') {
    return { code: 'cloud_refused_targets', message: err.message }
  }
  if (err instanceof WorkspaceMoveError) {
    return { code: err.code, message: err.message }
  }
  return {
    code: 'workspace_move_targets_failed',
    message: 'Could not list the workspaces this move could land in.',
  }
}

/**
 * What the receiving side knows about a target that already exists, asked of
 * whichever side holds it.
 *
 * The snapshot is an input to the plan rather than something the plan reads:
 * the desktop cannot see the cloud's storage usage or project names, and a plan
 * built from `usedBytes: 0` would approve a move the target has no room for.
 */
async function targetSnapshotFor(input: {
  targetWorkspaceId?: string
  requesterId: string
}): Promise<MoveTargetSnapshot | undefined> {
  if (!input.targetWorkspaceId) return undefined
  const cloud = cloudMoveClient()
  if (cloud) return cloud.describe(input.targetWorkspaceId)
  return describeTargetWorkspace(prisma, {
    workspaceId: input.targetWorkspaceId,
    userId: input.requesterId,
  })
}

/**
 * v1 of "move into an existing workspace" takes projects only (SHO-631).
 *
 * Channels, boards, mailboxes and agent profiles collide with rows the target
 * already has, and each collision needs its own rule. Saying so at plan time is
 * better than a move that half lands: the message names what to do instead.
 */
export function assertExistingTargetSelection(selection: MoveSelection): void {
  if (
    selection.mode !== 'selected' ||
    selection.conversationIds.length > 0 ||
    selection.projectIds.length === 0
  ) {
    throw new WorkspaceMoveError(
      'Moving into an existing workspace carries projects only for now: pick the projects to publish and leave channels behind.',
      400,
      'workspace_move_existing_projects_only',
    )
  }
}

/**
 * Wire the two ends for a direction. `direction` is from the driver's point of
 * view: `desktop_to_cloud` means this process is the desktop.
 */
export function endpointsFor(direction: MoveDirection, moveId: string, db: any = prisma): MoveEndpoints {
  const remote = remoteOptions(moveId)
  if (direction === 'desktop_to_cloud') {
    return { source: new LocalMoveSource(db), target: new HttpMoveTarget(remote), remote: 'cloud' }
  }
  if (direction === 'cloud_to_desktop') {
    return { source: new HttpMoveSource(remote), target: new LocalMoveTarget(db), remote: 'cloud' }
  }
  throw new WorkspaceMoveError(`Unknown direction "${String(direction)}"`, 400, 'workspace_move_bad_direction')
}

export async function planMove(input: {
  workspaceId: string
  requesterId: string
  isOwner: boolean
  direction: MoveDirection
  selection: unknown
  targetKind?: 'cloud' | 'desktop'
  targetName?: string
  targetWorkspaceId?: string
  db?: any
}): Promise<MovePlan> {
  const selection = normaliseSelection(input.selection)
  if (input.targetWorkspaceId) assertExistingTargetSelection(selection)
  const targetSnapshot = await targetSnapshotFor(input)
  const { plan } = await buildMovePlan({
    remote: input.direction === 'cloud_to_desktop' ? planningRemote() : undefined,
    workspaceId: input.workspaceId,
    requesterId: input.requesterId,
    isOwner: input.isOwner,
    selection,
    direction: input.direction,
    targetKind: input.targetKind,
    targetName: input.targetName,
    targetWorkspaceId: input.targetWorkspaceId,
    targetSnapshot,
    db: input.db,
  })
  return plan
}

export async function createMove(input: {
  workspaceId: string
  requesterId: string
  isOwner: boolean
  direction: MoveDirection
  selection: unknown
  targetName?: string
  targetKind?: 'cloud' | 'desktop'
  targetWorkspaceId?: string
  db?: any
}): Promise<{ move: any; plan: MovePlan }> {
  const db: any = input.db ?? prisma
  const selection = normaliseSelection(input.selection)
  if (input.targetWorkspaceId) assertExistingTargetSelection(selection)
  const workspace = await db.workspace.findUnique({
    where: { id: input.workspaceId },
    select: { id: true, name: true },
  })
  if (!workspace) throw new WorkspaceMoveError('Workspace not found', 404, 'workspace_not_found')

  const targetSnapshot = await targetSnapshotFor(input)
  const { plan, rows } = await buildMovePlan({
    remote: input.direction === 'cloud_to_desktop' ? planningRemote() : undefined,
    workspaceId: input.workspaceId,
    requesterId: input.requesterId,
    isOwner: input.isOwner,
    selection,
    direction: input.direction,
    targetKind: input.targetKind,
    targetName: input.targetName,
    targetWorkspaceId: input.targetWorkspaceId,
    targetSnapshot,
    db,
  })
  if (!plan.quota.ok) {
    const refusal = plan.quota.storageRefusal
    if (refusal) {
      throw new WorkspaceMoveError(refusal.message, 402, 'bucket_payment_required', {
        reason: refusal.reason,
        usedBytes: plan.quota.usedBytes,
        allowanceBytes: plan.quota.allowanceBytes ?? null,
        billingUrl: refusal.billingUrl,
      })
    }
    throw new WorkspaceMoveError(
      'The target does not have room for this workspace. Free space at the target or pick a larger one.',
      413,
      'workspace_move_over_quota',
    )
  }
  if (plan.totals.rows === 0 && plan.totals.files === 0) {
    throw new WorkspaceMoveError('There is nothing in this selection to move.', 400, 'workspace_move_empty')
  }

  const move = await db.workspaceMove.create({
    data: {
      workspaceId: input.workspaceId,
      direction: input.direction,
      status: 'planning',
      sourceWorkspaceId: input.workspaceId,
      sourceName: workspace.name,
      // A move into an existing workspace knows its target from the start: the
      // runner skips the create phase entirely, which is what keeps it from
      // minting the `(moved)` workspace this feature exists to avoid.
      targetWorkspaceId: input.targetWorkspaceId ?? null,
      targetName: plan.target.name,
      // Persisted so a resume is the same job the plan was built for — see the
      // model comment. `runMoveJob` reads these, never the caller's context.
      requesterId: input.requesterId,
      isOwner: input.isOwner,
      ownerUserId: input.requesterId,
      selection: selection as any,
      plan: plan as any,
      progress: {} as any,
      handover: buildHandover('pending', rows) as any,
    },
  })

  // The derived ids depend on the move id, so the handover state is rebuilt now
  // that the row exists.
  const handover = buildHandover(move.id, rows)
  await db.workspaceMove.update({ where: { id: move.id }, data: { handover: handover as any } })

  void kickMove(move.id, { db, requesterId: input.requesterId, isOwner: input.isOwner, selection })
  return { move: { ...move, handover }, plan }
}

/** Start (or restart) the job for a row. No-op when it is already running here. */
export function kickMove(
  moveId: string,
  ctx?: { db?: any; requesterId?: string; isOwner?: boolean; selection?: MoveSelection },
): Promise<void> {
  const existing = running.get(moveId)
  if (existing) return existing
  const job = runMoveJob(moveId, ctx)
    .catch((err) => {
      console.error(`[workspace-move] ${moveId} failed:`, err?.message ?? err)
    })
    .finally(() => {
      running.delete(moveId)
    })
  running.set(moveId, job)
  return job
}

/** What a job run needs that the request that started it happened to carry. */
export interface MoveJobContext {
  requesterId: string
  isOwner: boolean
  ownerUserId: string
}

/**
 * The identity a job run uses.
 *
 * The job outlives its request: it is paused and resumed from the UI, and
 * restarted by the crash sweep. Reading this from `ctx` alone meant a resume
 * fell back to `isOwner: true` — so a plan built for an admin, resumed with no
 * context, streamed a *different* row set than the one the user approved (a DM
 * the requester cannot see was excluded by the plan and included by the
 * resume) — and `ownerUserId: ''`, which could create an ownerless target.
 *
 * So the row wins. `ctx` is only a fallback for rows created before these
 * columns existed, and the last resort matches the previous behaviour.
 */
export function moveJobContext(row: any, ctx?: {
  requesterId?: string
  isOwner?: boolean
}): MoveJobContext {
  const requesterId = row?.requesterId ?? ctx?.requesterId ?? ''
  return {
    requesterId,
    isOwner: row?.isOwner ?? ctx?.isOwner ?? true,
    ownerUserId: row?.ownerUserId ?? requesterId,
  }
}

async function runMoveJob(
  moveId: string,
  ctx?: { db?: any; requesterId?: string; isOwner?: boolean; selection?: MoveSelection },
): Promise<void> {
  const db: any = ctx?.db ?? prisma
  const row = await db.workspaceMove.findUnique({ where: { id: moveId } })
  if (!row) return
  if (row.status === 'done' || row.status === 'cancelled' || row.status === 'failed') return

  const plan = (row.plan ?? {}) as MovePlan
  const handover = readHandover(row.handover)
  // Through the normaliser: a resume reads the selection back from the row, and
  // a move paused by an older SQLite build stored its id lists stringified.
  // Collecting `projectIds: "[\"p-1\"]"` yielded no rows and failed the move on
  // its first file manifest instead of resuming it.
  const selection = normaliseSelection(ctx?.selection ?? row.selection)
  // Identity from the row, never the caller: a resume has no request context.
  const jobContext = moveJobContext(row, ctx)
  const { source, target } = endpointsFor(row.direction as MoveDirection, moveId, db)

  const update = async (data: Record<string, any>) => {
    await db.workspaceMove.update({ where: { id: moveId }, data })
  }
  await update({ status: 'records', error: null })

  try {
    const result = await runMove({
      moveId,
      direction: row.direction as MoveDirection,
      source,
      target,
      sourceWorkspaceId: row.sourceWorkspaceId,
      targetWorkspaceId: row.targetWorkspaceId ?? null,
      ...jobContext,
      selection,
      plan,
      progress: (row.progress ?? {}) as MoveProgress,
      handover,
      control: async () => {
        const current = await db.workspaceMove.findUnique({ where: { id: moveId }, select: { status: true } })
        if (current?.status === 'paused') return 'pause'
        if (current?.status === 'cancelled') return 'cancel'
        return 'run'
      },
      onProgress: async (patch) => {
        await update({
          ...(patch.progress ? { progress: patch.progress } : {}),
          ...(patch.targetWorkspaceId ? { targetWorkspaceId: patch.targetWorkspaceId } : {}),
          ...(patch.rowsCopied ? { rowsCopied: { increment: patch.rowsCopied } } : {}),
          ...(patch.filesCopied ? { filesCopied: { increment: patch.filesCopied } } : {}),
          ...(patch.bytesCopied ? { bytesCopied: { increment: patch.bytesCopied } } : {}),
        })
      },
      log: (line) => console.log(`[workspace-move] ${moveId} ${line}`),
    })

    if (result.stopped === 'cancel') {
      await update({ status: 'cancelled', targetWorkspaceId: result.targetWorkspaceId || null })
      return
    }
    if (result.stopped === 'pause') {
      await update({ status: 'paused', targetWorkspaceId: result.targetWorkspaceId || null })
      return
    }
    await update({ status: 'handover', targetWorkspaceId: result.targetWorkspaceId, progress: result.progress as any })
    await update({ status: 'done' })
  } catch (err: any) {
    await update({ status: 'failed', error: String(err?.message ?? err).slice(0, 2000) })
    throw err
  }
}

/**
 * Which automations a switch flips.
 *
 * A whole-workspace move flips everything that travelled. A move that landed in
 * an existing workspace flips only the selected projects' automations — the rest
 * of the source keeps running, which is the difference between "this project
 * moved" and "this workspace moved" (SHO-631).
 */
function handoverScopeFor(row: any): { projectIds: string[] | null } {
  const plan = (row.plan ?? {}) as MovePlan
  if (!plan?.target?.existing) return { projectIds: null }
  const projectIds = (plan.selection?.projects ?? []).map((project) => project.id)
  return { projectIds: projectIds.length ? projectIds : null }
}

/**
 * The single "Switch over" action. Source first, target second — see
 * `handover.ts` for why the order is the contract.
 */
export async function switchOverMove(moveId: string, db: any = prisma): Promise<void> {
  const row = await db.workspaceMove.findUnique({ where: { id: moveId } })
  if (!row) throw new WorkspaceMoveError('Move not found', 404, 'workspace_move_not_found')
  if (row.status !== 'done') {
    throw new WorkspaceMoveError('Finish the move before switching over.', 409, 'workspace_move_not_finished')
  }
  if (!row.targetWorkspaceId) {
    throw new WorkspaceMoveError('This move has no target workspace.', 409, 'workspace_move_no_target')
  }
  const handover = readHandover(row.handover)
  const { source, target } = endpointsFor(row.direction as MoveDirection, moveId, db)
  await switchOver(
    {
      source: {
        setEnabled: (input) => source.setEnabled({ ...input, workspaceId: row.sourceWorkspaceId }),
        markMoved: (targetWorkspaceId, projectIds) =>
          source.markMoved({ workspaceId: row.sourceWorkspaceId, targetWorkspaceId, projectIds }),
      },
      target: {
        setEnabled: (input) => target.setEnabled({ ...input, workspaceId: row.targetWorkspaceId }),
      },
    },
    handover,
    row.targetWorkspaceId,
    handoverScopeFor(row),
  )
  await db.workspaceMove.update({ where: { id: moveId }, data: { switchedOverAt: new Date() } })
}

export async function switchBackMove(moveId: string, db: any = prisma): Promise<void> {
  const row = await db.workspaceMove.findUnique({ where: { id: moveId } })
  if (!row) throw new WorkspaceMoveError('Move not found', 404, 'workspace_move_not_found')
  if (!row.switchedOverAt) {
    throw new WorkspaceMoveError('This move was never switched over.', 409, 'workspace_move_not_switched_over')
  }
  const handover = readHandover(row.handover)
  const { source, target } = endpointsFor(row.direction as MoveDirection, moveId, db)
  await switchBack(
    {
      source: {
        setEnabled: (input) => source.setEnabled({ ...input, workspaceId: row.sourceWorkspaceId }),
        markMoved: (targetWorkspaceId, projectIds) =>
          source.markMoved({ workspaceId: row.sourceWorkspaceId, targetWorkspaceId, projectIds }),
      },
      target: {
        setEnabled: (input) => target.setEnabled({ ...input, workspaceId: row.targetWorkspaceId }),
      },
    },
    handover,
    handoverScopeFor(row),
  )
  await db.workspaceMove.update({ where: { id: moveId }, data: { switchedOverAt: null } })
}

export async function setMoveStatus(moveId: string, status: MoveStatus, db: any = prisma): Promise<void> {
  await db.workspaceMove.update({ where: { id: moveId }, data: { status } })
}

/** Re-derive the rows for a move (used by the serve routes). */
export async function moveRowsFor(moveId: string, db: any = prisma) {
  const row = await db.workspaceMove.findUnique({ where: { id: moveId } })
  if (!row) throw new WorkspaceMoveError('Move not found', 404, 'workspace_move_not_found')
  return collectMoveRows({
    workspaceId: row.sourceWorkspaceId,
    requesterId: '',
    isOwner: true,
    selection: row.selection as MoveSelection,
    db,
  })
}
