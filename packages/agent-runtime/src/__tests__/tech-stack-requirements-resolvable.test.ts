// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Every `requirements.txt` a tech stack seeds must actually install. Each
// declared pin has to resolve to a real release on the index — a pin to a
// version that was never published fails the stack's whole `setup.sh` on its
// first line.
//
// SHO-652: python-data's starter pinned `jupyter>=4.0`, and the `jupyter`
// meta-package has only ever shipped 1.0.0 / 1.1.0 / 1.1.1, so
// `pip install -r requirements.txt` died with
//   ERROR: Could not find a version that satisfies the requirement jupyter>=4.0
// for every python-data project, on every surface.
//
// The check resolves without installing: `pip install --dry-run --no-deps`
// (pip >= 22.2, metadata only) and `pip download --no-deps` on older pip. Only
// the pins in the file are resolved, not their transitive trees, so a stack
// going red here always means "a version we wrote down does not exist".
//
// Network-gated: skipped cleanly when pip is missing or the index is
// unreachable, so an offline runner stays green.

import { describe, test, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'

const TECH_STACKS_DIR = join(import.meta.dir, '..', '..', 'tech-stacks')
const PYPI_URL = 'https://pypi.org/pypi/nbconvert/json'

interface PipInvocation {
  command: string
  prefixArgs: string[]
  version: [number, number]
}

function findPip(): PipInvocation | null {
  const candidates: Array<[string, string[]]> = [
    ['pip3', []],
    ['pip', []],
    ['python3', ['-m', 'pip']],
  ]
  for (const [command, prefixArgs] of candidates) {
    const res = spawnSync(command, [...prefixArgs, '--version'], {
      encoding: 'utf-8',
      timeout: 20_000,
    })
    if (res.status !== 0) continue
    const parsed = /^pip\s+(\d+)\.(\d+)/.exec((res.stdout || '').trim())
    if (!parsed) continue
    return {
      command,
      prefixArgs,
      version: [Number(parsed[1]), Number(parsed[2])],
    }
  }
  return null
}

function supportsDryRun(pip: PipInvocation): boolean {
  const [major, minor] = pip.version
  return major > 22 || (major === 22 && minor >= 2)
}

async function indexReachable(): Promise<boolean> {
  try {
    const res = await fetch(PYPI_URL, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json' },
    })
    return res.ok
  } catch {
    return false
  }
}

function findRequirementsFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue
    const path = join(dir, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      found.push(...findRequirementsFiles(path))
    } else if (entry === 'requirements.txt') {
      found.push(path)
    }
  }
  return found.sort()
}

const pip = findPip()
const REQUIREMENTS_FILES = pip ? findRequirementsFiles(TECH_STACKS_DIR) : []
const NETWORK = pip ? await indexReachable() : false

describe.skipIf(!pip || !NETWORK)('tech-stack requirements resolve on the index', () => {
  test('every seeded stack ships a requirements.txt we can check', () => {
    // Guards the walker itself: a broken glob would silently pass the suite.
    expect(REQUIREMENTS_FILES.length).toBeGreaterThan(0)
  })

  for (const file of REQUIREMENTS_FILES) {
    const label = relative(TECH_STACKS_DIR, file)
    test(
      `${label} pins only published versions`,
      () => {
        const downloadDir = mkdtempSync(join(tmpdir(), 'sho-tech-stack-req-'))
        try {
          const args = supportsDryRun(pip!)
            ? [
                'install',
                '--dry-run',
                '--no-deps',
                '--ignore-installed',
                '--quiet',
                '-r',
                file,
              ]
            : ['download', '--no-deps', '--quiet', '--dest', downloadDir, '-r', file]
          const res = spawnSync(pip!.command, [...pip!.prefixArgs, ...args], {
            encoding: 'utf-8',
            timeout: 180_000,
            env: { ...process.env, PIP_NO_INPUT: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' },
          })
          const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim()
          expect(output).not.toContain('Could not find a version')
          expect(output).not.toContain('No matching distribution found')
          expect(res.status).toBe(0)
        } finally {
          rmSync(downloadDir, { recursive: true, force: true })
        }
      },
      200_000,
    )
  }
})
