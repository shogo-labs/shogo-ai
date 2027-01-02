// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-689 §A/§C — where a hosted workspace's machine is, and whether a refusal
 * is worth retrying.
 *
 * A hosted workspace's compute is a paired desktop (SHO-285). When the machine
 * goes away the workspace looked perfectly normal: every runtime call answered
 * `503 host_offline` marked `retryable`, so the client re-sent it for 60 s, and
 * nothing on screen said why. One real customer produced 887 of those over ten
 * hours and then deleted the workspace.
 *
 * So `request-connect` — the one call every member already makes when opening a
 * hosted workspace (SHO-538) — now answers with the machine's presence, and an
 * offline host is no longer retryable while a connecting one still is.
 *
 *   bun test apps/api/src/__tests__/sho689-host-presence.test.ts
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from './helpers/prisma-mock-exports'

// Remote access is on for this suite (SHO-755).
process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'


process.env.SHOGO_LOCAL_MODE = ''

type InstanceRow = {
  id: string
  workspaceId: string
  userId: string | null
  name: string
  hostname: string
  lastSeenAt: Date | null
  wsRequestedAt: Date | null
}

const state: {
  instance: InstanceRow | null
  hosts: Map<string, string>
  readable: Set<string>
  marks: string[]
  tunnelUp: boolean
} = { instance: null, hosts: new Map(), readable: new Set(), marks: [], tunnelUp: false }

mock.module('../lib/tunnel-redis', () => ({
  initTunnelRedis: async () => {},
  registerTunnelOwnership: async () => {},
  unregisterTunnelOwnership: async () => {},
  evictTunnelOwnership: async () => {},
  refreshTunnelOwnership: async () => {},
  getTunnelOwner: async () => null,
  relayTunnelRequest: async () => ({}),
  relayTunnelStreamRequest: () => ({ cancel: () => {} }),
  setLocalTunnelHandlers: () => {},
  markViewerActiveRedis: async (workspaceId: string) => {
    state.marks.push(workspaceId)
  },
  isViewerActiveRedis: async () => false,
  markControllerActiveRedis: async () => {},
  getActiveControllersRedis: async () => [],
  isTunnelConnectedAnywhere: async () => state.tunnelUp,
  getPodId: () => 'pod-test',
  getSharedRedis: () => null,
  whenReady: async () => {},
  verifyPodAlive: async () => false,
}))

mock.module('../lib/prisma', () =>
  withPrismaExports({
    prisma: {
      instance: {
        findUnique: async ({ where }: any) =>
          state.instance && state.instance.id === where.id ? { ...state.instance } : null,
        update: async ({ where, data }: any) => {
          if (state.instance && state.instance.id === where.id) Object.assign(state.instance, data)
          return { ...(state.instance as any) }
        },
      },
      workspace: {
        findUnique: async ({ where }: any) => ({
          hostInstanceId: state.hosts.get(where.id) ?? null,
          kind: 'team',
          personalOwnerId: null,
        }),
      },
      member: {
        findMany: async ({ where }: any) => {
          const asked: string[] = (where?.OR ?? [])
            .map((row: any) => row?.workspaceId)
            .filter((id: unknown): id is string => typeof id === 'string')
          return asked
            .filter((id) => state.readable.has(id))
            .map((id) => ({ role: 'member', workspaceId: id, projectId: null, isBillingAdmin: false }))
        },
      },
      user: { findUnique: async () => ({ role: 'user' }) },
      project: { findUnique: async () => null },
    },
  }),
)

mock.module('../routes/api-keys', () => ({ resolveApiKey: async () => null }))
mock.module('../lib/push-notifications', () => ({
  sendPushToInstance: async () => ({ sent: false }),
  sendPushToUser: async () => ({ sent: false }),
}))

const { instanceRoutes, _testing } = await import('../routes/instances')
const { _resetHostCacheForTests } = await import('../lib/host-tunnel')
const { wakeRefusal } = await import('../lib/host-wake')

const HOST = 'inst-drpathak'
const hostWorkspace = 'ws-owner-personal'
const hostedWorkspace = 'ws-hosted'

const owner = { id: 'user-1', userId: 'user-1', email: 'owner@x', role: 'user' }
const teammate = { id: 'user-2', userId: 'user-2', email: 'mate@x', role: 'user' }

function buildApp(auth: any = teammate) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    ;(c as any).set('auth', auth)
    await next()
  })
  app.route('/api', instanceRoutes())
  return app
}

function ask(app: Hono, body: unknown = {}) {
  return app.fetch(
    new Request(`http://x/api/instances/${HOST}/request-connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** An hour-old heartbeat: the machine is away, not reconnecting. */
const STALE = () => new Date(Date.now() - 60 * 60 * 1000)

beforeEach(() => {
  _resetHostCacheForTests()
  _testing.tunnels.clear()
  _testing.activeViewers.clear()
  state.tunnelUp = false
  state.instance = {
    id: HOST,
    workspaceId: hostWorkspace,
    userId: 'user-1',
    name: 'DrPathak',
    hostname: 'drpathak',
    lastSeenAt: STALE(),
    wsRequestedAt: null,
  }
  state.hosts = new Map([[hostedWorkspace, HOST]])
  state.readable = new Set([hostedWorkspace])
  state.marks = []
})

describe('request-connect reports the host (AC1)', () => {
  test('a stale heartbeat answers offline, with the machine name and last seen', async () => {
    const res = await ask(buildApp(), { workspaceId: hostedWorkspace })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.status).toBe('offline')
    expect(body.host).toEqual({
      instanceId: HOST,
      name: 'DrPathak',
      presence: 'offline',
      lastSeenAt: state.instance!.lastSeenAt!.toISOString(),
      isOwner: false,
    })
  })

  test('a teammate opening the hosted workspace gets the same answer, and is not its owner', async () => {
    const asTeammate = await (await ask(buildApp(teammate), { workspaceId: hostedWorkspace })).json()
    // The owner is a member of their own workspace as well as the hosted one.
    state.readable = new Set([hostWorkspace, hostedWorkspace])
    const asOwner = await (await ask(buildApp(owner), { workspaceId: hostedWorkspace })).json()

    expect(asTeammate.host.presence).toBe('offline')
    expect(asTeammate.host.name).toBe('DrPathak')
    expect(asTeammate.host.isOwner).toBe(false)
    expect(asOwner.host.isOwner).toBe(true)
  })

  test('a fresh heartbeat is "heartbeat" (reconnecting), still requested', async () => {
    state.instance!.lastSeenAt = new Date()

    const body = await (await ask(buildApp(), { workspaceId: hostedWorkspace })).json()

    expect(body.host.presence).toBe('heartbeat')
    expect(body.status).toBe('requested')
  })

  test('a live tunnel is "online" and already connected', async () => {
    state.tunnelUp = true

    const body = await (await ask(buildApp(), { workspaceId: hostedWorkspace })).json()

    expect(body.host.presence).toBe('online')
    expect(body.status).toBe('already_connected')
  })

  test('an offline answer still stamps wsRequestedAt, so the machine connects when it returns', async () => {
    await ask(buildApp(), { workspaceId: hostedWorkspace })

    expect(state.instance?.wsRequestedAt).toBeInstanceOf(Date)
    expect(state.marks).toEqual([hostWorkspace])
  })

  test('a non-member still gets 403', async () => {
    state.readable = new Set(['ws-somewhere-else'])

    const res = await ask(buildApp(), { workspaceId: hostedWorkspace })

    expect(res.status).toBe(403)
  })
})

describe('a refusal a caller should not retry (AC3)', () => {
  const wake = (state: 'offline' | 'connecting', lastSeenAt: Date | null) => ({
    state,
    instanceId: HOST,
    name: 'DrPathak',
    lastSeenAt,
    retryAfterSeconds: state === 'connecting' ? 15 : 0,
  })

  test('host_offline is not retryable — the machine cannot answer however long we wait', () => {
    const refusal = wakeRefusal(wake('offline', STALE()) as any, 'host')!

    expect(refusal.code).toBe('host_offline')
    expect(refusal.retryable).toBe(false)
    expect(refusal.retryAfterSeconds).toBeUndefined()
    expect(refusal.message).toContain('DrPathak is offline')
  })

  test('host_connecting still is, which is the case the retry was built for', () => {
    const refusal = wakeRefusal(wake('connecting', new Date()) as any, 'host')!

    expect(refusal.code).toBe('host_connecting')
    expect(refusal.retryable).toBe(true)
    expect(refusal.retryAfterSeconds).toBe(15)
  })
})
