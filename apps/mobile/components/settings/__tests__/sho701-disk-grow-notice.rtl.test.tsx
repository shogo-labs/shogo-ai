// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Settings → Disk must never show a plain success for a grow that did not
 * happen (SHO-701).
 *
 * Three answers come back from the disk PUT and only one of them is a success:
 * the runtime grew (`{}`), nothing was live so the size waits for the next open
 * (`pending: 'next_open'`), or the live grow failed with a reason
 * (`growError`). Before this, the panel printed "Saved — applies on next start"
 * for a grow the guest never saw, which is how a 40 GiB request looked applied
 * while the project stayed at 20 GiB.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { createReactNativeMock } from '../../../test/react-native-mock'

mock.module('react-native', () =>
  createReactNativeMock({
    Switch: ({ value }: any) => createElement('input', { type: 'checkbox', checked: !!value, readOnly: true }),
    // The real Pressable passes `accessibilityLabel` through; the DOM needs it
    // as `aria-label` for a query to find it.
    Pressable: ({ accessibilityLabel, children, onPress, ...rest }: any) =>
      createElement('button', { 'aria-label': accessibilityLabel, onClick: onPress, ...rest }, children),
  } as any),
)

mock.module('expo-router', () => ({ useRouter: () => ({ push: () => {}, back: () => {} }) }))

const passthrough = ({ children }: any) => createElement('div', null, children)
mock.module('@shogo/shared-ui/primitives', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  Card: passthrough,
  CardContent: passthrough,
}))
mock.module('@/components/ui/spinner', () => ({ Spinner: () => createElement('div', { 'data-testid': 'spinner' }) }))
mock.module('lucide-react-native', () => ({
  HardDrive: () => null,
  Minus: () => null,
  Plus: () => null,
}))

/** The panel's data source; each test swaps what the PUT answers. */
let putResult: any
let getResult: any
mock.module('../../../lib/api', () => ({
  api: {
    getProjectDisk: async () => getResult,
    getWorkspaceDisk: async () => getResult,
    updateProjectDisk: async () => putResult,
    updateWorkspaceDisk: async () => putResult,
    updateWorkspaceDiskSettings: async () => getResult,
  },
}))

const { DiskSettings } = await import('../DiskSettings')

function diskState(over: Record<string, unknown> = {}) {
  return {
    requestedGiB: 20,
    effectiveGiB: 20,
    defaultGiB: 20,
    includedGiB: 20,
    maxGiB: 200,
    addonGiB: 0,
    pricePerGiBMonthUsd: 0.1,
    addonMonthlyUsd: 0,
    canIncrease: true,
    canBuyAddon: true,
    usage: null,
    substrate: 'metal',
    autoGrow: false,
    autoGrowMaxGiB: null,
    lastGrewAt: null,
    billedTo: null,
    workspaceId: 'ws-1',
    ...over,
  }
}

async function renderAndSave() {
  render(createElement(DiskSettings, { scope: 'project', projectId: 'p1', http: {} as any }))
  // Raise the draft so the Save button is enabled, then save.
  fireEvent.click(await screen.findByLabelText('Bigger disk'))
  fireEvent.click(await screen.findByText('Save disk size'))
}

describe('Settings → Disk reports the real outcome of a grow', () => {
  beforeEach(() => {
    getResult = diskState()
    putResult = diskState()
  })
  afterEach(() => {
    cleanup()
  })

  test('a runtime that is not live says the size applies the next time it opens', async () => {
    putResult = { ...diskState(), pending: 'next_open' }

    await renderAndSave()

    await waitFor(() => screen.getByText('Saved — applies the next time it opens.'))
  })

  test('a failed live grow shows the guest\'s own reason instead of a success', async () => {
    putResult = {
      ...diskState(),
      growError:
        'workspace drive for fcvm-888 is 40960MiB on the host but the guest is still 20480MiB (was 20480MiB) — the guest did not grow',
    }

    await renderAndSave()

    await waitFor(() => screen.getByText(/did not grow:/))
    expect(screen.getByText(/the guest is still 20480MiB/)).toBeTruthy()
    // Never the old "saved, applies on next start" line for a real failure.
    expect(screen.queryByText(/applies the next time it opens/)).toBeNull()
  })

  test('a grow that really happened shows no warning at all', async () => {
    putResult = diskState()

    await renderAndSave()

    await waitFor(() => expect(screen.queryByText(/applies the next time it opens/)).toBeNull())
    expect(screen.queryByText(/did not grow/)).toBeNull()
  })
})
