// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Who this runtime IS, on the wire.
 *
 * Every API→runtime call carries `x-shogo-runtime-for: <runtimeKey>` (the key
 * the control plane resolved the runtime by) and every runtime answers with the
 * key it accepted. A runtime that receives a request naming someone else
 * refuses it (`421 runtime_misrouted`) instead of serving it — the last line of
 * defence when a resolution or a forwarded port goes stale and a request lands
 * on the wrong guest. See SHO-699.
 *
 * The SAME header and the same accepted-key set are used by the cloud runtime,
 * the desktop runtime and the API side (`apps/api/src/lib/runtime-fetch.ts`), so
 * there is no cloud-only branch.
 */

/** Request/response header naming the runtime a call is meant for. */
export const RUNTIME_FOR_HEADER = 'x-shogo-runtime-for'

/** Error code a runtime answers with when the header names another runtime. */
export const RUNTIME_MISROUTED_CODE = 'runtime_misrouted'

/** The pool placeholder PROJECT_ID — a pod that is not bound to anyone yet. */
export const RUNTIME_POOL_KEY = '__POOL__'

/** Status a misrouted request is answered with (Misdirected Request, RFC 9110). */
export const RUNTIME_MISROUTED_STATUS = 421

export interface RuntimeIdentityInput {
  /** `process.env.PROJECT_ID` — the bare projectId, or the pool placeholder. */
  projectId?: string
  /** The runtime's bound identity (`ws:<workspaceId>` for a workspace runtime). */
  currentProjectId?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Every key that names THIS runtime, in order of specificity.
 *
 * - a plain project runtime answers to its `projectId`;
 * - a published runtime (`SHOGO_PUBLISHED_MODE`) answers to `published:<id>`,
 *   the key the controller keeps its site runtime under;
 * - a merged-root workspace runtime answers to `ws:<workspaceId>` and, when it
 *   is anchored on a project, `ws:proj:<anchorProjectId>` — a project canvas is
 *   served by that runtime, so both keys name it;
 * - an unbound warm-pool pod answers to nothing: no control-plane call is ever
 *   addressed to it, and it must not serve anyone else's request.
 */
export function runtimeIdentityKeys(input: RuntimeIdentityInput = {}): string[] {
  const env = input.env ?? process.env
  const keys: string[] = []
  const add = (key: string | undefined | null) => {
    const trimmed = key?.trim()
    if (trimmed && trimmed !== RUNTIME_POOL_KEY && !keys.includes(trimmed)) keys.push(trimmed)
  }

  add(input.currentProjectId)
  add(input.projectId ?? env.PROJECT_ID)

  if (env.SHOGO_PUBLISHED_MODE === 'true') {
    const pid = (input.projectId ?? env.PROJECT_ID)?.trim()
    if (pid) add(`published:${pid}`)
  }

  if (env.WORKSPACE_RUNTIME === 'true') {
    add(env.WORKSPACE_ID ? `ws:${env.WORKSPACE_ID}` : undefined)
    add(env.WORKSPACE_ANCHOR_PROJECT_ID ? `ws:proj:${env.WORKSPACE_ANCHOR_PROJECT_ID}` : undefined)
  }

  return keys
}

/** Does `key` name this runtime? */
export function isRuntimeIdentity(key: string | undefined | null, input: RuntimeIdentityInput = {}): boolean {
  if (!key) return false
  return runtimeIdentityKeys(input).includes(key.trim())
}

/**
 * The key to stamp on a response: the key the request asked for when it named
 * this runtime, else the runtime's own primary key. `undefined` for an unbound
 * pool pod, which then stamps nothing.
 */
export function responseRuntimeKey(requested: string | null | undefined, input: RuntimeIdentityInput = {}): string | undefined {
  const keys = runtimeIdentityKeys(input)
  if (requested && keys.includes(requested.trim())) return requested.trim()
  return keys[0]
}
