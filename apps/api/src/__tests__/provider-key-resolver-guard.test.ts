// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Guard: the OpenAI key is resolved, never read from the environment directly.
 *
 * Prod rotated the key in admin → Model catalog → Provider keys and chat picked
 * it up, but embeddings, transcription and the live meeting stream read
 * `process.env.OPENAI_API_KEY`, so they kept failing on a dead key for ~24 days
 * until a GitHub secret change and an API roll (SHO-664). Every one of those
 * paths now goes through `getNativeProviderApiKeySync('openai')`, which resolves
 * the admin-stored key first, per call.
 *
 * A new direct read silently reopens the same hole, so it fails here instead.
 * Use the resolver. If a read is genuinely correct, add the file below with the
 * reason and keep the count this file allows as tight as the truth.
 */
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative, resolve } from 'path'

const SRC = resolve(import.meta.dir, '..')

/** `.OPENAI_API_KEY` and the bracket form `['OPENAI_API_KEY']`. */
const DIRECT_READ = /process\.env(?:\.OPENAI_API_KEY\b|\[\s*['"`]OPENAI_API_KEY['"`]\s*\])/g

/**
 * Files allowed to name the env var, and why. `reads` is how many direct reads
 * the file may keep — 'any' only where the read IS the fallback.
 */
const ALLOWED: Record<string, { reads: number | 'any'; why: string }> = {
  'services/provider-credentials.service.ts': {
    reads: 'any',
    why: 'owns the env fallback the resolver is built on',
  },
  'server.ts': {
    reads: 1,
    why: 'the startup log prints whether the env var is set',
  },
  'routes/local-system.ts': {
    reads: 'any',
    why: 'desktop BYOK provider-key registry — the env NAME, not a key read',
  },
  'routes/tools-proxy.ts': {
    reads: 'any',
    why: 'tool-proxy provider map — the env NAME, not a key read',
  },
  'lib/eval-job-manager.ts': {
    reads: 'any',
    why: 'the k8s eval Job spec injects the env name',
  },
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      return name === '__tests__' || name === 'generated' || name === 'node_modules' ? [] : sourceFiles(path)
    }
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

/** repo-relative path under apps/api/src → direct `OPENAI_API_KEY` read count. */
export function countDirectOpenAIKeyReads(): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const file of sourceFiles(SRC)) {
    const n = readFileSync(file, 'utf-8').match(DIRECT_READ)?.length ?? 0
    if (n) counts[relative(SRC, file).split('\\').join('/')] = n
  }
  return counts
}

describe('the OpenAI key is resolved, not read from the environment', () => {
  const current = countDirectOpenAIKeyReads()

  test('no file outside the allow-list reads process.env.OPENAI_API_KEY', () => {
    const offenders = Object.keys(current).filter((file) => !(file in ALLOWED))
    expect(
      offenders,
      `Resolve the key with getNativeProviderApiKeySync('openai') instead (see the header of this test):\n${offenders.join('\n')}`,
    ).toEqual([])
  })

  test('an allowed file does not grow another read', () => {
    const grew = Object.entries(current)
      .filter(([file, n]) => {
        const allowed = ALLOWED[file]?.reads
        return typeof allowed === 'number' && n > allowed
      })
      .map(([file, n]) => `${file}: allowed ${ALLOWED[file].reads}, now ${n}`)
    expect(grew, `Lower the read count or use the resolver:\n${grew.join('\n')}`).toEqual([])
  })
})
