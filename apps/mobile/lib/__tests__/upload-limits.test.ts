// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — the client's upload ceiling comes from the same switch.
 *
 * A desktop local workspace has none; a cloud workspace opened from the desktop
 * keeps the cloud number, because its bytes go through the cloud API.
 */
import { beforeEach, describe, expect, it, mock, test } from 'bun:test'

let localMode = false
let cloudIds = new Set<string>()

mock.module('../local-mode', () => ({
  isLocalMode: () => localMode,
}))
mock.module('../workspace-route', () => ({
  isCloudWorkspace: (id?: string | null) => !!id && cloudIds.has(id),
}))

const { clientUploadLimit } = await import('../upload-limits')

const MB = 1024 * 1024

beforeEach(() => {
  localMode = false
  cloudIds = new Set()
})

describe('clientUploadLimit (SHO-627)', () => {
  test('on the web every kind keeps its cloud ceiling', () => {
    expect(clientUploadLimit('team-chat', 'ws-local')).toBe(500 * MB)
    expect(clientUploadLimit('ide-drop', 'ws-local')).toBe(25 * MB)
  })

  test('a desktop local workspace has no ceiling', () => {
    localMode = true
    expect(clientUploadLimit('team-chat', 'ws-local')).toBeUndefined()
    expect(clientUploadLimit('ide-drop', 'ws-local')).toBeUndefined()
  })

  test('a desktop local workspace with no workspace id still has no ceiling', () => {
    localMode = true
    expect(clientUploadLimit('team-chat', null)).toBeUndefined()
  })

  test('a cloud workspace opened from the desktop keeps the cloud number', () => {
    localMode = true
    cloudIds = new Set(['ws-cloud'])
    expect(clientUploadLimit('team-chat', 'ws-cloud')).toBe(500 * MB)
    expect(clientUploadLimit('ide-drop', 'ws-cloud')).toBe(25 * MB)
    // and a local one next to it still has none
    expect(clientUploadLimit('team-chat', 'ws-local')).toBeUndefined()
  })

  test('agent chat never gets a client number: the plan supplies it (SHO-370)', () => {
    expect(clientUploadLimit('agent-chat', 'ws-cloud')).toBeUndefined()
    localMode = true
    expect(clientUploadLimit('agent-chat', 'ws-cloud')).toBeUndefined()
    expect(clientUploadLimit('agent-chat', 'ws-local')).toBeUndefined()
  })
})
