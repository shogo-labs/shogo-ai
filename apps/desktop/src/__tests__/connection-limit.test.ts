// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The switch is useless in two silent ways: set after the app is ready, or
 * naming a host the app does not call. `e2e/connection-limit.spec.ts` proves
 * in a real Electron that it works when neither is the case.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { LOCAL_API_HOST, liftLocalConnectionLimit } from '../connection-limit'

const source = (file: string) => readFileSync(path.join(import.meta.dir, '..', file), 'utf8')

describe('liftLocalConnectionLimit', () => {
  test('lifts the limit for the local API host only', () => {
    const switches: Array<[string, string]> = []
    liftLocalConnectionLimit({ appendSwitch: (name, value) => switches.push([name, value]) })
    expect(switches).toEqual([['ignore-connections-limit', 'localhost']])
  })

  test('names the host the app calls its local API by', () => {
    expect(source('preload.ts')).toContain(`apiUrl: \`http://${LOCAL_API_HOST}:\${apiPort}\``)
    expect(source('local-server.ts')).toContain(`return \`http://${LOCAL_API_HOST}:\${apiPort}\``)
  })

  test('runs before the app is ready', () => {
    const main = source('main.ts')
    const call = main.indexOf('\nliftLocalConnectionLimit(app.commandLine)')
    expect(call).toBeGreaterThan(-1)
    expect(call).toBeLessThan(main.indexOf('\napp.whenReady()'))
  })
})
