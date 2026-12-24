// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `build_succeeded` / `build_failed` are read off the canvas bridge, which
 * fires on every rebuild and re-throws the same error on every HMR retry. The
 * tracker turns that stream into one event per real outcome.
 */
import { describe, expect, test } from 'bun:test'
import {
  BUILD_FAILURE_DEDUP_MS,
  BUILD_SUCCESS_THROTTLE_MS,
  createBuildTelemetry,
} from '../build-telemetry'

const T0 = 1_000_000

describe('build_succeeded', () => {
  test('the first successful rebuild of a project is first_build', () => {
    const builds = createBuildTelemetry()
    expect(builds.succeeded('p1', T0)).toEqual({
      event: 'build_succeeded',
      properties: { project_id: 'p1', first_build: true, after_failure: false },
    })
  })

  test('the burst of rebuilds one agent turn makes is one event', () => {
    const builds = createBuildTelemetry()
    builds.succeeded('p1', T0)
    expect(builds.succeeded('p1', T0 + 2_000)).toBeNull()
    expect(builds.succeeded('p1', T0 + BUILD_SUCCESS_THROTTLE_MS - 1)).toBeNull()
    const next = builds.succeeded('p1', T0 + BUILD_SUCCESS_THROTTLE_MS)
    expect(next?.properties.first_build).toBe(false)
  })

  test('projects are throttled independently', () => {
    const builds = createBuildTelemetry()
    builds.succeeded('p1', T0)
    expect(builds.succeeded('p2', T0 + 1)?.properties.first_build).toBe(true)
  })

  test('a success after a failure says so: the agent recovered the build', () => {
    const builds = createBuildTelemetry()
    builds.failed('p1', 'compile', 'Cannot find name Foo', T0)
    expect(builds.succeeded('p1', T0 + 5_000)?.properties.after_failure).toBe(true)
  })
})

describe('build_failed', () => {
  test('carries the phase, the head of the error and whether it ever built', () => {
    const builds = createBuildTelemetry()
    const longError = `ReferenceError: Tabs is not defined ${'x'.repeat(500)}`
    const failed = builds.failed('p1', 'runtime', longError, T0)
    expect(failed?.event).toBe('build_failed')
    expect(failed?.properties).toMatchObject({ project_id: 'p1', phase: 'runtime', had_success: false })
    expect(String(failed?.properties.error_head)).toStartWith('ReferenceError: Tabs is not defined')
    expect(String(failed?.properties.error_head).length).toBe(160)
  })

  test('the same error re-thrown by HMR is one event; a different one is another', () => {
    const builds = createBuildTelemetry()
    builds.failed('p1', 'runtime', 'boom', T0)
    expect(builds.failed('p1', 'runtime', 'boom', T0 + 1_000)).toBeNull()
    expect(builds.failed('p1', 'compile', 'boom', T0 + 1_000)).not.toBeNull()
    expect(builds.failed('p1', 'compile', 'other', T0 + 2_000)).not.toBeNull()
  })

  test('the same error after the window counts again: the user is still stuck', () => {
    const builds = createBuildTelemetry()
    builds.failed('p1', 'runtime', 'boom', T0)
    expect(builds.failed('p1', 'runtime', 'boom', T0 + BUILD_FAILURE_DEDUP_MS)).not.toBeNull()
  })

  test('had_success distinguishes a broken first build from a later regression', () => {
    const builds = createBuildTelemetry()
    builds.succeeded('p1', T0)
    expect(builds.failed('p1', 'runtime', 'boom', T0 + 1)?.properties.had_success).toBe(true)
  })
})
