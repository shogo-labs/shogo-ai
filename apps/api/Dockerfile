# syntax=docker/dockerfile:1.7-labs
# =============================================================================
# Shogo API Server Dockerfile
# =============================================================================
# Multi-stage build for production-optimized API server.
# Runs Hono server on port 8002 (configurable via API_PORT).
# Includes BetterAuth for authentication.
#
# Phase B refactor: builder/deps stages collapsed into a single FROM of the
# pre-baked shogo-workspace-deps image (see docker/workspace-deps/Dockerfile),
# which contains the JS workspace already installed (uid 1001), with
# build:packages, generate:routes, build-template-dists, and external skills
# all pre-applied. The production stage now just COPY --from=workspace and
# rebuilds module resolution links.
#
# The production base is node:26-slim (debian) rather than node:26-alpine to
# match workspace-deps' libc (glibc), so prisma engines and other native
# binaries copy across cleanly without rebuilding.
#
# Node 26 is the current release line and carries the Node2Shell
# (CVE-2026-111497) Brotli fix from 26.12.1. EOL lines (20/23/25) never get it.
# =============================================================================

ARG WORKSPACE_DEPS

FROM ${WORKSPACE_DEPS} AS workspace
# No-op: workspace-deps already has node_modules + source + built artifacts.
# Aliased here so the COPY --from=workspace lines below read naturally.

# =============================================================================
# Production image (debian-slim, glibc — matches workspace-deps libc)
# =============================================================================
FROM node:26-slim

WORKDIR /app

# Make source-bearing COPY layers depend on the deployed commit. Without this
# explicit dependency, the registry cache can reuse an older workspace layer
# behind a new WORKSPACE_DEPS tag, producing an apparently new API image that
# still lacks newly added source files.
ARG BUILD_HASH
RUN printf '%s\n' "$BUILD_HASH" > /tmp/shogo-build-hash

# Keep the system binary directories explicit because the API invokes git
# through child_process during repository connections and sync operations.
ENV PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Runtime deps for the entrypoint and healthcheck:
#   curl  -> healthcheck
#   bash  -> shell scripts
#   netcat-openbsd -> entrypoint.sh nc port-wait
#   ca-certificates -> outbound HTTPS
#   git   -> routes/git-http.ts spawns `git http-backend` for smart-HTTP
#            clone/fetch/push and `git.service` runs git for status/graph.
#            (NOT git-lfs: the LFS batch endpoint only mints presigned URLs,
#            so the API never shells out to git-lfs — see routes/git-lfs.ts.)
#   ffmpeg -> converts WebM/Opus voice notes to AAC/MP4 for iOS playback.
# Plus Bun (entry point uses `bun run`).
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        curl bash git unzip ca-certificates netcat-openbsd ffmpeg && \
    curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v1.4.4" && \
    command -v git && git --version && \
    rm -rf /root/.bun /var/lib/apt/lists/*

# Node2Shell (CVE-2026-111497): the Brotli decoder in Bun < 1.4.4 and
# Node < 26.12.1 has an out-of-bounds write that reaches RCE through
# `fetch()` on a `br` response — and this API fetches user-controlled URLs.
# Fail the build instead of shipping a stale base image or a cached Bun.
RUN set -eu; \
    ver_ge() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n1)" = "$1" ]; }; \
    bun_need=1.4.4; node_need=26.12.1; \
    bun_have="$(bun --version)"; node_have="$(node --version | sed 's/^v//')"; \
    if ! ver_ge "$bun_need" "$bun_have" || ! ver_ge "$node_need" "$node_have"; then \
      echo "FATAL: toolchain below the Node2Shell floor: bun $bun_have (need >= $bun_need), node v$node_have (need >= v$node_need)" >&2; \
      echo "CVE-2026-111497: Brotli out-of-bounds write — see the Node.js/Bun security releases." >&2; \
      exit 1; \
    fi; \
    echo "Node2Shell guard OK: bun $bun_have, node v$node_have"

RUN groupadd -g 1001 appgroup && useradd -u 1001 -g appgroup -m -s /bin/bash appuser

# Pull node_modules and the full prebuilt workspace from the workspace-deps
# image. Files are already owned by uid 1001 (workspace-deps installs as
# appuser), so COPY preserves ownership without a --chown traversal.
COPY --from=workspace /app/node_modules ./node_modules
COPY --from=workspace /app/packages/agent-runtime ./packages/agent-runtime
# pty-core (34123b03 "feat(desktop): add cursor-parity terminal") holds the
# shared PTY protocol primitives. packages/agent-runtime/src/pty-protocol.ts
# re-exports from `@shogo/pty-core`, which apps/api/src/server.ts pulls in at
# boot via pty-ws-handler — without the source dir the API crashes with
# `Cannot find module '@shogo/pty-core'`. Same omission pattern as 27619a00.
COPY --from=workspace /app/packages/pty-core ./packages/pty-core
COPY --from=workspace /app/packages/shared-runtime ./packages/shared-runtime
COPY --from=workspace /app/packages/sdk ./packages/sdk
COPY --from=workspace /app/packages/model-catalog ./packages/model-catalog
COPY --from=workspace /app/packages/authz ./packages/authz
COPY --from=workspace /app/packages/shogo-worker ./packages/shogo-worker
# SDK split-out packages (3a2798abc "refactor(sdk): split monorepo into focused
# packages"). packages/sdk re-exports from all six; without these, importing
# anything from `@shogo-ai/sdk` chains into a missing module and crashes the
# API at boot (`Cannot find module '@shogo-ai/email/server'` etc.).
COPY --from=workspace /app/packages/core ./packages/core
COPY --from=workspace /app/packages/agent ./packages/agent
COPY --from=workspace /app/packages/db ./packages/db
COPY --from=workspace /app/packages/email ./packages/email
COPY --from=workspace /app/packages/voice ./packages/voice
COPY --from=workspace /app/packages/cli ./packages/cli
COPY --from=workspace /app/apps/api ./apps/api
COPY --from=workspace /app/package.json /app/bun.lock /app/tsconfig.base.json ./

# Stub package.jsons for every workspace member not shipped in the image
# (the `bun install --ignore-scripts` below still walks the workspace
# graph; missing package.jsons fail with `error: Workspace dependency not
# found`). The `/app/./` pivot tells BuildKit to preserve everything after
# `/app/`. Already-shipped source dirs get their package.json overwritten
# here, which is fine because the content is identical.
COPY --from=workspace --parents /app/./packages/*/package.json ./
COPY --from=workspace --parents /app/./apps/*/package.json ./

# Same patches as workspace-deps used during install — `bun install
# --ignore-scripts` below resolves patchedDependencies and fails without them.
COPY --from=workspace /app/patches ./patches

# Prisma schema + config for runtime migrations.
COPY --from=workspace /app/prisma ./prisma
COPY --from=workspace /app/prisma.config.ts ./prisma.config.ts

# Runtime template for RuntimeManager project initialization (workspace-deps
# stripped its node_modules after building template dists; the dists travel
# with packages/agent-runtime/templates above).
COPY --from=workspace /app/templates/runtime-template ./templates/runtime-template

COPY --chown=appuser:appgroup apps/api/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Re-create workspace symlinks (Docker COPY doesn't preserve cross-tree symlinks).
RUN mkdir -p node_modules/@shogo && \
    ln -sf ../../../packages/shared-runtime node_modules/@shogo/shared-runtime && \
    ln -sf ../../../packages/sdk node_modules/@shogo/sdk && \
    ln -sf ../../../packages/agent-runtime node_modules/@shogo/agent-runtime && \
    ln -sf ../../../packages/model-catalog node_modules/@shogo/model-catalog && \
    ln -sf ../../../packages/authz node_modules/@shogo/authz && \
    chown -h appuser:appgroup node_modules/@shogo node_modules/@shogo/*

RUN mkdir -p /app/workspaces /app/.claude && \
    chmod 777 /app /app/.claude && \
    chown appuser:appgroup /app/workspaces /app/.claude

USER appuser

# Rebuild per-package module resolution links from .bun/ cache (no downloads
# under normal operation). Running as appuser so output is correctly owned.
RUN --mount=type=cache,target=/home/appuser/.bun/install/cache,uid=1001,gid=1001 \
    bun install --ignore-scripts

# A few apps/api files import dependency-free helpers straight out of shared-app
# (a React Native package, so only these files are shipped). This list is the
# whole contract; `scripts/__tests__/api-image-contract.test.ts` fails if an
# import appears without a copy here — and without a copy the API exits at boot
# with `Cannot find module` and the pod crash-loops:
#   routes/local-user.ts, services/conversation*.ts -> src/buddy-look.ts
#                                                  -> src/buddy-assets.ts
#   lib/{meta-capi,checkout-conversions,signup-attribution}.ts
#                                                  -> src/lib/conversion-events.ts
#   lib/signup-intent.ts                           -> src/signup-intent.ts
#   lib/signup-attribution.ts                      -> src/funnel-attribution.ts
# Copied AFTER the install, owned by appuser: the implicit parent dirs of an
# earlier COPY would be root-owned and `bun install` (running as appuser) could
# not link into them.
COPY --from=workspace --chown=appuser:appgroup /app/packages/shared-app/src/buddy-look.ts ./packages/shared-app/src/buddy-look.ts
COPY --from=workspace --chown=appuser:appgroup /app/packages/shared-app/src/buddy-assets.ts ./packages/shared-app/src/buddy-assets.ts
COPY --from=workspace --chown=appuser:appgroup /app/packages/shared-app/src/signup-intent.ts ./packages/shared-app/src/signup-intent.ts
COPY --from=workspace --chown=appuser:appgroup /app/packages/shared-app/src/funnel-attribution.ts ./packages/shared-app/src/funnel-attribution.ts
COPY --from=workspace --chown=appuser:appgroup /app/packages/shared-app/src/lib/conversion-events.ts ./packages/shared-app/src/lib/conversion-events.ts

ARG BUILD_HASH=dev
ENV BUILD_HASH=$BUILD_HASH

ENV NODE_ENV=production
ENV API_PORT=8002

EXPOSE 8002
EXPOSE 5200-5209

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD curl -sf http://localhost:${API_PORT}/api/health || exit 1

WORKDIR /app/apps/api
ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["bun", "run", "src/entry.ts"]
