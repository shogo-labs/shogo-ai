// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Naming export failures (SHO-710).
 *
 * Every `/pool/export*` route used to answer a bare 500, so a full disk and an
 * unreadable database looked the same to the host and neither was recorded.
 * `92caf1cd` answered `No space left on device` from a 2 KB tar write for seven
 * days while its last good backup aged out. These tests pin the vocabulary the
 * host classifies on, and the exactly-one-retry policy for the one failure the
 * guest can sometimes fix itself.
 */
import { describe, expect, it } from 'bun:test'
import { classifyExportFailure, isNoSpace, withDiskFullRetry } from './export-failure'

describe('isNoSpace', () => {
  it('recognises every wording a full filesystem uses', () => {
    for (const message of [
      'ENOSPC: no space left on device, write',
      'tar: data.tar.gz: Cannot write: No space left on device',
      'database or disk is full',
      'SQLITE_FULL: database or disk is full',
    ]) {
      expect(isNoSpace(message)).toBe(true)
    }
  })

  it('does not mistake ordinary export errors for a full disk', () => {
    for (const message of [
      'file is not a database',
      'SQLITE_CORRUPT: database disk image is malformed',
      'fetch failed',
    ]) {
      expect(isNoSpace(message)).toBe(false)
    }
  })
})

describe('classifyExportFailure', () => {
  it('keeps a named code the caller already assigned', () => {
    const err = Object.assign(new Error('database disk image is malformed'), {
      code: 'sqlite_snapshot_failed',
    })
    expect(classifyExportFailure(err, { freeBytes: 1234 })).toEqual({
      error: 'database disk image is malformed',
      code: 'sqlite_snapshot_failed',
    })
  })

  it('names an unlabelled ENOSPC `disk_full` and reports the spool free bytes', () => {
    const body = classifyExportFailure(new Error('ENOSPC: no space left on device, write'), {
      freeBytes: 4096,
    })
    expect(body).toEqual({
      error: 'ENOSPC: no space left on device, write',
      code: 'disk_full',
      spoolFreeBytes: 4096,
    })
  })

  it('omits the free-bytes field when the failure was not a full disk', () => {
    expect(classifyExportFailure(new Error('boom'), { freeBytes: 4096 })).not.toHaveProperty(
      'spoolFreeBytes',
    )
  })

  it('has a stable fallback for a thrown non-Error', () => {
    expect(classifyExportFailure('boom')).toEqual({ error: 'boom', code: 'export_failed' })
    expect(classifyExportFailure(undefined)).toEqual({
      error: 'export failed',
      code: 'export_failed',
    })
  })

  it('honours a caller-supplied fallback code', () => {
    expect(classifyExportFailure(new Error('kaboom'), { fallbackCode: 'repo_export_failed' })).toEqual({
      error: 'kaboom',
      code: 'repo_export_failed',
    })
  })
})

describe('withDiskFullRetry', () => {
  const harness = (failures: number, err: Error = new Error('ENOSPC: no space left on device')) => {
    const calls = { attempt: 0, sweep: 0, grow: 0, onRetry: 0 }
    let remaining = failures
    return {
      calls,
      opts: {
        attempt: async () => {
          calls.attempt += 1
          if (remaining > 0) {
            remaining -= 1
            throw err
          }
          return 'archive'
        },
        sweep: () => {
          calls.sweep += 1
          return 2
        },
        grow: async () => {
          calls.grow += 1
        },
        freeBytes: () => 1024,
        onRetry: async () => {
          calls.onRetry += 1
        },
        log: () => {},
      },
    }
  }

  it('does not touch the spool when the export succeeds first time', async () => {
    const { calls, opts } = harness(0)
    expect(await withDiskFullRetry(opts)).toEqual({ value: 'archive', retried: false })
    expect(calls).toEqual({ attempt: 1, sweep: 0, grow: 0, onRetry: 0 })
  })

  it('sweeps, grows and retries once after a full disk', async () => {
    const { calls, opts } = harness(1)
    expect(await withDiskFullRetry(opts)).toEqual({ value: 'archive', retried: true })
    expect(calls).toEqual({ attempt: 2, sweep: 1, grow: 1, onRetry: 1 })
  })

  it('gives up after one retry rather than re-exporting a database that keeps failing', async () => {
    const { calls, opts } = harness(5)
    await expect(withDiskFullRetry(opts)).rejects.toThrow('ENOSPC')
    expect(calls).toEqual({ attempt: 2, sweep: 1, grow: 1, onRetry: 1 })
  })

  it('rethrows a non-disk failure without sweeping or growing', async () => {
    const { calls, opts } = harness(1, new Error('file is not a database'))
    await expect(withDiskFullRetry(opts)).rejects.toThrow('file is not a database')
    expect(calls).toEqual({ attempt: 1, sweep: 0, grow: 0, onRetry: 0 })
  })

  it('retries even when the grow request fails (the sweep may be enough)', async () => {
    const { calls, opts } = harness(1)
    await expect(
      withDiskFullRetry({ ...opts, grow: async () => Promise.reject(new Error('control plane 503')) }),
    ).resolves.toEqual({ value: 'archive', retried: true })
    expect(calls.attempt).toBe(2)
  })
})
