// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Source guard: the native auth smoke addresses the sign-in form by testID, not
 * by placeholder text (SHO-728).
 *
 * On Android a TextInput's hint never reaches the view hierarchy, so every
 * placeholder selector in `.maestro/*.yaml` matched only on iOS. The Android
 * lane therefore died with `Element not found: Text matching regex: Enter your
 * password` — after the emulator build had already spent half an hour — while
 * the same selectors looked fine in review. The ids below are the contract
 * between the flows and the form; keep them in step.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const repoRoot = resolve(root, '../..')

const FLOWS = ['smoke.yaml', 'sign-in.yaml', 'signed-in.yaml'].map((name) =>
  resolve(root, '.maestro', name),
)
const LOGIN_SCREEN = resolve(repoRoot, 'packages/shared-ui/src/screens/LoginScreen.tsx')
const INPUT_PRIMITIVE = resolve(repoRoot, 'packages/shared-ui/src/primitives/Input.tsx')

/** Sign-in form placeholders — unaddressable on Android, so never a selector. */
const PLACEHOLDERS = ['Enter your password', 'you@example.com', 'Create a password']

/** The ids the flows select; each must exist as a testID on the form. */
const AUTH_IDS = ['auth-email-input', 'auth-password-input', 'auth-signup-password-input']

describe('native auth smoke selectors (SHO-728)', () => {
  test('no flow selects the auth form by placeholder text', () => {
    const offenders: string[] = []

    for (const flow of FLOWS) {
      readFileSync(flow, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          const code = line.trim()
          if (code.startsWith('#')) return
          for (const placeholder of PLACEHOLDERS) {
            if (code.includes(`"${placeholder}`)) {
              offenders.push(`${basename(flow)}:${index + 1} selects "${placeholder}"`)
            }
          }
        })
    }

    expect(offenders).toEqual([])
  })

  test('every auth id the flows use exists on the form', () => {
    const screen = readFileSync(LOGIN_SCREEN, 'utf8')
    const used = FLOWS.flatMap((flow) =>
      [...readFileSync(flow, 'utf8').matchAll(/id: "(auth-[a-z-]+)"/g)].map((m) => m[1]),
    )

    expect(used.length).toBeGreaterThan(0)
    for (const id of new Set(used)) {
      expect(AUTH_IDS).toContain(id)
      expect(screen).toContain(`testID="${id}"`)
    }
  })

  test('the Input primitive forwards testID instead of dropping it', () => {
    const src = readFileSync(INPUT_PRIMITIVE, 'utf8')
    expect(src).toContain('testID?: string')
    expect(src).toContain('testID={testID}')
  })
})
