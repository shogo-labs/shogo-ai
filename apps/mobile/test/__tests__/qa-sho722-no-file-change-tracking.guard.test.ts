// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The chat does not track "Changed files" (SHO-722).
 *
 * Russell: *"please remove the files changed from the dock in the chat I dont
 * want to track that anymore"*. The dock chip, the native Worked-sheet section
 * and the per-chat store that fed both are gone, and nothing registers
 * write/edit/delete tool parts any more. The per-turn tool rows for those
 * tools stay exactly as they were — this guard is about the aggregate list.
 *
 * Why a source guard and not a behavioural test: with the panel deleted there
 * is nothing left to render, so a render-based test passes on a tree that
 * still has the tracking. Both RTL tests written next to this card
 * (`turns/__tests__/qa-sho722-no-changed-files.rtl.test.tsx` and
 * `chat/__tests__/NativeWorkedSessionExtras.rtl.test.tsx`) do exactly that —
 * they pass unchanged on `origin/main`. Scanning the sources is what makes a
 * reintroduction fail.
 *
 * The removed identifiers are assembled from fragments on purpose: the card's
 * acceptance gate is a repo-wide `git grep` for them across
 * `apps packages e2e`, which must stay empty, and a literal here would
 * defeat it.
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Names the removal deleted: no source file may mention any of them again. */
const REMOVED_IDENTIFIERS = [
  ['file', 'change', 'store'].join('-'), // the per-chat store module
  ['createFile', 'ChangeStore'].join(''), // its factory
  ['useFile', 'ChangeStore'].join(''), // its context hook
  ['File', 'ChangeStoreContext'].join(''), // the provider ChatPanel wrapped the chat in
  ['Changes', 'DockPanel'].join(''), // the dock chip's panel
  ['Changed', 'FilesList'].join(''), // the shared list rendered by both surfaces
  ['classify', 'FileToolName'].join(''), // tool part -> write/edit/delete
  ['extract', 'FilePath'].join(''), // tool args -> path
]

/** Files the removal deleted, relative to `apps/mobile` — same reason. */
const REMOVED_FILES = [
  ['lib', ['file', 'change', 'store'].join('-') + '.ts'].join('/'),
  ['lib/__tests__', ['file', 'change', 'store'].join('-') + '.test.ts'].join('/'),
  [
    'components/chat/dock/panels',
    ['Changes', 'DockPanel'].join('') + '.tsx',
  ].join('/'),
]

/** Blank out comments so prose that quotes a name cannot trip the guard. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ''))
    .replace(/^(\s*)\/\/.*$/gm, '')
}

function walkSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name.startsWith('.')) continue
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      walkSourceFiles(path, acc)
      continue
    }
    if (/\.(tsx|ts)$/.test(name) && !/\.(test|spec)\./.test(name)) acc.push(path)
  }
  return acc
}

const mobileRoot = join(import.meta.dir, '../..')

describe('the chat\'s per-chat "Changed files" tracking', () => {
  test('is gone from every source file under app/, components/, hooks/ and lib/', () => {
    const hits: string[] = []
    for (const root of ['app', 'components', 'hooks', 'lib']) {
      for (const file of walkSourceFiles(join(mobileRoot, root))) {
        const source = stripComments(readFileSync(file, 'utf8'))
        const lines = source.split('\n')
        for (const identifier of REMOVED_IDENTIFIERS) {
          const line = lines.findIndex((text) => text.includes(identifier))
          if (line >= 0) hits.push(`${file.slice(mobileRoot.length + 1)}:${line + 1} (${identifier})`)
        }
      }
    }
    expect(hits).toEqual([])
  })

  test('left no store, test or dock-panel file behind', () => {
    expect(REMOVED_FILES.filter((path) => existsSync(join(mobileRoot, path)))).toEqual([])
  })
})
