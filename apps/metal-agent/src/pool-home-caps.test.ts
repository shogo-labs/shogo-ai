// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The two home-archive ceilings that have to move together.
 *
 * The guest decides how big an archive it will produce (`HOME_STATE_MAX_PACKED_BYTES`)
 * and the host decides how big one it will accept (`HOME_STATE_MAX_BYTES`). When
 * they disagree in the host's favour the host refuses bytes the guest was happy
 * to send, and the export fails at the host's guard with no reason that names a
 * limit. The old pair was 16 MiB on both sides, which aborted 25–29 workspaces
 * an hour of rotation for a year of drift nobody noticed (SHO-711).
 */

import { describe, expect, test } from 'bun:test'
import {
  HOME_STATE_MAX_BLOB_BYTES,
  HOME_STATE_MAX_PACKED_BYTES,
} from '../../../packages/agent-runtime/src/home-state'
import { HOME_STATE_MAX_BYTES } from './home-state-archive'

describe('home archive ceilings', () => {
  test('the host accepts exactly the largest archive the guest can produce', () => {
    // Header + IV + tag room on top of the packed cap, and nothing else: the
    // host ceiling is the concertina of the guest's, not a second policy.
    expect(HOME_STATE_MAX_BYTES).toBe(64 * 1024 * 1024 + 1024)
    expect(HOME_STATE_MAX_PACKED_BYTES).toBe(64 * 1024 * 1024)
    expect(HOME_STATE_MAX_BLOB_BYTES).toBeGreaterThan(HOME_STATE_MAX_PACKED_BYTES)
    expect(HOME_STATE_MAX_BYTES).toBeGreaterThanOrEqual(HOME_STATE_MAX_BLOB_BYTES)
  })
})
