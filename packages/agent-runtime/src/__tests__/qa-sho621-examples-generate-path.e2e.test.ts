// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-621 — QA e2e, executes the shipped `generate` scripts instead of only
 * reading them. SHO-616's acceptance test asserts the manifest text; this file
 * proves the text behaves, and that no shipped manifest left in these roots can
 * resolve `shogo` from PATH again.
 *
 * AC1  Every `package.json` that ships a `generate` script in the roots we
 *      deliver to users — the ten `packages/sdk/examples/*`, `templates/*` and
 *      the `packages/agent-runtime/tech-stacks/<stack>/starter` apps — names the
 *      installed SDK CLI by exact path. The set is discovered by walking the
 *      roots, so a new example with `bun x shogo generate` fails here without
 *      anyone remembering to add it to a list.
 * AC2  `bun run generate` in `todo-app` runs the SDK CLI it names: the file
 *      exists in the installed package, and `scripts/generate.ts` keeps its
 *      shebang on line 1 (on line 3 Bun refuses the file with a syntax error
 *      and the whole generate step exits 1).
 * AC3  In a folder without `node_modules`, the script fails fast with
 *      "Module not found" and never calls a `shogo` that is on PATH. The PATH
 *      is poisoned with a recording `shogo` binary for every shipped manifest —
 *      that recording binary is what `bun x shogo` reaches in an uninstalled
 *      folder, and on a machine with the worker installed its `chat` default
 *      spends a paid agent turn on the word "generate".
 *
 * Fail-on-`main`: AC1/AC3 fail for all ten examples (`bun x shogo generate`),
 * and AC3's recording binary is invoked there — on `main` the runner would
 * start the global worker. AC2 fails when the shebang is on line 3.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

/** `packages/agent-runtime/src/__tests__` → repo root. */
const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..')

/** What every shipped `generate` script must be, byte for byte. */
const SDK_CLI_FROM_PROJECT = './node_modules/@shogo-ai/sdk/bin/cli.mjs'
const GENERATE_SCRIPT = `bun ${SDK_CLI_FROM_PROJECT} generate`

/** Roots we ship to users; anything else is repo-internal tooling. */
const SHIPPED_ROOTS = [
  'packages/sdk/examples',
  'templates',
  'packages/agent-runtime/tech-stacks',
]

/** Directories a walk must never descend into. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.tmp',
  '.turbo',
  'coverage',
  'playwright-report',
  '.next',
])

function walk(dir: string, found: string[] = []): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return found
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue
    const path = join(dir, name)
    if (name === 'package.json') {
      found.push(path)
      continue
    }
    let isDirectory = false
    try {
      isDirectory = statSync(path).isDirectory()
    } catch {
      continue
    }
    if (isDirectory) walk(path, found)
  }
  return found
}

interface Manifest {
  /** Repo-relative posix path, for readable failures. */
  file: string
  dir: string
  script: string
}

/** Every shipped manifest with a `generate` script. */
function generateManifests(): Manifest[] {
  const out: Manifest[] = []
  for (const root of SHIPPED_ROOTS) {
    for (const path of walk(join(REPO_ROOT, root))) {
      const pkg = JSON.parse(readFileSync(path, 'utf-8'))
      const script = pkg.scripts?.generate
      if (typeof script === 'string') {
        out.push({
          file: relative(REPO_ROOT, path).split(sep).join('/'),
          dir: path.slice(0, path.length - 'package.json'.length - 1),
          script,
        })
      }
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file))
}

let scratch: string
let pathBin: string
let marker: string

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'qa-sho621-'))
  pathBin = join(scratch, 'path-bin')
  marker = join(scratch, 'global-shogo-called.txt')
  mkdirSync(pathBin, { recursive: true })
  // Stand-in for the global `@shogo-ai/worker` binary: records every call so a
  // fall-through to PATH is an assertion failure, not a paid agent turn.
  const fake = join(pathBin, 'shogo')
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\nexit 0\n`)
  chmodSync(fake, 0o755)
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

describe('AC1 — shipped manifests name the installed SDK CLI by path', () => {
  it('finds the examples, the templates and the tech-stack starters', () => {
    const files = generateManifests().map((m) => m.file)

    for (const name of [
      '_template',
      'ai-chat',
      'booking-app',
      'crm',
      'expense-tracker',
      'feedback-form',
      'form-builder',
      'inventory',
      'kanban',
      'todo-app',
    ]) {
      expect(files).toContain(`packages/sdk/examples/${name}/package.json`)
    }
    expect(files).toContain('templates/runtime-template/package.json')
    for (const starter of ['expo-app', 'expo-three', 'react-native']) {
      expect(files).toContain(
        `packages/agent-runtime/tech-stacks/${starter}/starter/package.json`,
      )
    }
    // Guards against a silent pass on a tree with the roots moved away.
    expect(generateManifests().length).toBeGreaterThanOrEqual(14)
  })

  it('every one of them runs the SDK CLI by path, none through PATH', () => {
    const offenders = generateManifests()
      .filter((m) => m.script !== GENERATE_SCRIPT)
      .map((m) => `${m.file} → generate: ${m.script}`)

    expect(offenders).toEqual([])
  })

  it('the path names a file the SDK package actually publishes', () => {
    const sdkPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages', 'sdk', 'package.json'), 'utf-8'),
    )
    const bin = sdkPkg.bin?.shogo
    expect(bin).toBe('./bin/cli.mjs')
    expect(existsSync(join(REPO_ROOT, 'packages', 'sdk', 'bin', 'cli.mjs'))).toBe(true)
    expect(SDK_CLI_FROM_PROJECT).toBe(`./node_modules/@shogo-ai/sdk/${bin!.replace('./', '')}`)
  })
})

describe('AC2 — todo-app generate runs the CLI it names', () => {
  it('the installed CLI and the example schema are on disk', () => {
    const app = join(REPO_ROOT, 'packages', 'sdk', 'examples', 'todo-app')
    expect(existsSync(join(app, SDK_CLI_FROM_PROJECT))).toBe(true)
    expect(existsSync(join(app, 'prisma', 'schema.prisma'))).toBe(true)
  })

  it('scripts/generate.ts keeps its shebang on line 1', () => {
    const scripts = generateManifests()
      .map((m) => join(m.dir, 'scripts', 'generate.ts'))
      .filter((p) => existsSync(p))
    expect(scripts.length).toBeGreaterThanOrEqual(1)

    for (const path of scripts) {
      const first = readFileSync(path, 'utf-8').split('\n', 1)[0]
      expect(`${relative(REPO_ROOT, path)}: ${first}`).toBe(
        `${relative(REPO_ROOT, path)}: #!/usr/bin/env bun`,
      )
    }
  })
})

describe('AC3 — an uninstalled folder fails fast and never calls a global shogo', () => {
  it('every shipped generate script refuses to run without the SDK', () => {
    const manifests = generateManifests()
    expect(manifests.length).toBeGreaterThanOrEqual(14)

    for (const manifest of manifests) {
      const project = join(scratch, manifest.file.replace(/[/.]/g, '_'))
      mkdirSync(project, { recursive: true })
      writeFileSync(
        join(project, 'package.json'),
        JSON.stringify({ name: 'qa-sho621-probe', private: true, scripts: { generate: manifest.script } }),
      )

      const run = spawnSync('bun', ['run', 'generate'], {
        cwd: project,
        encoding: 'utf-8',
        env: {
          PATH: `${pathBin}:${process.env.PATH ?? ''}`,
          HOME: scratch,
          TMPDIR: scratch,
        },
      })

      const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
      expect(`${manifest.file}: exit ${run.status}`).toBe(`${manifest.file}: exit 1`)
      expect(output).toContain('Module not found')
      expect(output).toContain(SDK_CLI_FROM_PROJECT)
    }

    // The recording global `shogo` was never reached by any of the fourteen.
    expect(existsSync(marker)).toBe(false)
  })

  it('the probe would catch a PATH fall-through', () => {
    // Positive control: the same poisoned PATH does record a call, so the
    // "marker absent" assertion above cannot pass vacuously.
    const control = spawnSync('shogo', ['generate'], {
      encoding: 'utf-8',
      env: { PATH: `${pathBin}:${process.env.PATH ?? ''}`, HOME: scratch },
    })
    expect(control.status).toBe(0)
    expect(readFileSync(marker, 'utf-8').trim()).toBe('generate')
  })
})
