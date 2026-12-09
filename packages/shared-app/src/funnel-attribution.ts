// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Attribution carried by a Shogo funnel claim URL into Studio signup.
 *
 * It is deliberately separate from the global UTM first-touch cookie: a person
 * can visit the marketing site first and later claim a funnel artifact, and the
 * exact artifact must not be replaced by that earlier marketing visit.
 */
export const FUNNEL_ATTRIBUTION_COOKIE = '__shogo_funnel_attribution'
export const FUNNEL_LETTERS = ['A', 'B', 'D', 'E', 'G', 'H'] as const
export type FunnelLetter = (typeof FUNNEL_LETTERS)[number]

export interface FunnelAttribution {
  funnel: FunnelLetter
  runId: string
  phDid?: string
  capturedAt?: number
}

export type FunnelAttributionParamGetter = (name: string) => string | null | undefined

const RUN_ID_PATTERN = /^c[a-z0-9]{8,63}$/
const PH_DID_MAX = 200

function cleanFunnel(value: unknown): FunnelLetter | undefined {
  if (typeof value !== 'string') return undefined
  const funnel = value.trim().toUpperCase()
  return (FUNNEL_LETTERS as readonly string[]).includes(funnel) ? (funnel as FunnelLetter) : undefined
}

function cleanRunId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const runId = value.trim()
  return RUN_ID_PATTERN.test(runId) ? runId : undefined
}

function cleanPhDid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const phDid = value.trim()
  return phDid && phDid.length <= PH_DID_MAX ? phDid : undefined
}

/** Validate an already-decoded funnel payload. Invalid data is ignored, never thrown. */
export function normalizeFunnelAttribution(value: unknown): FunnelAttribution | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const funnel = cleanFunnel(raw.funnel)
  const runId = cleanRunId(raw.runId ?? raw.artifact)
  if (!funnel || !runId) return null

  const out: FunnelAttribution = { funnel, runId }
  const phDid = cleanPhDid(raw.phDid ?? raw.ph_did)
  if (phDid) out.phDid = phDid
  if (typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt)) out.capturedAt = raw.capturedAt
  return out
}

/**
 * Accept only a claim URL whose explicit funnel letter agrees with its intent.
 * These values remain analytics-only and never authorize a plan or trial.
 */
export function parseFunnelAttribution(get: FunnelAttributionParamGetter): FunnelAttribution | null {
  const funnel = cleanFunnel(get('funnel'))
  if (!funnel) return null
  const intent = get('intent')?.trim().toLowerCase()
  if (intent !== `funnel_${funnel.toLowerCase()}`) return null
  return normalizeFunnelAttribution({
    funnel,
    artifact: get('artifact'),
    ph_did: get('ph_did'),
  })
}

export function serializeFunnelAttribution(value: FunnelAttribution): string {
  return JSON.stringify(value)
}

/** Decode a cookie/local-storage payload without ever throwing during signup. */
export function deserializeFunnelAttribution(value: string | null | undefined): FunnelAttribution | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const raw = value.trim()
  const attempts = [raw]
  if (raw.startsWith('%')) {
    try {
      attempts.push(decodeURIComponent(raw))
    } catch {
      // Try the original value below.
    }
  }
  for (const attempt of attempts) {
    try {
      const attribution = normalizeFunnelAttribution(JSON.parse(attempt))
      if (attribution) return attribution
    } catch {
      // Try a differently encoded shape.
    }
  }
  return null
}
