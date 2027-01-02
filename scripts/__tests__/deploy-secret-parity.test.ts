// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Deploys authenticate to Kubernetes with their CI identity, but runtime
 * secrets belong to the cluster. Regression coverage keeps workflows from
 * recreating application secrets from GitHub Actions values.
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

const root = resolve(import.meta.dir, '../..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const WORKFLOWS = {
  '.github/workflows/deploy.yml': 2,
  '.github/workflows/deploy-staging.yml': 1,
}

const SERVER_OWNED_SECRET_NAMES = [
  'api-secrets',
  'anthropic-credentials',
  'preview-secrets',
  'signoz-credentials',
  'e2e-bootstrap',
  'kourier-tls',
]

const GITHUB_RUNTIME_SECRET_NAMES = [
  'ANTHROPIC_API_KEY',
  'BETTER_AUTH_SECRET',
  'KOURIER_TLS_CERT',
  'KOURIER_TLS_KEY',
  'SHOGO_E2E_BOOTSTRAP_SECRET',
  'SIGNOZ_INGESTION_KEY',
]

export function serverOwnedSecretProblems(content: string, expectedPreflights: number): string[] {
  const problems: string[] = []
  const preflights = content.match(/- name: Verify server-managed runtime secrets/g)?.length ?? 0
  if (preflights !== expectedPreflights) {
    problems.push(`expected ${expectedPreflights} server-managed secret preflight step(s), found ${preflights}`)
  }

  for (const secret of SERVER_OWNED_SECRET_NAMES) {
    if (new RegExp(`kubectl create secret (?:generic|tls) ${secret}\\b`).test(content)) {
      problems.push(`deploy recreates server-owned secret ${secret}`)
    }
  }

  for (const secret of GITHUB_RUNTIME_SECRET_NAMES) {
    if (content.includes(`secrets.${secret}`)) {
      problems.push(`deploy reads runtime secret ${secret} from GitHub`)
    }
  }

  for (const required of [
    'require_server_key "$NS_SYSTEM" api-secrets ANTHROPIC_API_KEY',
    'require_server_key "$NS_WORKSPACES" anthropic-credentials api-key',
  ]) {
    if (!content.includes(required)) problems.push(`missing server preflight: ${required}`)
  }

  return problems
}

describe('deploy runtime secrets are server-owned', () => {
  for (const [file, expectedPreflights] of Object.entries(WORKFLOWS)) {
    it(`${file} never overwrites runtime secrets from GitHub`, () => {
      expect(serverOwnedSecretProblems(read(file), expectedPreflights)).toEqual([])
    })
  }

  it('requires the staging e2e bootstrap secret to come from the server', () => {
    const staging = read('.github/workflows/deploy-staging.yml')
    expect(staging).toContain('require_server_key "$NS_SYSTEM" e2e-bootstrap secret')
  })
})

describe('deploy server-owned secret guard (fixtures)', () => {
  const base = `
      - name: Verify server-managed runtime secrets
        run: |
          require_server_key "$NS_SYSTEM" api-secrets ANTHROPIC_API_KEY
          require_server_key "$NS_WORKSPACES" anthropic-credentials api-key
`

  it('rejects a deploy that recreates api-secrets', () => {
    expect(serverOwnedSecretProblems(`${base}
kubectl create secret generic api-secrets`, 1)).toContain(
      'deploy recreates server-owned secret api-secrets',
    )
  })

  it('rejects a deploy that reads an Anthropic key from GitHub', () => {
    expect(serverOwnedSecretProblems(`${base}\nvalue: \${{ secrets.ANTHROPIC_API_KEY }}`, 1)).toContain(
      'deploy reads runtime secret ANTHROPIC_API_KEY from GitHub',
    )
  })

  it('rejects a deploy without the server preflight', () => {
    expect(serverOwnedSecretProblems('', 1)).toContain('expected 1 server-managed secret preflight step(s), found 0')
  })
})
