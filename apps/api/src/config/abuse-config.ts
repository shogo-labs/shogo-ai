// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { DEFAULT_ASSISTANT_MODEL } from '../lib/resolve-language-model'
/**
 * Named constants for the daily abuse check (SHO-459).
 * Keep these next to signup-risk-config.ts so both policy files
 * are visible in one place.
 */

/** Auto-ban only when severity meets or exceeds this. */
export const ABUSE_AUTO_BAN_SEVERITY = 80

/** Minimum number of distinct turn ids the evidence must cover to auto-ban. */
export const ABUSE_AUTO_BAN_MIN_TURNS = 2

/** Store a flag (not auto-ban) when severity meets or exceeds this. */
export const ABUSE_FLAG_SEVERITY = 40

/** Maximum candidates considered per daily run (highest score first). */
export const ABUSE_CANDIDATE_CAP = 200

/** Minimum free accounts sharing a property to form a cluster. */
export const ABUSE_CLUSTER_MIN_SIZE = 5

/** Cluster membership window: accounts created within this many hours of each other. */
export const ABUSE_CLUSTER_WINDOW_HOURS = 48

/** Maximum turns included in a single judge call per candidate. */
export const ABUSE_JUDGE_MAX_TURNS = 60

/** How many days back the judge looks for turns on each candidate (rolling window). */
export const ABUSE_JUDGE_WINDOW_DAYS = 7

/** Tail chars of assistantText included in each turn for the judge. */
export const ABUSE_JUDGE_ASSISTANT_TAIL = 1_500

/**
 * Longest userText kept per turn. `services/abuse/candidates.ts` cuts the SQL
 * columns to this, so the judge's prompt ceiling
 * (`ABUSE_JUDGE_MAX_INPUT_CHARS`) follows from it.
 */
export const ABUSE_JUDGE_USER_TEXT_CHARS = 2_000

/**
 * Model that scores a candidate.
 *
 * The `basic` agent-mode default is a Claude model, which `resolveLanguageModel`
 * sends to a direct `ANTHROPIC_API_KEY`. The API server only ever receives that
 * key as a static secret it cannot refresh, so when it lapses every judge call
 * 401s and the whole check silently bans nobody. The judge is an internal
 * helper call, so it uses the same in-app assistant default (Hoshi, through the
 * in-process AI proxy) as title generation: one credential path, already
 * self-provisioned at boot by `ensureInternalProxyConfig`.
 */
export const ABUSE_JUDGE_MODEL_ID = DEFAULT_ASSISTANT_MODEL

/**
 * Completion budget for one judge call.
 *
 * Sized for a reasoning model, not just for the JSON: Hoshi spends ~800-1,100
 * tokens thinking before it emits a character, and both share this budget. At
 * 1,024 every transcript past ~2 turns came back as an empty string, which
 * `tryParseVerdicts` reads as malformed, so the candidate was skipped. The check
 * detected the ring and banned nobody.
 */
export const ABUSE_JUDGE_MAX_OUTPUT_TOKENS = 8_192

/**
 * Longest prompt one judge call sends: the rubric plus
 * `ABUSE_JUDGE_MAX_TURNS` turns at their per-field caps, with headroom for the
 * prompt wrapper. The proxy enforces the same number on the `abuse_check`
 * server-token policy.
 */
export const ABUSE_JUDGE_MAX_INPUT_CHARS =
  ABUSE_JUDGE_MAX_TURNS * (ABUSE_JUDGE_USER_TEXT_CHARS + ABUSE_JUDGE_ASSISTANT_TAIL) + 16_000

/** Stored evidence quote limit per turn. */
export const ABUSE_EVIDENCE_QUOTE_LIMIT = 300

export type AbuseCategory =
  | 'offensive_third_party'
  | 'account_farming'
  | 'credit_relay'
  | 'license_circumvention'
  | 'fraud'

export type AbuseConfidence = 'low' | 'medium' | 'high'
export type AbuseFlagStatus = 'flagged' | 'banned' | 'cleared'
