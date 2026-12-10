// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-696 §C: the runtime's proxy to a `custom` project's OWN server.
 *
 * The contract that matters is the one a sign-in flow depends on: an SSO
 * hand-off must reach the browser as a redirect (not be followed by the
 * runtime), and the project's own `Set-Cookie` must survive verbatim.
 *
 * Driven against a real local HTTP server, so the fetch semantics (redirect
 * handling, header pass-through) are the real ones.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { proxyCustomServer } from '../custom-server-proxy'

let server: { port: number; stop: (force?: boolean) => void }

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/signin') {
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://studio.example/api/learn/sso?next=%2Flessons',
            'Set-Cookie': 'learn_session=abc123; Path=/; HttpOnly',
          },
        })
      }
      if (url.pathname === '/api/me') {
        return Response.json({ id: 'u1', query: url.search })
      }
      if (url.pathname === '/echo') return new Response(`${req.method}`)
      return new Response('not found', { status: 404 })
    },
  })
})

afterAll(() => server.stop(true))

function proxy(path: string, init: { method?: string; search?: string } = {}) {
  return proxyCustomServer({
    port: server.port,
    path,
    search: init.search ?? '',
    method: init.method ?? 'GET',
    headers: new Headers(),
    body: null,
  })
}

describe('proxyCustomServer', () => {
  it('returns the project\u2019s redirect instead of following it, keeping Location and Set-Cookie', async () => {
    const res = await proxy('/signin')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('https://studio.example/api/learn/sso?next=%2Flessons')
    expect(res.headers.get('set-cookie')).toContain('learn_session=abc123')
  })

  it('forwards the path and its query string, and returns the body and status', async () => {
    const res = await proxy('/api/me', { search: '?x=1' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'u1', query: '?x=1' })
  })

  it('passes a non-GET method through', async () => {
    expect(await (await proxy('/echo', { method: 'POST' })).text()).toBe('POST')
  })

  it('passes an unknown path and its 404 through rather than inventing a status', async () => {
    const res = await proxy('/nope')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('not found')
  })

  it('answers 502 when nothing is listening on the port', async () => {
    const res = await proxyCustomServer({
      port: 1,
      path: '/signin',
      search: '',
      method: 'GET',
      headers: new Headers(),
      body: null,
    })
    expect(res.status).toBe(502)
  })
})
