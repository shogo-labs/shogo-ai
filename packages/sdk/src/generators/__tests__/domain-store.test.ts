// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from 'bun:test'
import { generateApiDomainStore } from '../api-domain-store'
import { generateApiClient } from '../api-client'
import { generateDomainStore } from '../domain-store'
import type { PrismaField, PrismaModel } from '../prisma-generator'

const field = (name: string, type: string, isId = false): PrismaField => ({
  name,
  kind: 'scalar',
  type,
  isRequired: true,
  isList: false,
  isId,
  isUnique: isId,
  hasDefaultValue: isId,
})

describe('generateDomainStore', () => {
  test('Int ids: update/delete accept a number instead of returning early', () => {
    const out = generateDomainStore([{ name: 'Invoice', fields: [field('id', 'Int', true), field('total', 'Float')] }])
    expect(out).toContain('async update(id: number, input: InvoiceUpdateInput, userId?: string) {')
    expect(out).toContain('async delete(id: number, userId?: string) {')
    expect(out).toContain("if (typeof id !== 'number' || !Number.isFinite(id)) {")
    expect(out).not.toContain("typeof id !== 'string'")
  })

  test('items are keyed by String(id) so a URL param finds a numeric record', () => {
    const out = generateDomainStore([{ name: 'Invoice', fields: [field('id', 'Int', true)] }])
    expect(out).toContain('get(id: number | string): InvoiceType | undefined {')
    expect(out).toContain('return this.items.get(String(id))')
    expect(out).toContain('this.items.set(String(item.id), item)')
    expect(out).not.toMatch(/this\.items\.(set|get|delete)\(id[,)]/)
  })

  test('String ids keep the string guard', () => {
    const out = generateDomainStore([{ name: 'Note', fields: [field('id', 'String', true)] }])
    expect(out).toContain('async update(id: string, input: NoteUpdateInput, userId?: string) {')
    expect(out).toContain("if (!id || typeof id !== 'string') {")
  })

  test('API store and client: Int ids are numbers end to end', () => {
    const models: PrismaModel[] = [{ name: 'Invoice', fields: [field('id', 'Int', true), field('total', 'Float')] }]
    const store = generateApiDomainStore(models)
    expect(store).toContain('async delete(id: number) {')
    expect(store).toContain("if (typeof id !== 'number' || !Number.isFinite(id)) {")
    expect(store).not.toMatch(/this\.(items|pendingUpdates|pendingDeletes)\.(set|get|has|add|delete)\(id[,)]/)
    const client = generateApiClient(models)
    expect(client).toContain('async get(id: number): Promise<ApiResponse<InvoiceType>> {')
    expect(client).toContain('async delete(id: number): Promise<ApiResponse<void>> {')
  })
})
