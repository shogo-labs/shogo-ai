#!/usr/bin/env node

/**
 * Bundles the API server for Electron desktop packaging using `bun build`.
 *
 * Instead of copying the full source tree + node_modules (~500MB+), this script
 * uses bun's bundler to compile each entry point into a single JS file with all
 * dependencies inlined. Only native modules that can't be bundled (Prisma, sqlite-vec)
 * are kept as external packages in a minimal node_modules.
 *
 * Entry points bundled:
 *   1. apps/api/src/entry.ts       → bundle/api.js        (~17 MB)
 *   2. packages/agent-runtime/src/server.ts → bundle/agent-runtime.js (~14 MB)
 *   3. packages/shogo-worker/src/lib/tunnel-worker.ts → bundle/tunnel-worker.js
 *
 * Entry 3 is not a program: it is the tunnel's Worker thread, and `api.js`
 * spawns it by path. It has to sit in the same directory as `api.js`, because
 * that is where the host looks for it — with no source tree shipped, a worker
 * entry that is only a `.ts` next to the sources cannot be reached at all and
 * remote control silently stops working.
 *
 * Structure created inside apps/desktop/resources/:
 *   bundle/             — compiled JS entry points
 *   node_modules/       — only native/external packages
 *   prisma/             — local SQLite schema
 *   canvas-runtime/     — canvas-globals.d.ts for LSP linting
 *   runtime-template/   — Vite scaffold for new projects
 *   templates/          — agent templates
 *   tech-stacks/        — per-stack stack.json + starters (dev server, capabilities)
 *   package.json        — minimal manifest for external deps
 *   prisma.config.local.ts
 *
 * Usage:
 *   node scripts/bundle-api.mjs                 # default
 *   node scripts/bundle-api.mjs --skip-install  # skip external dep install
 */

import { execSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { assertTechStacksShipped, copyTechStacks } from './tech-stack-bundle.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_DIR = path.join(__dirname, '..')
const RESOURCES_DIR = path.join(DESKTOP_DIR, 'resources')
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..')

const ITEMS_TO_CLEAN = [
  'bundle',
  'apps',
  'packages',
  'node_modules',
  'prisma',
  'templates',
  'tech-stacks',
  'runtime-template',
  'canvas-runtime',
  'static',
  'tree-sitter-wasm',
  'ripgrep',
  'scripts',
  'mcp-packages',
  'package.json',
  'bun.lock',
  'tsconfig.base.json',
  'prisma.config.local.ts',
  'seed.db',
]

/**
 * MCP server npm packages that the desktop build needs to bundle locally so
 * the runtime can resolve them via `node <pkg>/...` instead of paying the
 * cold-`npx` install cost on first use.
 *
 * Desktop only, by design: cloud stopped pre-installing MCP servers when the
 * runtime image dropped /app/mcp-packages (SHO-649) — there a catalog server
 * installs into the workspace `.mcp-packages` cache on first connect, which
 * `mcp-client.ts` persists with the workspace. Both surfaces therefore
 * preinstall nothing the other preinstalls.
 *
 * `computer-use-mcp` has a native dependency (`@nut-tree-fork/nut-js`), so it
 * is bundled per-arch via the platform-specific build matrix. The catalog
 * marks it `cloudCompatible: false`, so it never ships in cloud images.
 */
const PREINSTALLED_MCP_PACKAGES = [
  'computer-use-mcp@latest',
]

/**
 * Packages that contain native binaries or dynamic requires that can't be bundled.
 * These are kept as external imports and installed in a minimal node_modules.
 */
const EXTERNAL_PACKAGES = [
  'electron',
  'playwright-core',
  'ws',
  '@prisma/client',
  'prisma',
  'prisma-adapter-bun-sqlite',
  'sqlite-vec',
  'typescript-language-server',
  'typescript',
  'pyright',
]

/**
 * Entry points to bundle with bun build.
 */
const ENTRY_POINTS = [
  {
    name: 'api',
    input: 'apps/api/src/entry.ts',
    output: 'api.js',
  },
  {
    name: 'agent-runtime',
    input: 'packages/agent-runtime/src/server.ts',
    output: 'agent-runtime.js',
  },
  {
    // The tunnel's Worker thread. `api.js` resolves it as a sibling file, so it
    // ships next to the API bundle rather than in its own directory.
    name: 'tunnel-worker',
    input: 'packages/shogo-worker/src/lib/tunnel-worker.ts',
    output: 'tunnel-worker.js',
  },
]

function clean() {
  for (const item of ITEMS_TO_CLEAN) {
    const target = path.join(RESOURCES_DIR, item)
    if (fs.existsSync(target)) {
      try {
        fs.rmSync(target, { recursive: true, force: true })
      } catch {
        // Fallback for directories with symlinks/hardlinks (e.g. bun node_modules)
        if (process.platform === 'win32') {
          execSync(`rmdir /s /q "${target}"`, { stdio: 'pipe' })
        } else {
          execSync(`rm -rf "${target}"`, { stdio: 'pipe' })
        }
      }
    }
  }
}

function main() {
  const skipInstall = process.argv.includes('--skip-install')

  console.log('Bundling API server for desktop (bun build)...')
  console.log(`  Repo root:    ${REPO_ROOT}`)
  console.log(`  Resources:    ${RESOURCES_DIR}`)

  clean()
  const bundleDir = path.join(RESOURCES_DIR, 'bundle')
  fs.mkdirSync(bundleDir, { recursive: true })

  // --- Step counter ---
  const externals = EXTERNAL_PACKAGES.map((p) => `--external ${p}`).join(' ')
  const totalSteps = ENTRY_POINTS.length + 16
  let step = 0

  const logStep = (label) => console.log(`[${++step}/${totalSteps}] ${label}`)

  // --- Generate Prisma client from local schema (must run before bun build) ---
  logStep('Generating Prisma client...')
  try {
    execSync(
      `bun x prisma generate --schema=prisma/schema.local.prisma`,
      {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: { ...process.env, DATABASE_URL: 'file:./dummy.db' },
        timeout: 30_000,
      },
    )
    console.log('  ✓ Prisma client generated')
  } catch (err) {
    console.error('  Failed to generate Prisma client:', err.message)
    process.exit(1)
  }

  // --- Bundle entry points ---
  for (let i = 0; i < ENTRY_POINTS.length; i++) {
    const { name, input, output } = ENTRY_POINTS[i]
    logStep(`Bundling ${name}...`)

    const inputPath = path.join(REPO_ROOT, input)
    const tempDir = path.join(bundleDir, `_tmp_${name}`)
    fs.mkdirSync(tempDir, { recursive: true })

    const localApiDefine =
      name === 'api'
        ? ' --define process.env.SHOGO_LOCAL_MODE=\\"true\\"'
        : ''
    const cmd = `bun build "${inputPath}" --target bun --outdir "${tempDir}"${localApiDefine} ${externals}`

    try {
      const result = execSync(cmd, { cwd: REPO_ROOT, stdio: 'pipe', encoding: 'utf-8' })
      console.log(`  ${result.trim().split('\n').pop()}`)

      const files = fs.readdirSync(tempDir)
      const entryFile = files.find((f) => f.endsWith('.js'))
      if (entryFile) {
        fs.renameSync(path.join(tempDir, entryFile), path.join(bundleDir, output))
      }
      for (const f of files) {
        if (f.endsWith('.node')) {
          fs.renameSync(path.join(tempDir, f), path.join(bundleDir, f))
        }
      }
      fs.rmSync(tempDir, { recursive: true, force: true })

      // A standalone runtime avoids reparsing/JITing the large agent-runtime
      // graph on every project open. Keep the JS bundle as a fallback for
      // development and for platforms where standalone compilation is not
      // available.
      if (name === 'agent-runtime' && !process.env.SHOGO_SKIP_RUNTIME_COMPILE) {
        const binaryName = process.platform === 'win32' ? 'agent-runtime.exe' : 'agent-runtime'
        const compileFlags = process.platform === 'win32' ? ' --windows-hide-console' : ''
        const compiledInput = path.join(bundleDir, output)
        const binaryPath = path.join(bundleDir, binaryName)
        // Bare `--target=bun` compiles for the HOST platform/arch, not the
        // package's TARGET arch. That's correct for same-arch builds, but
        // macOS x64 releases are cross-compiled on arm64 CI runners (see
        // SHOGO_TARGET_ARCH above) — `--target=bun` there silently produced
        // an arm64 `agent-runtime` binary bundled inside the x64 .app,
        // caught by desktop's `check-native-arch.mjs` guard (which treats
        // agent-runtime as a hard failure, unlike the benign/unused
        // wrong-arch exemptions it allows for other files). Bun supports
        // cross-compiling standalone executables via an explicit
        // `bun-<platform>-<arch>` target, so resolve one from the same
        // SHOGO_TARGET_ARCH env var bundle-api already uses for native
        // optional-dependency selection above.
        const compileTargetArch = process.env.SHOGO_TARGET_ARCH || process.arch
        const compileTargetPlatform = process.platform === 'win32'
          ? 'windows'
          : process.platform === 'darwin'
            ? 'darwin'
            : 'linux'
        const compileTarget = `bun-${compileTargetPlatform}-${compileTargetArch}`
        logStep(`Compiling agent-runtime (${binaryName}, target=${compileTarget})...`)
        try {
          execSync(
            `bun build "${compiledInput}" --compile --bytecode --target=${compileTarget} --packages external${compileFlags} --outfile "${binaryPath}"`,
            { cwd: REPO_ROOT, stdio: 'inherit', timeout: 180_000 },
          )
          console.log(`  ✓ Compiled ${binaryName} with bytecode`)
        } catch (err) {
          // Bun's bytecode/CJS path currently rejects the runtime's deliberate
          // top-level await. A standalone executable without bytecode still
          // removes the dependency graph parse/JIT on process startup.
          console.warn(`  Bytecode compile unavailable (${err.message}); retrying standalone compile`)
          try {
            execSync(
              `bun build "${compiledInput}" --compile --target=${compileTarget} --packages external${compileFlags} --outfile "${binaryPath}"`,
              { cwd: REPO_ROOT, stdio: 'inherit', timeout: 180_000 },
            )
            console.log(`  ✓ Compiled ${binaryName} without bytecode (top-level await fallback)`)
          } catch (fallbackErr) {
            console.warn(`  Standalone agent-runtime compile failed; JS fallback remains available: ${fallbackErr.message}`)
          }
        }
      }
    } catch (err) {
      console.error(`  Failed to bundle ${name}:`)
      console.error(err.stderr || err.message)
      fs.rmSync(tempDir, { recursive: true, force: true })
      process.exit(1)
    }
  }

  // --- Prisma schema ---
  logStep('Copying Prisma schema...')
  const prismaDir = path.join(RESOURCES_DIR, 'prisma')
  fs.mkdirSync(prismaDir, { recursive: true })
  const localSchema = path.join(REPO_ROOT, 'prisma', 'schema.local.prisma')
  if (fs.existsSync(localSchema)) {
    fs.copyFileSync(localSchema, path.join(prismaDir, 'schema.local.prisma'))
  }

  // --- Generate seed.db from current schema (prevents stale seed after migrations) ---
  logStep('Generating seed.db...')
  const seedDbPath = path.join(RESOURCES_DIR, 'seed.db')
  if (fs.existsSync(seedDbPath)) fs.rmSync(seedDbPath)
  try {
    execSync(
      `bun x prisma db push --schema=prisma/schema.local.prisma --accept-data-loss`,
      {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: { ...process.env, DATABASE_URL: `file:${seedDbPath}` },
        timeout: 30_000,
      },
    )
    console.log('  ✓ seed.db generated')
  } catch (err) {
    console.error('  Failed to generate seed.db:', err.message)
    process.exit(1)
  }

  // --- Config files ---
  logStep('Copying config files...')
  const prismaConfig = path.join(REPO_ROOT, 'prisma.config.local.ts')
  if (fs.existsSync(prismaConfig)) {
    fs.copyFileSync(prismaConfig, path.join(RESOURCES_DIR, 'prisma.config.local.ts'))
    console.log('  ✓ prisma.config.local.ts')
  }

  // --- Install external packages ---
  logStep('Installing external packages...')
  const externalPkg = {
    name: 'shogo-desktop-bundle',
    private: true,
    dependencies: {},
  }

  const apiPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/api/package.json'), 'utf-8'))
  const agentPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-runtime/package.json'), 'utf-8'))
  const allSourceDeps = {
    ...agentPkg.dependencies,
    ...agentPkg.devDependencies,
    ...apiPkg.dependencies,
    ...apiPkg.devDependencies,
  }

  for (const pkg of EXTERNAL_PACKAGES) {
    const version = allSourceDeps[pkg]
    if (version) {
      externalPkg.dependencies[pkg] = version
    }
  }

  fs.writeFileSync(
    path.join(RESOURCES_DIR, 'package.json'),
    JSON.stringify(externalPkg, null, 2) + '\n',
  )

  if (!skipInstall) {
    const isWindows = process.platform === 'win32'
    // Target arch for the packaged app. macOS x64 releases are cross-compiled
    // on arm64 CI runners, so the desktop-release workflow exports
    // SHOGO_TARGET_ARCH (= matrix.arch). Default to the host arch for local
    // same-arch builds.
    const targetArch = process.env.SHOGO_TARGET_ARCH || process.arch
    const isCrossArch = !isWindows && targetArch !== process.arch

    // `bun install` (and a plain `npm install`) resolve optionalDependencies
    // for the HOST arch. For per-arch native packages — notably `sqlite-vec`,
    // whose binary lives in the `sqlite-vec-darwin-<arch>` optional dep — that
    // bundles e.g. the arm64 `vec0.dylib` into an x64 app, so vector search
    // bricks on Intel (the v1.8.14 failure class, caught by check-native-arch).
    // npm honours `--cpu`/`--os` for optionalDependency selection, so for a
    // cross-arch build we pin them to the target and let npm fetch the
    // matching-arch artifact (the .dylib is a plain file with no install
    // script, so nothing target-arch needs to *execute* on this host).
    const installCmd = isWindows
      ? 'npm install --omit=dev'
      : isCrossArch
        ? `npm install --omit=dev --cpu=${targetArch} --os=darwin`
        : 'bun install --production'
    console.log(`  Running: ${installCmd}${isCrossArch ? ` (cross-arch: host=${process.arch}, target=${targetArch})` : ''}`)
    execSync(installCmd, {
      cwd: RESOURCES_DIR,
      stdio: 'inherit',
    })

    // The bundled `playwright-core` is a fresh install (we marked it as
    // `external` and re-installed under apps/desktop/resources/), so the
    // monorepo-root postinstall never patched it. Re-run the bun-vs-WS
    // patch against this copy so the packaged app's bun runtime can
    // actually open CDP connections. Idempotent.
    const patchScript = path.join(REPO_ROOT, 'scripts', 'patch-playwright-bun.ts')
    if (fs.existsSync(patchScript)) {
      console.log('  Patching bundled playwright-core for bun WS compat...')
      try {
        execSync(`bun "${patchScript}"`, { cwd: RESOURCES_DIR, stdio: 'inherit' })
      } catch (err) {
        console.warn('  ⚠ playwright-core patch failed (non-fatal):', err.message)
      }
    }

    // Download Playwright's bundled Chromium into resources/ms-playwright/
    // so the packaged app is fully self-contained — playwright-core does
    // not auto-download. We use the headless-shell variant (smaller, ~80MB
    // instead of ~280MB) because gateway-tools.ts always launches with
    // headless: true. Set PLAYWRIGHT_BROWSERS_PATH so playwright installs
    // into our bundle instead of the user's home cache. The matching
    // PLAYWRIGHT_BROWSERS_PATH is wired into the API child env in
    // local-server.ts so the runtime resolves the same location.
    const browsersDir = path.join(RESOURCES_DIR, 'ms-playwright')
    console.log(`  Installing Chromium headless shell into ${browsersDir}...`)
    try {
      execSync('bun x playwright install chromium-headless-shell', {
        cwd: RESOURCES_DIR,
        stdio: 'inherit',
        env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsersDir },
        timeout: 5 * 60_000,
      })
      console.log('  ✓ Chromium headless shell installed')
    } catch (err) {
      console.warn('  ⚠ Chromium install failed (non-fatal):', err.message)
    }

    // Preinstall MCP packages that the desktop runtime ships with. Without
    // this, the first time the agent tries to use computer-use-mcp (or any
    // future desktop-only MCP) it would pay the ~30-45s cold `npx` cost
    // before its very first invocation. Installing here resolves the native
    // nut.js prebuilt for the host platform at bundle time.
    if (PREINSTALLED_MCP_PACKAGES.length > 0) {
      const mcpPkgDir = path.join(RESOURCES_DIR, 'mcp-packages')
      fs.mkdirSync(mcpPkgDir, { recursive: true })
      fs.writeFileSync(
        path.join(mcpPkgDir, 'package.json'),
        JSON.stringify({ name: 'shogo-desktop-mcp-packages', private: true }, null, 2) + '\n',
      )
      const mcpInstall = `npm install --omit=dev --no-audit --no-fund ${PREINSTALLED_MCP_PACKAGES.join(' ')}`
      console.log(`  Running: ${mcpInstall} (in ${mcpPkgDir})`)
      try {
        execSync(mcpInstall, { cwd: mcpPkgDir, stdio: 'inherit', timeout: 5 * 60_000 })
        try { fs.rmSync(path.join(mcpPkgDir, 'package-lock.json')) } catch {}
        console.log(`  ✓ Preinstalled ${PREINSTALLED_MCP_PACKAGES.length} MCP package(s)`)
      } catch (err) {
        console.warn('  ⚠ MCP package preinstall failed (non-fatal — runtime will fall back to npx):', err.message)
      }
    }
  }

  // --- Copy agent-runtime static assets (canvas-bridge.js, etc.) ---
  // The bundled agent-runtime resolves these via
  //   join(__dirname, '..', 'static', 'canvas-bridge.js')
  // which lands at resources/static/canvas-bridge.js. Without this copy the
  // runtime falls back to an empty IIFE stub and the workspace iframe never
  // shows the "Update available — Refresh" toast (the SSE listener never
  // gets installed). This is what makes Cloud show the pill while Desktop
  // doesn't.
  logStep('Copying agent-runtime static assets...')
  const agentRuntimeStaticSource = path.join(REPO_ROOT, 'packages', 'agent-runtime', 'static')
  const agentRuntimeStaticDest = path.join(RESOURCES_DIR, 'static')
  if (fs.existsSync(agentRuntimeStaticSource)) {
    fs.cpSync(agentRuntimeStaticSource, agentRuntimeStaticDest, { recursive: true })
    const files = fs.readdirSync(agentRuntimeStaticDest).filter((f) => fs.statSync(path.join(agentRuntimeStaticDest, f)).isFile())
    console.log(`  ✓ Copied ${files.length} static asset(s): ${files.join(', ')}`)
  } else {
    console.warn('  ⚠ agent-runtime/static not found at', agentRuntimeStaticSource)
  }

  // --- Copy canvas-runtime type definitions (used by LSP for canvas code linting) ---
  logStep('Copying canvas-runtime...')
  const canvasRuntimeDir = path.join(REPO_ROOT, 'packages', 'canvas-runtime')
  const canvasRuntimeDest = path.join(RESOURCES_DIR, 'canvas-runtime')
  fs.mkdirSync(canvasRuntimeDest, { recursive: true })
  const globalsDts = path.join(canvasRuntimeDir, 'src', 'canvas-globals.d.ts')
  if (fs.existsSync(globalsDts)) {
    fs.copyFileSync(globalsDts, path.join(canvasRuntimeDest, 'canvas-globals.d.ts'))
    console.log('  ✓ Copied canvas-globals.d.ts')
  } else {
    console.warn('  ⚠ canvas-globals.d.ts not found at', globalsDts)
  }

  // --- Copy runtime template (Vite scaffold for new projects) ---
  logStep('Copying runtime template...')
  const runtimeTemplateSource = path.join(REPO_ROOT, 'templates', 'runtime-template')
  const runtimeTemplateDest = path.join(RESOURCES_DIR, 'runtime-template')
  if (fs.existsSync(runtimeTemplateSource)) {
    fs.cpSync(runtimeTemplateSource, runtimeTemplateDest, {
      recursive: true,
      filter: (src) => !src.includes('node_modules') && !src.includes('.git'),
    })
    console.log('  ✓ Copied runtime-template')
    // The source template pins `@shogo-ai/sdk` as `workspace:*`, which a pod
    // can't resolve. Rewrite the bundled copy to a concrete `X.Y.Z` (exact,
    // SHO-522) from npm's `latest` dist-tag so pods install cleanly.
    const materializeScript = path.join(REPO_ROOT, 'scripts', 'materialize-runtime-template.ts')
    execSync(`bun run "${materializeScript}" "${path.join(runtimeTemplateDest, 'package.json')}"`, {
      stdio: 'inherit',
    })
    console.log('  ✓ Materialized @shogo-ai/* pins in runtime-template')
  } else {
    console.warn('  ⚠ runtime-template not found at', runtimeTemplateSource)
  }

  // --- Copy agent templates ---
  logStep('Copying agent templates...')
  const templatesSource = path.join(REPO_ROOT, 'packages', 'agent-runtime', 'templates')
  const templatesDest = path.join(RESOURCES_DIR, 'templates')
  if (fs.existsSync(templatesSource)) {
    fs.cpSync(templatesSource, templatesDest, { recursive: true })
    const count = fs.readdirSync(templatesDest, { withFileTypes: true }).filter(d => d.isDirectory()).length
    console.log(`  ✓ Copied ${count} template(s)`)
  } else {
    console.warn('  ⚠ Templates directory not found at', templatesSource)
  }

  // --- Copy tech-stacks (one stack.json per stack, read at runtime) ---
  // The bundled runtime resolves this tree relative to its own location
  // (`resources/bundle/...` → `resources/tech-stacks`). Without it
  // `loadTechStackMeta()` returns null for every stack, the preview falls
  // back to Vite, and Astro/Remotion projects fail Publish with "Vite is not
  // installed in the project" while Expo resolves to Vite instead of Metro
  // (SHO-655). Failing the build below is the point: a bundle that cannot
  // resolve its stacks should never reach a user.
  logStep('Copying tech-stacks...')
  const techStacksSource = path.join(REPO_ROOT, 'packages', 'agent-runtime', 'tech-stacks')
  const techStacksDest = path.join(RESOURCES_DIR, 'tech-stacks')
  const copiedStacks = copyTechStacks(techStacksSource, techStacksDest)
  console.log(`  ✓ Copied ${copiedStacks.length} tech stack(s)`)

  logStep('Verifying tech-stacks resource...')
  try {
    const shipped = assertTechStacksShipped({
      sourceDir: techStacksSource,
      destDir: techStacksDest,
      registryPath: path.join(REPO_ROOT, 'packages', 'core', 'src', 'tech-stack-registry.ts'),
    })
    console.log(`  ✓ Every registered stack shipped (${shipped.length})`)
  } catch (err) {
    console.error(`  ${err.message}`)
    process.exit(1)
  }

  // --- Copy tree-sitter WASM files (needed at runtime by agent-runtime) ---
  logStep('Copying tree-sitter WASM files...')
  const wasmDest = path.join(RESOURCES_DIR, 'tree-sitter-wasm')
  fs.mkdirSync(wasmDest, { recursive: true })

  function findInstalledPkg(pkgName, startDir) {
    let dir = startDir
    while (dir !== path.dirname(dir)) {
      const candidate = path.join(dir, 'node_modules', pkgName)
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
      dir = path.dirname(dir)
    }
    return null
  }

  const agentRuntimeDir = path.join(REPO_ROOT, 'packages', 'agent-runtime')

  const webTreeSitterDir = findInstalledPkg('web-tree-sitter', agentRuntimeDir)
  if (webTreeSitterDir) {
    const src = path.join(webTreeSitterDir, 'tree-sitter.wasm')
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(wasmDest, 'tree-sitter.wasm'))
      console.log('  ✓ tree-sitter.wasm')
    } else {
      console.warn(`  ⚠ tree-sitter.wasm not found inside ${webTreeSitterDir}`)
    }
  } else {
    console.warn('  ⚠ web-tree-sitter package not found')
  }

  const treeSitterWasmsDir = findInstalledPkg('tree-sitter-wasms', agentRuntimeDir)
  if (treeSitterWasmsDir) {
    const langWasmDir = path.join(treeSitterWasmsDir, 'out')
    const needed = ['python', 'typescript', 'tsx', 'javascript', 'go', 'rust', 'java']
    let copied = 0
    for (const lang of needed) {
      const src = path.join(langWasmDir, `tree-sitter-${lang}.wasm`)
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(wasmDest, `tree-sitter-${lang}.wasm`))
        copied++
      }
    }
    console.log(`  ✓ Copied ${copied} language grammar(s)`)
  } else {
    console.warn('  ⚠ tree-sitter-wasms package not found')
  }

  // --- Copy ripgrep (agent shells run `rg` from it) ---
  // The compiled agent-runtime has no node_modules to resolve @vscode/ripgrep
  // from; local-server.ts points SHOGO_RG_PATH at this copy.
  logStep('Copying ripgrep...')
  const ripgrepDir = findInstalledPkg('@vscode/ripgrep', agentRuntimeDir)
  const rgName = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const rgTargetArch = process.env.SHOGO_TARGET_ARCH || process.arch
  let rgSrc = ripgrepDir ? path.join(ripgrepDir, 'bin', rgName) : null
  if (ripgrepDir && rgTargetArch !== process.arch) {
    // The installed binary is for the build host (macOS x64 is built on arm64
    // runners). Re-run @vscode/ripgrep's downloader in a scratch copy with
    // npm_config_arch, which it reads to pick the release asset.
    const pkgDir = fs.realpathSync(ripgrepDir)
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shogo-rg-'))
    fs.cpSync(path.join(pkgDir, 'lib'), path.join(scratch, 'lib'), { recursive: true })
    fs.copyFileSync(path.join(pkgDir, 'package.json'), path.join(scratch, 'package.json'))
    console.log(`  Fetching ripgrep for ${rgTargetArch} (host ${process.arch})`)
    execSync('node lib/postinstall.js', {
      cwd: scratch,
      stdio: 'inherit',
      env: { ...process.env, npm_config_arch: rgTargetArch, NODE_PATH: path.resolve(pkgDir, '..', '..') },
    })
    rgSrc = path.join(scratch, 'bin', rgName)
  }
  if (rgSrc && fs.existsSync(rgSrc)) {
    const rgDest = path.join(RESOURCES_DIR, 'ripgrep')
    fs.mkdirSync(rgDest, { recursive: true })
    fs.copyFileSync(rgSrc, path.join(rgDest, rgName))
    if (process.platform !== 'win32') fs.chmodSync(path.join(rgDest, rgName), 0o755)
    console.log(`  ✓ ${rgName}`)
  } else {
    console.warn('  ⚠ @vscode/ripgrep binary not found; agent shells will only have a system rg, if any')
  }

  // --- Copy the CDP relay script (spawned by the browser tool in extension mode) ---
  // gateway-tools resolves it next to the compiled bundle, so it ships in
  // resources/bundle/ rather than being inlined by `bun build`.
  logStep('Copying browser relay script...')
  const relaySource = path.join(REPO_ROOT, 'packages', 'agent-runtime', 'src', 'browser-relay.cjs')
  if (fs.existsSync(relaySource)) {
    fs.copyFileSync(relaySource, path.join(bundleDir, 'browser-relay.cjs'))
    console.log('  ✓ browser-relay.cjs')
  } else {
    console.warn(`  ⚠ browser relay script not found at ${relaySource}`)
  }

  // --- Copy runtime install scripts (invoked by API at runtime, e.g. sherpa-onnx installer) ---
  logStep('Copying runtime install scripts...')
  const runtimeScriptsDest = path.join(RESOURCES_DIR, 'scripts')
  fs.mkdirSync(runtimeScriptsDest, { recursive: true })
  const runtimeScripts = ['download-sherpa.mjs']
  for (const scriptName of runtimeScripts) {
    const src = path.join(DESKTOP_DIR, 'scripts', scriptName)
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(runtimeScriptsDest, scriptName))
      console.log(`  ✓ ${scriptName}`)
    } else {
      console.warn(`  ⚠ ${scriptName} not found at ${src}`)
    }
  }

  // --- Summary ---
  let totalSize = 0
  for (const { output } of ENTRY_POINTS) {
    const f = path.join(bundleDir, output)
    if (fs.existsSync(f)) {
      const size = fs.statSync(f).size
      totalSize += size
      console.log(`  ${output}: ${(size / 1024 / 1024).toFixed(1)} MB`)
    }
  }
  console.log(`  Total bundle: ${(totalSize / 1024 / 1024).toFixed(1)} MB`)

  console.log('\n✅ API bundle complete!')
}

main()
