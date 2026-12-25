// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Shared environment builder for project runtime assignment.
 *
 * Used by the K8s WarmPoolController, metal, and desktop/host runtime spawns
 * to assemble the environment variables a runtime needs when assigned to a project.
 */

import { generateProxyToken } from '../ai-proxy-token'
import { resolveAgentModelEnv } from './agent-model-defaults'
import {
  INSTANCE_SIZES,
  accountedVmMemMiB,
  resolveMetalVmSize,
  resolveWorkspaceDiskMiB,
  type InstanceSizeName,
  type MetalVmSize,
} from '../../config/instance-sizes'
import { buildToolsProxyUrl } from '../cloud-urls'
import { getSandboxExecOverride } from '../sandbox-exec-setting'
import { isDockerClassEnabled } from '../runtime-class-setting'
import { parseProjectSettings } from '../project-settings'
import { importCloudModule } from '../cloud-import'
import { isDockerTechStack } from '../../../../../packages/core/src/tech-stack-registry'
import { resolveExposedPorts } from '../project-ports'

import { HOME_STATE_KEY_PURPOSE, HOME_STATE_KEY_VERSION } from './home-state-key'
export { HOME_STATE_KEY_PURPOSE, HOME_STATE_KEY_VERSION }

/**
 * Thrown when the project row is gone (typically deleted while a session was
 * still live). Authoritative and NOT retryable: there is no token to mint and no
 * valid env to build, so callers should surface a 404 instead of treating it as
 * a runtime that is still starting. See `resolve-pod-url.ts`, which deliberately
 * skips its wait-and-retry budget for this error.
 */
export class ProjectNotFoundError extends Error {
  constructor(public readonly projectId: string) {
    super(`project ${projectId} does not exist (deleted?) — cannot build a runtime env`)
    this.name = 'ProjectNotFoundError'
  }
}

/**
 * The microVM size a metal host should boot for this assignment. Hosts that
 * predate per-VM sizing ignore these and use their configured class size; the
 * API still accounts the workspace budget by them.
 */
export function metalVmSizeEnv(size: MetalVmSize): Record<string, string> {
  return { SHOGO_VM_VCPUS: String(size.vcpus), SHOGO_VM_MEM_MIB: String(size.memMiB) }
}

/**
 * Build the environment variables needed for assigning a project to a runtime pod or VM.
 * Gathers PROJECT_ID, AI_PROXY_TOKEN, RUNTIME_AUTH_SECRET, WEBHOOK_TOKEN, S3 config, etc.
 */
export async function buildProjectEnv(
  projectId: string,
  opts?: { logPrefix?: string; forMetal?: boolean },
): Promise<Record<string, string>> {
  const prefix = opts?.logPrefix ?? 'buildProjectEnv'
  const startTime = Date.now()
  const env: Record<string, string> = {
    PROJECT_ID: projectId,
  }

  const tokenStart = Date.now()
  let projectFound = false
  let projectWorkspaceId: string | null = null
  try {
    const { prisma } = await import('../prisma')
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        workspaceId: true,
        name: true,
        settings: true,
        cloudSyncMode: true,
        workspaceDiskGiB: true,
        vmMemoryMiB: true,
        vmVcpus: true,
        workspace: { select: { composioScope: true, instanceSize: true } },
      } as any,
    }) as (Record<string, any> & {
      workspaceId?: string | null
      name?: string | null
      settings?: unknown
      cloudSyncMode?: string | null
      workspaceDiskGiB?: number | null
      vmMemoryMiB?: number | null
      vmVcpus?: number | null
      workspace?: { composioScope?: string | null; instanceSize?: string | null } | null
    }) | null
    if (project) {
      projectFound = true
      projectWorkspaceId = project.workspaceId ?? null
      if (project.workspaceId) env.WORKSPACE_ID = project.workspaceId
      // TEMPLATE_ID intentionally not exported. The marketplace install
      // flow pre-seeds the workspace, so the runtime no longer needs a
      // template id at boot. The `.template` marker file (legacy) is
      // also no longer read — see agent-runtime/src/server.ts.
      if (project.name) env.AGENT_NAME = project.name

      // Per-project cloud sync strategy. The pod-side default is now
      // `git_only` (see shared-runtime `resolveCloudSyncMode`), so we
      // inject the mode for EVERY project — otherwise a project explicitly
      // pinned to `s3` would silently boot in git_only. Routed by
      // `agent-runtime/src/server.ts`.
      if (project.cloudSyncMode) {
        env.SHOGO_CLOUD_SYNC_MODE = project.cloudSyncMode
      }

      // Metal guests hold no S3 credentials by design. The durable `.git`
      // persist (persistRepoToStore) would throw without them and skip the
      // checkpoint row. The host uploads repo.git.tar.gz instead — tell the
      // guest to skip the direct persist so afterCommit can still record.
      if (opts?.forMetal) {
        env.SHOGO_DURABILITY_HOST_MEDIATED = '1'
      }

      // Tell the runtime which scope to use for Composio user IDs.
      // Falls back to 'workspace' (the new default) when the workspace
      // row is missing the column or the join didn't return a value.
      const scope = project.workspace?.composioScope
      env.COMPOSIO_USER_SCOPE = scope === 'project' || scope === 'workspace' ? scope : 'workspace'

      // Always-on: paid instance tiers keep Knative min-scale ≥ 1 (no cold
      // starts). The metal substrate has no per-service min-scale, so we signal
      // the metal-agent's idle-suspend reaper to never suspend this project's
      // microVM. Uses the RAW workspace tier (NOT the mobile tech-stack floor):
      // the floor only lifts resource headroom for free-tier mobile stacks and
      // must not grant them the paid always-on perk. Harmless on Knative (the
      // ksvc min-scale annotation drives warmth there; this env is ignored).
      const instanceSize = project.workspace?.instanceSize || 'micro'
      const sizeSpec = (INSTANCE_SIZES as Record<string, { minScale: number }>)[instanceSize]
      if (sizeSpec && sizeSpec.minScale >= 1) {
        env.SHOGO_ALWAYS_ON = '1'
      }

      const settings = parseProjectSettings(project.settings)

      // Per-tool action rules ("ask before merging"). Local runtimes get the
      // full merged policy from the runtime manager instead.
      if (process.env.SHOGO_LOCAL_MODE !== 'true') {
        const { composeCloudPolicy } = await import('../security-policy')
        const policy = composeCloudPolicy(settings?.security)
        if (policy) env.SECURITY_POLICY = policy
      } else {
        // A runtime on this computer enforces the mode its owner chose in
        // Settings → Security (SHO-494). Nothing used to set this in local
        // mode, so every desktop runtime booted at the default and `balanced`
        // mode never asked for a command that was not allowlisted.
        const { localSecurityPolicy } = await import('../security-policy')
        env.SECURITY_POLICY = await localSecurityPolicy(project)
      }

      // Per-project workspace mount override (default: true = mounted)
      if (settings?.mountWorkspace === false) {
        env.MOUNT_WORKSPACE = 'false'
      }

      // Tech stack is sourced exclusively from project.settings.techStackId
      // now that templateId is gone. Populated by the marketplace installer
      // and by the home composer's stack picker. When absent the runtime
      // falls back to `react-app`, so a misread here silently downgrades an
      // Expo project to a Vite/React one.
      const techStackFromSettings = settings?.techStackId as string | undefined
      if (techStackFromSettings) {
        env.TECH_STACK_ID = techStackFromSettings
      }

      // Docker-capable ("Tier 2") project class. This is DERIVED from the
      // project's tech stack via the registry's `isDockerTechStack()` — the
      // same source of truth `docker-compose`'s `stack.json` declares
      // (`runtime.vmClass: 'docker'`) — and NOT from `settings.runtimeClass`
      // alone. Nothing persists an explicit `settings.runtimeClass` today (no
      // creation-flow write site), but if one is ever added, deriving from
      // the tech stack registry rather than trusting a project-settings field
      // directly keeps `SHOGO_EXPOSED_PORTS`/warm-pool placement consistent
      // with what the assigned stack actually declares — an unchecked
      // `settings.runtimeClass` override could otherwise grant a docker-class
      // VM to a stack that never asked for one. A `settings.runtimeClass ===
      // 'docker'` that disagrees with the tech stack is logged (possible
      // misconfiguration) but does not grant docker class on its own.
      //
      // The platform flag is the ONLY gate: docker is a VM class, not a
      // compute tier (instance-size purchases were retired in SHO-424 and
      // compute is metered per VM), so a docker stack runs on any workspace
      // size. Re-check the flag on every assignment (not just at creation) so
      // flipping it off stops NEW assignments from requesting the
      // docker-class VM pool without needing to touch every project row. A
      // project that wants docker but is refused here silently gets a
      // standard VM, where the `docker-compose` stack cannot actually run —
      // that mismatch is a placement/gating bug to fix, not something this
      // builder can repair, so it's logged loudly rather than swallowed.
      const stackIsDockerClass = isDockerTechStack(techStackFromSettings)
      if (settings?.runtimeClass === 'docker' && !stackIsDockerClass) {
        console.error(
          `[${prefix}] project ${projectId} has settings.runtimeClass === 'docker' but its ` +
            `tech stack (${techStackFromSettings ?? '?'}) is not registered as docker-capable — ` +
            `ignoring the override and assigning a standard VM`,
        )
      }
      if (stackIsDockerClass) {
        if (!isDockerClassEnabled()) {
          console.error(
            `[${prefix}] project ${projectId} wants the docker-class VM (tech stack ` +
              `${techStackFromSettings ?? '?'}) but the platform gate ` +
              `(runtime.docker_class_enabled) is off — assigning a standard VM`,
          )
        } else {
          env.SHOGO_RUNTIME_CLASS = 'docker'
        }
      }

      if (opts?.forMetal) {
        Object.assign(
          env,
          metalVmSizeEnv(
            resolveMetalVmSize(instanceSize as InstanceSizeName, [techStackFromSettings]),
          ),
        )
        // Workspace-drive size for this assignment (SHO-349). The host grows the
        // drive to this before restoring the project's files, and re-asserts it
        // on every open/reuse/resize.
        env.SHOGO_VM_DISK_MIB = String(
          resolveWorkspaceDiskMiB(project.workspaceDiskGiB, instanceSize as InstanceSizeName),
        )
        // Picked machine size (Project.vmMemoryMiB). The host boots it; the
        // workspace budget counts it (SHOGO_VM_MEM_MIB).
        if (typeof project.vmMemoryMiB === 'number' && project.vmMemoryMiB > 0) {
          env.SHOGO_VM_BOOT_MEM_MIB = String(project.vmMemoryMiB)
          env.SHOGO_VM_MEM_MIB = String(
            accountedVmMemMiB(
              parseInt(env.SHOGO_VM_MEM_MIB, 10),
              project.vmMemoryMiB,
              instanceSize as InstanceSizeName,
            ),
          )
        }
        if (typeof project.vmVcpus === 'number' && project.vmVcpus > 0) {
          env.SHOGO_VM_BOOT_VCPUS = String(project.vmVcpus)
        }
      }

      // Exposed-ports allowlist (Phase 3: client-side tunnel + public per-port
      // preview). This is the guest-side defense-in-depth check — `apps/api`
      // already refuses to open a tunnel/preview for a port the project's
      // tech stack doesn't declare (see `project-ports.ts`), but the runtime
      // enforces the SAME allowlist itself so a bug or a forged upstream call
      // can't be used to reach an arbitrary guest-local port (e.g. something
      // an attacker got listening via a shell tool). Comma-separated, empty
      // when the stack declares no ports (the default for every non-Docker
      // stack today).
      const declaredPorts = resolveExposedPorts(techStackFromSettings, settings)
      if (declaredPorts.length > 0) {
        env.SHOGO_EXPOSED_PORTS = declaredPorts.map((p) => p.port).join(',')
      }

      const { getProjectOwnerUserId } = await import('../project-user-context')
      const ownerUserId = await getProjectOwnerUserId(projectId)
      env.AI_PROXY_TOKEN = await generateProxyToken(
        projectId,
        project.workspaceId ?? 'local-dev',
        ownerUserId,
        7 * 24 * 60 * 60 * 1000,
      )
    }
  } catch (err: any) {
    console.error(`[${prefix}] Failed to generate proxy token for ${projectId}:`, err.message)
  }
  console.log(`[${prefix}] proxy token took ${Date.now() - tokenStart}ms`)

  // A missing row is authoritative — the lookup succeeded and returned nothing.
  // Previously this fell through the `if (project)` guard SILENTLY (no log at
  // all) and still emitted AI_PROXY_URL below, so deleting a project mid-turn
  // made the background auto-resume assign a microVM whose guest then rejected
  // the tokenless env with an opaque `/pool/assign failed (400)`, retried across
  // every host. Fail typed so callers can 404 instead.
  if (!projectFound) {
    throw new ProjectNotFoundError(projectId)
  }

  // RUNTIME_AUTH_SECRET is the pod's project-scoped bearer capability for
  // calling the Shogo API (see `middleware/auth.ts` runtime-token branch).
  // Operator gotchas — secret rotation, synthetic userId, leak blast
  // radius — are documented in apps/api/src/lib/runtime-token.md. Any
  // change to how this env is derived or injected should be reviewed
  // against that doc first.
  const { deriveRuntimeToken, deriveWebhookToken, previousWebhookTokens } = await import('../runtime-token')
  env.RUNTIME_AUTH_SECRET = deriveRuntimeToken(projectId)
  env.WEBHOOK_TOKEN = deriveWebhookToken(projectId)
  const webhookTokenPrevious = previousWebhookTokens(projectId)
  if (webhookTokenPrevious) env.WEBHOOK_TOKEN_PREVIOUS = webhookTokenPrevious

  // INVERSION, not a replacement: the API authenticates *to* this pod with the
  // workspace token (`deriveProjectRuntimeToken` → `wrt_v1_<workspaceId>_…`, see
  // lib/project-runtime-token.ts), but the pod only held the project token, so
  // the runtime's byte-compare fast path could never match a remote tool call,
  // `project_call` or a preview hop — every one of them fell back to an API
  // round-trip and a burst of 401s when that round-trip blipped (SHO-125).
  // RUNTIME_AUTH_SECRET stays the project token because it is also the pod's
  // *outbound* credential, and the API only accepts a workspace token on
  // project routes for the Git LFS family (middleware/auth.ts
  // WORKSPACE_TOKEN_PROJECT_ROUTE).
  if (projectWorkspaceId) {
    const { deriveWorkspaceRuntimeToken } = await import('../workspace-runtime-token')
    env.WORKSPACE_RUNTIME_AUTH_SECRET = deriveWorkspaceRuntimeToken(projectWorkspaceId)
  }

  // Per-project key for the guest's encrypted home-directory archive
  // (packages/agent-runtime/src/home-state.ts). The guest encrypts before the
  // bytes leave the VM, so the metal host and object storage only ever hold
  // ciphertext. Absent master key = no key = home persistence stays off.
  if (opts?.forMetal) {
    const { deriveProjectKey, isSecretCryptoConfigured } = await import('../secret-crypto')
    if (isSecretCryptoConfigured()) {
      env.HOME_STATE_KEY = deriveProjectKey(HOME_STATE_KEY_PURPOSE, projectId).toString('base64')
      env.HOME_STATE_KEY_VERSION = HOME_STATE_KEY_VERSION
    } else {
      console.warn(`[${prefix}] SECRETS_ENCRYPTION_KEY unset — home-directory persistence disabled for ${projectId}`)
    }
  }

  // AI proxy URLs — the runtime needs to know where the proxy server is.
  // Metal microVMs (Firecracker on bare metal) run OUTSIDE the OKE cluster, so
  //   the in-cluster service DNS (api.<ns>.svc.cluster.local) is UNRESOLVABLE
  //   from the guest — every LLM turn fails with "Provider error: Connection
  //   error." Use the PUBLIC API URL instead (the guest egress-NATs to the
  //   internet). TLS + the project-scoped AI_PROXY_TOKEN keep this safe over the
  //   public path — same model desktop VMs already use.
  // In K8s (SYSTEM_NAMESPACE set): use the Knative service DNS on port 80.
  // Desktop VMs: API_HOST is auto-set to the host bridge IP.
  // Local dev: falls back to localhost:API_PORT.
  const ns = process.env.SYSTEM_NAMESPACE
  const publicApiBase = (process.env.SHOGO_PUBLIC_API_URL || process.env.APP_URL || '').replace(/\/+$/, '')
  let apiBase: string
  if (opts?.forMetal && publicApiBase) {
    apiBase = publicApiBase
  } else if (ns) {
    if (opts?.forMetal) {
      // Metal but no public URL configured → the guest cannot reach the AI proxy.
      // Surface loudly rather than silently baking an unreachable URL.
      console.error(
        `[${prefix}] metal env for ${projectId} but SHOGO_PUBLIC_API_URL/APP_URL unset — ` +
          `AI proxy will be UNREACHABLE from the guest (falling back to in-cluster DNS)`,
      )
    }
    apiBase = `http://api.${ns}.svc.cluster.local`
  } else {
    const apiPort = process.env.API_PORT || '8002'
    const apiHost = process.env.API_HOST || 'localhost'
    apiBase = `http://${apiHost}:${apiPort}`
  }
  // INVARIANT: never emit AI_PROXY_URL without AI_PROXY_TOKEN. The runtime's
  // configureAIProxy() rejects that pair on purpose (it must not fall back to the
  // raw platform API key), and on the metal path that rejection surfaces as a
  // `/pool/assign failed (400): Reconfigure failed` 500 that says nothing about
  // the real cause. Refuse to build a half-configured env instead: a transient
  // token-mint failure is retryable by the caller's wake budget, a permanently
  // broken one is now loud rather than a guest-side mystery.
  if (!env.AI_PROXY_TOKEN) {
    throw new Error(
      `[${prefix}] refusing to build env for ${projectId}: AI proxy token unavailable ` +
        `(would emit AI_PROXY_URL with no AI_PROXY_TOKEN, which the runtime rejects)`,
    )
  }

  env.AI_PROXY_URL = `${apiBase}/api/ai/v1`
  env.ANTHROPIC_PROXY_URL = `${apiBase}/api/ai/anthropic`
  env.OPENAI_PROXY_URL = `${apiBase}/api/ai/v1`

  // TOOLS_PROXY_URL — the runtime appends `/serper/...` (web search),
  // `/composio` and embeddings paths to this, so it MUST end in `/api/tools`
  // (see buildToolsProxyUrl + gateway-tools.ts serperSearch). Knative pods and
  // the k8s warm pool inject this at pod-creation (knative-project-manager.ts /
  // warm-pool-controller.ts), but metal microVMs are assigned purely from this
  // builder's output — without it the guest has AI_PROXY_TOKEN but no proxy URL,
  // so serperSearch builds `undefined/serper/search` and every web SEARCH fails
  // with "fetch() URL is invalid". Derived from the same apiBase as the AI proxy
  // URLs, so it uses the public URL on metal and in-cluster DNS on k8s.
  env.TOOLS_PROXY_URL = buildToolsProxyUrl(apiBase)

  // Marketplace apps with a granted install call `/api/v1` as themselves.
  try {
    const { appTokenForProject } = await import('../../services/app-install-grants.service')
    const appToken = await appTokenForProject(projectId)
    if (appToken) env.SHOGO_APP_TOKEN = appToken
  } catch (err: any) {
    console.warn(`[${prefix}] app token lookup failed for ${projectId}: ${err?.message ?? err}`)
  }

  // PUBLIC_PREVIEW_URL — the externally-reachable, deterministic preview URL
  // ({projectId}.preview.{env}.shogo.ai). Pods created directly by the Knative
  // manager get this baked into the Service spec, but pooled/warm pods are
  // assigned via this shared env builder and otherwise never learn their public
  // URL — so the agent falls back to a localhost link the user can't open (and
  // the gateway's localhost→preview rewriter, which keys off this var, stays
  // disabled). Inject it for cloud (k8s) only; desktop VMs intentionally leave
  // it unset because there localhost IS the URL the user opens.
  if (ns) {
    try {
      const { getPreviewUrl } =
        await importCloudModule<typeof import('../knative-project-manager')>(
          './knative-project-manager',
        )
      env.PUBLIC_PREVIEW_URL = getPreviewUrl(projectId)
    } catch (err: any) {
      console.error(`[${prefix}] Failed to derive PUBLIC_PREVIEW_URL for ${projectId}:`, err.message)
    }
  }

  // Pin SHOGO_API_URL so the SDK's voice runtime-token proxy mode
  // (packages/sdk/src/voice/server.ts) reaches the in-cluster Shogo API
  // instead of falling back to http://localhost:8002. Same apiBase the
  // AI proxy URLs use — both endpoints live on the API service.
  env.SHOGO_API_URL = apiBase

  // Compaction variant (SHO-327). `A` is the agent-runtime default; forward the
  // API's own value so a release can select B1/B0 for project runtimes too.
  if (process.env.COMPACTION_VARIANT) {
    env.COMPACTION_VARIANT = process.env.COMPACTION_VARIANT
  }

  // Public-facing URLs the guest needs for browser-reachable contexts. The
  // Knative pod template injects both (knative-project-manager.ts); metal
  // microVMs are assigned solely from this builder, so forward them here too:
  //   - BETTER_AUTH_URL: base for OAuth callback URLs the runtime builds for
  //     Composio `connect` — without it the callback points at a wrong/empty
  //     host and the OAuth round-trip fails.
  //   - SHOGO_PUBLIC_API_URL: user-browser-reachable API origin baked into
  //     webchat widget embed snippets the agent generates.
  // Both are public URLs, reachable from the metal guest's egress NAT.
  if (process.env.BETTER_AUTH_URL) {
    env.BETTER_AUTH_URL = process.env.BETTER_AUTH_URL
  }
  if (process.env.SHOGO_PUBLIC_API_URL) {
    env.SHOGO_PUBLIC_API_URL = process.env.SHOGO_PUBLIC_API_URL
  }

  // Inject cloud-authoritative model defaults when this API is forwarding to
  // Shogo Cloud; otherwise resolve the local platform settings with the same
  // entitlement guard.
  Object.assign(env, await resolveAgentModelEnv(env.WORKSPACE_ID || 'local-dev'))

  // Super-admin sandbox-exec override (see sandbox-exec-setting.ts). `null` = no
  // override, leave SANDBOX_EXEC_ENABLED unset so the runtime falls back to its
  // own KUBERNETES_SERVICE_HOST heuristic.
  const sandboxOverride = getSandboxExecOverride()
  if (sandboxOverride !== null) env.SANDBOX_EXEC_ENABLED = String(sandboxOverride)

  // OTEL telemetry → SigNoz. The k8s warm-pool / Knative pod templates inject
  // this at pod-creation (warm-pool-controller.ts), but metal microVMs are
  // assigned solely from this builder — without it a metal-hosted runtime emits
  // NO traces or logs to SigNoz (which is why metal turns are invisible in
  // observability). The endpoint is SigNoz Cloud (public), reachable from the
  // guest's egress NAT; SIGNOZ_INGESTION_KEY comes from a secretKeyRef on k8s,
  // so here we forward the literal value the API process already holds. A slow
  // or unreachable collector never blocks the guest — the OTEL SDK bounds the
  // export timeout and drops spans (see packages/core/src/instrumentation.ts).
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    env.OTEL_EXPORTER_OTLP_ENDPOINT = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    env.OTEL_SERVICE_NAME = 'shogo-runtime'
    if (process.env.SIGNOZ_INGESTION_KEY) {
      env.SIGNOZ_INGESTION_KEY = process.env.SIGNOZ_INGESTION_KEY
    }
  }

  if (process.env.S3_WORKSPACES_BUCKET) {
    env.S3_WORKSPACES_BUCKET = process.env.S3_WORKSPACES_BUCKET
    env.S3_REGION = process.env.S3_REGION || 'us-east-1'
    env.S3_WATCH_ENABLED = 'true'
    env.S3_SYNC_INTERVAL = '30000'
    if (process.env.S3_ENDPOINT) env.S3_ENDPOINT = process.env.S3_ENDPOINT
    if (process.env.S3_FORCE_PATH_STYLE === 'true') env.S3_FORCE_PATH_STYLE = 'true'
  }

  // Voice mock mode for demo recordings. When the API server has
  // SHOGO_VOICE_MODE=mock (or SHOGO_DEMO_VOICE=mock as a more obvious
  // alias), forward it into the pod env so `createClient().voice.telephony`
  // resolves to MockTelephonyClient inside the runtime. Effect: the agent
  // generates real `shogo.voice.telephony.outboundCall(...)` code, the SDK
  // returns canned data, no real Twilio/EL traffic, no usage-wallet debit.
  // See packages/sdk/src/voice/mock-telephony.ts.
  const voiceMode = process.env.SHOGO_VOICE_MODE || process.env.SHOGO_DEMO_VOICE
  if (voiceMode) {
    env.SHOGO_VOICE_MODE = voiceMode
  }

  // Browser-tool capture mode for demo recordings. When set, every
  // `browser` tool call dumps params + (for screenshots) PNG bytes to
  // this directory inside the pod. The Playwright capture script
  // (demo/playwright/scripts/capture-scene-1.ts) sets it to a path
  // mounted into the pod's workspace so the captured fixtures persist
  // out to the host filesystem. OFF in normal operation. Replay
  // happens in Playwright via loadBrowserFixturesFromDir() — the
  // runtime never reads the captured files itself.
  const captureDir = process.env.SHOGO_MOCK_CAPTURE_DIR
  if (captureDir) {
    env.SHOGO_MOCK_CAPTURE_DIR = captureDir
  }

  console.log(`[${prefix}] total ${Date.now() - startTime}ms for ${projectId}`)
  return env
}

/**
 * Build the environment for a SERVER-BACKED published microVM on the metal
 * substrate — the metal analog of KnativeProjectManager.createPublishedServerService's
 * env block. Starts from the normal metal project env (proxy tokens, public API
 * URLs, S3 source hydration) and layers the published-mode switches on top:
 *
 *   - SHOGO_PUBLISHED_MODE=true / PUBLISHED_SUBDOMAIN — run server.tsx only, no
 *     agent gateway (see packages/agent-runtime/src/server.ts).
 *   - SHOGO_CLOUD_SYNC_MODE=git_only — source is restored read-only from the
 *     durable git repo pinned to `published/<subdomain>`; no S3 source uploader.
 *   - SHOGO_ALWAYS_ON — pins the microVM against the host idle reaper when the
 *     app is always-on; otherwise it may suspend and wake on visit.
 *
 * Crucially it does NOT inject S3_PUBLISHED_DATA_BUCKET or AWS credentials: on
 * metal the guest holds no S3 creds (same trust model as preview), so writable
 * state durability is done host-side by the metal-agent (published-data-archive),
 * NOT by the guest's PublishedDataSync.
 */
export async function buildPublishedProjectEnv(
  projectId: string,
  subdomain: string,
  opts?: { alwaysOn?: boolean; commitSha?: string },
): Promise<Record<string, string>> {
  const env = await buildProjectEnv(projectId, { logPrefix: 'buildPublishedProjectEnv', forMetal: true })
  const publishDomain = process.env.PUBLISH_DOMAIN || 'shogo.one'

  env.SHOGO_PUBLISHED_MODE = 'true'
  env.PUBLISHED_SUBDOMAIN = subdomain
  // Which published environment this pod serves (SHO-737 §A). The source it
  // boots, the stamp it verifies and the archive it falls back to are all keyed
  // by this, so a staging publish can never overwrite production's source. Metal
  // holds ONE published runtime per project and refuses to publish `staging`
  // (MetalSubstrate.publish), so that runtime is production — stated here rather
  // than inferred from a missing variable.
  env.PUBLISHED_ENVIRONMENT = 'production'
  // The sha of the source this publish wrote (SHO-736 §C). The pod compares it
  // with what it actually hydrated (the restored repo's HEAD, or the archive's
  // stamp) and refuses to report ready when they differ — an unverifiable pod
  // must not be a silently stale one.
  if (opts?.commitSha) env.SHOGO_PUBLISHED_COMMIT_SHA = opts.commitSha
  else delete env.SHOGO_PUBLISHED_COMMIT_SHA
  // The pages of a published app are built once, on the editing runtime, at
  // publish: the bundle this same publish uploaded is what the `*.shogo.one`
  // Worker serves. This pod answers `/api/*` only, so it must not re-run
  // `expo export` — a cold Metro build needs ~2 GB and OOM-killed a size-`s`
  // VM before `server.tsx` ever started (SHO-587).
  env.SHOGO_PUBLISHED_WEB = 'artifact'
  env.PUBLISH_DOMAIN = publishDomain
  env.PUBLIC_PREVIEW_URL = `https://${subdomain}.${publishDomain}`
  // Source is restored read-only from the durable git repo (carries the
  // published tag + the builder's seed DB); pin git_only so no S3 source
  // uploader/watcher runs in published mode.
  env.SHOGO_CLOUD_SYNC_MODE = 'git_only'
  // Writable-state durability is host-side (metal-agent) — the guest must not
  // try to reach the published-data bucket itself (no creds on metal).
  delete env.S3_PUBLISHED_DATA_BUCKET
  // A published site never persists the agent's home directory.
  delete env.HOME_STATE_KEY
  delete env.HOME_STATE_KEY_VERSION

  if (opts?.alwaysOn) env.SHOGO_ALWAYS_ON = '1'
  else delete env.SHOGO_ALWAYS_ON

  return env
}
