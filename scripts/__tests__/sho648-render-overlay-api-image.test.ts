// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-648 §A — `render-overlay.sh` must pin the api ksvc to the image it is
 * ALREADY serving, not to the release being deployed.
 *
 * The failure it exists for: `Apply Kubernetes manifests` ran kustomize against
 * an overlay that either carried a literal release image or left `shogo-api` out
 * of the images list, so the api rolled to v2.7.0 code in EU at 16:58Z — before
 * `Refresh logical replication subscriptions` — and the region then re-sent 20
 * lifecycle emails the US had already sent.
 *
 * Two guarantees are locked down here:
 *   1. The overlays carry `API_IMAGE_PLACEHOLDER`, so no plain `kubectl apply`
 *      of the kustomization can roll the api at all.
 *   2. The render script substitutes the caller's API_IMAGE and REFUSES to
 *      print a manifest while any placeholder survives, so a missing
 *      API_IMAGE fails the deploy step instead of shipping the placeholder.
 *
 * `kubectl` is stubbed with a recorder, so the test needs no cluster.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const SCRIPT = join(REPO_ROOT, '.github', 'scripts', 'render-overlay.sh')
const WORK = mkdtempSync(join(tmpdir(), 'sho648-render-'))
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

/** A kustomize render with every placeholder still live. */
const KUSTOMIZE_OUTPUT = `apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: shogo-api
spec:
  template:
    spec:
      containers:
      - name: api
        image: API_IMAGE_PLACEHOLDER
        env:
        - name: RUNTIME_IMAGE
          value: "RUNTIME_IMAGE_PLACEHOLDER"
        - name: SHOGO_APP_VERSION
          value: "SHOGO_APP_VERSION_PLACEHOLDER"
        - name: FB_PIXEL_ID
          value: "FB_PIXEL_ID_PLACEHOLDER"
        - name: GA4_MEASUREMENT_ID
          value: "GA4_MEASUREMENT_ID_PLACEHOLDER"
`

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

function runRender(env: Record<string, string | undefined>): RunResult {
  const dir = mkdtempSync(join(WORK, 'run-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const stub = join(bin, 'kubectl')
  writeFileSync(stub, `#!/bin/sh\ncat <<'EOF'\n${KUSTOMIZE_OUTPUT}EOF\n`)
  chmodSync(stub, 0o755)

  const proc = Bun.spawnSync({
    cmd: [SCRIPT, 'production-us'],
    cwd: REPO_ROOT,
    env: { PATH: `${bin}:${process.env.PATH ?? ''}`, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    status: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  }
}

describe('render-overlay.sh (SHO-648 §A)', () => {
  test('is executable', () => {
    expect(statSync(SCRIPT).mode & 0o111).toBeGreaterThan(0)
  })

  test('both production overlays pin the api to a placeholder, not a release image', () => {
    for (const env of ['production-us', 'production-eu']) {
      const overlay = readFileSync(
        join(REPO_ROOT, 'k8s', 'overlays', env, 'api-service.yaml'),
        'utf-8',
      )
      expect({ env, placeholder: overlay.includes('API_IMAGE_PLACEHOLDER') }).toEqual({
        env,
        placeholder: true,
      })
      // A literal image here would roll the api at apply time — the bug.
      expect({
        env,
        literalRelease: /shogo-api:production-latest/.test(overlay),
      }).toEqual({ env, literalRelease: false })
    }
  })

  test('the kustomization cannot pin the api image behind the overlay', () => {
    for (const env of ['production-us', 'production-eu']) {
      const k = readFileSync(join(REPO_ROOT, 'k8s', 'overlays', env, 'kustomization.yaml'), 'utf-8')
      const imagesBlock = k.slice(k.indexOf('images:'))
      expect({ env, pinsApi: /name:\s*shogo-api/.test(imagesBlock) }).toEqual({
        env,
        pinsApi: false,
      })
    }
  })

  test('substitutes API_IMAGE unquoted and the env placeholders quoted', () => {
    const r = runRender({
      RUNTIME_IMAGE: 'ghcr.io/shogo-labs/runtime:abc123',
      API_IMAGE: 'ghcr.io/shogo-labs/shogo-api:def456',
      APP_VERSION: '2.7.1',
      FB_PIXEL_ID: '1234567890',
      GA4_MEASUREMENT_ID: 'G-ABC123',
    })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('image: ghcr.io/shogo-labs/shogo-api:def456')
    expect(r.stdout).toContain('value: "ghcr.io/shogo-labs/runtime:abc123"')
    expect(r.stdout).toContain('value: "2.7.1"')
    // Knative rejects a non-string env value, so the numeric pixel id stays quoted.
    expect(r.stdout).toContain('value: "1234567890"')
    expect(r.stdout).not.toContain('_PLACEHOLDER')
  })

  test('refuses to render when API_IMAGE is missing (fails the step, not the deploy)', () => {
    const r = runRender({
      RUNTIME_IMAGE: 'ghcr.io/shogo-labs/runtime:abc123',
      APP_VERSION: '2.7.1',
    })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('Unrendered placeholder(s) in k8s/overlays/production-us')
    expect(r.stderr).toContain('API_IMAGE must be set')
  })

  test('refuses to render without RUNTIME_IMAGE', () => {
    const r = runRender({ API_IMAGE: 'ghcr.io/shogo-labs/shogo-api:def456' })
    expect(r.status).not.toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('RUNTIME_IMAGE required')
  })

  test('rejects a value that cannot be rendered into a manifest', () => {
    const r = runRender({
      RUNTIME_IMAGE: 'ghcr.io/shogo-labs/runtime:abc123',
      API_IMAGE: 'ghcr.io/shogo-labs/shogo-api:def456; rm -rf /',
    })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain("API_IMAGE contains characters that can't be rendered")
  })

  // The script is only as good as its caller: deploy.yml has to hand it the
  // image the ksvc runs NOW, or the fallback quietly becomes the release.
  test('deploy.yml passes the CURRENT api image at apply time, release only as a fallback', () => {
    const wf = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'deploy.yml'), 'utf-8')
    const exports = wf.match(/export API_IMAGE=.*$/gm) ?? []
    expect(exports).toHaveLength(2)
    for (const line of exports) {
      expect(line).toContain('steps.save-images.outputs.api_image')
      expect(line).toContain('|| steps.release.outputs.api_image')
    }
    // One render call per region, and nothing else writes the manifests.
    expect((wf.match(/render-overlay\.sh/g) ?? []).length).toBe(2)
  })

  test('EU refreshes its subscription before the api can roll onto the release', () => {
    const wf = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'deploy.yml'), 'utf-8')
    const euStart = wf.indexOf('  deploy-eu:')
    expect(euStart).toBeGreaterThan(0)
    const eu = wf.slice(euStart)
    const refresh = eu.indexOf('Refresh logical replication subscriptions')
    const usRefresh = eu.indexOf('REFRESH PUBLICATION WITH (copy_data = false)')
    const reconcile = eu.indexOf('reconcile-new-replicated-tables.sh')
    const release = eu.indexOf('- name: Apply release images')
    expect(refresh).toBeGreaterThan(-1)
    expect(usRefresh).toBeGreaterThan(refresh)
    expect(reconcile).toBeGreaterThan(usRefresh)
    expect(release).toBeGreaterThan(reconcile)
  })

  test('EU migrates before it refreshes, and refreshes before the api rolls', () => {
    const wf = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'deploy.yml'), 'utf-8')
    const eu = wf.slice(wf.indexOf('  deploy-eu:'))
    const apply = eu.indexOf('- name: Apply Kubernetes manifests')
    const migrate = eu.indexOf('- name: Run Prisma migrations')
    const guard = eu.indexOf('check-eu-prerefresh-rows.sh')
    const refresh = eu.indexOf('- name: Refresh logical replication subscriptions')
    const release = eu.indexOf('- name: Apply release images')
    expect(apply).toBeGreaterThan(-1)
    expect(migrate).toBeGreaterThan(apply)
    expect(guard).toBeGreaterThan(migrate)
    expect(refresh).toBeGreaterThan(guard)
    expect(release).toBeGreaterThan(refresh)
    // The api ksvc only moves at `Apply release images`: that script runs
    // exactly once in this job, and no earlier step invokes it.
    const runs = eu.match(/\n\s*run: \.github\/scripts\/apply-release-images\.sh/g) ?? []
    expect(runs).toHaveLength(1)
    const beforeRollout = eu.slice(apply, release)
    expect(/\n\s*run: \.github\/scripts\/apply-release-images\.sh/.test(beforeRollout)).toBe(false)
  })

  test('the EU pre-refresh guard runs before the refresh it guards', () => {
    const wf = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'deploy.yml'), 'utf-8')
    const eu = wf.slice(wf.indexOf('  deploy-eu:'))
    const guard = eu.indexOf('check-eu-prerefresh-rows.sh')
    expect(guard).toBeGreaterThan(-1)
    const refreshStep = eu.indexOf('Refresh logical replication subscriptions', guard)
    expect(refreshStep).toBeGreaterThan(guard)
  })
})
