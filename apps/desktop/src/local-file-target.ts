// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * "Show in Finder" / "Open" on a file on this machine's disk.
 *
 * The renderer asks main to reveal or open a path that came from a `file://`
 * share_file link. Main does not trust the renderer's string, so it resolves
 * the path itself: it has to be absolute and realpath to a regular file. There
 * is no folder allowlist — this is the user's own computer, and their agents
 * can read those files with `exec` anyway (Russell, 2026-12-01).
 *
 * `file:open` keeps one guard the read route does not need: `shell.openPath`
 * launches whatever it is handed, so a chat link to `run.command` or
 * `setup.exe` would execute on click. A launchable file is revealed in its
 * folder instead, and the caller is told why it did not open.
 *
 * Pure node:fs + node:path, so it is unit-testable without Electron.
 */
import fs from 'node:fs'
import path from 'node:path'

/** What the `file:reveal` / `file:open` IPC answers. */
export type LocalFileActionResult = { ok: true } | { ok: false; error: string }

/** `file:open` on something the OS would run: it was shown in its folder. */
export const LOCAL_FILE_EXECUTABLE_REVEALED = 'executable_revealed'

/**
 * Extensions the OS runs rather than displays: scripts, installers and
 * shortcuts on macOS, Windows and Linux alike. `.app` bundles are directories,
 * so the regular-file check refuses them before this list matters.
 */
const LAUNCHABLE_EXTENSIONS = new Set([
  '.app',
  '.command',
  '.tool',
  '.sh',
  '.bash',
  '.zsh',
  '.csh',
  '.fish',
  '.py',
  '.rb',
  '.pl',
  '.scpt',
  '.applescript',
  '.workflow',
  '.terminal',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.jar',
  '.exe',
  '.com',
  '.bat',
  '.cmd',
  '.msi',
  '.ps1',
  '.vbs',
  '.vbe',
  '.js',
  '.wsf',
  '.lnk',
  '.url',
  '.webloc',
  '.desktop',
  '.appimage',
  '.run',
])

/** The two `shell` calls these handlers make, so a test can inject one. */
export interface LocalFileShell {
  showItemInFolder(filePath: string): void
  openPath(filePath: string): Promise<string>
}

/**
 * Real path of `filePath` when it is a regular file, or null otherwise: a
 * relative path, a missing file and a directory all answer null. Realpath'd
 * first, so a symlink resolves to the file it actually names.
 */
export function resolveLocalFile(filePath: string): string | null {
  if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return null
  try {
    const real = fs.realpathSync(filePath)
    return fs.statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

/**
 * Would opening this file launch a program instead of showing it? By
 * extension, or — on POSIX, where the mode bits mean something — because any
 * execute bit is set.
 */
export function isLaunchable(
  realPath: string,
  stats: { mode: number },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (LAUNCHABLE_EXTENSIONS.has(path.extname(realPath).toLowerCase())) return true
  if (platform === 'win32') return false
  return (stats.mode & 0o111) !== 0
}

/** `invalid_path` for a relative/empty path, `file_not_found` for nothing to act on. */
function localFileTarget(filePath: string): { target: string } | { error: string } {
  if (typeof filePath !== 'string' || !filePath || !path.isAbsolute(filePath)) {
    return { error: 'invalid_path' }
  }
  const target = resolveLocalFile(filePath)
  return target ? { target } : { error: 'file_not_found' }
}

/** Show the file in Finder / Explorer. Revealing launches nothing. */
export function revealLocalFile(filePath: string, shell: LocalFileShell): LocalFileActionResult {
  const resolved = localFileTarget(filePath)
  if ('error' in resolved) return { ok: false, error: resolved.error }
  shell.showItemInFolder(resolved.target)
  return { ok: true }
}

/**
 * Open the file with the OS's default app, unless that would run it: an
 * executable is shown in its folder and reported as `executable_revealed`.
 */
export async function openLocalFile(
  filePath: string,
  shell: LocalFileShell,
  platform: NodeJS.Platform = process.platform,
): Promise<LocalFileActionResult> {
  const resolved = localFileTarget(filePath)
  if ('error' in resolved) return { ok: false, error: resolved.error }

  let stats: fs.Stats
  try {
    stats = fs.statSync(resolved.target)
  } catch {
    return { ok: false, error: 'file_not_found' }
  }
  if (isLaunchable(resolved.target, stats, platform)) {
    shell.showItemInFolder(resolved.target)
    return { ok: false, error: LOCAL_FILE_EXECUTABLE_REVEALED }
  }

  const error = await shell.openPath(resolved.target)
  return error ? { ok: false, error } : { ok: true }
}
