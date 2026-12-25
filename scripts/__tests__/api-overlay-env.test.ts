// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const REPO_ROOT = join(import.meta.dir, '..', '..')
const read = (...path: string[]) => readFileSync(join(REPO_ROOT, ...path), 'utf-8')

describe('api overlay env', () => {
  // The API server rejects the whole ksvc on a repeated env name, which fails
  // `Apply Kubernetes manifests` in the middle of a production deploy.
  for (const env of ['staging', 'production-us', 'production-eu']) {
    test(`${env} declares each env var once`, () => {
      const names = [...read('k8s', 'overlays', env, 'api-service.yaml').matchAll(/^\s+- name: ([A-Z][A-Z0-9_]*)\s*$/gm)].map((m) => m[1])
      expect(names.length).toBeGreaterThan(50)
      expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([])
    })
  }

  test('the production dry run renders the overlay with API_IMAGE', () => {
    expect(read('.github', 'scripts', 'plan-production-deploy.sh')).toMatch(/API_IMAGE="\$API_IMAGE" .*render-overlay\.sh/)
  })
})
