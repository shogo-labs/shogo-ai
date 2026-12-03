// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Generated code must typecheck in a *fresh* project.
 *
 * `bun x shogo generate` writes `src/generated/*` and `server.tsx` into every
 * project Shogo creates. Nothing used to check that output with `tsc`, so a
 * generator regression shipped silently and every project was born with 35–56
 * type errors — which is why agents learned to ignore the `[typecheck] ✗` line
 * (SHO-371).
 *
 * This test builds a real project from `templates/runtime-template`, drops in a
 * schema that covers the shapes that broke generated code (1-n, n-n and self
 * relations, an enum, optional fields, `@unique`, `@map`/`@@map`, `Int` ids), runs the real
 * `shogo generate`, and typechecks the result with the template's own
 * `tsconfig.json`.
 *
 * It is deliberately end-to-end rather than a snapshot: snapshots pin whatever
 * the generator emits, including what does not compile.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generateAdminRoutes } from '../admin-routes-generator'
import { parsePrismaSchema } from '../prisma-generator'
const REPO_ROOT = resolve(__dirname, '../../../../..')
const TEMPLATE_DIR = join(REPO_ROOT, 'templates/runtime-template')
const SDK_CLI = join(REPO_ROOT, 'packages/sdk/bin/cli.mjs')
/** Generous: a cold `bun install` + prisma generate + tsc in CI. */
const SETUP_TIMEOUT_MS = 420_000
const FIXTURE_SCHEMA = `// Fixture for the generated-code typecheck gate.
generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}
datasource db {
  provider = "sqlite"
}
enum Status {
  DRAFT
  LIVE
  ARCHIVED
}
model Author {
  id        String   @id @default(cuid())
  email     String   @unique
  name      String?
  status    Status   @default(DRAFT)
  bio       String?  @map("short_bio")
  createdAt DateTime @default(now()) @map("created_at")
  posts    Post[]
  mentorId String?  @map("mentor_id")
  mentor   Author?  @relation("Mentorship", fields: [mentorId], references: [id])
  mentees  Author[] @relation("Mentorship")
  tags     Tag[]
  @@map("authors")
}
model Post {
  id       String  @id @default(cuid())
  title    String
  slug     String  @unique
  body     String?
  authorId String  @map("author_id")
  author   Author  @relation(fields: [authorId], references: [id])
  tags     Tag[]
  @@map("posts")
}
model Tag {
  id      String @id @default(cuid())
  label   String @unique
  authors Author[]
  posts   Post[]
}
model Customer {
  id       Int       @id @default(autoincrement())
  name     String
  invoices Invoice[]
}
model Invoice {
  id         Int      @id @default(autoincrement())
  total      Float
  customerId Int
  customer   Customer @relation(fields: [customerId], references: [id])
}
model Beacon {
  // SQLite gives a BigInt primary key no AUTOINCREMENT, so the client supplies
  // the key. (Prisma accepts a JSON number or a numeric string for BigInt.)
  id    BigInt @id
  label String
}
`
/**
 * The `@shogo-ai/sdk` version `templates/runtime-template/bun.lock` resolved.
 * Read from the lockfile so the fixture installs a published package that is
 * known to exist, instead of guessing at the in-repo (possibly unpublished)
 * version.
 */
function lockedSdkVersion(): string {
  const lock = readFileSync(join(TEMPLATE_DIR, 'bun.lock'), 'utf-8')
  const match = lock.match(/@shogo-ai\/sdk@(\d+\.\d+\.\d+)/)
  if (!match) throw new Error('could not read the @shogo-ai/sdk version from templates/runtime-template/bun.lock')
  return match[1]
}
/**
 * `DATABASE_URL` is a secret in the agent sandbox and usually a Postgres URL.
 * Handing it to a fresh SQLite project makes `prisma db push` fail; the project's
 * own `file:` fallback is what a real fresh project uses.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DATABASE_URL
  delete env.WORKSPACE_ID
  return env
}
function runBin(cmd: string, args: string[], cwd: string, extraEnv: Record<string, string> = {}): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      env: { ...cleanEnv(), ...extraEnv },
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    })
    return { ok: true, output: stdout }
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string }
    return { ok: false, output: `${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}` }
  }
}
let projectDir = ''
let tscBin = ''
function typecheck(): { ok: boolean; output: string } {
  return runBin('bun', [tscBin, '--noEmit'], projectDir)
}
beforeAll(async () => {
  // Layout:
  //   <root>/src                -> this checkout's packages/sdk/src
  //   <root>/fixture/proj       -> the template (the fixture project)
  // The template's own `scripts/generate.ts` prefers `../../../src/generators/index`
  // (the monorepo path) and only falls back to the published `@shogo-ai/sdk`, so
  // this layout makes the fixture run THIS checkout's generator without patching
  // a single shipped file.
  const root = mkdtempSync(join(tmpdir(), 'shogo-generated-typecheck-'))
  // `scripts/generate.ts` resolves `../../../src/generators/index` from
  // `<projectDir>/scripts/`, i.e. two levels above the project dir.
  projectDir = join(root, 'fixture/proj')
  mkdirSync(join(root, 'fixture'), { recursive: true })
  symlinkSync(join(REPO_ROOT, 'packages/sdk/src'), join(root, 'src'))
  cpSync(TEMPLATE_DIR, projectDir, {
    recursive: true,
    filter: (src) => !src.includes('node_modules'),
  })
  writeFileSync(join(projectDir, 'prisma/schema.prisma'), FIXTURE_SCHEMA)
  // The template pins the SDK as the `workspace:*` sentinel, which only resolves
  // from the monorepo root. Materialize it the way the ship path does, using the
  // version the template's own lockfile already resolved.
  const pkgPath = join(projectDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))
  if (pkg.dependencies['@shogo-ai/sdk'] === 'workspace:*') {
    pkg.dependencies['@shogo-ai/sdk'] = `^${lockedSdkVersion()}`
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))
  const lockPath = join(projectDir, 'bun.lock')
  if (existsSync(lockPath)) unlinkSync(lockPath)
  const install = runBin('bun', ['install'], projectDir)
  if (!install.ok) {
    throw new Error(`bun install failed in the fixture project:\n${install.output}`)
  }
  tscBin = join(projectDir, 'node_modules/typescript/bin/tsc')
  expect(existsSync(tscBin)).toBe(true)
  const gen = runBin('bun', [SDK_CLI, 'generate'], projectDir)
  if (!gen.ok) {
    throw new Error(`shogo generate failed in the fixture project:\n${gen.output}`)
  }
  expect(existsSync(join(projectDir, 'src/generated/author.routes.ts'))).toBe(true)
  expect(existsSync(join(projectDir, 'src/generated/beacon.routes.ts'))).toBe(true)
  expect(existsSync(join(projectDir, 'server.tsx'))).toBe(true)

  // Admin routes are opt-in config the template's own generate script does not
  // honour, so emit them here with this checkout's generator. They must compile
  // against the project's real Prisma client and Hono, which is what the
  // typecheck below (and the SQLite run further down) then proves.
  const dmmf = await parsePrismaSchema(join(projectDir, 'prisma/schema.prisma'))
  const adminFile = generateAdminRoutes(dmmf.datamodel.models as never, { fileExtension: 'ts' })
  writeFileSync(join(projectDir, 'src/generated/admin-routes.ts'), adminFile.code)
}, SETUP_TIMEOUT_MS)
afterAll(() => {
  if (projectDir) rmSync(projectDir, { recursive: true, force: true })
})
describe('generated code typechecks in a fresh project', () => {
  it(
    'tsc --noEmit reports 0 errors after `shogo generate`',
    () => {
      const result = typecheck()
      expect(result.output).toBe('')
      expect(result.ok).toBe(true)
    },
    SETUP_TIMEOUT_MS,
  )
  it(
    'the template tsconfig covers custom-routes.ts and server.tsx',
    () => {
      const tsconfig = JSON.parse(readFileSync(join(projectDir, 'tsconfig.json'), 'utf-8'))
      const include: string[] = tsconfig.include
      expect(include).toContain('custom-routes.ts')
      expect(include).toContain('server.tsx')
      expect(include).toContain('server/**/*')
      // Both are real server surfaces: a type error in either must be reported.
      const customRoutesPath = join(projectDir, 'custom-routes.ts')
      const serverPath = join(projectDir, 'server.tsx')
      const originalCustomRoutes = readFileSync(customRoutesPath, 'utf-8')
      const originalServer = readFileSync(serverPath, 'utf-8')
      try {
        writeFileSync(
          customRoutesPath,
          `${originalCustomRoutes}\nexport const sho371CustomRoutesTypeError: number = 'not a number'\n`,
        )
        writeFileSync(
          serverPath,
          `${originalServer}\nexport const sho371ServerTypeError: number = 'not a number'\n`,
        )
        const result = typecheck()
        expect(result.ok).toBe(false)
        expect(result.output).toContain('custom-routes.ts')
        expect(result.output).toContain('server.tsx')
      } finally {
        writeFileSync(customRoutesPath, originalCustomRoutes)
        writeFileSync(serverPath, originalServer)
      }
    },
    SETUP_TIMEOUT_MS,
  )
})

/**
 * The same generated project, served over HTTP against a real SQLite database.
 *
 * The typecheck gate proves the generated code compiles; it cannot prove a
 * `BigInt @id` model's get/update/delete answer 2xx, because the bug was a
 * runtime one (a string reached Prisma for a bigint column). The script below
 * imports the generated route files, mounts them on a Hono app and drives them
 * through `app.request` — Hono's in-process HTTP surface, so no port is bound.
 * It prints one JSON line the test asserts on.
 */
const SQLITE_SCRIPT = `
import { Hono } from 'hono'
import { PrismaLibSql } from '@prisma/adapter-libsql'
import { PrismaClient } from './src/generated/prisma/client'
import { createBeaconRoutes, setPrisma as setPrismaBeacon } from './src/generated/beacon.routes'
import { createCustomerRoutes, setPrisma as setPrismaCustomer } from './src/generated/customer.routes'
import { createAuthorRoutes, setPrisma as setPrismaAuthor } from './src/generated/author.routes'
import { createAdminRoutes } from './src/generated/admin-routes'

const prisma = new PrismaClient({ adapter: new PrismaLibSql({ url: process.env.DATABASE_URL }) })
setPrismaBeacon(prisma)
setPrismaCustomer(prisma)
setPrismaAuthor(prisma)

const app = new Hono()
app.route('/api/beacons', createBeaconRoutes())
app.route('/api/customers', createCustomerRoutes())
app.route('/api/authors', createAuthorRoutes())
app.route('/api/admin', createAdminRoutes({ prisma }))

async function call(path, init) {
  const res = await app.request(path, init)
  const body = await res.json().catch(() => null)
  return { status: res.status, body }
}
const post = (data) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
const patch = (data) => ({ method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })

const out = {}
const BAD_IDS = ['abc', '1.5', '-1']

// BigInt @id: the create response serialises the key as a string, and every
// by-id verb must accept it.
const beacon = await call('/api/beacons', post({ id: 1, label: 'first' }))
out.beacon = { create: beacon }
const beaconId = beacon.body?.data?.id
out.beacon.get = await call('/api/beacons/' + beaconId)
out.beacon.patch = await call('/api/beacons/' + beaconId, patch({ label: 'second' }))
out.beacon.bad = {}
for (const bad of BAD_IDS) {
  out.beacon.bad[bad] = {
    get: await call('/api/beacons/' + bad),
    patch: await call('/api/beacons/' + bad, patch({ label: 'x' })),
    delete: await call('/api/beacons/' + bad, { method: 'DELETE' }),
  }
}
out.beacon.delete = await call('/api/beacons/' + beaconId, { method: 'DELETE' })

// Int @id keeps working.
const customer = await call('/api/customers', post({ name: 'Ada' }))
out.customer = { create: customer }
const customerId = customer.body?.data?.id
out.customer.get = await call('/api/customers/' + customerId)
out.customer.patch = await call('/api/customers/' + customerId, patch({ name: 'Grace' }))
out.customer.bad = (await call('/api/customers/abc')).status
out.customer.delete = await call('/api/customers/' + customerId, { method: 'DELETE' })

// String @id: a non-numeric segment is still an id, never invalid_id.
const author = await call('/api/authors', post({ email: 'ada@example.com' }))
out.author = { create: author }
const authorId = author.body?.data?.id
out.author.get = await call('/api/authors/' + authorId)
out.author.nonNumeric = await call('/api/authors/abc')

// Admin routes on BigInt and Int keys.
const adminBeacon = await call('/api/admin/beacons', post({ id: 5, label: 'admin' }))
out.adminBeacon = { create: adminBeacon }
const adminBeaconId = adminBeacon.body?.data?.id
out.adminBeacon.get = await call('/api/admin/beacons/' + adminBeaconId)
out.adminBeacon.patch = await call('/api/admin/beacons/' + adminBeaconId, patch({ label: 'edited' }))
out.adminBeacon.bad = (await call('/api/admin/beacons/abc')).status
out.adminBeacon.delete = await call('/api/admin/beacons/' + adminBeaconId, { method: 'DELETE' })

const adminCustomer = await call('/api/admin/customers', post({ name: 'Linus' }))
out.adminCustomer = { create: adminCustomer }
const adminCustomerId = adminCustomer.body?.data?.id
out.adminCustomer.get = await call('/api/admin/customers/' + adminCustomerId)
out.adminCustomer.patch = await call('/api/admin/customers/' + adminCustomerId, patch({ name: 'Ken' }))
out.adminCustomer.bad = (await call('/api/admin/customers/abc')).status
out.adminCustomer.delete = await call('/api/admin/customers/' + adminCustomerId, { method: 'DELETE' })

// Admin routes on a String key stay byte-identical in behaviour.
out.adminAuthor = { create: await call('/api/admin/authors', post({ email: 'grace@example.com' })) }
out.adminAuthor.nonNumeric = (await call('/api/admin/authors/abc')).status

await prisma.$disconnect()
console.log('__RESULT__' + JSON.stringify(out))
`

describe('generated by-id routes answer over HTTP on SQLite', () => {
  const results: any = {}

  beforeAll(async () => {
    const dbUrl = `file:${join(projectDir, 'itest.db')}`
    const push = runBin(
      'bun',
      ['x', 'prisma', 'db', 'push', '--schema', 'prisma/schema.prisma'],
      projectDir,
      { DATABASE_URL: dbUrl },
    )
    if (!push.ok) throw new Error(`prisma db push failed in the fixture project:\n${push.output}`)

    const scriptPath = join(projectDir, 'itest-routes.ts')
    writeFileSync(scriptPath, SQLITE_SCRIPT)
    const run = runBin('bun', [scriptPath], projectDir, { DATABASE_URL: dbUrl })
    if (!run.ok) throw new Error(`generated routes integration script failed:\n${run.output}`)
    const line = run.output.split('\n').find(l => l.startsWith('__RESULT__'))
    if (!line) throw new Error(`integration script printed no result:\n${run.output}`)
    Object.assign(results, JSON.parse(line.slice('__RESULT__'.length)))
  }, SETUP_TIMEOUT_MS)

  it('BigInt keys: create, get, patch and delete all succeed', () => {
    expect(results.beacon.create.status).toBe(201)
    expect(typeof results.beacon.create.body.data.id).toBe('string')
    expect(results.beacon.get.status).toBe(200)
    expect(results.beacon.get.body.data.label).toBe('first')
    expect(results.beacon.patch.status).toBe(200)
    expect(results.beacon.patch.body.data.label).toBe('second')
    expect(results.beacon.delete.status).toBe(200)
  })

  it('BigInt keys: abc, 1.5 and -1 are 400 invalid_id on every by-id verb', () => {
    for (const bad of ['abc', '1.5', '-1']) {
      for (const verb of ['get', 'patch', 'delete']) {
        const res = results.beacon.bad[bad][verb]
        expect(`${bad}/${verb}:${res.status}:${res.body?.error?.code}`).toBe(`${bad}/${verb}:400:invalid_id`)
      }
    }
  })

  it('Int keys keep working and reject malformed ids', () => {
    expect(results.customer.create.status).toBe(201)
    expect(results.customer.get.status).toBe(200)
    expect(results.customer.patch.body.data.name).toBe('Grace')
    expect(results.customer.bad).toBe(400)
    expect(results.customer.delete.status).toBe(200)
  })

  it('String keys are unchanged: a non-numeric id is looked up, not rejected', () => {
    expect(results.author.create.status).toBe(201)
    expect(results.author.get.status).toBe(200)
    expect(results.author.nonNumeric.status).toBe(404)
    expect(results.author.nonNumeric.body.error.code).toBe('not_found')
  })

  it('admin routes handle BigInt and Int keys the same way', () => {
    expect(results.adminBeacon.create.status).toBe(201)
    expect(results.adminBeacon.get.status).toBe(200)
    expect(results.adminBeacon.patch.body.data.label).toBe('edited')
    expect(results.adminBeacon.bad).toBe(400)
    expect(results.adminBeacon.delete.status).toBe(200)

    expect(results.adminCustomer.create.status).toBe(201)
    expect(results.adminCustomer.get.status).toBe(200)
    expect(results.adminCustomer.patch.body.data.name).toBe('Ken')
    expect(results.adminCustomer.bad).toBe(400)
    expect(results.adminCustomer.delete.status).toBe(200)
  })

  it('admin routes on a String key are unchanged', () => {
    expect(results.adminAuthor.create.status).toBe(201)
    expect(results.adminAuthor.nonNumeric).toBe(404)
  })
})

/**
 * The same generated routes behind a real listening socket.
 *
 * `app.request` (the block above) does not exercise the HTTP stack: nothing
 * decodes a path or turns a request into a `URL`. A by-id route is reached at
 * `/api/<model>/<id>` in production, so the segment arrives through that layer
 * and the parse step has to survive it.
 *
 * It also pins what the by-id fix actually changes for a `BigInt @id` model.
 * A valid key already reached Prisma on `main` (a numeric string is coerced),
 * but a malformed one did not: `abc` reached Prisma as a string and answered
 * **500 `get_failed`**. The assertions below require 400 `invalid_id` for the
 * malformed segments and 2xx/404 for the valid ones.
 */
const SQLITE_HTTP_SCRIPT = `
import { Hono } from 'hono'
import { PrismaLibSql } from '@prisma/adapter-libsql'
import { PrismaClient } from './src/generated/prisma/client'
import { createBeaconRoutes, setPrisma as setPrismaBeacon } from './src/generated/beacon.routes'
import { createCustomerRoutes, setPrisma as setPrismaCustomer } from './src/generated/customer.routes'
import { createAuthorRoutes, setPrisma as setPrismaAuthor } from './src/generated/author.routes'
import { createAdminRoutes } from './src/generated/admin-routes'

const prisma = new PrismaClient({ adapter: new PrismaLibSql({ url: process.env.DATABASE_URL }) })
setPrismaBeacon(prisma)
setPrismaCustomer(prisma)
setPrismaAuthor(prisma)

const app = new Hono()
app.route('/api/beacons', createBeaconRoutes())
app.route('/api/customers', createCustomerRoutes())
app.route('/api/authors', createAuthorRoutes())
app.route('/api/admin', createAdminRoutes({ prisma }))

const server = Bun.serve({ port: 0, fetch: app.fetch })
const base = 'http://127.0.0.1:' + server.port

async function call(path, init) {
  const res = await fetch(base + path, init)
  const text = await res.text()
  let body = null
  try { body = JSON.parse(text) } catch {}
  return { status: res.status, contentType: res.headers.get('content-type'), body }
}
const post = (data) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
const patch = (data) => ({ method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })

const out = {}
// The fixture's libsql adapter refuses to read an integer past 2^53 back into
// JS ("cannot be safely represented as a JavaScript number"), so the round-trip
// uses MAX_SAFE_INTEGER. A key past it must still be accepted by the route —
// 404 for a missing row, never 400 — because a bigint has no safe-integer cap;
// exact parse precision is pinned by the parseBigIntId runtime test.
const BIG = '9007199254740991'
const BEYOND = '9007199254740993'
// The last one is a valid numeric prefix with trailing junk: the whole segment
// has to match, not just its prefix.
const BAD_IDS = ['abc', '1.5', '-1', '1e3', BIG + 'x']

const beacon = await call('/api/beacons', post({ id: BIG, label: 'precise' }))
out.beacon = { create: beacon }
out.beacon.get = await call('/api/beacons/' + BIG)
out.beacon.patch = await call('/api/beacons/' + BIG, patch({ label: 'still precise' }))
out.beacon.bad = {}
for (const bad of BAD_IDS) {
  out.beacon.bad[bad] = {
    get: await call('/api/beacons/' + bad),
    patch: await call('/api/beacons/' + bad, patch({ label: 'x' })),
    delete: await call('/api/beacons/' + bad, { method: 'DELETE' }),
  }
}
out.beacon.delete = await call('/api/beacons/' + BIG, { method: 'DELETE' })
out.beacon.gone = await call('/api/beacons/' + BIG)
out.beacon.beyond = await call('/api/beacons/' + BEYOND)

const customer = await call('/api/customers', post({ name: 'Ada' }))
out.customer = { create: customer }
const customerId = customer.body?.data?.id
out.customer.get = await call('/api/customers/' + customerId)
out.customer.patch = await call('/api/customers/' + customerId, patch({ name: 'Grace' }))
out.customer.delete = await call('/api/customers/' + customerId, { method: 'DELETE' })

const author = await call('/api/authors', post({ email: 'ada@example.com' }))
out.author = { create: author }
out.author.get = await call('/api/authors/' + author.body?.data?.id)
out.author.nonNumeric = await call('/api/authors/abc')

const adminBeacon = await call('/api/admin/beacons', post({ id: BIG, label: 'admin precise' }))
out.adminBeacon = { create: adminBeacon }
out.adminBeacon.get = await call('/api/admin/beacons/' + BIG)
out.adminBeacon.patch = await call('/api/admin/beacons/' + BIG, patch({ label: 'admin edited' }))
out.adminBeacon.bad = {}
for (const bad of BAD_IDS) {
  out.adminBeacon.bad[bad] = await call('/api/admin/beacons/' + bad)
}
out.adminBeacon.delete = await call('/api/admin/beacons/' + BIG, { method: 'DELETE' })

const adminCustomer = await call('/api/admin/customers', post({ name: 'Linus' }))
out.adminCustomer = { create: adminCustomer }
const adminCustomerId = adminCustomer.body?.data?.id
out.adminCustomer.get = await call('/api/admin/customers/' + adminCustomerId)
out.adminCustomer.bad = (await call('/api/admin/customers/abc')).status
out.adminCustomer.delete = await call('/api/admin/customers/' + adminCustomerId, { method: 'DELETE' })

await prisma.$disconnect()
server.stop(true)
console.log('__RESULT__' + JSON.stringify(out))
`

describe('generated by-id routes answer over a real HTTP socket on SQLite', () => {
  const results: any = {}

  beforeAll(async () => {
    const dbUrl = `file:${join(projectDir, 'itest-http.db')}`
    const push = runBin(
      'bun',
      ['x', 'prisma', 'db', 'push', '--schema', 'prisma/schema.prisma'],
      projectDir,
      { DATABASE_URL: dbUrl },
    )
    if (!push.ok) throw new Error(`prisma db push failed in the fixture project:\n${push.output}`)

    const scriptPath = join(projectDir, 'itest-routes-http.ts')
    writeFileSync(scriptPath, SQLITE_HTTP_SCRIPT)
    const run = runBin('bun', [scriptPath], projectDir, { DATABASE_URL: dbUrl })
    if (!run.ok) throw new Error(`generated routes HTTP script failed:\n${run.output}`)
    const line = run.output.split('\n').find(l => l.startsWith('__RESULT__'))
    if (!line) throw new Error(`HTTP script printed no result:\n${run.output}`)
    Object.assign(results, JSON.parse(line.slice('__RESULT__'.length)))
  }, SETUP_TIMEOUT_MS)

  it('BigInt keys serialise as JSON strings and round-trip at MAX_SAFE_INTEGER', () => {
    expect(results.beacon.create.status).toBe(201)
    expect(results.beacon.create.contentType).toContain('application/json')
    expect(results.beacon.create.body.data.id).toBe('9007199254740991')
    expect(results.beacon.get.status).toBe(200)
    expect(results.beacon.get.body.data.id).toBe('9007199254740991')
    expect(results.beacon.patch.body.data.label).toBe('still precise')
    expect(results.beacon.delete.status).toBe(200)
    expect(results.beacon.gone.status).toBe(404)
    expect(results.beacon.beyond.status).toBe(404)
    expect(results.beacon.beyond.body.error.code).toBe('not_found')
  })

  it('BigInt keys: every malformed segment is 400 invalid_id, over the socket', () => {
    for (const [bad, verbs] of Object.entries<any>(results.beacon.bad)) {
      for (const verb of ['get', 'patch', 'delete']) {
        const res = verbs[verb]
        expect(`${bad}/${verb}:${res.status}:${res.body?.error?.code}`).toBe(`${bad}/${verb}:400:invalid_id`)
      }
    }
  })

  it('Int and String keys still behave as they did', () => {
    expect(results.customer.create.status).toBe(201)
    expect(results.customer.get.status).toBe(200)
    expect(results.customer.patch.body.data.name).toBe('Grace')
    expect(results.customer.delete.status).toBe(200)

    expect(results.author.create.status).toBe(201)
    expect(results.author.get.status).toBe(200)
    // A non-numeric segment is a String key: it is looked up, never rejected.
    expect(results.author.nonNumeric.status).toBe(404)
    expect(results.author.nonNumeric.body.error.code).toBe('not_found')
  })

  it('admin routes parse both key types over the socket', () => {
    expect(results.adminBeacon.create.status).toBe(201)
    expect(results.adminBeacon.create.body.data.id).toBe('9007199254740991')
    expect(results.adminBeacon.get.status).toBe(200)
    expect(results.adminBeacon.patch.body.data.label).toBe('admin edited')
    for (const [bad, res] of Object.entries<any>(results.adminBeacon.bad)) {
      expect(`${bad}:${res.status}:${res.body?.error?.code}`).toBe(`${bad}:400:invalid_id`)
    }
    expect(results.adminBeacon.delete.status).toBe(200)

    expect(results.adminCustomer.create.status).toBe(201)
    expect(results.adminCustomer.get.status).toBe(200)
    expect(results.adminCustomer.bad).toBe(400)
    expect(results.adminCustomer.delete.status).toBe(200)
  })
})
