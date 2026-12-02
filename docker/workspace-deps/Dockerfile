# syntax=docker/dockerfile:1.7-labs
# =============================================================================
# Workspace Deps Image (Debian)
# =============================================================================
# Single-stage image baked once per CI run, then consumed by every matrix
# image (api, web, runtime) so each one stops re-running `bun install` and
# `bun run build:packages`. Contents:
#
#   /app/node_modules                            (full install, uid 1001)
#   /app/runtime-deps/node_modules               (agent-runtime-only closure,
#                                                 uid 1001 — SHO-649; the
#                                                 runtime image ships this
#                                                 instead of the full tree)
#   /app/packages/*/package.json                 (workspace stubs)
#   /app/packages/*/dist                         (output of build:packages)
#   /app/packages/agent-runtime/templates/*/dist (per-template canvas dists)
#   /app/packages/agent-runtime/src/bundled-claude-skills/*
#                                                (fetched external skills)
#   /app/apps/api/src/generated/*                (generate:routes output)
#   /app/templates/runtime-template              (deps stripped after build)
#   /app/patches /app/prisma /app/scripts        (config/source needed
#                                                downstream)
#
# Downstream matrix Dockerfiles use `FROM ${WORKSPACE_DEPS}` to inherit
# everything above. We bake debian (matches Dockerfile.base) so binary
# native modules layer-copy cleanly into both python:3.12-slim
# (runtime base) and node:26-slim (api production) — same arm64 ABI.
# =============================================================================

# Keep this Bun version identical to apps/api/Dockerfile and
# packages/agent-runtime/Dockerfile.base: both re-run `bun install` over this
# node_modules tree, and a newer Bun fails relinking an older Bun's layout
# (EEXIST on the root workspace symlink).
FROM oven/bun:1.4.4-debian

WORKDIR /app

# Node2Shell (CVE-2026-111497) guard: fail here rather than bake a
# vulnerable Bun into every image that inherits this tree (Bun < 1.4.4
# has an out-of-bounds write in its bundled Brotli decoder).
RUN set -eu; \
    ver_ge() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n1)" = "$1" ]; }; \
    bun_need=1.4.4; \
    bun_have="$(bun --version)"; \
    if ! ver_ge "$bun_need" "$bun_have"; then \
      echo "FATAL: bun $bun_have is below the Node2Shell floor of $bun_need (CVE-2026-111497)" >&2; \
      exit 1; \
    fi; \
    echo "Node2Shell guard OK: bun $bun_have"

# Native-module build toolchain (better-sqlite3 → node-gyp → python3) and
# git for fetch-external-skills.ts. Even on ARM-native runners, some
# packages (e.g. better-sqlite3 for non-aligned bun versions) still build
# from source.
# node-gyp is pinned: Debian trixie's `nodejs` is 20.19.2, and node-gyp 13.x
# requires ^22.22.2 || ^24.15.0 || >=26.0.0 — an unpinned install pulls 13.1 on
# a cold build and crashes better-sqlite3's install ("reading 'bind'" in
# undici). 12.4.0 is the newest release whose engines.node accepts 20.19.2.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        python3 make g++ nodejs npm git curl ca-certificates && \
    npm install -g node-gyp@12.4.0 && \
    rm -rf /var/lib/apt/lists/*

# Match downstream uid 1001 ownership so COPY --from=workspace-deps preserves
# permissions cleanly into api/runtime production stages.
RUN groupadd -g 1001 appgroup && useradd -u 1001 -g appgroup -m -s /bin/bash appuser

# Workspace root files
COPY package.json bun.lock tsconfig.base.json ./

# Workspace member package.jsons (BuildKit `COPY --parents` preserves dirs)
COPY --parents packages/*/package.json ./
COPY --parents apps/*/package.json ./

COPY scripts ./scripts
COPY patches ./patches
COPY prisma ./prisma
COPY prisma.config.ts prisma.config.local.ts shogo.config.json ./

RUN chown -R appuser:appgroup /app
USER appuser

# Full install as appuser → node_modules owned by uid 1001 from the start,
# so downstream COPY --from=workspace-deps doesn't need --chown.
# Plain `bun install` (NOT --frozen-lockfile): this branch's bun.lock has
# known drift vs package.json, so --frozen-lockfile fails the build. Layer
# reuse does not depend on it — BuildKit keys this RUN on the COPY'd
# package.json/bun.lock parent layer, so with the durable registry cache an
# app-only deploy (no lockfile change) is a clean cache hit and node_modules
# keeps a stable digest without re-running install.
RUN --mount=type=cache,target=/home/appuser/.bun/install/cache,uid=1001,gid=1001 \
    bun install

# Source for everything build:packages and generate:routes touch. The SDK's
# `dts: true` tsup pass needs every cross-package type import resolvable.
COPY --chown=appuser:appgroup packages ./packages
COPY --chown=appuser:appgroup apps/api ./apps/api
COPY --chown=appuser:appgroup templates/runtime-template ./templates/runtime-template

# Build the SDK and its split-out workspace deps in dependency order
# NODE_OPTIONS (--max-old-space-size=8192) is set inside scripts/build-packages.ts
# so the heap cap reaches the tsup DTS Node worker for every build surface
# (Docker, deploy.yml arm64, CI, local). The v2.6.0 tag run OOMed without it.
# (core → agent → db → email → voice → cli → sdk). The root build:packages
# script encodes this graph.
RUN bun run build:packages

# Regenerate Hono routes/hooks/admin-routes from prisma/schema.prisma. The
# postinstall hook also runs this, but rerun explicitly here so the output
# is part of an immutable layer (postinstall is best-effort).
RUN bun run generate:routes

# Pruned agent-runtime node_modules (SHO-649).
#
# The runtime image used to ship this whole tree (4.0 GB: 4× next, react-native
# 0.76 + 0.81, monaco, echarts — everything only apps/web, apps/mobile and
# apps/api use) and then re-link it into a second 2.0 GB layer. Nothing in the
# runtime image imports any of it: the gateway boots
# packages/agent-runtime/src/server.ts and every user project brings its own
# node_modules. This writes /app/runtime-deps/node_modules holding only the
# transitive closure the runtime resolves at boot, derived from the
# package.jsons + the symlinks on disk (scripts/prune-runtime-node-modules.ts)
# rather than a hardcoded list. The API image keeps the full /app/node_modules.
RUN bun run scripts/prune-runtime-node-modules.ts --root /app --out /app/runtime-deps

# Pre-build per-template canvas dist/ bundles. Reuses the runtime-template
# node_modules (symlinked into per-template staging dirs) and drops them
# afterwards — the API/runtime images ship the populated templates/<id>/dist/
# directories only.
# Plain `bun install` (no --frozen-lockfile): the runtime-template's
# bun.lock has drift relative to its package.json on this branch and the
# original apps/api/runtime Dockerfiles also use plain bun install here.
# Materialize the `@shogo-ai/sdk: workspace:*` sentinel to a concrete
# `X.Y.Z` first (this image has npm + network, so it resolves npm's latest
# published version). The resulting node_modules is transient — it only
# feeds build-template-dists and is removed below.
#
# SHOGO_SDK_PIN_VERSION (SHO-522): on a release-tag build the caller passes
# the tag's own SDK version, and the script WAITS for npm to serve that exact
# version before pinning it (failing the build if it never appears). Without
# it the build pins npm `latest`, which on a tag is the PREVIOUS release —
# exactly how the v2.6.1 image ended up pinning `^2.6.0`. Either way the pin
# is exact, so a pod installs the SDK its image was released with.
ARG SHOGO_SDK_PIN_VERSION=""
RUN --mount=type=cache,target=/home/appuser/.bun/install/cache,uid=1001,gid=1001 \
    export SHOGO_SDK_PIN_VERSION="${SHOGO_SDK_PIN_VERSION}" && \
    bun run scripts/materialize-runtime-template.ts templates/runtime-template/package.json && \
    bun -e 'const pkg = await Bun.file("./templates/runtime-template/package.json").json(); \
      const pin = pkg.dependencies?.["@shogo-ai/sdk"]; \
      if (!pin || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pin)) { \
        throw new Error(`@shogo-ai/sdk pin must be an exact X.Y.Z, got "${pin}" — a range would be re-resolved against npm at install time (SHO-522)`); \
      } \
      if (process.env.SHOGO_SDK_PIN_VERSION && pin !== process.env.SHOGO_SDK_PIN_VERSION) { \
        throw new Error(`@shogo-ai/sdk pinned ${pin} but this image build was told to pin the release SDK ${process.env.SHOGO_SDK_PIN_VERSION}`); \
      } \
      console.log(`[workspace-deps] @shogo-ai/sdk pinned exactly at ${pin}`);' && \
    cd templates/runtime-template && \
    bun install && \
    cd /app && \
    bun run --cwd packages/agent-runtime build-template-dists && \
    rm -rf templates/runtime-template/node_modules

# Fetch external Claude Code skills declared in skill-registry.json. Writes
# to packages/agent-runtime/src/bundled-claude-skills/<source>/<skill>/SKILL.md.
RUN bun run scripts/fetch-external-skills.ts
