// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The reading side of a move: everything the source does.
 *
 * Same shape as `receive.ts` — called directly when the source is local and from
 * `/api/workspace-moves/serve/*` when it is remote (the cloud, for a
 * cloud -> desktop move).
 *
 * Records are streamed as chunks rather than returned in one body: a workspace
 * with a million chat messages must not be buffered in a response, and the
 * driver has to be able to say "resume from ChatMessage row 40,000" after its
 * connection dropped.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspacesDir } from '../workspace-export/files'
import { insertOrder } from '../workspace-export/manifest'
import {
  cloudProjectFileManifest,
  cloudWorkspaceRootFileManifest,
  isWorkspaceRootPath,
  moveUsesCloudStorage,
  readCloudProjectFile,
  readCloudWorkspaceRootFile,
} from './cloud'
import { moveIgnoreRules } from './ignores'
import { moveDirFor, walkMoveFiles, assertSafeRelPath } from './files'
import { collectMoveRows } from './plan'
import { rewriteRowForMove, shouldMoveModel } from './records'
import type { HandoverKind } from './handover'
import { WORKSPACE_ROOT_ID, WorkspaceMoveError, type MoveFileEntry, type MoveFileManifest, type MoveRow, type MoveSelection } from './types'

export const SERVE_CHUNK = 500

export interface SourceScope {
  workspaceId: string
  requesterId: string
  isOwner: boolean
  selection: MoveSelection
  /**
   * The move lands in a workspace that already exists, so the workspace
   * furniture stays behind (SHO-631). Part of the scope, not of the move row,
   * because the side that collects the rows is the one that has to agree with
   * the plan the user approved.
   */
  existingTarget?: boolean
  /** Source project id -> the name it lands under at that target. */
  projectNames?: Record<string, string>
}

export interface RecordsChunk {
  model: string
  rows: MoveRow[]
  cursor: number
  done: boolean
}

/**
 * Stream every row a move carries, in insert order, chunk by chunk.
 *
 * `fromModel` / `cursor` resume a dropped stream: models before `fromModel` are
 * skipped and `fromModel` starts at `cursor`. Because the target writes
 * idempotently, re-sending a chunk that did land costs one skipped insert.
 */
export async function* streamSourceRecords(
  db: any,
  scope: SourceScope & { moveId: string; targetWorkspaceId: string },
  from: { model?: string; cursor?: number } = {},
): AsyncGenerator<RecordsChunk> {
  const { rows } = await collectMoveRows({
    ...scope,
    existingTarget: scope.existingTarget,
    db,
  })
  // `User` leads: `Member` rows reference it by foreign key, and the export
  // manifest deliberately leaves `User` out, so it has to be prepended here or
  // the target writes a member before the account it points at exists.
  const order = [...new Set(['User', ...insertOrder()])].filter(
    (model) => shouldMoveModel(model) && (rows.get(model)?.length ?? 0) > 0,
  )

  // Rewriting happens here, once, on the side that knows every source id: the
  // stream carries target ids already, so the receiver writes rows verbatim and
  // a replayed chunk lands on the same primary keys.
  const movedIds = new Set<string>()
  for (const [model, list] of rows) {
    // User ids are not re-identified (see `rewriteRowForMove`), so a reference
    // to one must not be remapped either, or the member points at nothing.
    if (model === 'User') continue
    for (const row of list) movedIds.add(String(row.id))
  }
  const ctx = {
    moveId: scope.moveId,
    sourceWorkspaceId: scope.workspaceId,
    targetWorkspaceId: scope.targetWorkspaceId,
    movedIds,
    existingTarget: scope.existingTarget,
    projectNames: scope.projectNames,
  }
  const startIndex = from.model ? Math.max(0, order.indexOf(from.model)) : 0
  let doneAny = false

  for (let i = startIndex; i < order.length; i++) {
    const model = order[i]!
    const all = rows.get(model) ?? []
    const cursor = i === startIndex ? Math.max(0, from.cursor ?? 0) : 0
    for (let offset = cursor; offset < all.length; offset += SERVE_CHUNK) {
      const chunk = all.slice(offset, offset + SERVE_CHUNK)
      doneAny = true
      yield {
        model,
        rows: chunk.map((row) => rewriteRowForMove(model, row, ctx)),
        cursor: offset + chunk.length,
        done: false,
      }
    }
  }
  if (!doneAny) yield { model: from.model ?? '', rows: [], cursor: 0, done: true }
  else yield { model: '', rows: [], cursor: 0, done: true }
}

/**
 * Where a project's files live on the source: its checkout, or the managed dir.
 *
 * The workspace root is a pseudo-project (`WORKSPACE_ROOT_ID`) that lives at
 * `.workspace-roots/<id>` rather than under its own name, so it resolves through
 * `moveDirFor` and never consults `ProjectFolder`.
 *
 * The `ProjectFolder` lookup is scoped to the workspace as well as the project:
 * a folder-linked checkout is a path on *this* machine, and a `projectId` that
 * belongs somewhere else must not redirect a read to it (SEC-18). The route has
 * already refused that id via `requireMoveProject`; this is the same check at the
 * point the path is built.
 */
export async function sourceProjectDir(
  db: any,
  workspaceId: string,
  projectId: string,
  base = workspacesDir(),
): Promise<{ dir: string; folderLinked: boolean }> {
  if (projectId === WORKSPACE_ROOT_ID || projectId.startsWith('.workspace-roots/')) {
    return { dir: moveDirFor({ projectId, workspaceId, base }), folderLinked: false }
  }
  const folder: { path: string } | null = await db.projectFolder
    .findFirst({
      where: { projectId, project: { workspaceId } },
      select: { path: true },
    })
    .catch(() => null)
  if (folder?.path) return { dir: folder.path, folderLinked: true }
  return { dir: moveDirFor({ projectId, workspaceId, base }), folderLinked: false }
}

/** Every project id of a workspace, for the sources that need the whole set. */
export async function workspaceProjectIds(db: any, workspaceId: string): Promise<string[]> {
  const rows: Array<{ id: string }> = await db.project
    .findMany({ where: { workspaceId }, select: { id: true } })
    .catch(() => [])
  return (rows ?? []).map((row) => row.id)
}

/**
 * Everything the source holds for one project (or the workspace root), hashed.
 *
 * On Kubernetes there is no directory to walk: the project's files live in its
 * runtime pod and the workspace's own files in the merged workspace runtime, so
 * the manifest comes from the same sources export reads (`SHO-252`).
 */
export async function sourceFileManifest(
  db: any,
  input: { workspaceId: string; projectId: string; base?: string },
): Promise<MoveFileManifest> {
  if (moveUsesCloudStorage()) {
    if (isWorkspaceRootPath(input.projectId)) {
      return cloudWorkspaceRootFileManifest(
        input.workspaceId,
        await workspaceProjectIds(db, input.workspaceId),
      )
    }
    return cloudProjectFileManifest(input.projectId)
  }
  const base = input.base ?? workspacesDir()
  const { dir, folderLinked } = await sourceProjectDir(db, input.workspaceId, input.projectId, base)
  // A managed project's repo travels with it — it has no remote to re-clone the
  // history from (SHO-695). The workspace root is never a project repo.
  const keepGit = !folderLinked && !isWorkspaceRootPath(input.projectId)
  const walk = await walkMoveFiles(dir, { rules: moveIgnoreRules(dir, { keepGit }), hash: true })
  const entries: MoveFileEntry[] = walk.entries
  return { projectId: input.projectId, entries, ignored: walk.ignored }
}

export function readSourceFileBytes(
  dir: string,
  relPath: string,
): Uint8Array {
  let safe: string
  try {
    safe = assertSafeRelPath(relPath)
  } catch {
    throw new WorkspaceMoveError('That file path is not allowed.', 400, 'workspace_move_unsafe_path')
  }
  try {
    return new Uint8Array(readFileSync(join(dir, safe)))
  } catch {
    throw new WorkspaceMoveError(`No such file in this project: ${safe.slice(0, 120)}`, 404, 'workspace_move_file_not_found')
  }
}

/**
 * One file's bytes from the side that holds the workspace.
 *
 * Local sources read the directory `sourceProjectDir` resolved (a checkout for a
 * folder-linked project, `WORKSPACES_DIR/<id>` otherwise); a Kubernetes source
 * reads them from the runtime pod, because the API pod has no files of its own.
 */
export async function readSourceFile(
  db: any,
  input: { workspaceId: string; projectId: string; path: string; base?: string },
): Promise<Uint8Array> {
  if (moveUsesCloudStorage()) {
    if (isWorkspaceRootPath(input.projectId)) {
      return readCloudWorkspaceRootFile(
        input.workspaceId,
        await workspaceProjectIds(db, input.workspaceId),
        input.path,
      )
    }
    return readCloudProjectFile(input.projectId, input.path)
  }
  const { dir } = await sourceProjectDir(
    db,
    input.workspaceId,
    input.projectId,
    input.base ?? workspacesDir(),
  )
  return readSourceFileBytes(dir, input.path)
}

export async function setEnabledAtSource(
  db: any,
  input: { workspaceId: string; kind: HandoverKind; ids: string[]; enabled: boolean },
): Promise<void> {
  if (!input.ids.length) return
  const model = input.kind === 'schedule' ? 'agentSchedule' : 'eventSubscription'
  // Scoped to the workspace: an id from anywhere in the instance used to flip a
  // schedule or trigger the caller has no business touching (SEC-18).
  await db[model].updateMany({
    where: { id: { in: input.ids }, workspaceId: input.workspaceId },
    data: { enabled: input.enabled },
  })
}

/**
 * The "Moved to <target>" marker. The source is kept (decision D1), so this is
 * the only thing a switch over writes on this side apart from `enabled = false`.
 *
 * A partial move into an existing workspace marks only the projects it handed
 * over (SHO-631). The workspace around them is still live — its other projects
 * and schedules run — so marking it moved would put a banner on a workspace that
 * has not moved and hide the projects that never left.
 */
export async function markSourceMoved(
  db: any,
  sourceWorkspaceId: string,
  targetWorkspaceId: string | null,
  projectIds?: string[] | null,
): Promise<void> {
  if (projectIds && projectIds.length) {
    await db.project.updateMany({
      where: { id: { in: projectIds }, workspaceId: sourceWorkspaceId },
      data: { movedToWorkspaceId: targetWorkspaceId, movedAt: targetWorkspaceId ? new Date() : null },
    })
    return
  }
  await db.workspace.update({
    where: { id: sourceWorkspaceId },
    data: { movedToWorkspaceId: targetWorkspaceId, movedAt: targetWorkspaceId ? new Date() : null },
  })
}
