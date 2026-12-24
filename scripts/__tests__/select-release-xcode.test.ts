// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-730: 2.7.6 and 2.7.7 were built on the `xcode-27` runner with the iOS 27
 * SDK and trapped at launch on iOS 27 (UIKit
 * _UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption), while the
 * native smoke ran Xcode 26 and stayed green.
 *
 * scripts/ci/select-release-xcode.sh is now the one place the release toolchain
 * is chosen. These tests run the real script against fake Xcode.app bundles
 * with stubbed xcodebuild/xcrun/sudo, and assert both workflows go through it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const ROOT = resolve(import.meta.dir, '../..')
const SCRIPT = resolve(ROOT, 'scripts/ci/select-release-xcode.sh')

let root: string
let apps: string
let bin: string
let outDir: string

/** Install a fake Xcode.app whose xcodebuild reports `version` and SDK `sdk`. */
function fakeXcode(name: string, version: string, sdk: string) {
  const app = join(apps, `${name}.app`)
  mkdirSync(join(app, 'Contents', 'Developer'), { recursive: true })
  writeFileSync(join(apps, `${name}.version`), version)
  writeFileSync(join(apps, `${name}.sdk`), sdk)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'select-xcode-'))
  apps = join(root, 'Applications')
  bin = join(root, 'bin')
  outDir = join(root, 'out')
  mkdirSync(apps)
  mkdirSync(bin)
  mkdirSync(outDir)

  // The stubs resolve the fake app from DEVELOPER_DIR and read its fixtures.
  writeFileSync(
    join(bin, 'xcodebuild'),
    `#!/usr/bin/env bash
case "\${1:-}" in
  -version)
    app="\${DEVELOPER_DIR%/Contents/Developer}"
    name="$(basename "$app" .app)"
    [ -f "$FAKE_APPS/$name.version" ] || { echo "xcodebuild: error: invalid DEVELOPER_DIR" >&2; exit 1; }
    echo "Xcode $(cat "$FAKE_APPS/$name.version")"
    echo "Build version 17F00"
    ;;
  *) echo "unexpected xcodebuild $*" >&2; exit 2 ;;
esac
`,
  )
  writeFileSync(
    join(bin, 'xcrun'),
    `#!/usr/bin/env bash
if [ "$*" = "--sdk iphoneos --show-sdk-version" ]; then
  app="\${DEVELOPER_DIR%/Contents/Developer}"
  cat "$FAKE_APPS/$(basename "$app" .app).sdk"
  exit 0
fi
echo "unexpected xcrun $*" >&2
exit 2
`,
  )
  writeFileSync(join(bin, 'sudo'), `#!/usr/bin/env bash\necho "sudo $*" >> "$FAKE_APPS/sudo.log"\n`)
  for (const f of ['xcodebuild', 'xcrun', 'sudo']) chmodSync(join(bin, f), 0o755)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function run(opts: { major?: string } = {}) {
  const githubOutput = join(outDir, `output-${Math.random().toString(36).slice(2)}`)
  const githubEnv = join(outDir, `env-${Math.random().toString(36).slice(2)}`)
  writeFileSync(githubOutput, '')
  writeFileSync(githubEnv, '')
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_APPS: apps,
    XCODE_APPLICATIONS_DIR: apps,
    GITHUB_OUTPUT: githubOutput,
    GITHUB_ENV: githubEnv,
  }
  if (opts.major === undefined) delete env.RELEASE_XCODE_MAJOR
  else env.RELEASE_XCODE_MAJOR = opts.major
  const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env })
  const parse = (file: string) =>
    Object.fromEntries(
      readFileSync(file, 'utf-8')
        .split('\n')
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, outputs: parse(githubOutput), env: parse(githubEnv) }
}

describe('SHO-730 · select-release-xcode.sh chooses the release toolchain', () => {
  test('picks the newest Xcode 26.x and ignores an installed Xcode 27', () => {
    rmSync(apps, { recursive: true, force: true })
    mkdirSync(apps)
    fakeXcode('Xcode_26.1.1', '26.1.1', '26.5')
    fakeXcode('Xcode_26.6', '26.6', '26.5')
    fakeXcode('Xcode_27.2', '27.2', '27.2')

    const r = run()
    expect(r.status).toBe(0)
    expect(r.outputs.xcode_version).toBe('26.6')
    expect(r.outputs.xcode_major).toBe('26')
    expect(r.outputs.ios_sdk_version).toBe('26.5')
    expect(r.outputs.expected_dtsdk).toBe('iphoneos26.5')
    expect(r.outputs.expected_dtxcode_major).toBe('26')
    expect(r.outputs.developer_dir).toContain('Xcode_26.6.app/Contents/Developer')
    expect(r.env.DEVELOPER_DIR).toBe(r.outputs.developer_dir)
    expect(readFileSync(join(apps, 'sudo.log'), 'utf-8')).toContain(
      `xcode-select --switch ${r.outputs.developer_dir}`,
    )
  })

  test('RELEASE_XCODE_MAJOR overrides the required major (the throwaway Xcode 27 proof run)', () => {
    const r = run({ major: '27' })
    expect(r.status).toBe(0)
    expect(r.outputs.xcode_version).toBe('27.2')
    expect(r.outputs.xcode_major).toBe('27')
    expect(r.outputs.expected_dtsdk).toBe('iphoneos27.2')
  })

  test('fails when no Xcode of the required major is installed, listing what is', () => {
    const r = run({ major: '28' })
    expect(r.status).not.toBe(0)
    expect(r.stdout).toContain('No Xcode 28.x installed')
    expect(r.stdout).toContain('Xcode_26.6.app — Xcode 26.6')
  })

  test('fails when the selected Xcode reports an iOS SDK of another major', () => {
    rmSync(apps, { recursive: true, force: true })
    mkdirSync(apps)
    fakeXcode('Xcode_26.6', '26.6', '27.2')
    const r = run()
    expect(r.status).not.toBe(0)
    expect(r.stdout).toContain('iOS SDK major is wrong')
    expect(r.stdout).toContain('iphoneos SDK 27.2')
  })
})

const read = (file: string) => readFileSync(join(ROOT, file), 'utf-8')
const ios = read('.github/workflows/ios.yml')
const smoke = read('.github/workflows/native-smoke.yml')

/** One step of one job, from `- name: <name>` to the next step. */
function step(yaml: string, name: string): string {
  const lines = yaml.split('\n')
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`)
  if (start === -1) throw new Error(`no step '${name}'`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => l.trim().startsWith('- name: ') || /^ {2}[A-Za-z0-9_-]+:/.test(l))
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join('\n')
}

describe('SHO-730 · the release build and the native smoke share one toolchain', () => {
  test('ios.yml and native-smoke.yml both select Xcode through the shared script', () => {
    expect(step(ios, 'Select release Xcode (shared with native smoke)')).toContain(
      'bash scripts/ci/select-release-xcode.sh',
    )
    expect(step(smoke, 'Select release Xcode (shared with the release build)')).toContain(
      'bash scripts/ci/select-release-xcode.sh',
    )
    // Neither workflow picks an Xcode on its own any more.
    expect(ios).not.toContain('Select latest Xcode')
    expect(ios).not.toContain('Xcode 27 or later is required')
    expect(smoke).not.toContain('Select newest Xcode')
  })

  test('the release build job is no longer pinned to the xcode-27 runner', () => {
    const lines = ios.split('\n')
    const start = lines.findIndex((l) => l.trim() === 'build:')
    const runsOn = lines.slice(start, start + 25).find((l) => l.trim().startsWith('runs-on:'))
    expect(runsOn?.trim()).toBe('runs-on: macos-latest')
    expect(ios).not.toContain('runs-on: xcode-27')
  })

  test('the IPA identity step asserts DTSDKName and DTXcode against the selected Xcode', () => {
    const body = step(ios, 'Read IPA identity')
    expect(body).toContain("PlistBuddy -c 'Print :DTSDKName'")
    expect(body).toContain("PlistBuddy -c 'Print :DTXcode'")
    expect(body).toContain('expected_dtsdk')
    expect(body).toContain('expected_dtxcode_major')
    expect(body).toMatch(/DTSDK_NAME.*!=.*EXPECTED_DTSDK[\s\S]{0,600}?exit 1/)
    expect(body).toMatch(/DTXCODE_MAJOR.*!=.*EXPECTED_DTXCODE_MAJOR[\s\S]{0,600}?exit 1/)
  })

  test('native smoke boots an iPhone on the newest iOS runtime it has', () => {
    const body = step(smoke, 'Boot simulator and install (newest iOS runtime)')
    expect(body).toContain('xcrun simctl list runtimes -j')
    expect(body).toContain('sort_by(.version')
    expect(body).toContain('last | .identifier')
  })

  test('native smoke cold-launches and fails on a crash or a Shogo-*.ips report', () => {
    const body = step(smoke, 'Cold-launch crash check')
    expect(body).toContain('xcrun simctl launch')
    expect(body).toContain('sleep 20')
    expect(body).toContain('kill -0')
    expect(body).toContain('Shogo-*.ips')
    expect(body).toContain('Library/Logs/DiagnosticReports')
    expect(body).toMatch(/exit 1/)
  })

  test('the lane runs when the selection script changes', () => {
    expect(smoke).toContain("- 'scripts/ci/select-release-xcode.sh'")
  })
})
