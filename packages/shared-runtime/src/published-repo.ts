// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The repo a published pod restores.
 *
 * A published pod reads `<projectId>/repo.git.tar.gz` and expects the project's
 * files at the repo ROOT, because it hydrates them straight into `WORKSPACE_DIR`
 * (`restoreRepoFromStore`). An editing runtime does not always have a repo with
 * that shape:
 *
 *   - a Knative dev pod IS the project root, so its own `.git` is right;
 *   - a metal runtime is a merged root — the project lives at
 *     `<WORKSPACE_DIR>/<projectId>/` and the one `.git` there is the MERGED
 *     ROOT repo, whose tree holds `<projectId>/…` paths (and nothing at all for
 *     a member that was detached from it, see `detachMemberFromRootRepo`).
 *
 * Restoring that repo into a published pod would either nest the app one
 * directory deep or serve an empty tree, which is why a metal-edited publish
 * used to fall back to a stale source archive (SHO-736). So the publish writes
 * the repo the pod actually needs: this module builds a project-ROOTED,
 * single-commit repo of the project's current tree, tags it `published/<sub>`
 * like the editing repo's pointer, and packs its `.git`.
 *
 * The commit is synthetic (one commit, no editing history) — a published pod is
 * read-only and never commits, and the tree is what has to be exact. Its sha is
 * the stamp the publish puts on the pod (`SHOGO_PUBLISHED_COMMIT_SHA`), so a pod
 * that restores this repo can prove it is serving the source this publish wrote.
 *
 * The tree is built from the work tree's own `.gitignore` (plus the dependency
 * directories), so what ships is what `git ls-files` would list: `node_modules`
 * and the gitignored `.env*` secrets stay behind, exactly as in the editing repo.
 */

import { spawn } from './child-process'
import { getShogoAgentEmail, getShogoAgentName } from './agent-attribution'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

type Logger = Pick<Console, 'log' | 'warn' | 'error'>

/** Never source: dependency installs and build caches, at any depth. */
const PUBLISHED_REPO_EXCLUDES = [
  'node_modules/',
  '.expo/',
  '.expo-shared/',
  '.metro-cache/',
  '.bun/',
  '.npm/',
  '.cache/',
  'playwright-report/',
  'test-results/',
  // A nested repo (a folder-linked/GitHub project) is not part of this tree.
  '.git/',
]

const GIT_TIMEOUT_MS = 10 * 60 * 1000

interface SpawnResult {
  exitCode: number
  stdout: string
  stderr: string
}

function runGit(args: string[], env?: NodeJS.ProcessEnv): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      env: { ...process.env, ...(env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const out: string[] = []
    const err: string[] = []
    child.stdout?.setEncoding('utf-8')
    child.stderr?.setEncoding('utf-8')
    child.stdout?.on('data', (c: string) => out.push(c))
    child.stderr?.on('data', (c: string) => err.push(c))
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(new Error(`git ${args[0]} timed out after ${GIT_TIMEOUT_MS}ms`))
    }, GIT_TIMEOUT_MS)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? -1, stdout: out.join(''), stderr: err.join('') })
    })
  })
}

async function git(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const r = await runGit(args, env)
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} exited ${r.exitCode}: ${(r.stderr || '').slice(0, 500)}`)
  return r.stdout
}

function runTar(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${stderr.slice(0, 500)}`))))
  })
}

export interface BuildPublishedRepoInput {
  /** The project's tree, e.g. `<merged root>/<projectId>`. */
  dir: string
  /** Tag the synthetic commit carries — `published/<subdomain>`, as on the editing repo. */
  tag: string
  /** Where the packed `.git` tarball is written. */
  destPath: string
  logger?: Logger
}

export interface BuildPublishedRepoResult {
  /** The synthetic commit: what the publish stamps on the pod. */
  sha: string
  bytes: number
}

/**
 * Build the published pod's repo from `dir` and pack it to `destPath`.
 * Returns null when the tree has nothing to commit (a brand-new project).
 *
 * Nothing in `dir` is touched: the repo is built in a private temp dir with
 * `--work-tree` pointed at the project, so the editing runtime keeps its own
 * merged-root `.git` and its index.
 */
export async function buildPublishedRepo(input: BuildPublishedRepoInput): Promise<BuildPublishedRepoResult | null> {
  const { dir, tag, destPath, logger = console } = input
  if (!existsSync(dir)) throw new Error(`project tree ${dir} does not exist`)
  const stage = mkdtempSync(join(tmpdir(), 'published-repo-'))
  const gitDir = join(stage, '.git')
  const at = (args: string[], env?: NodeJS.ProcessEnv) => git(['--git-dir', gitDir, '--work-tree', dir, ...args], env)
  try {
    await git(['init', '--quiet', '--initial-branch=main', stage])
    writeFileSync(join(gitDir, 'info', 'exclude'), `${PUBLISHED_REPO_EXCLUDES.join('\n')}\n`)
    await at(['add', '-A'])
    const diff = await runGit(['--git-dir', gitDir, '--work-tree', dir, 'diff', '--cached', '--quiet'])
    if (diff.exitCode === 0) {
      logger.warn(`[published-repo] ${dir} has nothing to commit — no published repo written`)
      return null
    }
    const identEnv: NodeJS.ProcessEnv = {
      GIT_AUTHOR_NAME: getShogoAgentName(),
      GIT_AUTHOR_EMAIL: getShogoAgentEmail(),
      GIT_COMMITTER_NAME: getShogoAgentName(),
      GIT_COMMITTER_EMAIL: getShogoAgentEmail(),
    }
    await at(['commit', '--quiet', '--no-verify', '-m', `Published source (${tag})`], identEnv)
    if (tag) await git(['--git-dir', gitDir, 'tag', '--force', tag], identEnv)
    const sha = (await git(['--git-dir', gitDir, 'rev-parse', 'HEAD'])).trim()
    await runTar(['-czf', destPath, '-C', stage, '.git'])
    return { sha, bytes: statSync(destPath).size }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
