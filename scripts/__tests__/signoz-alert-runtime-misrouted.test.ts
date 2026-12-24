// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `RuntimeMisrouted` has to page on the FIRST refusal, and the signals it names
 * have to be the ones the code actually emits (SHO-699).
 *
 * A routing fault is not a rate problem: one call answered by another project's
 * runtime is the incident, so the rule is `at_least_once` above 0 rather than a
 * threshold on an average — a rate would let a single event through. And the
 * counter the rule reads is the API's own `runtime.misroute_refused`, which two
 * different detection paths increment: the guard's judgement and the chat
 * routes' reading of a runtime's `401 auth_mismatch`. Both are pinned here, so
 * deleting either one fails this test instead of silently narrowing the alert.
 *
 *   bun test scripts/__tests__/signoz-alert-runtime-misrouted.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { parse as parseYaml } from 'yaml'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf-8')

const alertYaml = read('terraform/modules/signoz/alerts/runtime-misrouted.yaml')
const rule = parseYaml(alertYaml) as any
const fetchSource = read('apps/api/src/lib/runtime-fetch.ts')
const workspaceChat = read('apps/api/src/routes/workspace-chat.ts')
const projectChat = read('apps/api/src/routes/project-chat.ts')
const portForward = read('apps/metal-agent/src/port-forward.ts')
const agentServer = read('apps/metal-agent/src/server.ts')

const queries: any[] = rule?.condition?.compositeQuery?.queries ?? []
const metricNames = queries
  .map((q) => q?.spec?.aggregations?.[0]?.metricName)
  .filter((name: unknown): name is string => typeof name === 'string')

describe('RuntimeMisrouted alert (SHO-699)', () => {
  test('reads the API misroute counter, and only that', () => {
    expect(metricNames).toEqual(['runtime.misroute_refused', 'runtime.misroute_refused'])
    // The rule is the A-B delta over the window, so the cumulative counter does
    // not stay above the threshold forever after one event.
    const formula = queries.find((q) => q.type === 'builder_formula')
    expect(formula?.spec?.expression).toBe('A - B')
    expect(rule.condition.selectedQueryName).toBe(formula?.spec?.name)
  })

  test('fires on ONE refusal, per cluster, to platform-oncall', () => {
    expect(rule.alert).toBe('RuntimeMisrouted')
    expect(rule.evaluation.spec.evalWindow).toBe('5m')
    const threshold = rule.condition.thresholds.spec[0]
    expect(threshold.op).toBe('above')
    expect(threshold.matchType).toBe('at_least_once')
    expect(threshold.target).toBe(0)
    expect(threshold.channels).toEqual(['platform-oncall'])
    for (const q of queries.filter((x) => x.type === 'builder_query')) {
      expect(q.spec.groupBy?.[0]?.name).toBe('k8s.cluster.name')
    }
  })

  test('carries every key the apply script needs (its --dry-run cannot run offline)', () => {
    // `signoz-apply-alerts.ts` POSTs `alert`…`annotations` straight at SigNoz, and
    // this checkout has no SIGNOZ_URL, so the shape is pinned here instead.
    expect(rule.alertType).toBe('METRIC_BASED_ALERT')
    expect(rule.ruleType).toBe('threshold_rule')
    expect(rule.schemaVersion).toBe('v2alpha1')
    expect(rule.version).toBe('v5')
    expect(rule.condition.thresholds.kind).toBe('basic')
    expect(rule.evaluation.spec.frequency).toBe('1m')
    expect(rule.labels.severity).toBe('critical')
    expect(rule.notificationSettings.renotify.enabled).toBe(true)
    expect(typeof rule.annotations.summary).toBe('string')
    expect(rule.annotations.description).toContain('runtime misroute refused:')
  })

  test('the counter it reads is the one the API creates', () => {
    expect(fetchSource).toContain("createCounter('runtime.misroute_refused'")
  })

  test('both detection paths count on that counter', () => {
    // The guard's own judgement.
    expect(fetchSource).toContain('misrouteCounter.add(1')
    // A runtime's 401 auth_mismatch, seen by each chat route.
    expect(workspaceChat).toContain('isRuntimeMisrouteRefusal(')
    expect(workspaceChat).toContain('recordRuntimeMisroute(')
    expect(projectChat).toContain('isRuntimeMisrouteRefusal(')
    expect(projectChat).toContain('recordRuntimeMisroute(')
  })

  test('the log lines the runbook says to search are the ones emitted', () => {
    expect(fetchSource).toContain('runtime misroute refused:')
    expect(alertYaml).toContain('runtime misroute refused:')
    expect(workspaceChat).toContain('as misrouted ')
    expect(projectChat).toContain('as misrouted ')
  })

  test('the host-side companions it names exist', () => {
    expect(portForward).toContain('[fwd] reconcile:')
    expect(alertYaml).toContain('[fwd] reconcile:')
    expect(agentServer).toContain("metrics.inc('metal_fwd_reconcile_repairs_total'")
    expect(alertYaml).toContain('metal_fwd_reconcile_repairs_total')
  })
})
