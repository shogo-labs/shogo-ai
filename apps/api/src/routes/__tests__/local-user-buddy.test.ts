// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Route tests for the Shogo buddy in `routes/local-user.ts`: `PUT /me/buddy`
 * and the `buddyLook` field on `GET /me`.
 *
 * A saved buddy is one of the 12 rendered presets (`{ preset }`). The old
 * accessory shape is still accepted on write and still answered on read, so a
 * desktop or App Store build from before SHO-628 keeps drawing the closest
 * preset instead of falling back to a default.
 *
 *   bun test apps/api/src/routes/__tests__/local-user-buddy.test.ts
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Hono } from 'hono'
import { withPrismaExports } from '../../__tests__/helpers/prisma-mock-exports'
import { BUDDY_PRESET_IDS } from '../../../../../packages/shared-app/src/buddy-assets'
import { buddyLookWire, type BuddyPresetId } from '../../../../../packages/shared-app/src/buddy-look'

const s = {
  userUpdates: [] as any[],
  storedLook: null as string | null,
}

mock.module('../../lib/prisma', () => withPrismaExports({
  prisma: {
    user: {
      findUnique: async () => ({
        id: 'u-1',
        email: 'u@example.com',
        adminScopes: [],
        buddyLook: s.storedLook,
      }),
      update: async (args: any) => {
        s.userUpdates.push(args)
        return { id: args.where.id, ...args.data }
      },
    },
  },
}))

const { userProfileRoutes } = await import('../local-user')

function makeApp(userId: string | null = 'u-1') {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('auth' as never, (userId ? { isAuthenticated: true, userId } : {}) as never)
    await next()
  })
  app.route('/api', userProfileRoutes())
  return app
}

function putLook(body: unknown, userId?: string | null) {
  return makeApp(userId).request('/api/me/buddy', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** The shape every response carries: the preset plus that preset's accessories. */
function wire(preset: BuddyPresetId) {
  return buddyLookWire(preset)
}

/**
 * What the customiser wrote before SHO-628: a saved kitty, and the same body
 * with fox ears, a tail and sunglasses.
 */
const KITTY = {
  topper: 'ears',
  face: 'classic',
  tail: 'none',
  eyewear: 'none',
  neck: 'none',
  bolts: false,
  blush: true,
  color: null,
  finish: 'classic',
}
const FOX = { ...KITTY, topper: 'fox', tail: 'fox', eyewear: 'sunglasses' }

beforeEach(() => {
  s.userUpdates = []
  s.storedLook = null
})

describe('PUT /api/me/buddy', () => {
  test('stores a preset id alone and answers with the wire shape', async () => {
    const res = await putLook({ preset: 'wizard' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual(wire('wizard'))
    expect(s.userUpdates).toHaveLength(1)
    expect(s.userUpdates[0].where).toEqual({ id: 'u-1' })
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'wizard' })
  })

  test('accepts all 12 presets', async () => {
    for (const preset of BUDDY_PRESET_IDS) {
      s.userUpdates = []
      const res = await putLook({ preset })
      expect(res.status).toBe(200)
      expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset })
    }
  })

  test('maps the old accessory shape to a preset, still stored as { preset }', async () => {
    const res = await putLook(KITTY)
    expect(res.status).toBe(200)
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'kitty' })
    // An older client reads the accessory fields of that preset and draws the closest thing.
    expect((await res.json()).data).toEqual(wire('kitty'))
  })

  test('maps a custom mix through the topper, then the eyewear', async () => {
    await putLook(FOX)
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'fox' })
    s.userUpdates = []
    await putLook({ ...KITTY, topper: 'none', eyewear: 'sunglasses' })
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'cool' })
  })

  test('maps the three presets the rendered set dropped', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['terminal', { topper: 'none', face: 'screen' }, 'visor-bot'],
      ['hacker-cat', { topper: 'ears', face: 'screen' }, 'kitty'],
      ['robot-pet', { topper: 'stubby', face: 'screen', tail: 'cable', bolts: true }, 'visor-bot'],
    ]
    for (const [name, look, preset] of cases) {
      s.userUpdates = []
      const res = await putLook({ ...KITTY, ...look })
      expect(res.status, name).toBe(200)
      expect(JSON.parse(s.userUpdates[0].data.buddyLook), name).toEqual({ preset })
    }
  })

  test('defaults accessories for clients that predate them', async () => {
    const { tail: _tail, eyewear: _eyewear, neck: _neck, color: _color, finish: _finish, ...older } = KITTY
    const res = await putLook(older)
    expect(res.status).toBe(200)
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'kitty' })
  })

  test('drops a body colour and finish: the renders are fixed', async () => {
    const res = await putLook({ ...KITTY, color: '#0d9488', finish: 'modern' })
    expect(res.status).toBe(200)
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'kitty' })
  })

  test('rejects a colour that is not #RRGGBB or an unknown finish', async () => {
    expect((await putLook({ ...KITTY, color: 'teal' })).status).toBe(400)
    expect((await putLook({ ...KITTY, color: '#0d9' })).status).toBe(400)
    expect((await putLook({ ...KITTY, finish: 'matte' })).status).toBe(400)
    expect(s.userUpdates).toHaveLength(0)
  })

  test('rejects an unknown tail or eyewear', async () => {
    expect((await putLook({ ...FOX, tail: 'lion' })).status).toBe(400)
    expect((await putLook({ ...FOX, eyewear: 'pince-nez' })).status).toBe(400)
    expect(s.userUpdates).toHaveLength(0)
  })

  test('rejects an unknown topper without writing', async () => {
    const res = await putLook({ ...KITTY, topper: 'unicorn' })
    expect(res.status).toBe(400)
    expect(s.userUpdates).toHaveLength(0)
  })

  test('rejects an unknown preset id without writing', async () => {
    const res = await putLook({ preset: 'terminal' })
    expect(res.status).toBe(400)
    expect(s.userUpdates).toHaveLength(0)
  })

  test('rejects extra fields', async () => {
    expect((await putLook({ ...KITTY, hat: 'fedora' })).status).toBe(400)
    expect((await putLook({ preset: 'kitty', hat: 'fedora' })).status).toBe(400)
    expect(s.userUpdates).toHaveLength(0)
  })

  test('takes a preset that carries accessory fields, and stores the id alone', async () => {
    // A mixed-version client can echo the wire shape back; the accessories are ignored.
    const res = await putLook({ preset: 'kitty', ...KITTY })
    expect(res.status).toBe(200)
    expect(JSON.parse(s.userUpdates[0].data.buddyLook)).toEqual({ preset: 'kitty' })
  })

  test('rejects a partial look', async () => {
    const res = await putLook({ topper: 'ears' })
    expect(res.status).toBe(400)
  })

  test('401s when unauthenticated', async () => {
    const res = await putLook({ preset: 'kitty' }, null)
    expect(res.status).toBe(401)
  })
})

describe('GET /api/me buddyLook', () => {
  test('returns the stored preset as the wire shape', async () => {
    s.storedLook = JSON.stringify({ preset: 'wizard' })
    const res = await makeApp().request('/api/me')
    expect((await res.json()).data.buddyLook).toEqual(wire('wizard'))
  })

  test('maps a look the old customiser saved', async () => {
    s.storedLook = JSON.stringify(KITTY)
    const res = await makeApp().request('/api/me')
    expect((await res.json()).data.buddyLook).toEqual(wire('kitty'))
  })

  test('returns null when unset or corrupt', async () => {
    expect((await (await makeApp().request('/api/me')).json()).data.buddyLook).toBeNull()
    s.storedLook = '{nope'
    expect((await (await makeApp().request('/api/me')).json()).data.buddyLook).toBeNull()
  })
})
