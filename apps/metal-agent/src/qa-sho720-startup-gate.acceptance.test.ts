// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-720 acceptance criterion 1, at the boundary the control plane actually
 * talks to: over real HTTP, a host that has not finished `adopt()` must answer a
 * placement call with the drain's own retryable `503 + x-metal-restarting`, and
 * must be served normally the moment adoption is complete.
 *
 * The unit cases pin `StartupGate.refuses()` and `pool.open()`; this pins the
 * part that cost Nada App 33 minutes — that the refusal is what a POST really
 * gets, with the header the controller keys on, while reads stay up. It also
 * pins the ordering in `server.ts`: the gate has to run before the `/assign`
 * route, because a gate installed after it would still cold-boot a second VM.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { RESTARTING_HEADER, restartingResponse } from './request-drain'
import { StartupGate } from './startup-gate'

const servers: Array<ReturnType<typeof Bun.serve>> = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

describe('SHO-720 acceptance: a restarting agent serves no placement call', () => {
  test('POST /assign answers 503 x-metal-restarting until adopt() finishes, then is served', async () => {
    let adopted = false
    const gate = new StartupGate(() => adopted)
    const served: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (gate.refuses(path, req.method)) return restartingResponse()
        served.push(`${req.method} ${path}`)
        return Response.json({ ok: true })
      },
    })
    servers.push(server)
    const url = `http://127.0.0.1:${server.port}`

    // The call that started a second VM for c7d51ded: refused, retryably, and it
    // never reached the route that would have booted one.
    const refused = await fetch(`${url}/assign`, { method: 'POST' })
    expect(refused.status).toBe(503)
    expect(refused.headers.get(RESTARTING_HEADER)).toBe('1')
    expect(await refused.json()).toMatchObject({ retryable: true })
    expect(served).toEqual([])

    // A workspace member mount is the same hazard (it hydrates into a runtime).
    const member = await fetch(`${url}/runtimes/${encodeURIComponent('ws:proj:abc')}/members`, { method: 'POST' })
    expect(member.status).toBe(503)
    expect(member.headers.get(RESTARTING_HEADER)).toBe('1')

    // Liveness and reads stay answered: an agent that cannot answer them is
    // failed over, which is the opposite of what this window needs.
    expect((await fetch(`${url}/healthz`)).status).toBe(200)
    expect((await fetch(`${url}/vms`)).status).toBe(200)

    adopted = true
    expect((await fetch(`${url}/assign`, { method: 'POST' })).status).toBe(200)
    // The reads above are served (they cannot start a VM); the placement call is
    // the only POST that got through, and only after adoption finished.
    expect(served.filter((s) => s.startsWith('POST'))).toEqual(['POST /assign'])
  })

  test('server.ts decides the gate before it can reach the /assign route', () => {
    const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf-8')
    const handlerAt = src.indexOf('fetch(req, srv)')
    const gateAt = src.indexOf('startupGate.refuses(')
    // The route itself (not `isLongControlCall`, which also mentions /assign).
    const assignAt = src.indexOf("path === '/assign' && req.method")
    expect(handlerAt).toBeGreaterThan(-1)
    expect(gateAt).toBeGreaterThan(handlerAt)
    // A gate placed after the route would refuse nothing: the boot has happened.
    expect(assignAt).toBeGreaterThan(gateAt)
  })
})
