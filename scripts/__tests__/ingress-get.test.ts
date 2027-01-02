// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..', '..')
const SCRIPT = join(ROOT, '.github/scripts/ingress-get.sh')
const WORK = mkdtempSync(join(tmpdir(), 'ingress-get-'))
const BODY = join(WORK, 'body')
let server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const { pathname, search } = new URL(req.url)
      if (pathname === '/down') return new Response('no', { status: 503 })
      return Response.json({ host: req.headers.get('host'), path: pathname + search })
    },
  })
  const stub = join(WORK, 'kubectl')
  writeFileSync(
    stub,
    `#!/usr/bin/env bash
if [ -n "$STUB_FAIL" ]; then echo "error: unable to forward" >&2; exit 1; fi
echo "Forwarding from 127.0.0.1:$STUB_PORT -> 8080"
exec sleep 30
`,
  )
  chmodSync(stub, 0o755)
})

afterAll(() => {
  server.stop(true)
  rmSync(WORK, { recursive: true, force: true })
})

async function run(path: string, env: Record<string, string> = {}) {
  const p = Bun.spawn(['bash', SCRIPT, path, BODY], {
    env: {
      ...process.env,
      PATH: `${WORK}:${process.env.PATH}`,
      DOMAIN: 'studio.example.test',
      STUB_PORT: String(server.port),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  return { status: out.trim(), err, code }
}

describe('ingress-get.sh', () => {
  test('sends the domain as Host, keeps the query, and saves the body', async () => {
    expect(await run('/api/health?storage=refresh')).toMatchObject({ status: '200', code: 0 })
    expect(JSON.parse(readFileSync(BODY, 'utf8'))).toEqual({
      host: 'studio.example.test',
      path: '/api/health?storage=refresh',
    })
  })

  test('reports an unhealthy status as it is', async () => {
    expect((await run('/down')).status).toBe('503')
  })

  test('a failed port-forward reads 000 so the caller can retry, and says why', async () => {
    const r = await run('/api/health', { STUB_FAIL: '1' })
    expect(r).toMatchObject({ status: '000', code: 0 })
    expect(r.err).toContain('unable to forward')
  })
})

describe('production workflows', () => {
  for (const [file, calls] of [['deploy.yml', 6], ['rollback-production.yml', 1]] as const) {
    test(`${file} never calls the load balancer's public IP`, () => {
      const yml = readFileSync(join(ROOT, '.github/workflows', file), 'utf8')
      expect(yml).not.toContain('loadBalancer.ingress')
      expect(yml.split('.github/scripts/ingress-get.sh').length - 1).toBe(calls)
    })
  }
})
