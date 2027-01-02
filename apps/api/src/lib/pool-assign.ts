// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { POOL_BOOTSTRAP_HEADER, poolBootstrapSecretCandidates } from './runtime-token'

/**
 * POST `/pool/assign` to a warm runtime. A pod created before a signing-secret
 * rotation only accepts the bootstrap secret it was created with, and answers
 * 401 to any other, so each candidate is tried until one is not refused.
 */
export async function postPoolAssign(
  podUrl: string,
  serviceName: string,
  body: { projectId: string; env: Record<string, string> },
  timeoutMs: number,
): Promise<Response> {
  const candidates = poolBootstrapSecretCandidates(serviceName)
  let response: Response | undefined
  for (const secret of candidates) {
    response = await fetch(`${podUrl}/pool/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [POOL_BOOTSTRAP_HEADER]: secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status !== 401) return response
  }
  return response as Response
}
