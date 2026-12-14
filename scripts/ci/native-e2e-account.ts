// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Mint (or delete) the throwaway account the native smoke flow signs in with.
 *
 * SHO-728: the native lanes used to skip sign-in entirely — `NATIVE_E2E_EMAIL`
 * / `NATIVE_E2E_PASSWORD` were never set, so `sign-in.yaml` never ran and a
 * build that could not hold a session went green. A hand-made shared account is
 * not the fix either: it drifts, it gets banned, and it hides "a brand new
 * account works". So every run mints its own through the existing e2e backdoor
 * (`x-e2e-bootstrap-secret`, the same secret the Playwright suite uses) and
 * deletes it afterwards.
 *
 *   bun scripts/ci/native-e2e-account.ts            # print EMAIL/PASSWORD
 *   bun scripts/ci/native-e2e-account.ts --delete <email>
 *
 * Writes EMAIL / PASSWORD to $GITHUB_ENV when it is set, so later steps in the
 * same job see them as env vars.
 */

const API_URL = (process.env.STAGING_API_URL || process.env.E2E_API_URL || '').replace(/\/+$/, '')
const SECRET = process.env.SHOGO_E2E_BOOTSTRAP_SECRET || ''

function must(condition: unknown, message: string, detail?: unknown): asserts condition {
  if (condition) return
  console.error(`::error::${message}`)
  if (detail !== undefined) console.error(typeof detail === 'string' ? detail : JSON.stringify(detail))
  process.exit(1)
}

/** The `Cookie` header for a response's `set-cookie` headers. */
function cookieHeader(response: Response): string {
  const raw = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  const pairs = raw
    .map((line) => line.split(';')[0]?.trim())
    .filter((pair): pair is string => !!pair && pair.includes('='))
  return pairs.join('; ')
}

async function post(path: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // better-auth checks the origin of a credential-bearing request.
    origin: API_URL,
  }
  if (SECRET) headers['x-e2e-bootstrap-secret'] = SECRET
  if (cookie) headers.cookie = cookie
  const res = await fetch(`${API_URL}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  return res
}

async function mint(): Promise<void> {
  must(API_URL, 'STAGING_API_URL is not set')
  must(SECRET, 'SHOGO_E2E_BOOTSTRAP_SECRET is not set')

  const stamp = Date.now()
  const email = `e2e-native-${stamp}@mailnull.com`
  // Long enough for the sign-up form's 8-char minimum, unique per run.
  const password = `E2ENative${stamp}!`

  const signUp = await post('/api/auth/sign-up/email', { email, password, name: `Native E2E ${stamp}` })
  must(signUp.ok, `sign-up failed: HTTP ${signUp.status}`, await signUp.text())
  const cookie = cookieHeader(signUp)
  must(cookie, 'sign-up returned no session cookie', [...signUp.headers.entries()])

  // The app sends an account with onboarding pending to the wizard, which the
  // Maestro flow does not drive. Finish it the way the wizard does.
  const onboard = await post('/api/onboarding/complete', {}, cookie)
  must(onboard.ok, `onboarding/complete failed: HTTP ${onboard.status}`, await onboard.text())

  console.log(`minted native e2e account ${email}`)
  if (process.env.GITHUB_ENV) {
    const { appendFileSync } = await import('node:fs')
    appendFileSync(process.env.GITHUB_ENV, `EMAIL=${email}\nPASSWORD=${password}\n`)
  } else {
    console.log(`EMAIL=${email}`)
    console.log(`PASSWORD=${password}`)
  }
}

async function remove(email: string): Promise<void> {
  must(API_URL, 'STAGING_API_URL is not set')
  must(SECRET, 'SHOGO_E2E_BOOTSTRAP_SECRET is not set')
  const res = await post('/api/internal/e2e/delete-test-user', { userEmail: email })
  // 503 = the backdoor is switched off on that host. Nothing to clean up then.
  if (!res.ok && res.status !== 503) {
    console.warn(`::warning::could not delete ${email}: HTTP ${res.status} ${await res.text().catch(() => '')}`)
    return
  }
  console.log(`deleted native e2e account ${email}`)
}

const [flag, email] = process.argv.slice(2)
if (flag === '--delete') {
  must(email, 'usage: native-e2e-account.ts --delete <email>')
  await remove(email)
} else {
  await mint()
}
