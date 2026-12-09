// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `GET /api/internal/devices` and `POST /api/internal/devices/:instanceId/remote-tool`
 * — a paired computer is reachable only by the person it belongs to, from their
 * own Personal workspace, with a signed requester ticket (SHO-329).
 *
 * Real runtime-token auth, real requester tickets and the seeded sqlite world;
 * only the instance tunnel is faked, so the test sees exactly the URL and body
 * the desktop would receive.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { rmSync } from 'fs'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir } = setupChannelsTestDb()
process.env.BETTER_AUTH_SECRET ||= 'device-tools-secret'

// The helper flags local mode so `lib/prisma` builds a SQLite client; bind it
// first, then clear the flag so the routes below take their cloud branches
// (tunnel registry) instead of the desktop relay.
const { prisma: deviceDb } = await import('../lib/prisma')
const { generateApiKey } = await import('../lib/api-keys-mint')
delete process.env.SHOGO_LOCAL_MODE

let tunnelUp = true
const tunneled: Array<{ url: string; headers: Headers; body: any }> = []

// The only tunnel dependency the route has: `wakeHostTunnel` answers with the
// wake state, so `tunnelUp` decides whether the desktop is reachable and
// `wakeOverride` pins the "up but still opening" case.
let wakeOverride: 'connecting' | null = null
mock.module('../routes/instances', () => ({
  wakeHostTunnel: async (instanceId: string) =>
    wakeOverride === 'connecting'
      ? {
          state: 'connecting',
          instanceId,
          name: 'Samsara',
          lastSeenAt: new Date(Date.now() - 40_000),
          retryAfterSeconds: 15,
        }
      : tunnelUp
        ? { state: 'connected', instanceId, name: 'Samsara', lastSeenAt: new Date(), retryAfterSeconds: 0 }
        : {
            state: 'offline',
            instanceId,
            name: 'Samsara',
            lastSeenAt: new Date('2026-11-03T20:00:00.000Z'),
            retryAfterSeconds: 0,
          },
}))

const { seedRbacWorld, db, _setRbacModeForTests } = await import('./helpers/rbac-world')
const deviceClient = deviceDb as any
const { runtimeInternalRoutes } = await import('../routes/internal-runtime-routes')
const { authenticate } = await import('../routes/internal-auth')
const { deriveWorkspaceRuntimeToken } = await import('../lib/workspace-runtime-token')
const { signRequesterTicket, workspaceTicketKey } = await import('../lib/requester-ticket')
const { _resetUpstreamCredentialCache } = await import('../lib/federated-upstream')

const app = runtimeInternalRoutes({
  // The cloud's own authenticator: runtime tokens *and* the `shogo_sk_…` key a
  // signed-in desktop relays with (SHO-665).
  authenticate,
  loadAgentCall: () => import('../services/agent-call.service'),
})

type World = Awaited<ReturnType<typeof seedRbacWorld>>
let w: World
/** The owner's own Personal workspace: the tunnel target for their devices. */
let personal: string
let ownerDevice: string
let memberDevice: string
let deviceKeys: { owner: string; member: string }
const realFetch = globalThis.fetch

function ticketFor(userId: string, workspaceId: string): string {
  return signRequesterTicket({ projectId: workspaceTicketKey(workspaceId), userId })
}

function runtimeHeaders(workspaceId: string, ticket?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-runtime-token': deriveWorkspaceRuntimeToken(workspaceId),
    ...(ticket ? { 'X-Requester-Ticket': ticket } : {}),
  }
}

async function listDevices(
  workspaceId: string,
  ticket?: string,
): Promise<{ status: number; body: any }> {
  const res = await app.request('/devices', { headers: runtimeHeaders(workspaceId, ticket) })
  return { status: res.status, body: await res.json().catch(() => null) }
}

async function remoteTool(
  workspaceId: string,
  instanceId: string,
  body: Record<string, unknown>,
  ticket?: string,
): Promise<{ status: number; body: any }> {
  const res = await app.request(`/devices/${instanceId}/remote-tool`, {
    method: 'POST',
    headers: runtimeHeaders(workspaceId, ticket),
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

/**
 * A device call relayed by a signed-in desktop (SHO-665): the desktop's own
 * `shogo_sk_…` sign-in key authenticates it, and it names the person instead of
 * carrying a ticket the cloud cannot verify.
 */
async function relayedRemoteTool(
  apiKey: string,
  instanceId: string,
  body: Record<string, unknown>,
  requesterUserId: string,
): Promise<{ status: number; body: any }> {
  const res = await app.request(`/devices/${instanceId}/remote-tool`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      'X-Cross-Workspace-Requester': requesterUserId,
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

/** The cloud calls a signed-in desktop relays to: captured, answered by `reply`. */
function stubUpstream(reply: { status?: number; body: unknown }) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: any }> = []
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({
      url: String(url),
      method: String(init?.method ?? 'GET'),
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { calls }
}

/** A desktop signed in to the cloud: local mode plus its sign-in key. */
function signedInDesktop(): void {
  process.env.SHOGO_LOCAL_MODE = 'true'
  process.env.SHOGO_API_KEY = 'shogo_sk_desktop_signin'
  _resetUpstreamCredentialCache()
}

beforeAll(async () => {
  _setRbacModeForTests('on')
  w = await seedRbacWorld()
  const suffix = crypto.randomUUID().slice(0, 8)
  const personalRow = await db.workspace.create({
    data: { name: 'Personal', slug: `personal-${suffix}`, kind: 'personal', personalOwnerId: w.users.owner },
  })
  personal = personalRow.id
  const mkDeviceKey = async (userId: string, workspaceId: string, deviceId: string) => {
    const { fullKey, keyHash, keyPrefix } = await generateApiKey()
    await db.apiKey.create({ data: { name: 'desktop', keyHash, keyPrefix, workspaceId, userId, kind: 'device', deviceId } })
    return fullKey
  }
  deviceKeys = {
    owner: await mkDeviceKey(w.users.owner, w.workspaceA, 'dev-owner'),
    member: await mkDeviceKey(w.users.member, w.workspaceA, 'dev-member'),
  }
  await db.member.create({ data: { userId: w.users.owner, workspaceId: personal, role: 'owner' } })

  // What the desktop persists when it signs in to the cloud: the key it holds
  // is its own, and its owner is the same person as the local user (SHO-665).
  await deviceClient.localConfig.create({
    data: {
      key: 'SHOGO_KEY_INFO',
      value: JSON.stringify({ workspace: { id: 'ws-cloud-odin' }, user: { id: w.users.owner } }),
    },
  })

  ownerDevice = (
    await db.instance.create({
      data: {
        workspaceId: personal,
        userId: w.users.owner,
        name: "Russell's MacBook",
        hostname: 'macbook',
        os: 'darwin',
        status: 'online',
        lastSeenAt: new Date(),
        metadata: { homeDir: '/Users/russell' },
      },
    })
  ).id
  memberDevice = (
    await db.instance.create({
      data: {
        workspaceId: w.workspaceA,
        userId: w.users.member,
        name: "Sam's ThinkPad",
        hostname: 'thinkpad',
        os: 'linux',
        status: 'online',
        lastSeenAt: new Date(),
        metadata: { homeDir: '/home/sam' },
      },
    })
  ).id
})

afterAll(async () => {
  _setRbacModeForTests(null)
  await deviceClient.$disconnect?.()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  tunnelUp = true
  wakeOverride = null
  tunneled.length = 0
  // Every test starts in cloud mode; the local-mode ones opt in per test.
  delete process.env.SHOGO_LOCAL_MODE
  delete process.env.SHOGO_API_KEY
  _resetUpstreamCredentialCache()
  globalThis.fetch = (async (url: string, init: any) => {
    tunneled.push({ url: String(url), headers: new Headers(init?.headers), body: init?.body ? JSON.parse(init.body) : null })
    return new Response(JSON.stringify({ ok: true, result: { content: [{ type: 'text', text: 'ran' }] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
})

// ---------------------------------------------------------------------------
// GET /devices
// ---------------------------------------------------------------------------

describe('GET /devices', () => {
  test('lists only the requester’s own devices, and never their folders', async () => {
    const owner = await listDevices(personal, ticketFor(w.users.owner, personal))
    expect(owner.status).toBe(200)
    expect(owner.body.devices).toHaveLength(1)
    expect(owner.body.devices[0].id).toBe(ownerDevice)
    expect(owner.body.devices[0].name).toBe("Russell's MacBook")
    expect(owner.body.devices[0]).not.toHaveProperty('homeDir')
    expect(JSON.stringify(owner.body)).not.toContain('/Users/russell')

    const member = await listDevices(w.workspaceA, ticketFor(w.users.member, w.workspaceA))
    expect(member.status).toBe(200)
    expect(member.body.devices.map((d: any) => d.id)).toEqual([memberDevice])
    expect(member.body.devices[0]).not.toHaveProperty('homeDir')
  })

  test('refuses a ticket from another workspace, and lists nothing without a person', async () => {
    const outsider = await listDevices(personal, ticketFor(w.users.member, w.workspaceA))
    expect(outsider.status).toBe(401)
    expect(outsider.body.error.code).toBe('invalid_requester_ticket')

    const anonymous = await listDevices(w.workspaceA)
    expect(anonymous.status).toBe(200)
    expect(anonymous.body.devices).toEqual([])
  })

  test('a Personal workspace with nobody behind the turn still lists its owner’s devices', async () => {
    // A heartbeat or a schedule in Personal is the owner's own work — the
    // fallback that has always answered this call (SHO-665 keeps it).
    const res = await listDevices(personal)
    expect(res.status).toBe(200)
    expect(res.body.devices.map((d: any) => d.id)).toEqual([ownerDevice])
  })
})

// ---------------------------------------------------------------------------
// POST /devices/:instanceId/remote-tool
// ---------------------------------------------------------------------------

describe('POST /devices/:instanceId/remote-tool', () => {
  test('401 requester_required with no ticket — a turn with nobody behind it cannot reach a computer', async () => {
    const res = await remoteTool(personal, ownerDevice, { tool: 'exec', args: { command: 'ls' } })
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('requester_required')
    expect(tunneled).toEqual([])
  })

  test("403 device_not_yours when the ticket is for someone else's computer", async () => {
    const res = await remoteTool(
      w.workspaceA,
      ownerDevice,
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.member, w.workspaceA),
    )
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('device_not_yours')
    expect(tunneled).toEqual([])
  })

  test('a team workspace reaches the requester’s own computer, over their Personal workspace', async () => {
    const res = await remoteTool(
      w.workspaceA,
      ownerDevice,
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.owner, w.workspaceA),
    )
    expect(res.status).toBe(200)
    expect(tunneled).toHaveLength(1)
    // The tunnel only lets a device-tools call through to a Personal workspace
    // owned by the device's user, whoever asked from where (SHO-665).
    expect(tunneled[0]!.url).toContain(`/api/workspaces/${personal}/agent-proxy/agent/remote/tool`)
    expect(tunneled[0]!.headers.get('x-shogo-remote-requester')).toBe(w.users.owner)
  })

  test('a turn with nobody behind it is refused from a team workspace too', async () => {
    const res = await remoteTool(w.workspaceA, ownerDevice, { tool: 'exec', args: { command: 'ls' } })
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('requester_required')
    expect(tunneled).toEqual([])
  })

  test('a relayed call from the sign-in key runs on the key owner’s computer', async () => {
    const res = await relayedRemoteTool(deviceKeys.owner, ownerDevice, { tool: 'read_file', args: { path: 'notes.md' } }, w.users.owner)
    expect(res.status).toBe(200)
    expect(tunneled).toHaveLength(1)
    expect(tunneled[0]!.url).toContain(`/api/workspaces/${personal}/agent-proxy/agent/remote/tool`)
    expect(tunneled[0]!.headers.get('x-shogo-remote-requester')).toBe(w.users.owner)
  })

  test('a relayed call that names somebody other than the key’s owner is refused', async () => {
    const res = await relayedRemoteTool(deviceKeys.member, ownerDevice, { tool: 'read_file', args: { path: 'notes.md' } }, w.users.owner)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('requester_required')
    expect(tunneled).toEqual([])
  })

  test('a relayed call with no requester named is refused', async () => {
    const res = await relayedRemoteTool(deviceKeys.owner, ownerDevice, { tool: 'read_file', args: { path: 'notes.md' } }, '')
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('requester_required')
    expect(tunneled).toEqual([])
  })

  test('the owner’s ticket in their Personal workspace reaches their own computer over the tunnel', async () => {
    const res = await remoteTool(
      personal,
      ownerDevice,
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.owner, personal),
    )
    expect(res.status).toBe(200)
    expect(tunneled).toHaveLength(1)
    const call = tunneled[0]!
    expect(call.url).toContain(`/api/internal/host-tunnel/`)
    expect(call.url).toContain(encodeURIComponent(ownerDevice))
    expect(call.url).toContain(`/api/workspaces/${personal}/agent-proxy/agent/remote/tool`)
    expect(call.body).toEqual({ tool: 'read_file', args: { path: 'notes.md' } })
    expect(call.headers.get('x-shogo-remote-device')).toBe('1')
    expect(call.headers.get('x-shogo-remote-requester')).toBe(w.users.owner)
  })

  test('answers device_offline with the last-seen time instead of hanging', async () => {
    tunnelUp = false
    const res = await remoteTool(
      personal,
      ownerDevice,
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.owner, personal),
    )
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('device_offline')
    expect(res.body.error.lastSeenAt).toBeTruthy()
    expect(tunneled).toEqual([])
  })

  test('answers a retryable device_connecting while the desktop opens its connection', async () => {
    wakeOverride = 'connecting'
    const res = await remoteTool(
      personal,
      ownerDevice,
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.owner, personal),
    )
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('device_connecting')
    expect(res.body.error.retryable).toBe(true)
    expect(res.body.error.retryAfterSeconds).toBe(15)
    expect(res.body.error.message).toContain('try again in ~15s')
    expect(tunneled).toEqual([])
  })

  test('404 for an unknown device, 400 for a call with no tool', async () => {
    const missing = await remoteTool(
      personal,
      'inst_does_not_exist',
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.owner, personal),
    )
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('device_not_found')

    const noTool = await remoteTool(personal, ownerDevice, { args: {} }, ticketFor(w.users.owner, personal))
    expect(noTool.status).toBe(400)
    expect(tunneled).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// A signed-in desktop reaches the pairings through Shogo Cloud (SHO-665)
// ---------------------------------------------------------------------------

describe('GET /devices on a desktop signed in to the cloud', () => {
  test('relays as the signed-in person and returns the cloud’s list untouched', async () => {
    signedInDesktop()
    const upstream = stubUpstream({
      body: {
        devices: [
          { id: 'inst_cloud', name: 'Samsara', os: 'darwin', arch: 'arm64', online: true, lastSeenAt: null },
        ],
      },
    })

    const res = await listDevices(personal, ticketFor(w.users.owner, personal))
    expect(res.status).toBe(200)
    expect(res.body.devices.map((d: any) => d.id)).toEqual(['inst_cloud'])
    expect(upstream.calls).toHaveLength(1)
    const call = upstream.calls[0]!
    expect(call.method).toBe('GET')
    expect(call.url).toContain('/api/internal/devices')
    expect(call.headers.get('authorization')).toBe('Bearer shogo_sk_desktop_signin')
    // A ticket signed here cannot be verified there, so none is sent.
    expect(call.headers.get('x-requester-ticket')).toBeNull()
    expect(call.headers.get('x-cross-workspace-requester')).toBe(w.users.owner)
  })

  test('lists nothing, and asks nobody, without a ticket for the signed-in person', async () => {
    signedInDesktop()
    const upstream = stubUpstream({ body: { devices: [{ id: 'inst_cloud', name: 'Samsara' }] } })

    const anonymous = await listDevices(personal)
    expect(anonymous.status).toBe(200)
    expect(anonymous.body.devices).toEqual([])

    const teammate = await listDevices(w.workspaceA, ticketFor(w.users.member, w.workspaceA))
    expect(teammate.status).toBe(200)
    expect(teammate.body.devices).toEqual([])

    expect(upstream.calls).toEqual([])
  })

  test('lists nothing when the desktop is signed out of the cloud, or the cloud is unreachable', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    _resetUpstreamCredentialCache()
    const upstream = stubUpstream({ body: { devices: [{ id: 'inst_cloud', name: 'Samsara' }] } })

    const signedOut = await listDevices(personal, ticketFor(w.users.owner, personal))
    expect(signedOut.status).toBe(200)
    expect(signedOut.body.devices).toEqual([])
    expect(upstream.calls).toEqual([])

    signedInDesktop()
    globalThis.fetch = (async () => {
      throw new Error('cloud is down')
    }) as unknown as typeof fetch
    const offline = await listDevices(personal, ticketFor(w.users.owner, personal))
    expect(offline.status).toBe(200)
    expect(offline.body.devices).toEqual([])
  })
})

describe('POST /devices/:instanceId/remote-tool on a desktop signed in to the cloud', () => {
  test('relays to the cloud with no local device row, as the signed-in person', async () => {
    signedInDesktop()
    const upstream = stubUpstream({ body: { ok: true, result: { content: [{ type: 'text', text: 'ran' }] } } })

    const res = await remoteTool(
      personal,
      'inst_cloud_only',
      { tool: 'exec', args: { command: 'pwd' } },
      ticketFor(w.users.owner, personal),
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, result: { content: [{ type: 'text', text: 'ran' }] } })
    expect(upstream.calls).toHaveLength(1)
    const call = upstream.calls[0]!
    expect(call.method).toBe('POST')
    expect(call.url).toContain('/api/internal/devices/inst_cloud_only/remote-tool')
    expect(call.body).toEqual({ tool: 'exec', args: { command: 'pwd' } })
    expect(call.headers.get('authorization')).toBe('Bearer shogo_sk_desktop_signin')
    expect(call.headers.get('x-requester-ticket')).toBeNull()
    expect(call.headers.get('x-cross-workspace-requester')).toBe(w.users.owner)
  })

  test('refuses a turn for somebody the desktop is not signed in as', async () => {
    signedInDesktop()
    const upstream = stubUpstream({ body: { ok: true } })

    const res = await remoteTool(
      w.workspaceA,
      'inst_cloud_only',
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.member, w.workspaceA),
    )
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('device_not_yours')
    expect(upstream.calls).toEqual([])
  })

  test('answers device_relay_unavailable for a desktop signed out of the cloud', async () => {
    process.env.SHOGO_LOCAL_MODE = 'true'
    _resetUpstreamCredentialCache()
    const upstream = stubUpstream({ body: { ok: true } })

    const res = await remoteTool(
      personal,
      'inst_cloud_only',
      { tool: 'read_file', args: { path: 'notes.md' } },
      ticketFor(w.users.owner, personal),
    )
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('device_relay_unavailable')
    expect(upstream.calls).toEqual([])
  })
})

describe('relayedDeviceRequester', () => {
  const ctx = (headers: Record<string, string>) => ({
    req: {
      header: (name: string) => {
        const wanted = name.toLowerCase()
        const hit = Object.entries(headers).find(([k]) => k.toLowerCase() === wanted)
        return hit?.[1]
      },
    },
  })

  test('believes a sign-in key only when it names its own owner', async () => {
    const { relayedDeviceRequester } = await import('../lib/cross-workspace')

    const own = await relayedDeviceRequester(
      ctx({ authorization: `Bearer ${deviceKeys.owner}`, 'X-Cross-Workspace-Requester': w.users.owner }),
    )
    expect(own).toBe(w.users.owner)

    // The same key cannot speak for somebody else.
    expect(
      await relayedDeviceRequester(
        ctx({ authorization: `Bearer ${deviceKeys.owner}`, 'X-Cross-Workspace-Requester': w.users.member }),
      ),
    ).toBeNull()
  })

  test('refuses a plain user API key even when it names its own owner (SEC-39)', async () => {
    const { relayedDeviceRequester } = await import('../lib/cross-workspace')
    expect(
      await relayedDeviceRequester(
        ctx({ authorization: `Bearer ${w.keys.owner}`, 'X-Cross-Workspace-Requester': w.users.owner }),
      ),
    ).toBeNull()
  })

  test('refuses anything that is not a Shogo key, and a call that names nobody', async () => {
    const { relayedDeviceRequester } = await import('../lib/cross-workspace')

    expect(
      await relayedDeviceRequester(
        ctx({ authorization: 'Bearer not-a-shogo-key', 'X-Cross-Workspace-Requester': w.users.owner }),
      ),
    ).toBeNull()
    expect(await relayedDeviceRequester(ctx({ authorization: `Bearer ${deviceKeys.owner}` }))).toBeNull()
    expect(await relayedDeviceRequester(ctx({ 'X-Cross-Workspace-Requester': w.users.owner }))).toBeNull()
  })
})
