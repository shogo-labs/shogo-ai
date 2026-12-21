// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The receiving side of a move: everything the target does.
 *
 * These functions are called directly when the target is local (the desktop, for
 * a cloud -> desktop move) and from the `/api/workspace-moves/receive/*` routes
 * when the target is remote (the cloud, for a desktop -> cloud move). One
 * implementation, two callers — the same code path on both surfaces.
 *
 * Idempotency is the whole point: every write here can be repeated after a
 * dropped connection and must land the same state.
 */

import { join } from 'node:path'
import { INSTANCE_SIZES, type InstanceSizeName } from '../../config/instance-sizes'
import { prisma } from '../../lib/prisma'
import { RAW_REGION_ID } from '../../lib/region'
import { checkWorkspaceCreateAllowance } from '../workspace-create-limit.service'
import { workspacesDir } from '../workspace-export/files'
import { isIncludedModel } from '../workspace-export/manifest'
import {
  CLOUD_WORKSPACE_ROOT_NOTICE,
  assertTargetStorageConfigured,
  hydrateTargetProject,
  isWorkspaceRootPath,
  moveStagingDir,
  moveUsesCloudStorage,
  stagingManifest,
  storeTargetProject,
} from './cloud'
import { moveDirFor, walkMoveFiles, writeMoveFile } from './files'
import { moveIgnoreRules } from './ignores'
import type { HandoverKind } from './handover'
import { shouldMoveModel } from './records'
import { assertRowsInWorkspace } from './scope'
import type { MoveFileEntry, MoveFileManifest, MoveRow, MoveStorageRefusal, MoveTargetSnapshot } from './types'
import { WORKSPACE_ROOT_ID, WorkspaceMoveError } from './types'

export interface InitTargetInput {
  name: string
  sourceWorkspaceId: string
  /** The member who becomes owner of the new workspace. */
  ownerUserId: string
  /**
   * Land in this workspace instead of creating one (SHO-631). The caller must
   * be an owner or admin of it; nothing about it is written here.
   */
  targetWorkspaceId?: string
  /**
   * Bytes the move will add, so the storage gate is asked the real question
   * rather than "does it already fit" (SHO-695). Optional: an older caller that
   * omits it is still checked for a workspace that is already over and unpaid.
   */
  neededBytes?: number
}

export interface InitTargetResult {
  workspaceId: string
  name: string
}

/**
 * Local mode has no billing, so a workspace created there is never limited
 * (SHO-43). Read per call, not at import, so a test can exercise both sides.
 */
function isLocalMode(): boolean {
  return process.env.SHOGO_LOCAL_MODE === 'true'
}

/**
 * Create the workspace a move lands in. Always a new workspace (decision D2):
 * merging into an existing one needs per-model conflict rules and is explicitly
 * out of scope.
 *
 * This creates a real `team` workspace, so on the cloud it has to obey the same
 * gate as `POST /api/workspaces`: `/receive/init` is authenticated but the
 * target workspace does not exist yet, which meant any signed-in account could
 * mint unlimited workspaces past the one-free-per-kind rule by calling it
 * (SHO-256). The size is no longer taken from the caller either — the row gets
 * the column default, exactly like a normal create; a plan/billing flow is what
 * moves a workspace to a bigger runtime.
 */
export async function initTargetWorkspace(db: any, input: InitTargetInput): Promise<InitTargetResult> {
  // A move that lands in a workspace the user already has (SHO-631) attaches to
  // it: no create, no billing gate, and — most importantly — no second
  // `Member` / `WorkspaceAgentProfile` row in the target. Its own membership,
  // agent profile, settings, schedules and channels are the target's business.
  if (input.targetWorkspaceId) {
    return attachTargetWorkspace(db, input.targetWorkspaceId, input.ownerUserId, input.neededBytes ?? 0)
  }
  if (!isLocalMode()) {
    const allowance = await checkWorkspaceCreateAllowance(input.ownerUserId, 'team')
    if (!allowance.ok) {
      // 400 is what the generated create route answers for this code
      // (`hookErrorStatus`), so the composer sees one status for one rule.
      throw new WorkspaceMoveError(allowance.error.message, 400, allowance.error.code)
    }
  }
  const name = (input.name || 'Moved workspace').slice(0, 120)
  const workspace = await db.workspace.create({
    data: {
      name,
      slug: `move-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'team',
    },
  })
  await db.member.create({
    data: { userId: input.ownerUserId, role: 'owner', workspaceId: workspace.id, isBillingAdmin: true },
  })
  await db.workspaceAgentProfile
    .create({ data: { workspaceId: workspace.id, name: 'Shogo', tagline: 'Your personal AI companion' } })
    .catch(() => undefined)
  return { workspaceId: workspace.id, name: workspace.name }
}

function clientFor(db: any, model: string): any {
  return db[model.charAt(0).toLowerCase() + model.slice(1)]
}

/** The roles that may land a move in a workspace they did not create. */
const TARGET_ROLES = new Set(['owner', 'admin'])

/**
 * The caller's role in a workspace, from its workspace-scoped `Member` row.
 *
 * Project-scoped rows (`projectId` set) are a different membership and must not
 * count: a project admin is not a workspace admin.
 */
async function workspaceRoleFor(db: any, userId: string, workspaceId: string): Promise<string | null> {
  const member = await db.member.findFirst({
    where: { userId, workspaceId, projectId: null },
    select: { role: true },
  })
  return member?.role ?? null
}

/**
 * The regions of a set of workspaces, when this deployment has the column.
 *
 * `homeRegion` is a Shogo Cloud column: the local/desktop schema has no such
 * field, and a `select` naming it fails the whole query there. Local mode is
 * single-region anyway — the region is this instance — so it answers null and
 * never asks.
 */
async function homeRegionsFor(db: any, workspaceIds: string[]): Promise<Map<string, string | null>> {
  if (RAW_REGION_ID === null || !workspaceIds.length) return new Map()
  const rows: Array<{ id: string; homeRegion: string | null }> = await db.workspace
    .findMany({ where: { id: { in: workspaceIds } }, select: { id: true, homeRegion: true } })
    .catch(() => [])
  return new Map(rows.map((row) => [row.id, row.homeRegion ?? null]))
}

/**
 * Assert that `userId` may land a move in `workspaceId`, and say what it is.
 *
 * Owners and admins only: a move reads another workspace's content and writes
 * new projects into this one, so a plain member gets a 403 (`workspace:move` is
 * granted to owner and admin, never to member or viewer).
 */
async function assertTargetAccess(
  db: any,
  workspaceId: string,
  userId: string,
): Promise<{ id: string; name: string; homeRegion: string | null; instanceSize: string | null }> {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true, name: true, instanceSize: true },
  })
  if (!workspace) {
    throw new WorkspaceMoveError('That workspace does not exist.', 404, 'workspace_move_target_not_found')
  }
  const role = await workspaceRoleFor(db, userId, workspaceId)
  if (!role || !TARGET_ROLES.has(role)) {
    throw new WorkspaceMoveError(
      'Only an owner or admin of the destination workspace can move projects into it.',
      403,
      'workspace_move_target_forbidden',
    )
  }
  return { ...workspace, homeRegion: (await homeRegionsFor(db, [workspaceId])).get(workspaceId) ?? null }
}

/**
 * Refuse a write the workspace cannot pay to store (SHO-695).
 *
 * The plan already says so, but a plan is advice: a client that skips it, or an
 * older desktop whose plan predates this rule, would otherwise push a whole
 * project into a workspace whose overage it cannot pay for. Same gate, same
 * words, same Billing link — the bucket's.
 */
async function assertTargetStorageRoom(
  db: any,
  workspace: { id: string; instanceSize: string | null },
  neededBytes: number,
): Promise<void> {
  if (isLocalMode()) return
  const storage = await targetStorage(db, workspace, neededBytes)
  if (!storage.storageRefusal) return
  throw new WorkspaceMoveError(storage.storageRefusal.message, 402, 'bucket_payment_required', {
    reason: storage.storageRefusal.reason,
    usedBytes: storage.usedBytes,
    allowanceBytes: storage.allowanceBytes,
    billingUrl: storage.storageRefusal.billingUrl,
  })
}

/**
 * Attach a move to a workspace that already exists.
 *
 * Deliberately writes nothing: the target's membership, agent profile and
 * settings are already correct, and re-creating them is the one thing this path
 * must never do (SHO-631).
 */
export async function attachTargetWorkspace(
  db: any,
  targetWorkspaceId: string,
  userId: string,
  neededBytes = 0,
): Promise<InitTargetResult> {
  const workspace = await assertTargetAccess(db, targetWorkspaceId, userId)
  await assertTargetStorageRoom(db, workspace, neededBytes)
  return { workspaceId: workspace.id, name: workspace.name }
}

/** Bytes the target already holds, from its latest measurement. */
async function usedBytesFor(db: any, workspaceId: string): Promise<number> {
  const usage = await db.storageUsage
    .findUnique({ where: { workspaceId }, select: { totalBytes: true } })
    .catch(() => null)
  const total = usage?.totalBytes
  return total == null ? 0 : Number(total)
}

function limitBytesFor(instanceSize: string | null | undefined): number | null {
  const spec = INSTANCE_SIZES[(instanceSize ?? 'micro') as InstanceSizeName]
  return spec?.storageLimitBytes ?? null
}

/**
 * The storage a move would land in, on the project bucket's own rule (SHO-423).
 *
 * The tier's number is an **allowance**, not a wall: bytes above it are billed
 * as GB-months, and storage is refused only when the workspace cannot pay
 * (`checkBucketUploadAllowed`). Treating it as a hard cap is why a move could
 * not land in any real workspace — Shogo AI already holds 4.76 GB on a 1 GB
 * tier, Odin AI 2.1 TB — so the plan asks for the *effective* cap instead, and
 * repeats the bucket's 402 wording and Billing link when the answer is no.
 *
 * Local mode has no billing and no cap, and never loads the bucket module: its
 * S3 client has no business in the desktop bundle.
 */
async function targetStorage(
  db: any,
  workspace: { id: string; instanceSize: string | null },
  neededBytes: number,
): Promise<{
  usedBytes: number
  allowanceBytes: number | null
  limitBytes: number | null
  storageRefusal: MoveStorageRefusal | null
  usdPerGbMonth: number | null
}> {
  const usedBytes = await usedBytesFor(db, workspace.id)
  const allowanceBytes = limitBytesFor(workspace.instanceSize)
  if (isLocalMode()) {
    return { usedBytes, allowanceBytes, limitBytes: null, storageRefusal: null, usdPerGbMonth: null }
  }
  const { checkBucketUploadAllowed, bucketPaymentRequiredBody } = await import('../project-bucket.service')
  const gate = await checkBucketUploadAllowed(workspace.id, Math.max(0, neededBytes))
  if (gate.ok) {
    return {
      usedBytes,
      allowanceBytes: gate.allowanceBytes,
      limitBytes: null,
      storageRefusal: null,
      usdPerGbMonth: gate.usdPerGbMonth,
    }
  }
  const refusal = bucketPaymentRequiredBody(gate, workspace.id).error
  return {
    usedBytes,
    allowanceBytes: gate.allowanceBytes,
    limitBytes: gate.allowanceBytes,
    storageRefusal: {
      reason: refusal.reason,
      message: refusal.message,
      billingUrl: refusal.billingUrl,
    },
    usdPerGbMonth: gate.usdPerGbMonth,
  }
}

/**
 * Describe a workspace a move could land in: its name, region, real usage,
 * allowance and the project names already taken there.
 *
 * The driver is usually the desktop, which holds none of this, so the plan step
 * asks the receiving instance for it (SHO-631) instead of guessing `usedBytes:
 * 0` and planning a move the target has no room for.
 */
export async function describeTargetWorkspace(
  db: any,
  input: { workspaceId: string; userId: string; neededBytes?: number },
): Promise<MoveTargetSnapshot> {
  const workspace = await assertTargetAccess(db, input.workspaceId, input.userId)
  const projects: Array<{ name: string }> = await db.project
    .findMany({ where: { workspaceId: workspace.id }, select: { name: true } })
    .catch(() => [])
  const storage = await targetStorage(db, workspace, input.neededBytes ?? 0)
  return {
    workspaceId: workspace.id,
    name: workspace.name,
    region: workspace.homeRegion,
    usedBytes: storage.usedBytes,
    allowanceBytes: storage.allowanceBytes,
    limitBytes: storage.limitBytes,
    storageRefusal: storage.storageRefusal,
    usdPerGbMonth: storage.usdPerGbMonth,
    projectNames: projects.map((project) => project.name),
  }
}

export interface MoveTargetSummary {
  workspaceId: string
  name: string
  region: string | null
  usedBytes: number
  limitBytes: number | null
  kind: string
}

/**
 * The workspaces this person could land a move in: the ones they own or
 * administer. A workspace they are only a member of is not offered, because the
 * plan would refuse it later with a 403 — a picker that shows it would be a lie.
 */
export async function listMoveTargets(db: any, userId: string): Promise<MoveTargetSummary[]> {
  const memberships: Array<{ workspaceId: string | null }> = await db.member
    .findMany({
      where: { userId, projectId: null, role: { in: ['owner', 'admin'] }, workspaceId: { not: null } },
      select: { workspaceId: true },
    })
    .catch(() => [])
  const ids = [...new Set(memberships.map((row) => String(row.workspaceId)))]
  if (!ids.length) return []
  const workspaces: Array<{ id: string; name: string; instanceSize: string | null; kind: string }> =
    await db.workspace.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, instanceSize: true, kind: true },
      orderBy: { name: 'asc' },
    })
  const usage: Array<{ workspaceId: string; totalBytes: bigint | number }> = await db.storageUsage
    .findMany({ where: { workspaceId: { in: ids } }, select: { workspaceId: true, totalBytes: true } })
    .catch(() => [])
  const used = new Map(usage.map((row) => [row.workspaceId, Number(row.totalBytes)]))
  const regions = await homeRegionsFor(db, ids)
  return workspaces.map((workspace) => ({
    workspaceId: workspace.id,
    name: workspace.name,
    region: regions.get(workspace.id) ?? null,
    usedBytes: used.get(workspace.id) ?? 0,
    limitBytes: limitBytesFor(workspace.instanceSize),
    kind: String(workspace.kind ?? 'team'),
  }))
}

/**
 * Models whose target row already exists before the records phase runs, keyed by
 * the constraint that makes a second insert fail.
 *
 * `initTargetWorkspace` writes both of these up front: the owner's `Member` row
 * and a placeholder `WorkspaceAgentProfile`. Inserting the moved copy of either
 * collides on `members_workspace_scope_key` / the profile's `workspaceId @unique`
 * — silently on Postgres, where `skipDuplicates` swallows it, and as a P2002 on
 * SQLite. Merging on the natural key makes both drivers behave the same and
 * states which copy wins.
 */
const MERGED_ON_NATURAL_KEY: Record<
  string,
  { where: (row: MoveRow) => any; update: (row: MoveRow) => any }
> = {
  // The target's own membership is authoritative: a move must not demote the
  // owner who ran it, and the source row carries no billing-role knowledge the
  // target lacks.
  Member: {
    where: (row) =>
      row.workspaceId ? { userId_workspaceId: { userId: row.userId, workspaceId: row.workspaceId } } : null,
    update: () => ({}),
  },
  // The placeholder exists only so the workspace is usable mid-move; the moved
  // profile is the real one, so it wins on every column but its identity.
  WorkspaceAgentProfile: {
    where: (row) => (row.workspaceId ? { workspaceId: row.workspaceId } : null),
    update: ({ id: _id, workspaceId: _ws, createdAt: _createdAt, ...rest }) => rest,
  },
}

/**
 * Whether this model's rows are merged onto a row the target already has, rather
 * than inserted. Exported so the guard test can prove every model
 * `initTargetWorkspace` writes is accounted for.
 */
export function mergesOnNaturalKey(model: string): boolean {
  return model in MERGED_ON_NATURAL_KEY
}

/**
 * Insert one chunk. `createMany` first (fast, and `skipDuplicates` makes a
 * replayed chunk a no-op on Postgres); if the driver refuses — SQLite does not
 * support `skipDuplicates` — fall back to per-row upserts, which is what a
 * resumed move pays for only on its last chunk.
 */
export async function writeRecordChunk(db: any, model: string, rows: MoveRow[]): Promise<{ inserted: number }> {
  if (!rows.length) return { inserted: 0 }
  const client = clientFor(db, model)
  if (!client) throw new WorkspaceMoveError(`Unknown model "${model}"`, 400, 'workspace_move_unknown_model')
  const merge = MERGED_ON_NATURAL_KEY[model]
  if (merge) {
    let inserted = 0
    for (const row of rows) {
      const where = merge.where(row)
      if (where) await client.upsert({ where, create: row, update: merge.update(row) })
      else await client.upsert({ where: { id: row.id }, create: row, update: {} })
      inserted++
    }
    return { inserted }
  }
  try {
    if (client.createMany) {
      const res = await client.createMany({ data: rows, skipDuplicates: true })
      return { inserted: res?.count ?? rows.length }
    }
  } catch {
    // Fall through to per-row.
  }
  let inserted = 0
  for (const row of rows) {
    try {
      await client.upsert({ where: { id: row.id }, create: row, update: {} })
      inserted++
    } catch (err: any) {
      // A column the target schema does not have (an older desktop) must not
      // abort the move: count it and keep going.
      if (!/Unknown argument|does not exist|no such column/i.test(String(err?.message))) {
        // Name the model and the row: "Foreign key constraint violated" on its
        // own says nothing about which of the sixty models broke, which is how
        // a real move's first failure took an afternoon to place. The driver
        // text and the file path stay in the log — returning them handed the
        // caller SQL, an absolute path and the column names (SEC-18).
        console.error(`[workspace-move] ${model} row ${String(row?.id ?? '?')} could not be written:`, err)
        throw new WorkspaceMoveError(
          `${model} row ${String(row?.id ?? '?')} could not be written.`,
          500,
          'workspace_move_failed',
        )
      }
    }
  }
  return { inserted }
}

/**
 * Where a received project's files go.
 *
 * Resolved through `moveDirFor` so the sentinel and the containment check are
 * the same ones the source side uses — `join(base, projectId)` here was the
 * write half of SEC-18.
 */
export function targetProjectDir(projectId: string, workspaceId: string, base = workspacesDir()): string {
  return moveDirFor({ projectId, workspaceId, base })
}

export function targetWorkspaceRootDir(workspaceId: string, base = workspacesDir()): string {
  return moveDirFor({ projectId: WORKSPACE_ROOT_ID, workspaceId, base })
}

/**
 * What the target already holds for a project. The driver diffs against this, so
 * a resumed move only sends what is missing.
 *
 * On Kubernetes the target's files live in S3, not on the API pod, so the
 * staging directory is first refreshed from the project's prefix — otherwise a
 * resume on a different API pod would believe it holds nothing and resend the
 * whole project, or (worse) believe it holds files the store never received.
 */
export async function targetFileManifest(
  projectId: string,
  workspaceId: string,
  base = workspacesDir(),
): Promise<MoveFileManifest> {
  if (moveUsesCloudStorage() && !isWorkspaceRootPath(projectId)) {
    await hydrateTargetProject(projectId, moveStagingDir(projectId, workspaceId, base))
    return stagingManifest(projectId, workspaceId, base)
  }
  const dir = moveDirFor({ projectId, workspaceId, base })
  // The target keeps whatever the source sent, `.git/` included: a manifest that
  // hid the repo would resend it on every resume (SHO-695).
  const walk = await walkMoveFiles(dir, { rules: moveIgnoreRules(dir, { keepGit: true }), hash: true })
  const entries: MoveFileEntry[] = walk.entries
  return { projectId, entries, ignored: walk.ignored }
}

export async function receiveFile(
  projectId: string,
  workspaceId: string,
  relPath: string,
  bytes: Uint8Array,
  base = workspacesDir(),
): Promise<void> {
  // Refuse before writing rather than after: a move that cannot store its files
  // must not report `done` (SHO-252 AC 2). The workspace root has no cloud store
  // yet, so it is not gated here — see `flushTargetProject`.
  if (moveUsesCloudStorage() && !isWorkspaceRootPath(projectId)) {
    assertTargetStorageConfigured()
  }
  writeMoveFile(moveDirFor({ projectId, workspaceId, base }), relPath, bytes)
}

/**
 * Hand a project's received files to the store the runtime reads.
 *
 * Called once per project, after its files have landed. A no-op off Kubernetes
 * (the target's own directory *is* the store there) and for the workspace root,
 * which has no cloud store yet — that gap is reported, never silent.
 */
export async function flushTargetProject(
  projectId: string,
  workspaceId: string,
  base = workspacesDir(),
): Promise<{ notices: string[] }> {
  if (!moveUsesCloudStorage()) return { notices: [] }
  if (isWorkspaceRootPath(projectId)) return { notices: [CLOUD_WORKSPACE_ROOT_NOTICE] }
  // Everything this project staged is about to become billable storage, so the
  // bucket's gate is asked before the bytes reach it (SHO-695) — a client that
  // skipped the plan's quota must not be able to store for free.
  const staged = await stagingManifest(projectId, workspaceId, base)
  const stagedBytes = staged.entries.reduce((sum, entry) => sum + entry.bytes, 0)
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { id: true, instanceSize: true },
  })
  if (workspace) await assertTargetStorageRoom(prisma, workspace, stagedBytes)
  await storeTargetProject(projectId, moveStagingDir(projectId, workspaceId, base))
  return { notices: [] }
}

/**
 * Turn a moved schedule or trigger on/off at the target. `ids` are derived ids,
 * so this is safe to replay.
 *
 * Scoped to the workspace: `updateMany({ where: { id: { in: ids } } })` let a
 * caller flip a schedule or trigger belonging to any workspace in the instance
 * by guessing an id (SEC-18).
 */
export async function setEnabledAtTarget(
  db: any,
  input: { workspaceId: string; kind: HandoverKind; ids: string[]; enabled: boolean },
): Promise<void> {
  if (!input.ids.length) return
  const model = input.kind === 'schedule' ? 'agentSchedule' : 'eventSubscription'
  await db[model].updateMany({
    where: { id: { in: input.ids }, workspaceId: input.workspaceId },
    data: { enabled: input.enabled },
  })
}

// ─── What may arrive over the wire (SEC-18) ───────────────────────────

/**
 * Models that are never workspace content, so a move must never write them from
 * the other side of a link.
 *
 * `writeRecordChunk` will happily write any model name it is handed — that is
 * what made `/receive/records` a way to write `Member{userId: me, workspaceId:
 * victim, role: 'owner'}` into someone else's tenant. This list is the explicit
 * deny, and `isIncludedModel` below is the general one: only a model the
 * workspace export manifest carries is workspace content at all.
 */
const NEVER_FROM_THE_WIRE: ReadonlySet<string> = new Set([
  'Account',
  'ApiKey',
  'BillingAccount',
  'Instance',
  'InstanceSubscription',
  'Invitation',
  'InviteLink',
  'LicenseKey',
  'Member',
  'ProjectAuthConfig',
  'ProjectAuthSignIn',
  'Session',
  'Subscription',
  'UsageEvent',
  'UsageWallet',
  'Verification',
  'WorkspaceGrant',
])

/**
 * A model name is a Prisma model name: the wire never names a table.
 *
 * Whether a row is inside the workspace is checked by
 * `assertRowsInWorkspace` in `scope.ts`, which walks each row's parent chain
 * through the export manifest.
 */
const MODEL_NAME = /^[A-Z][A-Za-z0-9]*$/

function denied(model: string): WorkspaceMoveError {
  return new WorkspaceMoveError(
    `"${model.slice(0, 60)}" is not workspace content and cannot be written by a move.`,
    400,
    'workspace_move_model_denied',
  )
}

/** Refuse a model a move may not write, before any row is touched. */
export function assertReceivableModel(model: string): void {
  if (!MODEL_NAME.test(model)) {
    throw new WorkspaceMoveError(`Unknown model "${model.slice(0, 60)}"`, 400, 'workspace_move_unknown_model')
  }
  if (NEVER_FROM_THE_WIRE.has(model) || !shouldMoveModel(model) || !isIncludedModel(model)) {
    throw denied(model)
  }
}

/**
 * Write one received chunk, confined to the authorised workspace.
 *
 * Three rules, and a chunk is refused rather than repaired when it breaks one:
 *   1. the model must be workspace content (`assertReceivableModel`);
 *   2. a row that names a `workspaceId` must name **this** workspace — a row
 *      that names another one is a request to write into another tenant, and
 *      rewriting it silently would hide that;
 *   3. every row must be reachable from this workspace by walking its parent
 *      chain (`ChatMessage` → `ChatSession` → workspace, `MessageFeedback` →
 *      `ChatMessage` → …, a project-scoped model → `Project` → workspace). The
 *      chain is read from the export manifest, not listed here: a fixed list of
 *      foreign keys was how a `ChatMessage` naming a victim's `sessionId` got
 *      written into their transcript (SEC-18).
 */
export async function writeMoveRecordChunk(
  db: any,
  input: { workspaceId: string; model: string; rows: MoveRow[] },
): Promise<{ inserted: number }> {
  if (!input.workspaceId) {
    throw new WorkspaceMoveError('A workspace id is required.', 400, 'workspace_required')
  }
  const rows = input.rows.filter((row) => row && typeof row === 'object')
  // `User` travels with a move only because `Member` has a foreign key to it
  // (`attachMemberUsers` sends the four columns a member row needs). It is
  // account data, not workspace content: the receiving instance is the only
  // thing allowed to create or change an account, so a `User` row here may only
  // confirm one it already knows. Anything else — which is how you would squat
  // someone's email and block their sign-up — is refused.
  if (input.model === 'User') return assertKnownUsers(db, rows)
  assertReceivableModel(input.model)
  for (const row of rows) {
    if (row.workspaceId && String(row.workspaceId) !== input.workspaceId) {
      throw new WorkspaceMoveError(
        'A row in that chunk belongs to another workspace.',
        400,
        'workspace_move_foreign_row',
      )
    }
  }
  await assertRowsInWorkspace(db, input.workspaceId, input.model, rows)
  return writeRecordChunk(db, input.model, rows)
}

async function assertKnownUsers(db: any, rows: MoveRow[]): Promise<{ inserted: number }> {
  const ids = [...new Set(rows.map((row) => String(row.id ?? '')).filter(Boolean))]
  if (!ids.length) return { inserted: 0 }
  const known: Array<{ id: string }> = await db.user.findMany({ where: { id: { in: ids } }, select: { id: true } })
  const found = new Set(known.map((row) => row.id))
  const unknown = ids.find((id) => !found.has(id))
  if (unknown) {
    throw new WorkspaceMoveError(
      `A user in that chunk (${unknown.slice(0, 60)}) is not an account on this instance.`,
      400,
      'workspace_move_unknown_user',
    )
  }
  return { inserted: 0 }
}

/** A git branch a clone may be asked for: a ref, never an option. */
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/**
 * Refuse a clone target that is not a plain https remote and branch.
 *
 * `git clone --branch <b> <remote> <dir>` passed both straight through, so a
 * caller chose the scheme (`file:`, `ssh:`, `ext::`) and could lead the argument
 * list with `--upload-pack=…`. Only `https:` is a remote a move can mean, and
 * `--` in front of the positional arguments stops anything being read as an
 * option (SEC-18).
 */
export function assertCloneSource(remote: string, branch: string): void {
  let url: URL
  try {
    url = new URL(remote)
  } catch {
    throw new WorkspaceMoveError('That project remote is not a URL.', 400, 'workspace_move_bad_remote')
  }
  if (url.protocol !== 'https:') {
    throw new WorkspaceMoveError(
      `A move can only clone an https remote, not "${url.protocol}".`,
      400,
      'workspace_move_bad_remote',
    )
  }
  if (remote.startsWith('-') || !SAFE_BRANCH.test(branch) || branch.includes('..')) {
    throw new WorkspaceMoveError('That branch name is not allowed.', 400, 'workspace_move_bad_branch')
  }
}

/**
 * A folder-linked project with a remote is re-linked, not copied: the target
 * clones the same branch and points `ProjectFolder` at the clone (decision D3).
 */
export async function relinkTargetProject(
  db: any,
  input: { projectId: string; name: string; remote: string; branch: string; workspaceId: string },
): Promise<{ path: string }> {
  assertCloneSource(input.remote, input.branch)
  const dir = targetProjectDir(input.projectId, input.workspaceId)
  const { mkdirSync } = await import('node:fs')
  mkdirSync(dir, { recursive: true })
  const { spawnSync } = await import('@shogo/shared-runtime/child-process')
  const clone = spawnSync('git', ['clone', '--branch', input.branch, '--', input.remote, dir], {
    encoding: 'utf8',
    timeout: 600_000,
  })
  if (clone.status !== 0) {
    throw new WorkspaceMoveError(
      `Could not clone ${input.remote} (${input.branch}) at the target: ${String(clone.stderr ?? '').trim().slice(0, 300)}`,
      502,
      'workspace_move_clone_failed',
    )
  }
  await db.projectFolder.create({ data: { projectId: input.projectId, path: dir, isPrimary: true } })
  return { path: dir }
}
