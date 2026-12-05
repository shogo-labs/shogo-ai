#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shogo Generate Script
 *
 * Regenerates all SDK files from schema.prisma.
 * Run with: bun run generate
 *
 * This script is called automatically after schema changes.
 * You can also run it manually if needed.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'

// Try to import from the monorepo first (for local development), then from npm package
let generators: typeof import('../../../src/generators/index')
try {
  // Monorepo context - import from relative path (when running in SDK examples)
  generators = await import('../../../src/generators/index')
} catch {
  // Installed context - import from published npm package
  generators = await import('@shogo-ai/sdk/generators')
}

const {
  parsePrismaSchema,
  generateServerFunctions,
  generateDomainStore,
  generateTypes,
  generateRoutes,
  generateRoutesIndex,
  generateServer,
  ensureCustomRoutes,
} = generators

type PrismaModel = Parameters<typeof generateServerFunctions>[0][0]

const PROJECT_DIR = process.cwd()
const SCHEMA_PATH = join(PROJECT_DIR, 'prisma', 'schema.prisma')
const OUTPUT_DIR = join(PROJECT_DIR, 'src', 'generated')

/**
 * Generate hooks template (only if file doesn't exist)
 */
function generateHooksTemplate(models: PrismaModel[]): string {
  const lines: string[] = [
    '/**',
    ' * Server Function Hooks',
    ' *',
    ' * Customize CRUD behavior with before/after hooks.',
    ' * This file is safe to edit - it will not be overwritten by `bun run generate`.',
    ' */',
    '',
    'import type { ServerFunctionHooks } from \'./types\'',
    '',
    'export const hooks: ServerFunctionHooks = {',
  ]

  for (const model of models) {
    const name = model.name
    lines.push(`  ${name}: {`)
    lines.push(`    // beforeList: async (ctx) => { return { where: { userId: ctx.userId } } },`)
    lines.push(`    // beforeCreate: async (input, ctx) => { return { ...input, userId: ctx.userId } },`)
    lines.push(`  },`)
  }

  lines.push('}')
  lines.push('')
  lines.push('export default hooks')
  lines.push('')

  return lines.join('\n')
}

/**
 * Convert a PascalCase model name to kebab-case filename prefix.
 * e.g., "MenuItem" → "menu-item", "BusinessPlan" → "business-plan"
 */
function toFileName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
}

/**
 * Clean up stale generated files from previous models.
 *
 * When a user changes their Prisma schema (e.g., from Category/Transaction/Budget
 * to MenuItem/FixedCost/BusinessPlan), the old per-model files remain on disk.
 * This causes import errors in the generated index/routes files.
 *
 * We clean up:
 * - *.routes.{ts,tsx} files that don't match current models
 * - *.hooks.{ts,tsx} files that don't match current models (with warning)
 * - index.tsx if we're generating index.ts (Bun resolves .tsx over .ts)
 */
function cleanupStaleGeneratedFiles(outputDir: string, models: PrismaModel[]): void {
  if (!existsSync(outputDir)) return

  const expectedFileNames = new Set(models.map(m => toFileName(m.name)))
  const files = readdirSync(outputDir)
  const staleFiles: string[] = []

  for (const file of files) {
    // Check per-model route files: {model-name}.routes.{ts,tsx}
    const routeMatch = file.match(/^(.+)\.routes\.(ts|tsx)$/)
    if (routeMatch) {
      const modelFileName = routeMatch[1]
      if (!expectedFileNames.has(modelFileName)) {
        staleFiles.push(file)
      }
      continue
    }

    // Check per-model hook files: {model-name}.hooks.{ts,tsx}
    const hookMatch = file.match(/^(.+)\.hooks\.(ts|tsx)$/)
    if (hookMatch) {
      const modelFileName = hookMatch[1]
      if (!expectedFileNames.has(modelFileName)) {
        staleFiles.push(file)
      }
      continue
    }

    // Clean up index.tsx if we're about to write index.ts
    // Bun's module resolution prefers .tsx over .ts, causing conflicts
    if (file === 'index.tsx') {
      staleFiles.push(file)
      continue
    }
  }

  if (staleFiles.length > 0) {
    console.log(`   🧹 Cleaning up ${staleFiles.length} stale generated file(s):`)
    for (const file of staleFiles) {
      const filePath = join(outputDir, file)
      try {
        unlinkSync(filePath)
        console.log(`      ✗ ${file} (deleted)`)
      } catch (err: any) {
        console.warn(`      ⚠️ Failed to delete ${file}: ${err.message}`)
      }
    }
  }
}

/**
 * Resolve the first `outputs[]` entry that includes `'server'` in its
 * `generate` list and emit `server.<ext>` via the SDK's
 * {@link generateServer}. Always overwrites the file — `server.tsx`
 * is agent-invisible by design.
 *
 * Falls back to the SDK's default config when no `shogo.config.json`
 * exists or no entry declares `'server'`. The fallback still produces
 * a working file (CORS, /health, dynamic CRUD import).
 */
function writeServerEntry(projectDir: string): void {
  type ServerConfig = Parameters<typeof generateServer>[0]
  let serverConfig: ServerConfig = {}
  let outDir = projectDir
  let ext: 'ts' | 'tsx' = 'tsx'

  const configPath = join(projectDir, 'shogo.config.json')
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf-8')) as {
        outputs?: Array<{
          dir?: string
          generate?: string[]
          fileExtension?: 'ts' | 'tsx'
          serverConfig?: ServerConfig
        }>
      }
      const out = raw.outputs?.find((o) => Array.isArray(o.generate) && o.generate.includes('server'))
      if (out) {
        serverConfig = out.serverConfig ?? {}
        outDir = out.dir ? join(projectDir, out.dir) : projectDir
        ext = out.fileExtension ?? 'tsx'
      }
    } catch (err: any) {
      console.warn(`   ⚠️ Failed to parse shogo.config.json: ${err.message} — using SDK defaults`)
    }
  }

  mkdirSync(outDir, { recursive: true })

  // Guarantee `custom-routes.ts` exists at the project root, and
  // auto-fill `serverConfig.customRoutesPath` when `shogo.config.json`
  // doesn't declare one. Without this, every regen produces a
  // `server.tsx` that drops the custom-routes mount, and the agent's
  // `/api/...` calls fall through to the SPA's static catch-all
  // (HTTP 200 + index.html — looks like a routing bug rather than the
  // missing import it actually is). Idempotent — see
  // `packages/sdk/src/generators/custom-routes.ts`.
  const crResult = ensureCustomRoutes(projectDir)
  if (crResult.created) {
    console.log(`   custom-routes.ts (seeded — workspace was missing it)`)
  }
  if (!serverConfig.customRoutesPath) {
    serverConfig = { ...serverConfig, customRoutesPath: crResult.path }
    console.log(`   auto-detected customRoutesPath=${crResult.path}`)
  }

  const target = join(outDir, `server.${ext}`)
  writeFileSync(target, generateServer(serverConfig), 'utf-8')
  console.log(`   server.${ext}`)
}

/**
 * Generate index file
 */
function generateIndexFile(): string {
  return `/**
 * Generated Shogo SDK Code
 *
 * DO NOT EDIT - regenerate with \`bun run generate\`
 */

// Types
export * from './types'

// Server Functions (client-side fetch-based API calls)
export * from './server-functions'

// Domain Store
export * from './domain'

// Hooks
export { hooks } from './hooks'

// Server-side Hono Routes (used by server.tsx)
export { createAllRoutes } from './routes'
`
}

/**
 * Pause the Vite build watcher before writing generated files.
 * This prevents the watcher from crashing due to rapid file writes.
 * If the runtime server isn't available (e.g. running locally), this is a no-op.
 */
async function pauseWatcher(): Promise<boolean> {
  const runtimePort = process.env.RUNTIME_PORT || process.env.PORT || '8080'
  try {
    const res = await fetch(`http://localhost:${runtimePort}/preview/watch/pause`, { method: 'POST' })
    if (res.ok) {
      const data = await res.json() as { paused: boolean }
      if (data.paused) {
        console.log('   ⏸️  Paused build watcher')
        return true
      }
    }
  } catch {
    // Runtime server not available (local dev, etc.) - that's fine
  }
  return false
}

/**
 * Resume the Vite build watcher after writing generated files.
 * This triggers a fresh build and restarts watch mode.
 */
async function resumeWatcher(): Promise<void> {
  const runtimePort = process.env.RUNTIME_PORT || process.env.PORT || '8080'
  try {
    console.log('   ▶️  Resuming build watcher...')
    const res = await fetch(`http://localhost:${runtimePort}/preview/watch/resume`, { method: 'POST' })
    if (res.ok) {
      const data = await res.json() as { resumed: boolean; buildSuccess?: boolean; durationMs?: number }
      if (data.buildSuccess) {
        console.log(`   ✅ Build complete (${data.durationMs}ms)`)
      } else {
        console.log('   ⚠️  Build had errors - check .build.log')
      }
    }
  } catch {
    // Runtime server not available - that's fine
  }
}

async function main() {
  console.log('Regenerating SDK files from schema.prisma...')

  if (!existsSync(SCHEMA_PATH)) {
    console.error(`Schema not found: ${SCHEMA_PATH}`)
    process.exit(1)
  }

  if (!existsSync(OUTPUT_DIR)) {
    mkdirSync(OUTPUT_DIR, { recursive: true })
  }

  // Pause the Vite watcher before writing files to prevent crashes
  const watcherWasPaused = await pauseWatcher()

  try {
    const dmmf = await parsePrismaSchema(SCHEMA_PATH)
    const models = dmmf.datamodel.models
    const enums = dmmf.datamodel.enums

    console.log(`   Found ${models.length} model(s): ${models.map(m => m.name).join(', ')}`)

    // Generate types.ts
    writeFileSync(join(OUTPUT_DIR, 'types.ts'), generateTypes(models, enums))
    console.log('   types.ts')

    // Generate server-functions.ts
    writeFileSync(join(OUTPUT_DIR, 'server-functions.ts'), generateServerFunctions(models))
    console.log('   server-functions.ts')

    // Generate domain.ts
    writeFileSync(join(OUTPUT_DIR, 'domain.ts'), generateDomainStore(models))
    console.log('   domain.ts')

    // Clean up stale generated files from previous models
    cleanupStaleGeneratedFiles(OUTPUT_DIR, models)

    // Generate server-side Hono route files (per-model CRUD)
    const { routes, hooks: routeHooks } = generateRoutes(models, { fileExtension: 'ts', enums })

    for (const route of routes) {
      writeFileSync(join(OUTPUT_DIR, route.fileName), route.code)
      console.log(`   ${route.fileName}`)
    }

    for (const routeHook of routeHooks) {
      const routeHookPath = join(OUTPUT_DIR, routeHook.fileName)
      if (!existsSync(routeHookPath)) {
        writeFileSync(routeHookPath, routeHook.code)
        console.log(`   ${routeHook.fileName} (new)`)
      } else {
        console.log(`   ${routeHook.fileName} (skipped - user file)`)
      }
    }

    // Generate routes index (createAllRoutes entry point)
    writeFileSync(join(OUTPUT_DIR, 'routes.ts'), generateRoutesIndex(models))
    console.log('   routes.ts')

    // Generate hooks.ts (only if doesn't exist)
    const hooksPath = join(OUTPUT_DIR, 'hooks.ts')
    if (!existsSync(hooksPath)) {
      writeFileSync(hooksPath, generateHooksTemplate(models))
      console.log('   hooks.ts (new)')
    } else {
      console.log('   hooks.ts (skipped - user file)')
    }

    // Generate index.ts
    writeFileSync(join(OUTPUT_DIR, 'index.ts'), generateIndexFile())
    console.log('   index.ts')

    // Generate server.tsx — the runtime's API server entry point.
    //
    // This is the single source of truth: agents must NOT edit
    // `server.tsx` directly. Custom non-CRUD routes live in
    // `./custom-routes.ts`, which `server.tsx` mounts under `/api/`.
    //
    // We always overwrite the file (no `skipIfExists`) so changes to
    // `shogo.config.json` (CORS, port, customRoutesPath, ...)
    // propagate immediately. The agent-facing surface is
    // `custom-routes.ts`, never `server.tsx`.
    //
    // Reads `outputs[].serverConfig` from `shogo.config.json` and
    // delegates to the SDK's `generateServer`. Falls back to default
    // SDK config when no entry declares `'server'`.
    writeServerEntry(PROJECT_DIR)

    // Run db:push to apply schema changes to database (non-destructive)
    // Skipped when the host owns the database schema (SHOGO_SKIP_DB_PUSH=1).
    if (process.env.SHOGO_SKIP_DB_PUSH === '1') {
      console.log('')
      console.log('Skipping db push: the host manages this database schema')
    } else {
      console.log('')
      console.log('Pushing schema to database...')
      const dbPush = Bun.spawn(['bun', 'run', 'db:push'], {
        cwd: PROJECT_DIR,
        stdout: 'pipe',
        stderr: 'pipe',
      })
    
      const pushExitCode = await dbPush.exited
      if (pushExitCode !== 0) {
        const pushStderr = await new Response(dbPush.stderr).text()
        console.warn('db:push failed (incompatible schema change), falling back to prisma migrate dev...')
        console.warn('   Reason:', pushStderr.split('\n')[0])

        const migrate = Bun.spawn(['bun', 'x', '--bun', 'prisma', 'migrate', 'dev', '--name', 'auto'], {
          cwd: PROJECT_DIR,
          stdout: 'pipe',
          stderr: 'pipe',
        })

        const migrateExitCode = await migrate.exited
        if (migrateExitCode !== 0) {
          const migrateStderr = await new Response(migrate.stderr).text()
          console.error('prisma migrate dev also failed:', migrateStderr)
          console.error('')
          console.error('The schema change may require manual intervention.')
          console.error('Your existing data has NOT been deleted.')
          process.exit(1)
        }
        console.log('   Database schema updated via migration (existing data preserved)')
      } else {
        console.log('   Database schema updated')
      }
    }

    // Resume the watcher (triggers fresh build + restarts watch mode)
    if (watcherWasPaused) {
      console.log('')
      await resumeWatcher()
    } else {
      console.log('')
      console.log('Generation complete! The app will auto-rebuild.')
    }

  } catch (error: any) {
    // Resume watcher even on failure so it's not stuck paused
    if (watcherWasPaused) {
      await resumeWatcher()
    }
    console.error('Generation failed:', error.message)
    process.exit(1)
  }
}

main()
