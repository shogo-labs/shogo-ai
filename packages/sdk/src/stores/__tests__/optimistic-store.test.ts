// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `OptimisticStore` must key by `String(id)`.
 *
 * A `Map` does not coerce keys: `items.set(1, item)` stores the number `1`,
 * while a URL param or a `String(id)` lookup asks for `"1"`. A generated store
 * for an `Int @id` model therefore never found its own rows, and
 * `update`/`delete` rejected a numeric id outright. These tests hold the fix:
 * one entry, reachable by either form.
 */

import { describe, expect, it } from 'bun:test'
import type { HttpClient } from '../../http/client.js'
import { OptimisticStore } from '../optimistic-store.js'

interface Item {
  id: number | string
  name: string
  updatedAt?: Date
}

/** Records every request and answers with the payload the test supplied. */
function fakeHttp(respond: (method: string, path: string, body?: unknown) => any) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const handle = (method: string) => async (path: string, body?: unknown) => {
    calls.push({ method, path, body })
    return { data: respond(method, path, body), status: 200, headers: new Headers() }
  }
  const http = {
    get: handle('GET'),
    post: handle('POST'),
    patch: handle('PATCH'),
    delete: handle('DELETE'),
  } as unknown as HttpClient
  return { http, calls }
}

describe('OptimisticStore ids', () => {
  it('finds an item added with numeric id 1 by 1 and by "1"', () => {
    const { http } = fakeHttp(() => ({}))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })

    store.addItem({ id: 1, name: 'first' })

    expect(store.get(1)?.name).toBe('first')
    expect(store.get('1')?.name).toBe('first')
    expect(store.all).toHaveLength(1)
  })

  it('finds a row loaded from the API that carries a numeric id', async () => {
    const { http } = fakeHttp(() => ({ ok: true, items: [{ id: 1, name: 'loaded' }] }))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })

    await store.loadAll()

    expect(store.get(1)?.name).toBe('loaded')
    expect(store.get('1')?.name).toBe('loaded')
  })

  it('finds a row created through the API with a numeric id', async () => {
    const { http } = fakeHttp(() => ({ ok: true, data: { id: 1, name: 'created' } }))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })

    await store.create({ name: 'created' })

    expect(store.get(1)?.name).toBe('created')
    expect(store.get('1')?.name).toBe('created')
  })

  it('updates by 1 and by "1", and sends the numeric id in the URL', async () => {
    const { http, calls } = fakeHttp((method, _path, body) =>
      method === 'PATCH' ? { ok: true, data: { id: 1, name: (body as { name?: string })?.name } } : {},
    )
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })
    store.addItem({ id: 1, name: 'first' })

    await store.update(1, { name: 'renamed' })
    expect(store.get(1)?.name).toBe('renamed')
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: '/api/items/1' })

    await store.update('1', { name: 'again' })
    expect(calls[1]).toMatchObject({ method: 'PATCH', path: '/api/items/1' })
    expect(store.get('1')?.name).toBe('again')
  })

  it('deletes by "1" a row stored with numeric id 1', async () => {
    const { http, calls } = fakeHttp(() => ({ ok: true }))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })
    store.addItem({ id: 1, name: 'first' })

    await store.delete('1')

    expect(store.get(1)).toBeUndefined()
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/api/items/1' })
  })

  it('still keys string ids by the string itself (source compatibility)', async () => {
    const { http } = fakeHttp(() => ({ ok: true, data: { id: 'cuid_1', name: 'str' } }))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })

    await store.create({ name: 'str' })

    expect(store.get('cuid_1')?.name).toBe('str')
    expect(store.isPending('cuid_1')).toBe(false)
  })

  it('accepts id 0 (falsy, but a valid key)', async () => {
    const { http } = fakeHttp(() => ({ ok: true, data: { id: 0, name: 'zero' } }))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })

    await store.create({ name: 'zero' })

    expect(store.get(0)?.name).toBe('zero')
    expect(store.get('0')?.name).toBe('zero')
  })

  it('rejects an empty or non-finite id instead of keying on it', async () => {
    const { http } = fakeHttp(() => ({}))
    const store = new OptimisticStore<Item>({ http, endpoint: '/api/items' })

    await expect(store.update('', { name: 'x' })).rejects.toThrow('Invalid ID')
    await expect(store.update(Number.NaN, { name: 'x' })).rejects.toThrow('Invalid ID')
    await expect(store.delete('', )).rejects.toThrow('Invalid ID')
  })
})
