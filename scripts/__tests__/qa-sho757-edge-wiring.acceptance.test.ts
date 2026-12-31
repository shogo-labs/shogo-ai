// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-757 QA acceptance — the parts of the card that cannot be exercised by a
 * request in this repo: the Cloudflare zone rules (Terraform), the Studio nginx
 * gate, the three k8s overlays, the EU ingress host and the workflow plumbing.
 *
 * The runtime behaviour (enforce/report/off, the host set, X-Original-Host, the
 * user-app proxy regression, encoded admin paths) is driven through the real
 * `server.ts` in `apps/api/src/__tests__/qa-sho757-origin-auth.e2e.test.ts`.
 *
 * Two things this file is deliberately strict about, because the plan
 * correction and the public-repo rule both hinge on them:
 *   - the zone stamps a NEW header (`x-shogo-origin-auth`) with its OWN secret
 *     (`var.origin_auth_secret`) — never `x-shogo-edge-auth` /
 *     `edge_proxy_secret`, which already unlocks the user-app proxy paths;
 *   - the secret and the admin allow-list are `sensitive` Terraform variables
 *     with no default, and the plan workflow fails if either reaches plan.txt.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const read = (...parts: string[]) => readFileSync(join(REPO_ROOT, ...parts), 'utf8')

const MAIN_TF = read('terraform', 'environments', 'edge-global', 'main.tf')
const VARS_TF = read('terraform', 'environments', 'edge-global', 'variables.tf')
const NGINX = read('apps', 'mobile', 'nginx.conf')
const DOCKERFILE = read('apps', 'mobile', 'Dockerfile')
const PLAN_WF = read('.github', 'workflows', 'terraform-plan.yml')
const DEPLOY_WF = read('.github', 'workflows', 'deploy.yml')
const DEPLOY_STAGING_WF = read('.github', 'workflows', 'deploy-staging.yml')
const EU_INGRESS = read('k8s', 'overlays', 'production-eu', 'studio-ws-ingress.yaml')

/** The text of a top-level `resource "<type>" "<name>" { … }` block. */
function resourceBlock(text: string, type: string, name: string): string {
  const start = text.indexOf(`resource "${type}" "${name}"`)
  if (start === -1) throw new Error(`resource ${type}.${name} not found`)
  let depth = 0
  for (let i = text.indexOf('{', start); i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  throw new Error(`unterminated resource ${type}.${name}`)
}

describe('SHO-757 Terraform: the zone stamps a NEW header with its OWN secret', () => {
  const block = resourceBlock(MAIN_TF, 'cloudflare_ruleset', 'origin_auth_header')

  test('late-transform rewrite that SETS x-shogo-origin-auth from var.origin_auth_secret', () => {
    expect(block).toContain('phase   = "http_request_late_transform"')
    expect(block).toContain('action      = "rewrite"')
    expect(block).toContain('name      = "x-shogo-origin-auth"')
    expect(block).toContain('operation = "set"')
    expect(block).toContain('value     = var.origin_auth_secret')
  })

  test('never reuses the Workers\' x-shogo-edge-auth / edge_proxy_secret', () => {
    expect(block).not.toContain('x-shogo-edge-auth')
    expect(block).not.toContain('edge_proxy_secret')
  })

  test('only exists once a non-empty secret is configured', () => {
    expect(block).toContain('var.origin_auth_secret != null && var.origin_auth_secret != ""')
  })

  test('the secret and the admin allow-list are sensitive variables with no real default', () => {
    const secret = VARS_TF.slice(VARS_TF.indexOf('variable "origin_auth_secret"'))
    expect(secret.slice(0, secret.indexOf('\n}'))).toContain('sensitive   = true')
    const ips = VARS_TF.slice(VARS_TF.indexOf('variable "admin_allowed_ips"'))
    const ipsBody = ips.slice(0, ips.indexOf('\n}'))
    expect(ipsBody).toContain('sensitive   = true')
    expect(ipsBody).toContain('default     = []')
  })
})

describe('SHO-757 Terraform: /api/admin* block lives in the existing WAF ruleset, first, and gated', () => {
  const block = resourceBlock(MAIN_TF, 'cloudflare_ruleset', 'worker_m2m_bot_skip')

  test('the admin rule is the FIRST rule in http_request_firewall_custom', () => {
    const firstRule = block.indexOf('dynamic "rules"')
    const secondRule = block.indexOf('rules {')
    expect(firstRule).toBeGreaterThan(-1)
    expect(secondRule).toBeGreaterThan(firstRule)
    expect(block.slice(firstRule, secondRule)).toContain('ref         = "block_admin_from_unlisted_ips"')
  })

  test('absent unless a mode and a non-empty allow-list are configured (never block-everything)', () => {
    expect(MAIN_TF).toContain('var.admin_block_mode != "off" && length(var.admin_allowed_ips) > 0')
    expect(block).toContain('for_each = local.admin_block_enabled ? [1] : []')
    expect(block).toContain('action      = local.admin_block_action')
    expect(MAIN_TF).toContain('var.admin_block_mode == "log" ? "log" : "block"')
  })

  test('expression scopes to the Studio/API hosts, covers the encoded/raw bypasses and allows the list', () => {
    expect(MAIN_TF).toContain('"studio.shogo.ai"')
    expect(MAIN_TF).toContain('"api.shogo.ai"')
    expect(MAIN_TF).toContain('"eu.studio.shogo.ai"')
    expect(MAIN_TF).toContain('"studio.staging.shogo.ai"')
    expect(MAIN_TF).toContain('"api-staging.shogo.ai"')
    expect(MAIN_TF).toContain('starts_with(lower(http.request.uri.path), \\"/api/admin\\")')
    expect(MAIN_TF).toContain('%61dmin')
    expect(MAIN_TF).toContain('%2fadmin')
    expect(MAIN_TF).toContain('not ip.src in {${join(" ", var.admin_allowed_ips)}}')
    // Reserved hostnames serving a customer project's own /api/* stay out.
    expect(MAIN_TF).not.toContain('"learn.shogo.ai"')
  })

  test('the M2M bot-skip rule covers eu.studio.shogo.ai and /api/internal/metal/', () => {
    const skip = block.slice(block.indexOf('ref         = "skip_bot_mitigation_m2m_api"'))
    expect(skip).toContain('eu.studio.shogo.ai')
    expect(skip).toContain('/api/internal/metal/')
  })
})

describe('SHO-757 Studio nginx enforces the same header on the Studio hosts', () => {
  test('maps the request header against the secret and returns 403 edge_required', () => {
    expect(NGINX).toContain('$http_x_shogo_origin_auth')
    expect(NGINX).toContain('SHOGO_ORIGIN_AUTH_SECRET')
    expect(NGINX).toContain("return 403 '{\"error\":\"edge_required\"}';")
  })

  test('only enforced on the Studio hosts and only in enforce mode with a secret', () => {
    for (const host of ['studio.shogo.ai', 'eu.studio.shogo.ai', 'studio.staging.shogo.ai']) {
      expect(NGINX).toContain(`"${host}"`)
    }
    expect(NGINX).toContain('"~^enforce:.+$"')
    expect(NGINX).toContain('"~^report:.+$"')
    expect(NGINX).toContain('origin-auth-report.log')
  })

  test('the Dockerfile renders both new vars with envsubst', () => {
    expect(DOCKERFILE).toContain('${SHOGO_ORIGIN_AUTH_MODE}')
    expect(DOCKERFILE).toContain('${SHOGO_ORIGIN_AUTH_SECRET}')
  })
})

describe('SHO-757 overlays, ingress and workflows wire the same secret', () => {
  test('all three overlays give the API and the Studio ksvc the secret (optional) and the mode', () => {
    for (const overlay of ['production-us', 'production-eu', 'staging']) {
      for (const file of ['api-service.yaml', 'web-service.yaml']) {
        const text = read('k8s', 'overlays', overlay, file)
        expect({ overlay, file, hasSecret: text.includes('SHOGO_ORIGIN_AUTH_SECRET') }).toEqual({
          overlay,
          file,
          hasSecret: true,
        })
        expect({ overlay, file, hasMode: text.includes('SHOGO_ORIGIN_AUTH_MODE') }).toEqual({
          overlay,
          file,
          hasMode: true,
        })
        expect(text).toContain('optional: true')
      }
    }
  })

  test('the EU Studio ingress serves eu.studio.shogo.ai', () => {
    expect(EU_INGRESS).toContain('- eu.studio.shogo.ai')
  })

  test('deploy workflows pass ORIGIN_AUTH_SECRET into api-secrets in every region job', () => {
    expect(DEPLOY_WF.split('SHOGO_ORIGIN_AUTH_SECRET').length - 1).toBeGreaterThanOrEqual(2)
    expect(DEPLOY_STAGING_WF).toContain('SHOGO_ORIGIN_AUTH_SECRET')
    for (const wf of [DEPLOY_WF, DEPLOY_STAGING_WF]) {
      expect(wf).toContain('--from-literal=SHOGO_ORIGIN_AUTH_SECRET="${{ secrets.ORIGIN_AUTH_SECRET }}"')
    }
  })

  test('terraform-plan passes the vars to plan AND apply and fails on a leaked value', () => {
    expect(PLAN_WF.split('TF_VAR_origin_auth_secret').length - 1).toBeGreaterThanOrEqual(2)
    expect(PLAN_WF.split('TF_VAR_admin_allowed_ips').length - 1).toBeGreaterThanOrEqual(2)
    expect(PLAN_WF).toContain('TF_VAR_admin_block_mode')
    expect(PLAN_WF).toContain('Assert no secret or allow-list value in the plan text')
    expect(PLAN_WF).toContain('grep -qF -- "$value" plan.txt')
  })
})
