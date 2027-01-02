// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace repos the API serves are hydrated from storage the workspace pod
 * writes: a legacy `.git` tarball, or a bundle manifest that carries the
 * repo's config verbatim. Their hooks and config are therefore
 * attacker-controlled, and git will happily execute commands named there
 * (hooks, `core.fsmonitor`, filter/diff/merge drivers, credential helpers).
 *
 * Every hydrated `.git` goes through `sanitizeGitDir` before git touches its
 * working tree, and every git process the API runs against a workspace repo
 * uses `safeGitEnv`, so a missed vector still runs without the API's secrets.
 */

import { execFileSync } from '@shogo/shared-runtime/child-process'
import { existsSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'

const FORCED_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', 'false'],
  ['protocol.ext.allow', 'never'],
]

const PASSTHROUGH_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR']

/**
 * Minimal environment for a git child process: no inherited secrets, and the
 * config keys that run commands outside a repo's own config forced off.
 */
export function safeGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(FORCED_CONFIG.length),
  }
  for (const key of PASSTHROUGH_ENV) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  FORCED_CONFIG.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return { ...env, ...extra }
}

/** Config keys a hydrated repo may keep. None of them can name a command. */
const KEPT_CONFIG_KEY =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|longpaths|symlinks)|extensions\.(objectformat|refstorage)|user\.(name|email)|init\.defaultbranch|branch\.[^\n]+\.(remote|merge))$/i

function readConfig(path: string): Array<[string, string]> {
  // `--file` without `--includes` never follows `include.path`.
  const out = execFileSync('git', ['config', '--file', path, '--null', '--list'], {
    env: safeGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString()
  return out
    .split('\0')
    .filter(Boolean)
    .map((entry): [string, string] => {
      const nl = entry.indexOf('\n')
      return nl === -1 ? [entry, 'true'] : [entry.slice(0, nl), entry.slice(nl + 1)]
    })
}

/**
 * Strip everything executable from an untrusted `.git`: drop hooks and
 * per-worktree config, and rewrite `config` down to `KEPT_CONFIG_KEY`.
 * Throws if the config can't be parsed, so the caller fails closed.
 */
export function sanitizeGitDir(gitDir: string): void {
  rmSync(join(gitDir, 'hooks'), { recursive: true, force: true })
  rmSync(join(gitDir, 'config.worktree'), { force: true })
  const config = join(gitDir, 'config')
  const kept = existsSync(config) ? readConfig(config).filter(([key]) => KEPT_CONFIG_KEY.test(key)) : []
  const next = `${config}.sanitized`
  writeFileSync(next, '')
  for (const [key, value] of kept) {
    execFileSync('git', ['config', '--file', next, '--add', key, value], { env: safeGitEnv(), stdio: 'pipe' })
  }
  renameSync(next, config)
}
