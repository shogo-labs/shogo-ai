// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import type { ForgeConfig } from '@electron-forge/cli'
import fs from 'fs'

// `runSyncWeb` lives in a sibling .mjs module (loaded via dynamic
// `import()` inside the `prePackage` hook below) so that:
//
//   - test-forge-config.ts can import + exercise it without triggering
//     this file's top-level REQUIRED_RESOURCES check, which legitimately
//     `process.exit(1)`s a build that hasn't run the download-bun /
//     copy-package.json CI steps yet.
//
//   - We don't pay the cost of static `require('./scripts/run-sync-web.mjs')`
//     from a CJS-compiled file (this tsconfig is `module: commonjs`),
//     which would fail with ERR_REQUIRE_ESM on older Node versions.
//     Dynamic import is ESM-aware on every Node ≥14.

const hasIcon = fs.existsSync('./resources/icon.icns') || fs.existsSync('./resources/icon.ico')
const hasInstallGif = fs.existsSync('./resources/install-splash.gif')

// Two tiers of resources:
//
//  - REQUIRED resources must exist or the build is broken by definition.
//    Until this branch `./resources/web` lived here too, but a missing
//    `vs/loader.js` slipped past the check (the directory exists; only
//    its Monaco subtree was missing). It's now populated *and verified*
//    by `sync-web.mjs`, wired in below as a `prePackage` hook so it
//    fires whether forge is invoked via `npm run package` or via
//    `npx electron-forge package` — the npm `prepackage` lifecycle
//    hook only fires for the former, which is exactly how v1.8.12
//    shipped without the Monaco bundle.
//
//  - OPTIONAL resources are platform-specific or feature-flagged
//    (sherpa onnx blobs, sysaudio bundles, etc.) and silently dropping
//    them is correct.
const REQUIRED_RESOURCES = [
  './resources/bun',
  './resources/package.json',
  './prisma',
  './prisma.config.js',
]

const OPTIONAL_RESOURCES = [
  './resources/bundle',
  './resources/node_modules',
  './resources/templates',
  './resources/runtime-template',
  './resources/canvas-runtime',
  // Per-stack stack.json + starters. The runtime reads these to pick a dev
  // server (`static-build` for Astro/Remotion, `metro` for Expo); without the
  // directory every stack resolves to Vite and Publish fails with "Vite is
  // not installed in the project" (SHO-655). `bundle-api.mjs` copies the tree
  // and exits non-zero when any TECH_STACK_REGISTRY id is missing, so this is
  // the one bundle-api resource with a hard build-time guarantee.
  './resources/tech-stacks',
  // Menu-bar artwork (the tray icon and its row dots). Committed, regenerated
  // by scripts/make-tray-icons.mjs, but only the packaged app needs it on disk:
  // `tray.ts` resolves it from process.resourcesPath, and in dev from
  // apps/desktop/resources.
  './resources/tray',
  // agent-runtime static assets (canvas-bridge.js served at /agent/canvas/bridge.js).
  // Without this, the workspace iframe never installs the SSE listener and the
  // "Update available — Refresh" toast never shows on Desktop.
  './resources/static',
  './resources/tree-sitter-wasm',
  // ripgrep for the agent's grep tool; the compiled runtime finds it via SHOGO_RG_PATH.
  './resources/ripgrep',
  './resources/sherpa-onnx',
  './resources/shogo-sysaudio',
  './resources/shogo-hotkey',
  './resources/seed.db',
  // Runtime install scripts (e.g. download-sherpa.mjs) copied by bundle-api.mjs.
  // The install-sherpa route resolves them at process.cwd()/scripts/, where
  // cwd is process.resourcesPath in the packaged app. Without this, the
  // directory is never shipped and install-sherpa 500s with "not found".
  './resources/scripts',
]

const missingRequired = REQUIRED_RESOURCES.filter((p) => !fs.existsSync(p))
if (missingRequired.length > 0) {
  // Fail loud at config-load time. These resources are produced by
  // explicit build steps (downloading bun, generating the prisma client,
  // copying package.json, etc.) — if any of them is missing the upstream
  // pipeline is broken and the package would just ship corrupted.
  // ./resources/web is NOT in this list because it's owned by the
  // prePackage hook below; see runSyncWeb() and the comment on
  // `extraResource`.
  console.error('[forge.config] ERROR: required resources are missing:')
  for (const p of missingRequired) console.error(`  - ${p}`)
  console.error('')
  console.error('  These are produced by explicit build steps (see apps/desktop/BUILD.md).')
  console.error('  Run `bun run package` / `bun run make` to drive the full pipeline.')
  process.exit(1)
}


// `./resources/web` is materialised + verified by the `prePackage`
// hook below (sync-web.mjs). We list it unconditionally — `existsSync`
// runs at config-load time, which is BEFORE prePackage gets a chance
// to populate the directory. If it's still missing when electron-
// packager actually runs, packager will fail loudly, which is exactly
// what we want.
//
// The other REQUIRED_RESOURCES entries are populated by separate CI
// steps (or by the developer ahead of `bun run package`); their
// existence IS verified at config-load time by the check above.
//
// OPTIONAL_RESOURCES legitimately may be absent on some platforms
// (sherpa-onnx/ is opt-in, etc.) so they're still filtered with `existsSync`.
const extraResource = [
  './resources/web',
  './resources/apps',
  ...REQUIRED_RESOURCES,
  ...OPTIONAL_RESOURCES.filter((p) => fs.existsSync(p)),
]

// Windows code signing via DigiCert KeyLocker (cloud HSM). The cert's private
// key is non-exportable, so we can't use the legacy
// `certificateFile`/`certificatePassword` flow. Instead the CI workflow installs
// the KeyLocker KSP, syncs the cert into the Windows store, and exports
// WINDOWS_SIGN_WITH_PARAMS — which must contain ONLY the cert selector
// (`/sha1 <thumbprint>`). signtool resolves the synced cert via the thumbprint
// and signs through the KSP, so the key never leaves the HSM. `hashes:
// ['sha256']` pins single SHA-256 signing (the default [sha1, sha256] dual-pass
// is rejected by DigiCert). Undefined -> unsigned build (forks / local dev).
// See .github/workflows/desktop-release-windows.yml.
//
// We sign via a per-file `hookFunction` rather than letting
// @electron/windows-sign batch-sign the whole bundle, for two reasons:
//
//  1. SIGNATURE BUDGET. DigiCert KeyLocker certs have a HARD limit of 1,000
//     signatures per cert per validity year (DigiCert-hosted: can't be
//     exceeded, only topped up in CertCentral). The Electron bundle contains
//     ~100 signable PE files (electron DLLs + node-pty .node addons), so
//     signing every one burned the whole quota in ~10 releases and bricked the
//     v1.11.21 Windows release with `SignerSign() failed` / 0x8009002d
//     ("signature limit reached"). For Windows trust + SmartScreen only the
//     executables a user actually launches matter: the app (Shogo.exe), the
//     Squirrel installer (Shogo-Setup.exe) and the Squirrel auto-updater
//     (Update.exe). Bundled DLLs/.node run fine unsigned — Windows doesn't
//     enforce Authenticode on loaded libraries outside WDAC/AppLocker — so the
//     hook SKIPS every non-.exe file, cutting ~100 signatures/release down to a
//     handful and extending the quota ~20-30x.
//
//  2. ROBUSTNESS. Per-file granularity lets us retry one flaky file (e.g. a
//     briefly-unreachable DigiCert timestamp server) in isolation instead of
//     aborting the whole batch the way windows-sign's single batched signtool
//     invocation does.
//
// This hookFunction is wired into `packagerConfig` ONLY — NOT the Squirrel maker.
// electron-winstaller signs via a generated SEA "signtool.exe" that
// JSON.stringify()s the windowsSign options, which silently drops a function, so
// a hookFunction can't survive there. The installer is signed in the `postMake`
// hook instead (see the maker-squirrel + postMake notes below).
//
// IMPORTANT: signWithHook() in @electron/windows-sign SWALLOWS a hook's thrown
// error (it only logs under debug and continues), so an unrecoverable signing
// failure would otherwise silently ship a partially-signed, un-shippable build.
// We therefore hard-exit the packager process on failure so the release fails
// loudly. We deliberately DON'T pass hookFunction into the inner sign() call, so
// it routes to signtool instead of recursing into this hook.
type WindowsSignFn = (opts: {
  files: string[]
  signWithParams?: string | string[]
  timestampServer?: string
  hashes?: string[]
  signToolPath?: string
}) => Promise<void>

// 0x8009002d / "SignerSign() failed" from the KeyLocker KSP, with our (proven)
// cert + signtool config, means the cert's signature quota is exhausted — a HARD
// limit no retry can clear. Fail fast with an actionable message instead of
// burning ~20 min retrying every file.
const QUOTA_EXHAUSTED_ERROR = /0x8009002d|SignerSign\(\) failed/i
// Genuinely transient failures worth retrying (DigiCert timestamp service /
// network hiccups).
const TRANSIENT_SIGN_ERROR = /timestamp|ETIMEDOUT|ECONNRESET|ECONNREFUSED|getaddrinfo|socket hang up/i

async function signWindowsFile(fileToSign: string): Promise<void> {
  // Sign only executables to conserve KeyLocker signatures (see above). DLLs and
  // .node addons run fine unsigned; skipping them is the whole point of the hook.
  if (!/\.exe$/i.test(fileToSign)) return

  const { sign } = (await import('@electron/windows-sign')) as unknown as { sign: WindowsSignFn }
  const maxAttempts = 4
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await sign({
        files: [fileToSign],
        signWithParams: process.env.WINDOWS_SIGN_WITH_PARAMS,
        timestampServer: 'http://timestamp.digicert.com',
        hashes: ['sha256'],
        ...(process.env.SIGNTOOL_PATH ? { signToolPath: process.env.SIGNTOOL_PATH } : {}),
      })
      console.log(`[windows-sign] signed ${fileToSign}`)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const firstLine = message.split('\n')[0]
      if (QUOTA_EXHAUSTED_ERROR.test(message)) {
        console.error(
          `::error title=KeyLocker signature quota likely exhausted::signtool failed with SignerSign()/0x8009002d on ` +
            `${fileToSign}. DigiCert KeyLocker certs have a hard 1,000-signature/year limit. Buy more signatures in ` +
            `CertCentral (order 1540997811, increments of 1,000) or wait for the subscription term to renew, then re-run. ${firstLine}`,
        )
        process.exit(1)
      }
      if (attempt < maxAttempts && TRANSIENT_SIGN_ERROR.test(message)) {
        const backoffMs = 3000 * attempt
        console.warn(
          `[windows-sign] transient signing failure on ${fileToSign} ` +
            `(attempt ${attempt}/${maxAttempts}); retrying in ${backoffMs}ms: ${firstLine}`,
        )
        await new Promise((resolve) => setTimeout(resolve, backoffMs))
        continue
      }
      console.error(`::error::[windows-sign] failed to sign ${fileToSign} after ${attempt} attempt(s): ${message}`)
      process.exit(1)
    }
  }
}

const windowsSign = process.env.WINDOWS_SIGN_WITH_PARAMS ? { hookFunction: signWindowsFile } : undefined

// node-pty ships prebuilt binaries for EVERY platform under prebuilds/
// (darwin-arm64, darwin-x64, linux-x64, win32-x64, ...). On Windows,
// @electron/windows-sign recursively signs every *.node file and signtool
// dies on the macOS/Linux Mach-O/ELF binaries with "This file format
// cannot be signed because it is not recognized." Only the current
// platform's prebuild is ever loaded at runtime (node-gyp-build resolves
// by platform-arch), so strip the foreign ones from the package. The
// negative lookahead keeps `prebuilds/<process.platform>-*` and drops the
// rest; matches e.g. /node_modules/node-pty/prebuilds/darwin-arm64/pty.node.
const foreignNodePtyPrebuilds = new RegExp(`/node-pty/prebuilds/(?!${process.platform}-)`)

const config: ForgeConfig = {
  packagerConfig: {
    name: 'Shogo',
    ...(hasIcon ? { icon: './resources/icon' } : {}),
    asar: { unpack: '{**/node_modules/node-pty/**/*,**/node_modules/xterm-headless/**/*}' },
    // macOS privacy strings. Without NSMicrophoneUsageDescription, the
    // packaged .app silently fails getUserMedia({ audio: true }) instead
    // of triggering the system microphone prompt.
    extendInfo: {
      NSMicrophoneUsageDescription: 'Shogo needs microphone access to record audio for note-taking, transcription, dictation and huddles.',
      NSAudioCaptureUsageDescription: 'Shogo captures system audio when you record a meeting or share your screen.',
      NSCameraUsageDescription: 'Shogo uses your camera when you turn on video in a huddle.',
      NSAppleEventsUsageDescription: 'Shogo uses automation to work with apps like Mail, Messages and Notes when you ask it to.',
      NSDesktopFolderUsageDescription: 'Shogo can read and edit files on your Desktop when you ask it to.',
      NSDocumentsFolderUsageDescription: 'Shogo can read and edit files in your Documents folder when you ask it to.',
      NSDownloadsFolderUsageDescription: 'Shogo can read and edit files in your Downloads folder when you ask it to.',
    },
    // Signing and notarization are handled by explicit workflow steps
    // rather than @electron/osx-sign (which has integration bugs with @electron/packager 18.x).
    ...(windowsSign ? { windowsSign } : {}),
    extraResource,
    ignore: [
      /^\/src/,
      /^\/scripts/,
      /^\/resources/,
      /^\/native/,
      /^\/prisma\/migrations/,
      /tsconfig\.json$/,
      /forge\.config\.ts$/,
      // Workspace packages are linked into node_modules via `file:` deps
      // (e.g. `@shogo/pty-core`), which npm/bun materialize as symlinks that
      // point OUT of apps/desktop (../../packages/*). @electron/asar refuses
      // to pack a symlink that escapes the package and throws "links out of
      // the package", which electron-forge swallows into a silent no-op (no
      // Shogo.app, exit 0) — this bricked the v1.8.17–v1.8.20 macOS releases.
      // These packages exist only so the build-time bundlers can resolve and
      // INLINE them (bundle-main.mjs → dist/main.js, bundle-pty-host.mjs →
      // dist/pty-host.js); nothing in the shipped app require()s them at
      // runtime (pty-core ships only src/*.ts, and preload imports it as a
      // type-only import). So exclude the whole @shogo namespace from packaging.
      /^\/node_modules\/@shogo(\/|$)/,
      // Drop node-pty's non-current-platform prebuilt binaries so Windows
      // code signing (which recursively signs every *.node) doesn't choke
      // on the macOS/Linux binaries. See foreignNodePtyPrebuilds above.
      foreignNodePtyPrebuilds,
    ],
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      // NOTE: we intentionally do NOT pass `windowsSign` here. The Squirrel
      // maker (electron-winstaller) signs via a generated "fake signtool.exe"
      // (a Node SEA) and JSON.stringify()s the windowsSign options into it — so
      // our in-memory `hookFunction` closure is silently dropped, leaving the
      // SEA with empty options and failing to sign nupkg internals like
      // ffmpeg.dll (this broke v1.11.22). The legacy `signWithParams` path would
      // work but re-signs every PE file in the nupkg (~100 signatures), defeating
      // the KeyLocker quota savings. The app's own Shogo.exe is already signed in
      // the packager phase (the nupkg is built from the signed app dir), so the
      // only thing left to sign is the installer — which we do in the `postMake`
      // hook below (Setup.exe only, one signature).
      config: {
        name: 'Shogo',
        setupExe: 'Shogo-Setup.exe',
        ...(hasIcon ? { setupIcon: './resources/icon.ico', iconUrl: 'https://raw.githubusercontent.com/shogo-labs/shogo-ai/main/apps/desktop/resources/icon.ico' } : {}),
        ...(hasInstallGif ? { loadingGif: './resources/install-splash.gif' } : {}),
      },
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
    },
    {
      name: '@electron-forge/maker-dmg',
      config: {
        format: 'ULFO',
      },
    },
  ],
  publishers: [
    {
      name: '@electron-forge/publisher-github',
      config: {
        repository: {
          owner: 'shogo-labs',
          name: 'shogo-ai',
        },
        prerelease: false,
        draft: true,
      },
    },
  ],
  hooks: {
    // Populate + verify resources/web BEFORE electron-packager copies
    // extraResource into the .app. This is the single point of control
    // for "the renderer bundle is correct on disk": it runs whether
    // forge is invoked via `npm run package` or `npx electron-forge
    // package`. The previous design lived in npm's `prepackage`
    // lifecycle hook, which only fires for `npm run` — `npx electron-
    // forge package` bypassed it and silently shipped a Monaco-less
    // bundle (v1.8.12 / v1.8.13 desktop release).
    prePackage: async () => {
      // Dynamic import (not top-level) so the ESM .mjs module is
      // loaded by Node's ESM resolver, not via CJS `require()` which
      // hits ERR_REQUIRE_ESM on Node < 22.
      const [{ runBuildDesktop }, { runSyncWeb }, { runSyncShogoIde }] = await Promise.all([
        import('./scripts/run-build-desktop.mjs'),
        import('./scripts/run-sync-web.mjs'),
        import('./scripts/run-sync-shogo-ide.mjs'),
      ])
      runBuildDesktop()
      runSyncWeb()
      runSyncShogoIde()
    },
    // Sign the Windows installer (Shogo-Setup.exe) here rather than via the
    // Squirrel maker's `windowsSign` (see the maker-squirrel NOTE above for why
    // that path is incompatible with our exe-only hookFunction). This runs
    // in-process so it reuses signWindowsFile() — which skips non-.exe files and
    // applies the same KeyLocker retry / quota-exhaustion handling — meaning
    // only Setup.exe itself consumes a signature here. No-ops on platforms /
    // forks without signing configured (windowsSign undefined) and on macOS
    // (no .exe artifacts to match).
    postMake: async (_forgeConfig: unknown, makeResults: ReadonlyArray<{ platform: string; artifacts: string[] }>) => {
      if (!windowsSign) return
      for (const result of makeResults) {
        if (result.platform !== 'win32') continue
        for (const artifact of result.artifacts) {
          // signWindowsFile() skips anything that isn't a .exe, so RELEASES /
          // *.nupkg artifacts are ignored and only Shogo-Setup.exe is signed.
          await signWindowsFile(artifact)
        }
      }
      // Returning undefined leaves the artifact list unchanged (we sign in
      // place; runMutatingHook keeps the original outputs on undefined).
    },
  },
}

export default config
