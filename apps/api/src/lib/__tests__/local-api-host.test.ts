// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The local API binds loopback by default (SHO-654).
 *
 * While it bound every interface, a laptop on the same Wi-Fi answered the whole
 * local API to anyone who found the port — chats, agents and (after SHO-651) any
 * file on disk. `resolveLocalApiHost()` is what `local-server.ts` hands Bun, so
 * this pins the default, the opt-in, and the address a real `Bun.serve` reports.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { resolveLocalApiHost } from '../local-api-host'

const servers: Array<ReturnType<typeof Bun.serve>> = []

afterAll(() => {
  for (const server of servers) server.stop(true)
})

describe('resolveLocalApiHost', () => {
  test('binds loopback when nothing asks otherwise', () => {
    expect(resolveLocalApiHost({})).toBe('127.0.0.1')
  })

  test('ignores a blank override', () => {
    expect(resolveLocalApiHost({ SHOGO_API_HOST: '   ' })).toBe('127.0.0.1')
  })

  test('honours the explicit opt-in', () => {
    expect(resolveLocalApiHost({ SHOGO_API_HOST: '0.0.0.0' })).toBe('0.0.0.0')
    expect(resolveLocalApiHost({ SHOGO_API_HOST: ' 192.168.1.20 ' })).toBe('192.168.1.20')
  })

  test('a server started the way local-server.ts starts one reports 127.0.0.1', () => {
    const server = Bun.serve({
      port: 0,
      hostname: resolveLocalApiHost({}),
      fetch: () => new Response('ok'),
    })
    servers.push(server)
    expect(server.hostname).toBe('127.0.0.1')
    // Not reachable on any other interface: the wildcard bind is the bug.
    expect(server.hostname).not.toBe('0.0.0.0')
  })
})
