// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Main-side reveal/open for a local share (SHO-302, SHO-651). There is no
 * folder allowlist any more — the desktop is the user's own machine — so what
 * is left to prove is that only a real, absolute, regular file reaches
 * `shell`, and that `file:open` never launches something executable.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  LOCAL_FILE_EXECUTABLE_REVEALED,
  isLaunchable,
  openLocalFile,
  resolveLocalFile,
  revealLocalFile,
  type LocalFileShell,
} from '../local-file-target'

let root = ''
let outside = ''

/** A `shell` double that records every call it is given. */
function fakeShell(openPathResult = '') {
  const calls: { revealed: string[]; opened: string[] } = { revealed: [], opened: [] }
  const shell: LocalFileShell = {
    showItemInFolder: (filePath) => calls.revealed.push(filePath),
    openPath: async (filePath) => {
      calls.opened.push(filePath)
      return openPathResult
    },
  }
  return { shell, calls }
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-file-target-')))
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'local-file-target-outside-')))
  mkdirSync(join(root, 'proj-a', 'out'), { recursive: true })
  writeFileSync(join(root, 'proj-a', 'out', 'report.pdf'), 'pdf')
  writeFileSync(join(outside, 'loose.txt'), 'nope')
  symlinkSync(outside, join(root, 'proj-a', 'escape'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

describe('resolveLocalFile', () => {
  it('resolves a regular file and returns its real path', () => {
    expect(resolveLocalFile(join(root, 'proj-a', 'out', 'report.pdf'))).toBe(
      join(root, 'proj-a', 'out', 'report.pdf'),
    )
  })

  it('resolves a file in a temp dir outside every Shogo folder', () => {
    expect(resolveLocalFile(join(outside, 'loose.txt'))).toBe(join(outside, 'loose.txt'))
  })

  it('follows a symlink to the file it names, wherever that is', () => {
    expect(resolveLocalFile(join(root, 'proj-a', 'escape', 'loose.txt'))).toBe(
      join(outside, 'loose.txt'),
    )
  })

  it('refuses a relative path, a directory and a missing file', () => {
    expect(resolveLocalFile('proj-a/out/report.pdf')).toBeNull()
    expect(resolveLocalFile(join(root, 'proj-a'))).toBeNull()
    expect(resolveLocalFile(join(root, 'nope.pdf'))).toBeNull()
  })

  it('refuses an empty path', () => {
    expect(resolveLocalFile('')).toBeNull()
  })
})

describe('isLaunchable', () => {
  const file = { mode: 0o100644 }
  const executable = { mode: 0o100755 }

  it('is true for a script or installer whatever its mode', () => {
    for (const name of ['run.command', 'install.sh', 'setup.exe', 'tool.PS1']) {
      expect(isLaunchable(join(outside, name), file, 'darwin')).toBe(true)
    }
  })

  it('is true for an extensionless file with an execute bit on POSIX', () => {
    expect(isLaunchable(join(outside, 'docker-helper'), executable, 'darwin')).toBe(true)
    expect(isLaunchable(join(outside, 'docker-helper'), executable, 'linux')).toBe(true)
  })

  it('is false for a document or media file', () => {
    for (const name of ['report.pdf', 'clip.mp4', 'notes.md', 'photo.png']) {
      expect(isLaunchable(join(outside, name), file, 'darwin')).toBe(false)
    }
  })

  it('ignores the mode bits on Windows, where they mean nothing', () => {
    expect(isLaunchable(join(outside, 'docker-helper'), executable, 'win32')).toBe(false)
  })
})

describe('revealLocalFile', () => {
  it('shows the resolved file in its folder', () => {
    const { shell, calls } = fakeShell()
    expect(revealLocalFile(join(outside, 'loose.txt'), shell)).toEqual({ ok: true })
    expect(calls.revealed).toEqual([join(outside, 'loose.txt')])
  })

  it('reveals a launchable file rather than refusing it', () => {
    const script = join(outside, 'run.command')
    writeFileSync(script, '#!/bin/sh\n')
    chmodSync(script, 0o755)
    const { shell, calls } = fakeShell()
    expect(revealLocalFile(script, shell)).toEqual({ ok: true })
    expect(calls.revealed).toEqual([script])
  })

  it('answers invalid_path / file_not_found instead of calling shell', () => {
    const { shell, calls } = fakeShell()
    expect(revealLocalFile('relative.pdf', shell)).toEqual({ ok: false, error: 'invalid_path' })
    expect(revealLocalFile(join(root, 'gone.pdf'), shell)).toEqual({
      ok: false,
      error: 'file_not_found',
    })
    expect(revealLocalFile(join(root, 'proj-a'), shell)).toEqual({
      ok: false,
      error: 'file_not_found',
    })
    expect(calls.revealed).toEqual([])
  })
})

describe('openLocalFile', () => {
  it('hands the OS the resolved path of an ordinary file', async () => {
    const { shell, calls } = fakeShell()
    expect(await openLocalFile(join(outside, 'loose.txt'), shell, 'darwin')).toEqual({ ok: true })
    expect(calls.opened).toEqual([join(outside, 'loose.txt')])
    expect(calls.revealed).toEqual([])
  })

  it('reports what the OS said when it cannot open the file', async () => {
    const { shell } = fakeShell('No application knows how to open this file')
    expect(await openLocalFile(join(outside, 'loose.txt'), shell, 'darwin')).toEqual({
      ok: false,
      error: 'No application knows how to open this file',
    })
  })

  it('never launches an executable: it reveals it and says so', async () => {
    const script = join(outside, 'setup.command')
    writeFileSync(script, '#!/bin/sh\necho hi\n')
    chmodSync(script, 0o755)
    const { shell, calls } = fakeShell()

    expect(await openLocalFile(script, shell, 'darwin')).toEqual({
      ok: false,
      error: LOCAL_FILE_EXECUTABLE_REVEALED,
    })
    expect(calls.opened).toEqual([])
    expect(calls.revealed).toEqual([script])
  })

  it('answers invalid_path / file_not_found without touching shell', async () => {
    const { shell, calls } = fakeShell()
    expect(await openLocalFile('', shell, 'darwin')).toEqual({ ok: false, error: 'invalid_path' })
    expect(await openLocalFile(join(root, 'gone.pdf'), shell, 'darwin')).toEqual({
      ok: false,
      error: 'file_not_found',
    })
    expect(calls.opened).toEqual([])
    expect(calls.revealed).toEqual([])
  })
})
