// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-736 §B — the repo a published pod restores, against a REAL git repo.
//
// A published pod hydrates `<projectId>/repo.git.tar.gz` straight into
// `WORKSPACE_DIR`, so the repo root has to BE the project. A metal runtime is a
// merged root: the project lives at `<root>/<projectId>/`, and the one `.git`
// there is the merged-root repo. Restoring that into a pod nests the app one
// directory deep (or, for a member detached from it, serves nothing at all).
//
// So the publish builds a project-rooted repo from the project's tree. These
// cases run it for real: build from a tree shaped like a merged root member,
// unpack the tarball the way the pod does, and assert the app is at the root, the
// tag is there, the commit is the reported sha, and nothing gitignored leaked in.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildPublishedRepo } from './published-repo'

let dir: string
let project: string
let dest: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'published-repo-'))
  project = join(dir, 'proj-1')
  dest = join(dir, 'repo.git.tar.gz')
  mkdirSync(join(project, 'src'), { recursive: true })
  writeFileSync(join(project, 'package.json'), '{"name":"app"}\n')
  writeFileSync(join(project, 'src', 'index.ts'), 'export const answer = 42\n')
  writeFileSync(join(project, 'index.html'), '<html>published</html>\n')
  // Never source: a dependency install, and the editing runtime's secrets.
  mkdirSync(join(project, 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(join(project, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n')
  writeFileSync(join(project, '.env'), 'OPENAI_API_KEY=sk-live-secret\n')
  writeFileSync(join(project, '.gitignore'), 'node_modules/\n.env\n.env.*\n')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/**
 * Unpack and check out the tag exactly as the pod does: `restoreRepoFromStore`
 * untars `.git` and runs `git reset --hard HEAD`, then `initializePublished`
 * checks out `published/<subdomain>`.
 */
function restoreInto(): string {
  const work = join(dir, 'pod')
  mkdirSync(work, { recursive: true })
  execFileSync('tar', ['-xzf', dest, '-C', work])
  git(work, 'reset', '--hard', 'HEAD')
  git(work, 'checkout', '--quiet', 'published/my-site')
  return work
}

describe('buildPublishedRepo', () => {
  it('builds a project-rooted repo: the app is at the root, not one directory down', async () => {
    const built = await buildPublishedRepo({ dir: project, tag: 'published/my-site', destPath: dest })
    expect(built).not.toBeNull()

    const work = restoreInto()

    // What the published pod needs: `server.tsx` / `package.json` at WORKSPACE_DIR.
    expect(existsSync(join(work, 'package.json'))).toBe(true)
    expect(readFileSync(join(work, 'src', 'index.ts'), 'utf8')).toContain('answer = 42')
    expect(readFileSync(join(work, 'index.html'), 'utf8')).toContain('published')
    // The bug this replaces: the tree nested under the project id.
    expect(existsSync(join(work, 'proj-1'))).toBe(false)
  })

  it('tags the commit like the editing repo, and reports the sha it created', async () => {
    const built = await buildPublishedRepo({ dir: project, tag: 'published/my-site', destPath: dest })
    const work = restoreInto()

    expect(git(work, 'rev-parse', 'HEAD')).toBe(built!.sha)
    expect(git(work, 'rev-parse', 'published/my-site')).toBe(built!.sha)
    // One commit: a published pod is read-only and never commits.
    expect(git(work, 'rev-list', '--count', 'HEAD')).toBe('1')
  })

  it('leaves dependencies and the gitignored secrets behind', async () => {
    await buildPublishedRepo({ dir: project, tag: 'published/my-site', destPath: dest })
    const work = restoreInto()

    expect(existsSync(join(work, 'node_modules'))).toBe(false)
    expect(existsSync(join(work, '.env'))).toBe(false)
    expect(git(work, 'ls-files').split('\n').sort()).toEqual(['.gitignore', 'index.html', 'package.json', 'src/index.ts'])
  })

  it('does not touch the tree it built from', async () => {
    await buildPublishedRepo({ dir: project, tag: 'published/my-site', destPath: dest })

    // The editing runtime keeps its own merged-root `.git` and index.
    expect(existsSync(join(project, '.git'))).toBe(false)
    expect(existsSync(join(project, 'node_modules'))).toBe(true)
    expect(readFileSync(join(project, '.env'), 'utf8')).toContain('sk-live-secret')
  })

  it('reports nothing to publish for an empty tree instead of writing a bogus repo', async () => {
    const empty = join(dir, 'empty')
    mkdirSync(empty, { recursive: true })
    writeFileSync(join(empty, '.gitignore'), 'node_modules/\n')

    expect(await buildPublishedRepo({ dir: empty, tag: 'published/my-site', destPath: dest })).not.toBeNull()
    rmSync(dest, { force: true })
    const blank = join(dir, 'blank')
    mkdirSync(blank, { recursive: true })
    expect(await buildPublishedRepo({ dir: blank, tag: 'published/my-site', destPath: dest })).toBeNull()
    expect(existsSync(dest)).toBe(false)
  })
})
