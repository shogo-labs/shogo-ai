// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `build_succeeded` / `build_failed` from what the canvas preview reports.
 *
 * The runtime's Vite watcher rebuilds on every file write and does not know
 * which person is looking, so the outcome is taken where it meets the user:
 *
 *   - `canvas-update-available` — the bridge saw a rebuild that produced new
 *     output (an agent edit built). A bare `canvas-ready` is not used: it also
 *     fires when an untouched template loads, before anything was built.
 *   - `canvas-error` — the preview failed at compile or render time.
 *
 * One agent turn writes several files and rebuilds several times, and a broken
 * app re-throws the same error on every HMR retry, so both are throttled per
 * project. State is per page load, which is what `first_build` means here.
 */

export const BUILD_SUCCESS_THROTTLE_MS = 60_000
export const BUILD_FAILURE_DEDUP_MS = 60_000
const ERROR_HEAD_CHARS = 160

export type BuildPhase = 'compile' | 'runtime'

export interface BuildEvent {
  event: 'build_succeeded' | 'build_failed'
  properties: Record<string, string | number | boolean>
}

interface ProjectBuildState {
  successes: number
  failures: number
  lastSuccessAt: number | null
  lastFailure: { key: string; at: number } | null
}

export function createBuildTelemetry() {
  const projects = new Map<string, ProjectBuildState>()

  function stateFor(projectId: string): ProjectBuildState {
    let state = projects.get(projectId)
    if (!state) {
      state = { successes: 0, failures: 0, lastSuccessAt: null, lastFailure: null }
      projects.set(projectId, state)
    }
    return state
  }

  return {
    /** A rebuild produced new output. Null when throttled. */
    succeeded(projectId: string, now: number = Date.now()): BuildEvent | null {
      const state = stateFor(projectId)
      if (state.lastSuccessAt !== null && now - state.lastSuccessAt < BUILD_SUCCESS_THROTTLE_MS) return null
      state.lastSuccessAt = now
      state.successes += 1
      return {
        event: 'build_succeeded',
        properties: {
          project_id: projectId,
          first_build: state.successes === 1,
          after_failure: state.failures > 0,
        },
      }
    },

    /** The preview failed. Null for a repeat of the same error inside the window. */
    failed(projectId: string, phase: BuildPhase, error: string, now: number = Date.now()): BuildEvent | null {
      const state = stateFor(projectId)
      const errorHead = (error ?? '').trim().slice(0, ERROR_HEAD_CHARS)
      const key = `${phase}|${errorHead}`
      const last = state.lastFailure
      if (last && last.key === key && now - last.at < BUILD_FAILURE_DEDUP_MS) return null
      state.lastFailure = { key, at: now }
      state.failures += 1
      return {
        event: 'build_failed',
        properties: {
          project_id: projectId,
          phase,
          error_head: errorHead,
          had_success: state.successes > 0,
        },
      }
    },
  }
}

/** One tracker per page load, shared by every canvas host. */
export const buildTelemetry = createBuildTelemetry()
