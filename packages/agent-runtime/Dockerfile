# syntax=docker/dockerfile:1.7-labs
# =============================================================================
# Unified Runtime Dockerfile
# =============================================================================
# Phase B refactor: the previous builder + deps stages are gone. The runtime
# image now layers source from the pre-baked shogo-workspace-deps image
# (`docker/workspace-deps/Dockerfile`) onto the system-package base image
# (`packages/agent-runtime/Dockerfile.base`). All of bun install,
# build:packages, runtime-template install, build-template-dists,
# fetch-external-skills and the agent-runtime dependency prune happen exactly
# once per CI run inside workspace-deps. This file only COPIES: the pruned
# dependency tree, the workspace packages the gateway imports, the runtime
# template — then stamps the revision. (SHO-649 removed the trailing relink
# `bun install`, which rewrote the whole tree into a second 2.0 GB layer.)
#
# Build:
#   DOCKER_BUILDKIT=1 docker build \
#     --build-arg BASE_IMAGE=<reg>/shogo/shogo-runtime-base:latest \
#     --build-arg WORKSPACE_DEPS=<reg>/shogo/shogo-workspace-deps:latest \
#     -t runtime -f packages/agent-runtime/Dockerfile .
# =============================================================================

ARG BASE_IMAGE=shogo-runtime-base:latest
ARG WORKSPACE_DEPS

FROM ${WORKSPACE_DEPS} AS workspace
# No-op: workspace-deps already has node_modules + source + built artifacts.

# =============================================================================
# Production image — layer source code onto base image
# =============================================================================
FROM ${BASE_IMAGE}

WORKDIR /app

COPY --from=workspace /app/packages/shared-runtime ./packages/shared-runtime
COPY --from=workspace /app/packages/agent-runtime ./packages/agent-runtime
# pty-core (34123b03 "feat(desktop): add cursor-parity terminal") holds the
# shared PTY protocol primitives. packages/agent-runtime/src/pty-protocol.ts
# re-exports from `@shogo/pty-core` and agent-runtime's server.ts imports the
# PTY WS handler at boot — without the source dir the runtime crashes with
# `Cannot find module '@shogo/pty-core'`. Same omission pattern as 27619a00.
COPY --from=workspace /app/packages/pty-core ./packages/pty-core
COPY --from=workspace /app/packages/model-catalog ./packages/model-catalog
# access-gate.ts imports `@shogo/authz` (SHO-539). Without it the gateway never
# starts (`Cannot find package '@shogo/authz'`) and every chat answers
# "Agent gateway still starting". scripts/__tests__/runtime-image-contract.test.ts
# fails CI when a workspace dependency of agent-runtime is missing here.
COPY --from=workspace /app/packages/authz ./packages/authz
COPY --from=workspace /app/packages/sdk ./packages/sdk
COPY --from=workspace /app/packages/shogo-worker ./packages/shogo-worker
# SDK split-out packages (3a2798abc "refactor(sdk): split monorepo into focused
# packages"). packages/sdk re-exports from all six; without these, importing
# anything from `@shogo-ai/sdk` chains into a missing module and crashes the
# runtime at project boot (`Cannot find module '@shogo-ai/agent/pi-adapter'`
# from `/app/packages/sdk/dist/pi-adapter.js` was the staging incident on
# 2026-05-14 — same root cause as 27619a00 for the API image).
COPY --from=workspace /app/packages/core ./packages/core
COPY --from=workspace /app/packages/agent ./packages/agent
COPY --from=workspace /app/packages/db ./packages/db
COPY --from=workspace /app/packages/email ./packages/email
COPY --from=workspace /app/packages/voice ./packages/voice
COPY --from=workspace /app/packages/cli ./packages/cli
# The pruned agent-runtime dependency tree (SHO-649), NOT the monorepo one.
# `/app/runtime-deps` is written by `scripts/prune-runtime-node-modules.ts` in
# workspace-deps and mirrors the `/app` resolution roots the runtime boots with:
#   node_modules/.bun/<spec>/node_modules/<pkg>   the packages themselves
#   node_modules/<name>, packages/*/node_modules/<name>   the links that resolve them
# Without the per-package link dirs nothing resolves (each `packages/<pkg>/dist`
# looks in its own `node_modules` first) and the gateway dies on the first
# import. The links are relative, so they stay correct wherever the overlay
# lands; files are already owned by uid 1001, so COPY preserves ownership
# without --chown traversal.
COPY --from=workspace /app/runtime-deps/ ./

COPY --from=workspace /app/templates/runtime-template ./templates/runtime-template
COPY --from=workspace /app/package.json /app/bun.lock /app/tsconfig.base.json ./

COPY --chown=appuser:appgroup packages/agent-runtime/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV NODE_ENV=production
ENV PORT=8080
ENV WORKSPACE_DIR=/app/workspace
ENV SCHEMAS_PATH=/app/.schemas
ENV MCP_SERVER_PATH=/app/packages/agent-runtime/src/tools/mcp-server.ts
ENV HOME=/app

WORKDIR /app/workspace

EXPOSE 8080 5173

HEALTHCHECK --interval=3s --timeout=2s --start-period=5s --retries=10 \
  CMD curl -sf http://localhost:8080/health || exit 1

USER appuser

# The commit this image was built from. Metal hosts read this file out of the
# rootfs they bake to prove which guest code they run, so it must stay the
# last layer: the value changes on every build and would bust the cache of
# anything after it.
ARG SHOGO_RUNTIME_REVISION=unknown
USER root
RUN echo "$SHOGO_RUNTIME_REVISION" > /etc/shogo-runtime-revision
USER appuser

ENTRYPOINT ["/entrypoint.sh"]
