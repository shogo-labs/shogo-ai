// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { cors } from 'hono/cors'
import { csrf } from 'hono/csrf'
import { secureHeaders } from 'hono/secure-headers'
import { bodyLimit } from 'hono/body-limit'
import { type ModelMessage } from 'ai'
import type StripeTypes from 'stripe'
import { z } from 'zod'
import { resolve, join } from 'path'
import { fileURLToPath } from 'url'
import { readdir, stat, mkdir, appendFile } from 'fs/promises'
import { existsSync, mkdirSync, cpSync, rmSync, writeFileSync, readFileSync, realpathSync } from 'fs'
import { auth } from './auth'
import {
  billingIntervalOf,
  resolveSubscriptionContext,
  selectPlanItem,
  subscriptionPeriodOf,
  warnIfUnresolvedSubscription,
} from './services/stripe-subscription-sync.service'
import { resolveCheckoutPriceId, normalizeCheckoutPlanId } from './services/stripe-price-lookup.service'
import { refreshStorageHealthInBackground, storageHealth } from './services/storage-health.service'
import { buildHealthPayload } from './lib/health-payload'
// processInterleavedStream no longer needed — V2 SDK handles streaming natively
import type { InstanceSizeName } from './config/instance-sizes'
import {
  resolveWorkspaceDiskMiB,
  workspaceDiskCeilingGiB,
  workspaceDiskIncludedGiB,
} from './config/instance-sizes'
import * as workspaceService from './services/workspace.service'
import * as workspaceModelsService from './services/workspace-models.service'
import { REGION_ID, REGION_LABEL, REGION_PEERS, getPeer, RAW_REGION_ID } from './lib/region'
import { runtimeRoutes } from './routes/runtime'
import { filesRoutes } from './routes/files'
import { slidesViewerRoutes } from './routes/slides-viewer'
import { documentViewerRoutes } from './routes/document-viewer'
import { projectChatRoutes, trackUsageFromStream } from './routes/project-chat'
import { pinChatToHomeRegion, pinProjectRoutesToHomeRegion } from './lib/chat-region-pin'
import {
  RuntimeNotInHomeRegionError,
  getWorkspaceHomeRegion,
  isNotInHomeRegion,
  runtimeOriginFor,
  runtimeNotInHomeRegionResponse,
  runtimeNotInHomeRegionUpgradeResponse,
} from './lib/runtime-home-region-guard'
import { workspaceChatRoutes } from './routes/workspace-chat'
import { workspaceRootRoutes } from './routes/workspace-root'
import { workspaceAgentRoutes, sessionAuthorize } from './routes/workspace-agent'
import { workspaceExportRoutes } from './routes/workspace-export'
import { workspaceDeletionRoutes } from './routes/workspace-deletion'
import { workspaceMoveRoutes } from './routes/workspace-moves'
import { computeUsageRoutes } from './routes/compute-usage'
import { workspaceMeetingRoutes, sharedMeetingRoutes } from './routes/workspace-meetings'
import { conversationRoutes } from './routes/conversations'
import { workBoardRoutes } from './routes/work-boards'
import { mailRoutes, mailWebhookRoutes } from './routes/mail'
import { accessPolicyRoutes } from './routes/access-policies'
// Analytics routes are plain in-repo modules (Prisma only), so they mount in
// local mode too. Loading them via server-cloud-deps left local 404ing.
import { scopedAnalyticsRoutes } from './routes/scoped-analytics'
import { costAnalyticsRoutes } from './routes/cost-analytics'
import { configureConversationAgentDispatcher, settleOrphanedAgentReplies } from './services/conversation-agent-dispatcher'
import { registerBuiltInChatProviders } from './services/chat-providers'
import { chatProviderRoutes } from './routes/chat-providers'
import { conversationSocketHandlers, isConversationSocketData } from './realtime/conversation-socket'
import { createAgentTaskRoutes } from './routes/agent-tasks'
import { startAgentTaskWorker, stopAgentTaskWorker } from './jobs/run-agent-task-dispatch'
import { startAgentScheduleWorker, stopAgentScheduleWorker } from './jobs/run-agent-schedule-dispatch'
import { startEventDeliveryWorker, stopEventDeliveryWorker } from './jobs/run-event-delivery-dispatch'
import { inviteLinkAcceptRoutes } from './routes/invite-link-accept'
import { createInviteLinkAfterAccept } from './routes/invite-link-after-accept'
import { inviteLinkRoutes } from './routes/invite-links'
import { invitationResendRoutes } from './routes/invitation-resend'
import { invitationInfoRoutes } from './routes/invitation-info'
import { learnRoutes, withLearnCookie, type LearnRoutesDeps } from './routes/learn'
import { generateLearnCoachReply } from './lib/learn-coach-model'
import { takeRateLimit } from './lib/chat-limits'
import { rbacRoutes } from './routes/rbac'
import { appActionsRoutes } from './routes/app-actions'
import { startChatQueueWorker, stopChatQueueWorker } from './jobs/run-chat-queue-drain'
import { startChatSweepWorker, stopChatSweepWorker } from './jobs/run-chat-sweep'
import { startTurnFrameSweepWorker, stopTurnFrameSweepWorker } from './jobs/run-turn-frame-sweep'
import { installProcessErrorHandlers } from './lib/process-error-handlers'
import { startChannelWorkers, stopChannelWorkers } from './jobs/run-channel-workers'
import { startConversationRelay, stopConversationRelay } from './lib/conversation-relay'
import { projectAuthConfigRoutes } from './routes/project-auth-config'
import { diagnosticsRoutes } from '@shogo/shared-runtime'
import { testsRoutes } from './routes/tests'
import { securityRoutes } from './routes/security'
import { databaseRoutes, stopAllPrismaStudios } from './routes/database'
import { checkpointRoutes } from './routes/checkpoints'
import { gitHttpRoutes } from './routes/git-http'
import { gitLfsRoutes } from './routes/git-lfs'
import { projectBucketPublicRoutes, projectBucketRoutes } from './routes/project-bucket'
import { bucketApiOrigin } from './services/project-bucket.service'
import { thumbnailRoutes, rewriteInlineThumbnails } from './routes/thumbnail'
import { chatAttachmentRoutes } from './routes/chat-attachments'
import { sharedFileRoutes } from './routes/shared-files'
import { emailUnsubscribeRoutes } from './routes/email-unsubscribe'
import { githubRoutes } from './routes/github'
import { integrationCredentialRoutes } from './routes/integration-credentials'
import { aiProxyRoutes } from './routes/ai-proxy'
import { aiLiveRoutes } from './routes/ai-live'
import { API_MAX_REQUEST_BODY_BYTES } from './lib/request-body-limit'
import { STREAM_WS_PATH } from './lib/meeting-stream-ticket'
import { NOT_LIVE_RELAY, upgradeLiveRelaySocket } from './lib/live-ws-upgrade'
import {
  EZ_MODE_VOICE_PROVIDER_KEY,
  defaultEzModeVoiceProvider,
  isEzModeVoiceProvider,
  type EzModeVoiceProvider,
} from './lib/ez-mode-voice-provider'
import {
  isMeetingStreamSocketData,
  meetingStreamClose,
  meetingStreamMessage,
  meetingStreamOpen,
  meetingStreamSocketData,
} from './services/meeting-live-stream'
import {
  isLiveRelayData,
  liveRelayClose,
  liveRelayMessage,
  liveRelayOpen,
} from './lib/live-session-relay'
import { chatRoutes } from './routes/chat'
import { createChatMessageEditRoutes } from './routes/chat-message-edits'
import { createChatMessageFeedbackRoutes, createChatSessionFeedbackRoutes } from './routes/chat-message-feedback'
import { createChatSessionForkRoutes } from './routes/chat-session-fork'
import { chatQueuedMessageActionsRoutes } from './routes/chat-queued-message-actions'
import { agentWakeRoutes } from './routes/agent-wakes'
import { toolsProxyRoutes } from './routes/tools-proxy'
import { socialRelayRoutes, socialRoutes, socialWebhookRoutes } from './routes/social'
import {
  nativeReleaseRelayRoutes,
  nativeReleaseRoutes,
  nativeWebhookRoutes,
} from './routes/native-release'
import {
  generateTitleCompletion,
  setTitleGenerationModelId,
  TITLE_MODEL_SETTING_KEY,
} from './lib/title-model'
import {
  setPersonalCompanionModelId,
  PERSONAL_COMPANION_MODEL_SETTING_KEY,
} from './lib/personal-companion-model'
import {
  setSummarizerModelId,
  SUMMARIZER_MODEL_SETTING_KEY,
} from './lib/summarizer-model'
import {
  fallbackGenerateProjectName,
  parseTitleResponse,
  shouldPersistGeneratedProjectName,
} from './lib/title-parse'
import { openSession, closeSession, hasSession } from './lib/proxy-billing-session'
import { teeChatStreamForBilling } from './lib/chat-usage-tracker'
import {
  CHAT_ATTACHMENT_MAX_BYTES_HEADER,
  chatAttachmentTooLargeBody,
  isChatAttachmentUpload,
  isFileUpload,
  isRawFileUpload,
  resolveChatAttachmentCap,
} from './lib/chat-attachment-upload'
import { techStackRoutes } from './routes/tech-stacks'
import { apiKeyRoutes, resolveApiKey } from './routes/api-keys'
import { mcpRoutes } from './routes/mcp'
import { parseProjectSettings, encodeProjectSettingsForWrite } from './lib/project-settings'
import { resolveExposedPorts, isExposedPort, type PortVisibility } from './lib/project-ports'
import {
  createProjectPort,
  deleteProjectPort,
  setProjectPortVisibility,
} from './lib/project-port-mutations'
import {
  USER_APP_SANDBOX_CSP,
  filterUpstreamResponseHeaders,
  forwardClientHeaders,
  publishedProxyRequestHeaders,
  publishedProxyResponseHeaders,
} from './lib/preview-proxy-headers'
import { getFrontendUrl, getShogoCloudUrl } from './lib/cloud-urls'
import {
  fetchCloudVisibleModels,
  _resetAgentModelDefaultsCache,
  _resetUpstreamCredentialCache,
} from './lib/federated-upstream'
import { getNativeProviderApiKeySync } from './services/provider-credentials.service'
import type { MetricsPeriod } from './services/node-metrics.service'
import { agentModelDefaultsRoute } from './lib/runtime/agent-model-defaults-route'
import {
  readVisibleModelsConfig,
  writeVisibleModelsConfig,
  resolvePlatformVisibleModels,
  resolvePlatformVisibleModelsForRequest,
} from './services/visible-models.service'
import { allowedModelIdsFor, invalidateAccess } from './services/access-policy.service'
import { localAuthRoutes } from './routes/local-auth'
import { loadPlatformModelSetting, platformModelSettingRoutes } from './routes/platform-model-setting'
import { resetCloudKeyState } from './lib/cloud-key-state'
import { userProfileRoutes } from './routes/local-user'
import { localCloudBillingRoutes } from './routes/local-cloud-billing'
import { adminSignupRiskRoutes } from './routes/admin-signup-risk'
import { SIGNUP_CREDIT_TOTAL_USD, SIGNUP_CREDIT_VERIFIED_USD, TRIAL_MAX_SEATS, TRIAL_SEAT_LIMIT_CODE, WORKSPACE_LIMITS, getChatAttachmentCap, getMonthlyIncludedForPlanAndPrice, normalizePlanId, trialSeatLimitMessage } from './config/usage-plans'
import { meetingRoutes } from './routes/meetings'
import { localProjectsRoutes } from './routes/local-projects'
import { projectAttachmentRoutes } from './routes/project-attachments'
import { localLogsRoutes } from './routes/local-logs'
import { cloudProjectsRoutes } from './routes/cloud-projects'
import { publishedSiteSweepRoutes } from './routes/internal-published-sites'
import { requireSuperAdmin } from './middleware/super-admin'
import { SANDBOX_EXEC_SETTING_KEY, setSandboxExecOverride, loadSandboxExecOverride } from './lib/sandbox-exec-setting'
import {
  linkedinConfigured,
  setLearnRewardsEnabled,
  learnRewardsEnabled,
} from './services/learn-reward-settings.service'
import { createLinkedInShareApi, unconfiguredLinkedInShareApi } from './services/linkedin.service'
import { LEARN_REWARDS_SETTING_KEY, LINKEDIN_TIMEOUT_MS } from './config/learn-rewards'
import { learnRewardThumbnailUrl } from './services/learn-reward.service'
import { learnSiteOrigin } from './lib/learn-token'
import { grantLearnRewardLocal, type LearnRewardGrantReply } from './services/learn-reward-grant.service'
import { runInCreditHomeRegion } from './services/shogo-credit-home-region'
import { findSignupCreditWorkspaceId } from './services/signup-credit.service'
import { getBillingWorkspaceTrustHold, signupTrustHoldOfResult, signupTrustHoldResponse, SignupTrustHoldError } from './lib/signup-trust'
import { DOCKER_CLASS_SETTING_KEY, setDockerClassOverride, loadDockerClassOverride } from './lib/runtime-class-setting'
import {
  WORKSPACE_BUDGET_SETTING_KEY,
  setWorkspaceBudgetOverride,
  loadWorkspaceBudgetOverride,
} from './lib/workspace-compute-budget'
import { requireSuperAdminUnlessScoped } from './middleware/admin-access'
import { historyRoutes } from './routes/history'
// Hosted voice media — imported directly (not via the cloud-only island) so
// desktop/local mode serves /api/voice/tts and /api/voice/music too.
import { voiceMediaRoutes } from './routes/voice-media'
import { chatMentionRoutes } from './routes/chat-mentions'
import { analyticsConsentRoutes } from './routes/analytics-consent'
// Note: Manual routes (workspaces, projects, folders, starred) removed in favor of generated v2 routes
import { createRuntimeManager, resolveRuntimeMaxCount, setRuntimeManager, type IRuntimeManager } from './lib/runtime'
// Generated routes (v2 API)
import { createGeneratedRoutes } from './generated/routes'
import { routeHooks } from './generated/hooks'
import { prisma } from './lib/prisma'
import { isMidCutoverStatus } from './services/published-cutover.service'
import { readSignupRequestInfo } from './services/signup-risk.service'
import { checkoutAttributionMetadata } from './lib/signup-attribution'
import { parseStoredSignupIntent } from './lib/signup-intent'
import { BILLING_EVENTS, billingAttributionProperties, trackBillingEvent, trialConvertedProperties } from './lib/product-events'
import { buildCheckoutConversionEvents, buildInitiateCheckoutEvent, buildInvoiceConversionEvents, buildStartTrialEvent, isTrialConversionInvoice, metaBrowserCookies } from './lib/checkout-conversions'
import { adConversionsAllowed } from '../../../packages/shared-app/src/lib/conversion-events'
import { isMetaCapiConfigured, sendMetaEvents } from './lib/meta-capi'
import { isCometlyConfigured, sendCometlyEvent } from './lib/cometly'
import { deployedAppVersionOrUnknown } from './lib/app-version'
import { toNativeAuthHandback } from './lib/auth-handback'
import { isDevOriginAllowed } from './lib/dev-origins'
// Auth middleware for generated routes
import {
  authMiddleware,
  requireAuth,
  requireProjectAccess,
  isProjectReservedTopLevelPath,
} from './middleware/auth'
import { governsAllProjects, type Permission } from '@shogo/authz'
import { decide, getAccess, loadAccess } from './lib/authz'
import { whatsappEmbeddedSignupFeatureFlag } from './lib/whatsapp-platform'
import {
  describeProjectDisk,
  diskBilledTo,
  diskSpendPreflight,
  planDiskChange,
  readRuntimeDiskUsage,
  readWorkspaceRuntimeDiskUsage,
  resolveDiskAddonEligibility,
} from './services/project-disk.service'
import { applyDiskSize, diskSubstrateFor } from './services/disk-auto-grow.service'
import {
  describeProjectMachine,
  planMachineChange,
  restartProjectMachine,
} from './services/project-machine.service'
import {
  apiAuthGate,
  edgeOriginGate,
  rejectObfuscatedAdminPath,
  allowOnInstanceTunnelHost,
  allowUserAppProxyRequest,
  isAllowedUnauthWebchatProxyPath,
  isHeartbeatSyncPath,
  isPublicChannelIngressPath,
  isNonEdgeUserAppProxyRequest,
  isPublicPreviewRenderPath,
  isPublishedApiProxyPath,
  isTokenGatedThumbnailPath,
  isUserAppProxyPath,
} from './middleware/api-auth-gate'
import { homeRegionWriteProxy } from './middleware/home-region-router'
import { tracingMiddleware } from './middleware/tracing'
import { rateLimiter } from './middleware/rate-limit'

const LOCAL_MODE = process.env.SHOGO_LOCAL_MODE === 'true'
/**
 * Keep the cloud dependency graph out of local/desktop API startup. The
 * composer still owns the route surface, but its cloud-shaped modules are
 * imported as one lazy island only when this process is actually a cloud
 * server. The no-op route factories preserve the local route table without
 * evaluating Stripe/S3/admin/affiliate modules.
 */
const cloud: any = LOCAL_MODE ? {} : await import('./server-cloud-deps')
const emptyRouter = () => new Hono()
const Stripe: any = cloud.Stripe ?? class LocalStripeUnavailable {
  constructor() {
    throw new Error('Stripe is unavailable in local mode')
  }
}
const billingService: any = cloud.billingService ?? {}
const shogoCreditService: any = cloud.shogoCreditService ?? {}
const billingSummaryService: any = cloud.billingSummaryService ?? {}
const appleIap: any = cloud.appleIap ?? {}
const instanceService: any = cloud.instanceService ?? {}
const storageService: any = cloud.storageService ?? {}
const nodeMetricsService: any = cloud.nodeMetricsService ?? { getWorkspaceMetrics: async () => null }
const affiliateService: any = cloud.affiliateService ?? {}
const getPriceId: any = cloud.getPriceId ?? (() => undefined)
const getInstancePriceId: any = cloud.getInstancePriceId ?? (() => undefined)
const getCurrencyForCountry: any = cloud.getCurrencyForCountry ?? (() => undefined)
const formatPrice: any = cloud.formatPrice ?? ((value: unknown) => String(value))
const SUPPORTED_CURRENCIES: any = cloud.SUPPORTED_CURRENCIES ?? []
const getExchangeRates: any = cloud.getExchangeRates ?? (async () => ({}))
const convertPrice: any = cloud.convertPrice ?? ((value: unknown) => value)
const buildRegionalPlans: any = cloud.buildRegionalPlans ?? (() => [])
const regionalNotices: any = cloud.regionalNotices ?? (() => ({ recurringCardWarning: null }))
const regionalOffers: any = cloud.regionalOffers ?? (() => [])
const trialReplacementOffer: any = cloud.trialReplacementOffer ?? (() => null)
const sendPlanUpgradedEmail: any = cloud.sendPlanUpgradedEmail ?? (async () => {})
const sendTrialEndingEmail: any = cloud.sendTrialEndingEmail ?? (async () => {})
const sendTrialUnavailableEmail: any = cloud.sendTrialUnavailableEmail ?? (async () => {})
const trialService: any = cloud.trialService ?? {}
const signupCreditService: any = cloud.signupCreditService ?? {}
const soloFounderService: any = cloud.soloFounderService ?? {}
const basicIntroOfferService: any = cloud.basicIntroOfferService ?? {}
const sendInvitationEmail: any = cloud.sendInvitationEmail ?? (async () => {})
const sendProjectInviteEmail: any = cloud.sendProjectInviteEmail ?? (async () => {})
const sendMemberRemovedEmail: any = cloud.sendMemberRemovedEmail ?? (async () => {})
const sendAccountDeletedEmail: any = cloud.sendAccountDeletedEmail ?? (async () => {})
const identifyUser: any = cloud.identifyUser ?? (async () => {})
const unsubscribeUser: any = cloud.unsubscribeUser ?? (async () => {})
const getUnreadNotificationCount: any = cloud.getUnreadNotificationCount ?? (async () => 0)
const notifyPaymentReceipt: any = cloud.notifyPaymentReceipt ?? (async () => {})
const notifyPaymentFailed: any = cloud.notifyPaymentFailed ?? (async () => {})
const notifyPaymentActionRequired: any = cloud.notifyPaymentActionRequired ?? (async () => {})
const STRIPE_API_VERSION: any = cloud.STRIPE_API_VERSION
const resolveInvoiceSubscriptionId: any = cloud.resolveInvoiceSubscriptionId ?? (() => null)
const proxyToPeer: any = cloud.proxyToPeer ?? (async () => new Response('Cloud peer routing unavailable', { status: 503 }))
const publishRoutes: any = cloud.publishRoutes ?? emptyRouter
const publishedSitesRoutes: any = cloud.publishedSitesRoutes ?? emptyRouter
const slackAgentRoutes: any = cloud.slackAgentRoutes ?? emptyRouter
const projectAdminRoutes: any = cloud.projectAdminRoutes ?? emptyRouter
const publicApiRoutes: any = cloud.publicApiRoutes ?? emptyRouter
const voiceRoutes: any = cloud.voiceRoutes ?? emptyRouter
const adminRoutes: any = cloud.adminRoutes ?? emptyRouter
const userAttributionRoute: any = cloud.userAttributionRoute ?? emptyRouter
const adminMarketplaceRoutes: any = cloud.adminMarketplaceRoutes ?? emptyRouter
const licenseKeyAdminRoutes: any = cloud.licenseKeyAdminRoutes ?? emptyRouter
const licenseKeyRoutes: any = cloud.licenseKeyRoutes ?? emptyRouter
const affiliateRoutes: any = cloud.affiliateRoutes ?? emptyRouter
const marketplaceRoutes: any = cloud.marketplaceRoutes ?? emptyRouter
const integrationRoutes: any = cloud.integrationRoutes ?? emptyRouter
const evalOutputRoutes: any = cloud.evalOutputRoutes ?? emptyRouter
const projectExportImportRoutes: any = cloud.projectExportImportRoutes ?? emptyRouter
const evalAdminRoutes: any = cloud.evalAdminRoutes ?? emptyRouter
const evalInternalRoutes: any = cloud.evalInternalRoutes ?? emptyRouter
const cliAuthRoutes: any = cloud.cliAuthRoutes ?? emptyRouter
const instanceRoutes: any = cloud.instanceRoutes ?? emptyRouter
const machineRoutes: any = cloud.machineRoutes ?? emptyRouter
const authenticateInstanceWs: any = cloud.authenticateInstanceWs ?? (async () => false)
const handleInstanceWsOpen: any = cloud.handleInstanceWsOpen ?? (() => {})
const handleInstanceWsMessage: any = cloud.handleInstanceWsMessage ?? (() => {})
const handleInstanceWsClose: any = cloud.handleInstanceWsClose ?? (() => {})
const drainInstanceTunnels: any = cloud.drainInstanceTunnels ?? (() => 0)
const startTunnelHeartbeat: any = cloud.startTunnelHeartbeat ?? (() => {})
const remoteAuditRoutes: any = cloud.remoteAuditRoutes ?? emptyRouter
const mobilePushRoutes: any = cloud.mobilePushRoutes ?? emptyRouter
const appInstallRoutes: any = cloud.appInstallRoutes ?? emptyRouter
const syncRoutes: any = cloud.syncRoutes ?? emptyRouter
const internalRoutes: any = cloud.internalRoutes ?? new Hono()
const internalE2eRoutes: any = cloud.internalE2eRoutes ?? new Hono()
const metalRoutes: any = cloud.metalRoutes ?? emptyRouter
const metalE2eRoutes: any = cloud.metalE2eRoutes ?? emptyRouter
const externalPreviewRoutes: any = cloud.externalPreviewRoutes ?? emptyRouter
const createAdminRoutes: any = cloud.createAdminRoutes ?? emptyRouter
const adminWorkspaceDeleteRoutes: any = cloud.adminWorkspaceDeleteRoutes ?? emptyRouter
const adminModelCatalogRoutes: any = cloud.adminModelCatalogRoutes ?? emptyRouter
const checkRedisHealth: any = cloud.checkRedisHealth ?? (async () => ({ healthy: true, latencyMs: 0 }))
const isTunnelRedisDegraded: any = cloud.isTunnelRedisDegraded ?? (() => false)

// Runtime manager singleton for project Vite runtimes
let runtimeManager: IRuntimeManager | null = null

// Environment detection - check if running in Kubernetes
const isKubernetes = () => !!process.env.KUBERNETES_SERVICE_HOST

// Namespace for project runtime pods (configurable for staging/production)
const PROJECT_NAMESPACE = process.env.PROJECT_NAMESPACE || 'shogo-workspaces'

// Active proxy connection tracking for graceful shutdown draining
let activeProxyConnections = 0
let isShuttingDown = false


/**
 * Extract the authenticated user from the request via Better Auth session.
 * Returns the userId or null if unauthenticated.
 * Retries once on transient failures (DB hiccup, connection pool exhaustion).
 */
async function getAuthUserId(c: any): Promise<string | null> {
  // Check middleware-resolved auth first (works for both API keys and sessions)
  const middlewareAuth = c.get('auth')
  if (middlewareAuth?.isAuthenticated && middlewareAuth.userId) {
    return middlewareAuth.userId
  }

  // Fall back to Better Auth session lookup
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const session = await auth.api.getSession({ headers: c.req.raw.headers })
      if (!session?.user?.id) {
        const hasCookie = c.req.header('cookie')?.includes('shogo.session_token')
        if (hasCookie) {
          console.warn('[Auth] Session cookie present but session invalid/expired')
        }
        return null
      }
      return session.user.id
    } catch (err: any) {
      if (attempt === 0) {
        console.warn(`[Auth] getAuthUserId transient failure, retrying: ${err.message}`)
        await new Promise(r => setTimeout(r, 200))
        continue
      }
      console.error(`[Auth] getAuthUserId failed after retry: ${err.message}`)
      return null
    }
  }
  return null
}

/**
 * Verify that the authenticated principal can read the given workspace
 * (workspace-scoped membership; project guests do not qualify).
 * Returns the userId on success, or null if not a member / not authenticated.
 */
async function verifyWorkspaceMembership(c: any, workspaceId: string): Promise<string | null> {
  const auth = c.get('auth') as any
  const userId = auth?.userId
  if (!userId) return null
  const access = await getAccess(c, { workspaceId })
  return access.permissions.has('workspace:read') ? userId : null
}

/**
 * Verify that a user holds `permission` on a project.
 * Returns the project's workspaceId if access is granted, null otherwise.
 */
async function verifyProjectAccess(
  userId: string,
  projectId: string,
  permission: Permission = 'project:read',
): Promise<string | null> {
  const principal = { userId, via: 'session' as const }
  const access = await loadAccess(principal, { projectId })
  if (!access.exists) {
    console.warn(`[Auth] verifyProjectAccess: project ${projectId} not found`)
    return null
  }
  const decision = await decide(access, permission, principal, `verifyProjectAccess ${projectId}`)
  if (!decision.ok) {
    console.warn(`[Auth] verifyProjectAccess: user ${userId} lacks ${permission} on project ${projectId}`)
    return null
  }
  return access.workspaceId
}

/**
 * Get or create the RuntimeManager singleton.
 *
 * Configurable via environment variables:
 * - RUNTIME_MAX_COUNT: Maximum concurrent runtimes (default: preview + background pools + headroom,
 *   see resolveRuntimeMaxCount)
 * - RUNTIME_DOMAIN_SUFFIX: Domain suffix for URLs (default: localhost)
 * - WORKSPACES_DIR: Directory containing project workspaces (default: PROJECT_ROOT/workspaces)
 */
function getRuntimeManager(): IRuntimeManager {
  if (!runtimeManager) {
    const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
    const maxRuntimes = resolveRuntimeMaxCount()
    runtimeManager = createRuntimeManager({
      maxRuntimes,
      domainSuffix: process.env.RUNTIME_DOMAIN_SUFFIX || 'localhost',
      workspacesDir,
      templateDir: '_template',
    })
    // Install as the module-level singleton in lib/runtime so the
    // fallback path in resolve-pod-url.ts (and any other consumer that
    // imports `getRuntimeManager` from `./lib/runtime/index`) resolves
    // to this same instance. Without this, the fallback creates a
    // second RuntimeManager whose constructor's cleanupStaleProcesses()
    // SIGKILLs the still-starting Vite child this manager just spawned.
    // See lib/runtime/manager.ts:setRuntimeManager for the full
    // rationale.
    setRuntimeManager(runtimeManager as ReturnType<typeof createRuntimeManager>)
    console.log('[Runtime] RuntimeManager initialized:', {
      portRange: '37100-37900 (random)',
      maxRuntimes,
      domainSuffix: process.env.RUNTIME_DOMAIN_SUFFIX || 'localhost',
      workspacesDir,
    })
  }
  return runtimeManager
}

/**
 * Parse a data URL to extract mediaType and base64 data.
 * Example: "data:image/png;base64,iVBORw0..." -> { mediaType: "image/png", base64Data: "iVBORw0..." }
 *
 * task-api-convert-images: Helper for image part conversion
 */
function parseDataUrl(dataUrl: string): { mimeType: string; base64Data: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (!match) return null
  return { mimeType: match[1], base64Data: match[2] }
}

/**
 * Convert UIMessage format (from @ai-sdk/react v3) to ModelMessage format (for streamText).
 *
 * UIMessage uses `parts` array: { parts: [{ type: "text", text: "..." }], role, id }
 * ModelMessage uses `content` string or array: { role, content: "..." | Array<TextPart | ImagePart> }
 *
 * chat-session-sync-fix: Required because v3 sendMessage() sends UIMessage format,
 * but streamText() expects ModelMessage format.
 *
 * task-api-convert-images: Extended to handle file parts with image mediaTypes.
 * File parts with image/* mediaType are converted to ImagePart format for Claude API.
 */
function convertUIMessagesToModelMessages(messages: any[]): ModelMessage[] {
  return messages.map((msg) => {
    // If message already has content string (ModelMessage format), pass through
    if (typeof msg.content === 'string') {
      return { role: msg.role, content: msg.content }
    }

    // If message has parts array (UIMessage format), process all part types
    if (Array.isArray(msg.parts)) {
      const contentParts: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; image: string; mediaType: string }
        | { type: 'file'; data: string; mediaType: string }
      > = []

      for (const part of msg.parts) {
        if (part.type === 'text' && part.text) {
          contentParts.push({ type: 'text', text: part.text })
        } else if (part.type === 'file' && part.url) {
          const parsed = parseDataUrl(part.url)
          if (!parsed) continue

          if (part.mediaType?.startsWith('image/')) {
            contentParts.push({
              type: 'image',
              image: parsed.base64Data,
              mediaType: parsed.mimeType,
            })
          } else {
            contentParts.push({
              type: 'file',
              data: parsed.base64Data,
              mediaType: parsed.mimeType,
            })
          }
        }
      }

      // If we only have text parts, return as simple string (backward compatible)
      if (contentParts.length === 1 && contentParts[0].type === 'text') {
        return { role: msg.role, content: contentParts[0].text }
      }

      // If we have mixed content (text + images/files), return as array
      if (contentParts.length > 0) {
        return { role: msg.role, content: contentParts }
      }

      // Fallback: empty content
      return { role: msg.role, content: '' }
    }

    // Fallback: return as-is (may fail validation, but better than silent data loss)
    return { role: msg.role, content: msg.content ?? '' }
  })
}

// Port configuration from environment (supports multi-worktree isolation)
const API_PORT = parseInt(process.env.API_PORT || '8002', 10)
const VITE_PORT = parseInt(process.env.VITE_PORT || '3000', 10)

// Frontend URL resolution (used for Stripe redirects, etc.) lives in
// `./lib/cloud-urls` so cli-auth, marketplace, and the rest of the
// codebase share one definition.

// Compute project root from this file's location
// This file is at: apps/api/src/server.ts
// Project root is 3 levels up
const __filename = fileURLToPath(import.meta.url)
const PROJECT_ROOT = resolve(__filename, '../../../../')

// Get workspaces directory for project-scoped operations
const WORKSPACES_DIR = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')

const app = new Hono()


type ShogoIdeChatBody = {
  projectId?: string
  workspaceFolders?: unknown
  ide?: { workspaceFolders?: unknown }
  ideContext?: { workspaceFolders?: unknown }
}

function extractShogoIdeWorkspacePath(body: ShogoIdeChatBody): string | null {
  const sources = [body.ideContext?.workspaceFolders, body.ide?.workspaceFolders, body.workspaceFolders]
  for (const source of sources) {
    if (!Array.isArray(source) || source.length === 0) continue
    const first = source[0] as any
    if (typeof first === 'string' && first.trim()) return first.replace(/^file:\/\//, '')
    if (typeof first?.fsPath === 'string' && first.fsPath.trim()) return first.fsPath
    if (typeof first?.uri === 'string' && first.uri.startsWith('file://')) return first.uri.replace(/^file:\/\//, '')
  }
  return null
}

async function resolveShogoIdeProjectId(body: ShogoIdeChatBody): Promise<string | null> {
  if (typeof body.projectId === 'string' && body.projectId.trim()) {
    const project = await prisma.project.findUnique({ where: { id: body.projectId }, select: { id: true } })
    if (project) return project.id
  }

  const workspacePath = extractShogoIdeWorkspacePath(body)
  if (!workspacePath) return null

  let realWorkspacePath: string
  try {
    realWorkspacePath = realpathSync(workspacePath)
  } catch {
    realWorkspacePath = resolve(workspacePath)
  }

  const folder = await prisma.projectFolder.findFirst({
    where: { path: realWorkspacePath },
    select: { projectId: true },
    orderBy: { lastOpenedAt: 'desc' },
  })
  if (folder?.projectId) return folder.projectId

  const pathParts = realWorkspacePath.split(/[\\/]+/).filter(Boolean)
  const basename = pathParts[pathParts.length - 1]
  if (basename) {
    const project = await prisma.project.findUnique({ where: { id: basename }, select: { id: true } }).catch(() => null)
    if (project) return project.id
  }

  for (let current = realWorkspacePath; current && current !== '/'; current = resolve(current, '..')) {
    const projectJsonPath = join(current, '.shogo', 'project.json')
    if (!existsSync(projectJsonPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(projectJsonPath, 'utf8')) as { projectId?: unknown }
      if (typeof parsed.projectId !== 'string' || !parsed.projectId) continue
      const project = await prisma.project.findUnique({ where: { id: parsed.projectId }, select: { id: true } })
      if (project) return project.id
    } catch {
      return null
    }
  }

  return null
}

const handleShogoIdeAgentChat = async (c: Context) => {
  if (process.env.SHOGO_LOCAL_MODE !== 'true') {
    return c.json({ error: 'Shogo IDE agent chat is only available in local Desktop mode.' }, 404)
  }

  const bodyText = await c.req.text()
  let body: ShogoIdeChatBody = {}
  try {
    body = bodyText ? JSON.parse(bodyText) : {}
  } catch {
    return c.json({ error: 'invalid_json' }, 400)
  }

  const projectId = await resolveShogoIdeProjectId(body)
  if (!projectId) {
    return c.json({
      error: 'Shogo IDE could not resolve this folder to a local Shogo project. Open the folder from Shogo Desktop once, then retry chat from the IDE.',
    }, 412)
  }

  const router = projectChatRoutes({ runtimeManager: getRuntimeManager() })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/chat`
  const headers = new Headers(c.req.raw.headers)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return router.fetch(new Request(url.toString(), {
    method: 'POST',
    headers,
    body: bodyText,
    signal: c.req.raw.signal,
  }))
}

app.post('/agent/chat', handleShogoIdeAgentChat)
app.post('/api/agent/chat', handleShogoIdeAgentChat)

// OpenTelemetry tracing — must be first middleware so all requests get spans
app.use('*', tracingMiddleware)

// Canvas HTML is loaded in an iframe from a different port — strip framing
// restrictions. Registered before secureHeaders so it wraps it and can remove
// headers on the way back out of the middleware onion.
app.use('/api/projects/:projectId/agent-proxy/canvas/*', async (c, next) => {
  await next()
  c.res.headers.delete('X-Frame-Options')
  c.res.headers.delete('Cross-Origin-Opener-Policy')
})

// The preview render proxy (below) serves a project's live preview, which the
// Studio embeds in an iframe from a different origin than the *.preview.<base>
// subdomain. secureHeaders() below adds `X-Frame-Options: SAMEORIGIN` to every
// response; strip it (and COOP) on the way out for this route so the iframe is
// allowed. Registered before secureHeaders so it wraps it. (The render handler
// separately drops the RUNTIME's own framing headers.)
const previewFrameStrip = async (c: any, next: any) => {
  await next()
  c.res.headers.delete('X-Frame-Options')
  c.res.headers.delete('Cross-Origin-Opener-Policy')
}
app.use('/api/preview/:projectId/render', previewFrameStrip)
app.use('/api/preview/:projectId/render/*', previewFrameStrip)
// Per-port public preview (Phase 3) is embedded the same way — apply the same
// frame-header relaxation so it isn't blocked as SAMEORIGIN by default.
app.use('/api/preview/:projectId/ports/:port/render', previewFrameStrip)
app.use('/api/preview/:projectId/ports/:port/render/*', previewFrameStrip)

// The slides viewer is framed by every file host, and on desktop the app and
// the API are different origins (app :8081, API :8002), so SAMEORIGIN would
// block it there while cloud (same origin) never noticed. Strip the framing
// headers on the way out of secureHeaders, the same way the preview proxy
// does (SHO-426).
for (const viewerPath of ['/api/viewers/slides', '/api/viewers/document']) {
  app.use(viewerPath, async (c, next) => {
    await next()
    c.res.headers.delete('X-Frame-Options')
    c.res.headers.delete('Cross-Origin-Opener-Policy')
  })
}

// Security headers — X-Content-Type-Options, X-Frame-Options, etc.
app.use('*', secureHeaders({
  xFrameOptions: 'SAMEORIGIN',
  xContentTypeOptions: 'nosniff',
  referrerPolicy: 'strict-origin-when-cross-origin',
  crossOriginOpenerPolicy: 'same-origin-allow-popups',
  crossOriginResourcePolicy: 'cross-origin',
}))

// Global request body size limit.
// Set to 500 MB to match the largest legitimate upload on any route — Pro+
// project import bundles (see MAX_TOTAL_SIZE_PRO in
// routes/project-export-import.ts). This middleware runs before any route, so
// it must permit the largest tier's bundle; per-route logic enforces tighter,
// plan-gated caps (e.g. Free/Basic imports are limited to 50 MB).
app.use('*', bodyLimit({ maxSize: 500 * 1024 * 1024 }))

// =============================================================================
// Global Error Handling
// =============================================================================
// Hono-level error handler: catches unhandled errors in route handlers and
// returns a structured JSON response instead of crashing the Bun process.
//
// IMPORTANT: HTTPException must be passed through (not swallowed as 500).
// Framework middlewares — hono/csrf, hono/jwt, validators, the body-limit
// middleware, etc. — signal client errors by throwing HTTPException with a
// specific status (typically 401/403/413/422). Hono would normally call
// `.getResponse()` on those automatically, but when we register `app.onError`
// it takes precedence and would otherwise convert a clean 403 into a
// confusing 500 with an empty body. That bug masked the csrf-blocks-DELETE
// issue for a long time; route every HTTPException through `getResponse()`
// so the original status + body reach the client unmodified.
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return err.getResponse()
  }
  if (err instanceof RuntimeNotInHomeRegionError) {
    console.warn(`[API] ${c.req.method} ${c.req.path}: ${err.message}`)
    return runtimeNotInHomeRegionResponse(c, err)
  }
  console.error(`[API] Unhandled route error on ${c.req.method} ${c.req.path}:`, err.message)
  // Don't expose internal error details in production
  const isProduction = process.env.NODE_ENV === 'production'
  return c.json({
    error: {
      code: 'internal_error',
      message: isProduction ? 'An internal error occurred' : err.message,
    },
  }, 500)
})

// Process-level handlers: catch unhandled promise rejections and uncaught
// exceptions that escape Hono's error boundary. Log them instead of crashing.
// Shared with the desktop composer, which had none of these until SHO-482.
installProcessErrorHandlers('API')

// CORS origins from environment - supports comma-separated list
// Defaults to localhost for development
const getAllowedOrigins = (): string[] => {
  const envOrigins = process.env.ALLOWED_ORIGINS
  if (envOrigins) {
    return envOrigins.split(',').map(o => o.trim())
  }
  // Default: localhost on any port (dev mode) - allows playwright and vite
  return [`http://localhost:${VITE_PORT}`, 'http://localhost:*']
}

// Enable CORS for development and production
const allowedOrigins = getAllowedOrigins()
// A user-app proxy request may only be served on behalf of an edge Worker.
// Refused here, before any CORS or CSRF answer, so a request that is not
// edge-authenticated gets exactly the body an unknown route does and learns
// nothing about the route existing.
// The desktop instance-tunnel host routes every path to these pods; it serves
// the tunnel WebSocket only (SEC-36).
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (!allowOnInstanceTunnelHost(path, c.req.header('host'))) {
    return c.text('404 Not Found', 404)
  }
  return next()
})
app.use('/api/*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (!allowUserAppProxyRequest(path, c.req.raw.headers)) {
    return c.text('404 Not Found', 404)
  }
  return next()
})
const apiCors = cors({
  origin: (origin, c) => {
    // Webchat widget requests come from external websites — allow any origin
    const reqPath = new URL(c.req.url).pathname
    if (/\/api\/projects\/[^/]+\/agent-proxy\/agent\/channels\/webchat\//.test(reqPath)) {
      return origin || '*'
    }
    // A public preview is the user's app, called from its own preview host or
    // from any site that posts to it (e.g. a signup form on the user's domain).
    // Only once the edge secret exists, and only for a request that carried it:
    // before that, and for a direct call on a Studio host, keep the Studio
    // answer the proxy has always given.
    if (isPublicPreviewRenderPath(reqPath) && !isNonEdgeUserAppProxyRequest(c.req.raw.headers)) {
      return origin || '*'
    }
    // Allow requests with no origin (mobile apps, curl, React Native on Android/iOS)
    if (!origin) return `http://localhost:${VITE_PORT}`
    // Dev/local: localhost, custom schemes and LAN devices; `null` only on a
    // local API (SEC-3).
    if (isDevOriginAllowed(origin)) return origin
    // Check if origin is in allowed list
    return allowedOrigins.includes(origin) ? origin : allowedOrigins[0]
  },
  credentials: true,
  exposeHeaders: ['Content-Disposition'],
})
app.use('/*', (c, next) => {
  const path = new URL(c.req.url).pathname
  // A published app answers CORS itself — but only when the call came through
  // the edge Worker, or before the edge secret exists at all. A direct call on a
  // Studio host keeps the API's answer.
  if (isPublishedApiProxyPath(path) && !isNonEdgeUserAppProxyRequest(c.req.raw.headers)) return next()
  return apiCors(c, next)
})

// CSRF protection — validates Origin header on state-changing requests (POST/PUT/PATCH/DELETE).
// Skips webhook and internal endpoints that use their own auth (signatures, tokens).
//
// Hono's csrf middleware has a sharp edge: when `Origin` is undefined it
// short-circuits to "deny" before ever calling our `origin` handler (see
// node_modules/hono/.../csrf/index.js isAllowedOrigin:
// `if (origin === undefined) return false`). That means the
// `if (!origin) return true` below was dead code from inside the csrf options
// alone. The wrapper middleware further down implements that fall-through
// explicitly so server-to-server callers, the mobile app (React Native fetch
// doesn't set Origin), curl, and provider webhooks reach the route handler.
const csrfMiddleware = csrf({
  origin: (origin, c) => {
    const csrfPath = new URL(c.req.url).pathname
    if (/\/api\/projects\/[^/]+\/agent-proxy\/agent\/channels\/webchat\//.test(csrfPath)) {
      return true
    }
    // Hono never passes `undefined` here — the wrapper below handles that
    // case before we get called. Kept defensively in case of upstream changes.
    if (!origin) return true
    // The app's own origin, always (SHO-494). This handler replaces Hono's
    // default rule (`origin === new URL(c.req.url).origin`), so a form POST from
    // the API's own origin was refused whenever that origin was not in
    // ALLOWED_ORIGINS — a self-host, a preview pod, a plain IP — and a channel
    // attachment upload answered 403 "Forbidden" before its bytes were read. The
    // URL's origin comes from the Host header, which a browser cannot forge, so
    // a cross-site page still fails: its Origin is its own domain.
    if (origin === new URL(c.req.url).origin) return true
    if (isDevOriginAllowed(origin)) return true
    return allowedOrigins.includes(origin)
  },
})

app.use('/api/*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  // Provider webhooks authenticate by signature, not Origin. Hono's csrf
  // middleware would reject them for missing Origin on form POSTs.
  if (
    path === '/api/voice/elevenlabs/webhook' ||
    path.startsWith('/api/voice/twilio/status/')
  ) {
    return next()
  }
  // A user's app behind the preview / published proxy owns its own CSRF
  // policy; the Studio origin allow-list would reject the app's own forms.
  // The exception holds for an edge-authenticated request, and for every
  // request until the edge secret exists — the Workers start sending it on the
  // terraform apply, which lands after this image.
  if (isUserAppProxyPath(path) && !isNonEdgeUserAppProxyRequest(c.req.raw.headers)) {
    return next()
  }
  // Requests with no Origin AND no Referer cannot have been triggered by a
  // browser cross-origin attack — they're from non-browser clients (mobile
  // app, server-to-server callers, curl/CLI tools, the desktop app's main
  // process). Authentication for these is handled downstream by the auth
  // middleware (session cookie, runtime token, or API key). Skipping csrf
  // for them mirrors the intent of `if (!origin) return true` in the csrf
  // options above, which hono's middleware silently ignores.
  if (!c.req.header('origin') && !c.req.header('referer')) {
    return next()
  }
  return csrfMiddleware(c, next)
})

// Rate limiting — applied per-route group for different thresholds.
// Defaults can be overridden via RATE_LIMIT_*_MAX and RATE_LIMIT_*_WINDOW_MS env vars.
app.use('/api/auth/*', rateLimiter('auth', { max: Number(process.env.RATE_LIMIT_AUTH_MAX) || 60, windowMs: Number(process.env.RATE_LIMIT_AUTH_WINDOW_MS) || 60_000 }))
app.use('/api/webhooks/*', rateLimiter('webhooks', { max: Number(process.env.RATE_LIMIT_WEBHOOKS_MAX) || 90, windowMs: Number(process.env.RATE_LIMIT_WEBHOOKS_WINDOW_MS) || 60_000 }))
app.use('/api/*', rateLimiter('global', {
  max: Number(process.env.RATE_LIMIT_GLOBAL_MAX) || 600,
  windowMs: Number(process.env.RATE_LIMIT_GLOBAL_WINDOW_MS) || 60_000,
  skipPrefixes: ['/api/ai/', '/api/v1/', '/api/internal/', '/api/health', '/api/warm-pool/status'],
}))

// Origin edge authentication (SHO-757): a Studio/API-host request must carry
// the `x-shogo-edge-auth` header our Cloudflare zone stamps, so a request that
// bypassed our zone (someone else's Cloudflare account pointed at the origin
// IP) is refused before it reaches a route. Inert until
// SHOGO_EDGE_ORIGIN_MODE is `report`/`enforce` and the secret is set.
app.use('/api/*', edgeOriginGate)
// The admin surface is only reachable on its canonical path — a percent-encoded
// or de-duplicated variant must not slip past the WAF's `/api/admin*` IP rule
// into a route Hono decodes into `/api/admin/...`.
app.use('/api/*', rejectObfuscatedAdminPath)

// Auth middleware — extract session for ALL /api/* routes so c.get('auth') is
// always populated, then require authentication except for known public paths.
app.use('/api/*', authMiddleware)
app.use('/api/*', apiAuthGate)
app.use('/api/projects/:projectId/*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  if (isAllowedUnauthWebchatProxyPath(path)) {
    return next()
  }
  if (isPublicChannelIngressPath(path)) {
    return next()
  }
  if (isTokenGatedThumbnailPath(path)) {
    return next()
  }
  // Heartbeat sync uses runtime-token auth (called by the agent runtime)
  if (isHeartbeatSyncPath(path)) {
    return next()
  }
  // Reserved top-level endpoints under /api/projects/* (e.g. /import) are
  // not project-scoped; let them fall through to their real handlers
  // instead of being 404'd by requireProjectAccess treating the reserved
  // word as a :projectId.
  if (isProjectReservedTopLevelPath(path)) {
    return next()
  }
  return requireProjectAccess(c, next)
})

// A project's runtime lives only in its workspace's home region; serve every
// project request there instead of booting a second runtime with a stale tree.
app.use('/api/projects/:projectId/*', pinProjectRoutesToHomeRegion({ skip: isProjectReservedTopLevelPath }))

// Home-region write router: proxy workspace-scoped mutations to the region that
// owns the workspace so tenant data is only ever written in one place (keeps
// active-active logical replication conflict-free). No-op unless
// HOME_REGION_ROUTING=shadow|enforce. Registered after requireProjectAccess so
// project routes have already cached c.get('workspaceId').
app.use('/api/*', homeRegionWriteProxy)

// The origin a workspace's runtime — and the terminal/port/preview WebSocket
// bridges in front of it — is actually reachable on.
//
// Those bridges are upgraded before Hono, so they cannot be proxied to the home
// region: a client that connected to the wrong region gets a typed 409 and has
// to reconnect elsewhere, and it can only learn "elsewhere" over a path that CAN
// be pinned. This route is under the blanket project pin above, so the request
// is served by the home region and that region's own origin is the answer (the
// explicit peer branch covers a pin that was skipped).
app.get('/api/projects/:projectId/runtime-origin', async (c) => {
  const workspaceId = c.get('workspaceId') as string | undefined
  const homeRegion = workspaceId ? await getWorkspaceHomeRegion(workspaceId).catch(() => null) : null
  const origin = runtimeOriginFor(homeRegion, {
    region: RAW_REGION_ID,
    selfOrigin: bucketApiOrigin(),
    peerUrl: (id) => getPeer(id)?.url,
  })
  return c.json({ origin })
})

// Better Auth handler - mounted BEFORE other /api/* routes
// Handles all authentication endpoints: sign-up, sign-in, sign-out, session, OAuth callbacks, etc.
// learn.shogo.ai (see routes/learn.ts). `getSession` is shared with the auth
// wrapper below, which keeps the learn cookie in step with the Studio session.
const learnDeps: LearnRoutesDeps = {
  getSession: async (headers) => {
    const s = await auth.api.getSession({ headers })
    return s?.user && s?.session ? { userId: s.user.id, sessionId: s.session.id } : null
  },
  isSessionLive: async (sessionId, userId) => {
    const row = await prisma.session.findUnique({ where: { id: sessionId }, select: { userId: true, expiresAt: true } })
    return !!row && row.userId === userId && row.expiresAt.getTime() > Date.now()
  },
  getUser: (userId) => prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, image: true } }),
  getWorkspaceIds: async (userId) => {
    const rows = await prisma.member.findMany({ where: { userId, workspaceId: { not: null } }, select: { workspaceId: true } })
    return [...new Set(rows.map((r) => r.workspaceId as string))]
  },
  getEffectivePlanId: (workspaceId) =>
    typeof billingService.getEffectivePlanId === 'function' ? billingService.getEffectivePlanId(workspaceId) : Promise.resolve('free'),
  getEnrollments: (userId, workspaceIds) =>
    prisma.courseEnrollment.findMany({
      where: { status: 'active', OR: [{ userId }, { workspaceId: { in: workspaceIds } }] },
      select: { courseId: true, progress: true, completedAt: true },
    }),
  takeRateLimit,
  generateCoachReply: generateLearnCoachReply,
  listCompletions: (userId) =>
    prisma.learnLessonCompletion.findMany({
      where: { userId },
      select: { courseId: true, lessonId: true, day: true, completedAt: true },
    }),
  recordCompletions: async (userId, rows) => {
    if (!rows.length) return 0
    const existing = await prisma.learnLessonCompletion.findMany({
      where: { userId, OR: rows.map((r) => ({ courseId: r.courseId, lessonId: r.lessonId })) },
      select: { courseId: true, lessonId: true },
    })
    const have = new Set(existing.map((e) => `${e.courseId}/${e.lessonId}`))
    let added = 0
    for (const r of rows) {
      if (have.has(`${r.courseId}/${r.lessonId}`)) continue
      try {
        await prisma.learnLessonCompletion.create({ data: { userId, courseId: r.courseId, lessonId: r.lessonId, day: r.day } })
        added++
      } catch (err: any) {
        // A concurrent request recorded it first; the unique key keeps one row.
        if (err?.code !== 'P2002') throw err
      }
    }
    return added
  },
  listBadges: (userId) => prisma.learnBadge.findMany({ where: { userId }, select: { badgeId: true, earnedAt: true } }),
  awardBadges: async (userId, badgeIds) => {
    for (const badgeId of badgeIds) {
      try {
        await prisma.learnBadge.create({ data: { userId, badgeId } })
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err
      }
    }
  },
  getLevelEvidence: async (userId, workspaceIds) => {
    const [publishedApps, agentCards] = await Promise.all([
      prisma.project.count({ where: { createdBy: userId, publishedAt: { not: null }, workspaceId: { in: workspaceIds } } }),
      prisma.workItem.findMany({
        where: {
          workspaceId: { in: workspaceIds },
          completedAt: { not: null },
          assigneeAgentRef: { not: null },
          OR: [{ createdById: userId }, { board: { createdById: userId } }],
        },
        select: { assigneeAgentRef: true },
        take: 5000,
      }),
    ])
    return {
      publishedApps,
      agentCardsDone: agentCards.length,
      agentsWithDoneCards: new Set(agentCards.map((w) => w.assigneeAgentRef)).size,
    }
  },
  frontendUrl: getFrontendUrl,
  /**
   * LinkedIn share rewards (SHO-573). The offer is off unless an admin turns the
   * `learn.rewards_enabled` setting on *and* the LinkedIn app's keys are set, so
   * staging can ship this dark and be switched on without a deploy.
   */
  rewards: {
    isEnabled: () => learnRewardsEnabled(),
    getLearner: async (userId) => {
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, emailVerified: true } })
      return user ? { id: user.id, emailVerified: !!user.emailVerified } : null
    },
    creditWorkspaceId: findSignupCreditWorkspaceId,
    trustHold: (workspaceId, userId) => getBillingWorkspaceTrustHold(workspaceId, userId),
    findReward: (userId, courseId) =>
      prisma.learnReward.findUnique({ where: { userId_courseId: { userId, courseId } } }) as any,
    findRewardByMember: (linkedinMemberHash, courseId) =>
      prisma.learnReward.findUnique({ where: { linkedinMemberHash_courseId: { linkedinMemberHash, courseId } } }) as any,
    listRewards: (userId) => prisma.learnReward.findMany({ where: { userId } }) as any,
    grantReward: async (input) => {
      // The reward row and its credit are home-region owned (SHO-639): this runs
      // the write here only when this region is the wallet's home region, and
      // otherwise forwards it. It never falls back to a local write, so a
      // forwarding failure surfaces as grant_failed rather than a second copy.
      const reply = await runInCreditHomeRegion<LearnRewardGrantReply>(
        input.workspaceId,
        'learn_reward',
        { reward: input },
        () => grantLearnRewardLocal(input),
      )
      // The reply crosses the wire with ISO dates; hand the callback real ones.
      return {
        reward: { ...reply.reward, createdAt: new Date(reply.reward.createdAt) },
        created: reply.created,
      }
    },
    thumbnail: async (courseId) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), LINKEDIN_TIMEOUT_MS)
      try {
        const res = await fetch(learnRewardThumbnailUrl(learnSiteOrigin(), courseId), { signal: controller.signal })
        if (!res.ok) return null
        return new Uint8Array(await res.arrayBuffer())
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    },
    linkedin: linkedinConfigured()
      ? createLinkedInShareApi({
          clientId: String(process.env.LINKEDIN_CLIENT_ID),
          clientSecret: String(process.env.LINKEDIN_CLIENT_SECRET),
          redirectUri: String(process.env.LINKEDIN_REDIRECT_URI),
        })
      : unconfiguredLinkedInShareApi(),
    log: (event, detail) => console.log(`[LearnReward] ${event} ${JSON.stringify(detail)}`),
  },
}

app.on(['GET', 'POST'], '/api/auth/*', async (c) => withLearnCookie(c.req.raw, toNativeAuthHandback(await auth.handler(c.req.raw)), learnDeps))

// Health check — includes Redis status for multi-pod deployments.
// When tunnel-redis is in a degraded state (init completed but publisher
// is null in non-local mode) we return 503 so Knative/K8s drain this pod
// out of the LB rotation instead of serving 503s on remote-control.
const healthHandler = async (c: any) => {
  const redis = await checkRedisHealth()
  const degraded = isTunnelRedisDegraded()
  if (!redis.healthy) {
    console.warn('[Health] Redis unhealthy:', redis.error)
  }
  // Resolved on the first request and refreshed on a slow interval, so a probe
  // never waits on a bucket. NOT part of `ok`: see lib/health-payload. The
  // deploy gate asks for `?storage=refresh` so its verdict is authoritative.
  const storage = await storageHealth({ force: c.req.query('storage') === 'refresh' })
  const body = buildHealthPayload({
    redis,
    degraded,
    storage,
    // The release this pod runs. Deploys fail their rollout gate on 0.0.0, so
    // admin analytics can always compare installs against the deployed tag.
    version: deployedAppVersionOrUnknown(),
  })
  return c.json(body, body.ok ? 200 : 503)
}
app.get('/api/health', healthHandler)
app.get('/health', healthHandler)

// Version endpoint for frontend update detection
app.get('/api/version', (c) => c.json({
  version: deployedAppVersionOrUnknown(),
  buildHash: process.env.BUILD_HASH || 'dev',
}))

// OAuth callback for Composio integrations — registered before auth middleware
// so the page is always reachable (the browser has no session cookie).
app.get('/api/integrations/callback', (c) => {
  const callbackStatus = c.req.query('status') || 'success'
  const redirectParam = c.req.query('redirect')
  const ok = callbackStatus === 'success'

  console.info('[OAuth callback]', { status: callbackStatus, redirect: redirectParam ? '(present)' : '(none)' })

  // --- Determine redirect strategy ---
  // Custom schemes (shogo://, exp://) must use a JavaScript redirect so that
  // openAuthSessionAsync can intercept the navigation within the Custom Tab.
  // A 302 causes the OS to open the app via intent, bypassing the auth session.
  const isNativeRedirect = redirectParam
    && (redirectParam.startsWith('shogo://') || redirectParam.startsWith('exp://'))

  // Web redirect: validate same-origin to prevent open-redirect attacks.
  // Allowed origins: BETTER_AUTH_URL / API_URL / APP_URL env vars.
  let isWebRedirect = false
  if (redirectParam && !isNativeRedirect && (redirectParam.startsWith('http://') || redirectParam.startsWith('https://'))) {
    try {
      const redirectOrigin = new URL(redirectParam).origin
      const allowedOrigins = [
        process.env.BETTER_AUTH_URL,
        process.env.API_URL,
        process.env.APP_URL,
        process.env.EXPO_PUBLIC_API_URL,
      ]
        .filter(Boolean)
        .map((u) => { try { return new URL(u!).origin } catch { return null } })
        .filter(Boolean)
      // In production, API and app share the same origin (nginx proxy).
      // Also allow the request's own origin as a fallback.
      const requestOrigin = `${c.req.header('x-forwarded-proto') || 'https'}://${c.req.header('host')}`
      allowedOrigins.push(requestOrigin)
      isWebRedirect = allowedOrigins.includes(redirectOrigin)
      if (!isWebRedirect) {
        console.warn('[OAuth callback] Rejected web redirect to untrusted origin:', redirectOrigin)
      }
    } catch {
      console.warn('[OAuth callback] Invalid redirect URL:', redirectParam)
    }
  }

  const isAllowedRedirect = isNativeRedirect || isWebRedirect

  // For web redirects, use HTTP 302 (works in all browsers, no JS required).
  // For native redirects, use JS so openAuthSessionAsync can intercept.
  if (ok && isWebRedirect) {
    return c.redirect(redirectParam!, 302)
  }

  const redirectScript = ok && isNativeRedirect
    ? `window.location.href = ${JSON.stringify(redirectParam)};`
    : ''

  const successMessage = ok && isAllowedRedirect
    ? `<p>Redirecting back to Shogo...</p>
       <p style="margin-top:1rem"><a href="${redirectParam}" style="color:#4F46E5;text-decoration:underline">Tap here if you are not redirected</a></p>`
    : `<p>${ok ? 'You can close this window.' : 'Please close this window and try again.'}</p>`

  const html = `<!DOCTYPE html>
<html><head><style>
  body { font-family: -apple-system, system-ui, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #fafafa; color: #333; }
  .card { text-align: center; padding: 2rem; }
  .icon { font-size: 3rem; margin-bottom: 0.5rem; }
  p { font-size: 0.9rem; color: #666; }
  a { color: #4F46E5; text-decoration: underline; }
</style></head><body>
  <div class="card">
    <div class="icon">${ok ? '✅' : '❌'}</div>
    <h3>${ok ? 'Connected!' : 'Connection failed'}</h3>
    ${successMessage}
  </div>
  <script>${redirectScript}${ok && !redirectScript ? 'setTimeout(function(){ window.close(); }, 1500);' : ''}</script>
</body></html>`
  return c.html(html)
})

// Office viewer pages: static sandboxed documents every file host frames
// to render office files (slides SHO-426, documents SHO-467). Same code for
// cloud and desktop so the two can never drift.
app.route('/api/viewers', slidesViewerRoutes())
app.route('/api/viewers', documentViewerRoutes())

// Platform config (tells frontend about local mode, enabled features, etc.)
app.get('/api/config', async (c) => {
  const localMode = process.env.SHOGO_LOCAL_MODE === 'true'
  let needsSetup = false
  const hasShogоApiKey = !!process.env.SHOGO_API_KEY
  if (localMode) {
    const userCount = await prisma.user.count()
    const hasAnthropicKey = !!process.env.ANTHROPIC_API_KEY
    const hasLocalLlm = !!process.env.LOCAL_LLM_BASE_URL
    needsSetup = userCount === 0 || (!hasAnthropicKey && !hasLocalLlm && !hasShogоApiKey)
  }

  // Defaults (backward-compatible with the previous hardcoded values).
  const featureDefaults = {
    billing: !localMode,
    admin: !localMode,
    oauth: !localMode,
    analytics: true,
    publishing: !localMode,
    marketplace: true,
    ezMode: true,
    ezModeVoiceProvider: defaultEzModeVoiceProvider(),
    phoneChannel: !localMode,
    // Companion-shell rollout kill switch: personal workspaces render the
    // simplified Muse/Grok-style companion shell (see `workspaceExperience`)
    // whenever this is true. Defaults on; a super-admin can flip it off
    // instance-wide without a deploy if the rollout needs to pause.
    personalShell: true,
    // Workspace runtimes are separately gated. Keep both redesigned shells
    // off in hosted environments until that runtime and the relevant QA lane
    // have been explicitly enabled; local design work stays opt-in by default.
    agentShell: localMode,
    mobileAgentShell: localMode,
    // Kill switch: a super-admin can turn boards off instance-wide without a deploy.
    workBoards: true,
    // True when WHATSAPP_META_APP_ID/SECRET/ES_CONFIG_ID are set (cloud) or the
    // user is signed in to Shogo Cloud (desktop — the real check is on cloud).
    whatsappEmbeddedSignup: whatsappEmbeddedSignupFeatureFlag(localMode),
  }

  // Super-admin overrides from PlatformSetting (absence = use default).
  let overrides: Record<string, boolean> = {}
  let ezModeVoiceProviderOverride: EzModeVoiceProvider | undefined
  try {
    const rows = await prisma.platformSetting.findMany({
      where: {
        key: {
          in: [
            'feature.marketplace',
            'feature.ez_mode',
            'feature.ez_mode_voice_provider',
            'feature.phone_channel',
            'feature.personal_shell',
            'feature.agent_shell',
            'feature.mobile_agent_shell',
            'feature.work_boards',
          ],
        },
      },
    })
    for (const row of rows) {
      const bool = row.value === 'true'
      if (row.key === 'feature.marketplace') overrides.marketplace = bool
      if (row.key === 'feature.ez_mode') overrides.ezMode = bool
      if (row.key === EZ_MODE_VOICE_PROVIDER_KEY && isEzModeVoiceProvider(row.value)) {
        ezModeVoiceProviderOverride = row.value
      }
      if (row.key === 'feature.phone_channel') overrides.phoneChannel = bool
      if (row.key === 'feature.personal_shell') overrides.personalShell = bool
      if (row.key === 'feature.agent_shell') overrides.agentShell = bool
      if (row.key === 'feature.mobile_agent_shell') overrides.mobileAgentShell = bool
      if (row.key === 'feature.work_boards') overrides.workBoards = bool
    }
  } catch (err) {
    console.error('[config] Failed to load feature flag overrides:', err)
  }

  return c.json({
    localMode,
    needsSetup,
    shogoKeyConnected: hasShogоApiKey,
    features: {
      ...featureDefaults,
      ...overrides,
      ...(ezModeVoiceProviderOverride
        ? { ezModeVoiceProvider: ezModeVoiceProviderOverride }
        : {}),
    },
  })
})

// Visible-models read endpoint — open to all callers (drives user-facing
// chat-input pickers). Returns the admin allowlist as stored, with `null`
// catalogIds meaning "all current-generation catalog models are visible".
//
// When this instance is a desktop signed in to a Shogo Cloud (and routing
// AI through it), the catalog is sourced from that cloud so changes a cloud
// super-admin makes to "Available Models" reflect here. Any failure falls
// back to the local DB read below.
//
// `?includeLive=true` is an internal passthrough for `fetchCloudVisibleModels`
// (a cloud-connected desktop syncing its picker from this cloud) — it is NOT
// meant for browser chat-picker callers, who never set it and therefore still
// get Live/realtime models filtered out here, same as before. Without honoring
// this param, the desktop's synced payload could never contain a `kind: 'live'`
// entry at all (this handler's default omits them), which made every Live
// session on a cloud-connected desktop fail `model_not_visible` regardless of
// entitlement — no amount of local-side id/kind matching could recover data
// this response never included in the first place.
app.get('/api/platform/visible-models', async (c) => {
  const includeLive = c.req.query('includeLive') === 'true'

  try {
    const fromCloud = await fetchCloudVisibleModels()
    if (fromCloud) {
      // `fetchCloudVisibleModels` always requests the upstream's superset
      // (see its doc comment) — re-apply this caller's own `includeLive`
      // intent before returning, so an intermediate node forwarding to a
      // further upstream cloud doesn't leak Live entries to a plain chat
      // picker just because its own upstream fetch happened to include them.
      return c.json({
        ...fromCloud,
        catalogModels: Array.isArray(fromCloud.catalogModels)
          ? fromCloud.catalogModels.filter(
              (entry: any) => includeLive || entry?.kind !== 'live',
            )
          : fromCloud.catalogModels,
      })
    }
  } catch {
    // unreachable cloud / parse error — fall through to local read
  }

  try {
    const payload = await resolvePlatformVisibleModels({ includeLive })
    return c.json(payload)
  } catch (err: any) {
    // Omit catalogModels entirely so clients fall back to their bundled
    // catalog rather than rendering an empty picker.
    return c.json({ catalogIds: null, openrouterModels: [] })
  }
})

// GET /api/platform/agent-model-defaults — cloud-authoritative model defaults
// for local instances connected with a Shogo device key. The response is
// workspace-scoped and already capped to the key holder's plan, so a local
// Auto router cannot select a model that this cloud workspace will reject.
app.get('/api/platform/agent-model-defaults', agentModelDefaultsRoute)

// ── Project attachments: attach / list / detach (Folders panel) ──────────────
// Mounted in BOTH cloud and local mode — the Folders panel shows project
// attachments on every surface, and the route carries its own workspace authz.
// Only the desktop-only *folder* picker (`/api/local/projects`) is mode-gated.
app.route('/api/projects', projectAttachmentRoutes())

// ── Local mode: folder / cloud-project pickers ──────────────────────────────
if (process.env.SHOGO_LOCAL_MODE === 'true') {
  // External / IDE-style folder projects (see apps/api/src/routes/local-projects.ts).
  // Mounted here because it shares the same "only makes sense in local mode"
  // trait as the rest of this block — the cloud build doesn't expose a folder picker.
  app.route('/api/local/projects', localProjectsRoutes())

  // Cloud-project picker + content sync (see routes/cloud-projects.ts).
  // Lets a cloud-signed-in desktop browse/open cloud projects; opening one
  // pulls its workspace files locally and watches for edits to push back.
  app.route('/api/local/cloud-projects', cloudProjectsRoutes())

  // Live-tail of the desktop's main.log, used by the mobile admin Logs page
  // (see routes/local-logs.ts).
  app.route('/api/local', localLogsRoutes())
}

// ── Local mode: auto-sign-in + API key management ───────────────────────────
if (process.env.SHOGO_LOCAL_MODE === 'true') {
  const localDb = prisma as any

  // Auto-sign-in: creates a session for the single local user without credentials.
  // Not gated by authMiddleware — this IS the auth mechanism for local mode.
  app.post('/api/local/auto-sign-in', async (c) => {
    try {
      const user = await prisma.user.findFirst()
      if (!user) {
        return c.json({ ok: false, error: 'No local user found. Server may still be initializing.' }, 503)
      }
      const storedPw = await localDb.localConfig.findUnique({ where: { key: 'local_user_password' } })
      if (!storedPw) {
        return c.json({ ok: false, error: 'Local user password not found in config.' }, 500)
      }
      const response = await auth.api.signInEmail({
        body: { email: user.email, password: storedPw.value },
        headers: c.req.raw.headers,
        asResponse: true,
      })
      return response
    } catch (err: any) {
      console.error('[LocalMode] Auto-sign-in failed:', err)
      return c.json({ ok: false, error: err?.message || String(err) }, 500)
    }
  })

  // Provider key registry — drives both /api/local/api-keys and the admin UI.
  // Add a new entry here to surface a new BYOK provider; the rest of the
  // pipeline (UI, env injection, allowlist) picks it up generically.
  const PROVIDER_KEYS = [
    { id: 'anthropic',  envKey: 'ANTHROPIC_API_KEY' },
    { id: 'openai',     envKey: 'OPENAI_API_KEY' },
    { id: 'google',     envKey: 'GOOGLE_API_KEY' },
    { id: 'openrouter', envKey: 'OPENROUTER_API_KEY' },
    { id: 'tripo',      envKey: 'TRIPO_API_KEY' },
    { id: 'higgsfield', envKey: 'HIGGSFIELD_API_KEY' },
  ] as const

  const PROVIDER_BY_ID: Map<string, string> = new Map(PROVIDER_KEYS.map((p) => [p.id, p.envKey]))
  const ALL_PROVIDER_ENV_KEYS = PROVIDER_KEYS.map((p) => p.envKey)

  // Legacy field-name aliases. The original PUT body used camelCase keys like
  // `anthropicApiKey`; we still accept these so older clients don't break.
  const LEGACY_BODY_ALIASES: Record<string, string> = {
    anthropicApiKey: 'anthropic',
    openaiApiKey:    'openai',
    googleApiKey:    'google',
  }

  app.get('/api/local/api-keys', async (c) => {
    try {
      const rows = await localDb.localConfig.findMany({
        where: { key: { in: ALL_PROVIDER_ENV_KEYS } },
      })
      const byEnvKey = new Map<string, string>((rows as any[]).map((r: any) => [r.key, r.value]))
      const keys: Record<string, string> = {}
      for (const provider of PROVIDER_KEYS) {
        const value = byEnvKey.get(provider.envKey)
        if (!value) continue
        keys[provider.id] = value.slice(0, 8) + '...' + value.slice(-4)
      }
      return c.json({ ok: true, keys })
    } catch {
      return c.json({ ok: true, keys: {} })
    }
  })

  app.put('/api/local/api-keys', async (c) => {
    const body = (await c.req.json<Record<string, string | null | undefined>>()) ?? {}

    // Normalise body to provider-id keys, accepting both the new shape
    // `{ anthropic: '...' }` and the legacy shape `{ anthropicApiKey: '...' }`.
    const updates = new Map<string, string | null>()
    for (const [field, value] of Object.entries(body)) {
      const providerId = LEGACY_BODY_ALIASES[field] ?? field
      if (!PROVIDER_BY_ID.has(providerId)) continue
      if (value === undefined) continue
      updates.set(providerId, value === '' ? null : value)
    }

    const ops: Promise<any>[] = []
    for (const [providerId, value] of updates) {
      const envKey = PROVIDER_BY_ID.get(providerId)!
      if (value) {
        ops.push(
          localDb.localConfig.upsert({
            where: { key: envKey },
            update: { value },
            create: { key: envKey, value },
          })
        )
        process.env[envKey] = value
      } else {
        ops.push(localDb.localConfig.deleteMany({ where: { key: envKey } }))
        delete process.env[envKey]
      }
    }
    await Promise.all(ops)

    return c.json({ ok: true })
  })

  // ── Local mode: LLM provider configuration ──────────────────────────────
  const LLM_CONFIG_KEYS = [
    'AI_MODE',
    'LOCAL_LLM_BASE_URL',
    'LOCAL_LLM_BASIC_MODEL',
    'LOCAL_LLM_ADVANCED_MODEL',
    'LOCAL_EMBEDDING_MODEL',
    'LOCAL_EMBEDDING_DIMENSIONS',
    'IMAGE_GEN_PROVIDER',
    'LOCAL_IMAGE_GEN_BASE_URL',
    'LOCAL_IMAGE_GEN_MODEL',
  ]

  app.get('/api/local/llm-config', async (c) => {
    try {
      const rows = await localDb.localConfig.findMany({
        where: { key: { in: LLM_CONFIG_KEYS } },
      })
      const config: Record<string, string> = {}
      for (const row of rows) config[row.key] = row.value
      return c.json({ ok: true, config })
    } catch {
      return c.json({ ok: true, config: {} })
    }
  })

  app.put('/api/local/llm-config', async (c) => {
    const body = await c.req.json<Record<string, string | null>>()
    const ops: Promise<any>[] = []
    for (const [key, value] of Object.entries(body)) {
      if (!LLM_CONFIG_KEYS.includes(key)) continue
      if (value) {
        ops.push(
          localDb.localConfig.upsert({
            where: { key },
            update: { value },
            create: { key, value },
          })
        )
        process.env[key] = value
      } else {
        ops.push(localDb.localConfig.deleteMany({ where: { key } }))
        delete process.env[key]
      }
    }
    await Promise.all(ops)
    return c.json({ ok: true })
  })

  // ── Local mode: OpenRouter model discovery ─────────────────────────────
  // Fetches the live OpenRouter catalog so the admin can curate which
  // OpenRouter models surface in the user-facing model picker. We pass the
  // stored OPENROUTER_API_KEY along — OpenRouter accepts unauth'd /models
  // calls but authenticated calls return user-specific availability and
  // the user's own pricing tier.
  app.get('/api/local/openrouter/models', async (c) => {
    const key = process.env.OPENROUTER_API_KEY
    const baseUrl = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '')
    try {
      const res = await fetch(`${baseUrl}/models`, {
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) {
        return c.json({ ok: false, error: `OpenRouter returned ${res.status}`, models: [] })
      }
      const data = await res.json() as {
        data?: Array<{
          id: string
          name?: string
          description?: string
          context_length?: number
          pricing?: {
            prompt?: string
            completion?: string
            input_cache_read?: string
            input_cache_write?: string
          }
        }>
      }
      // Normalize pricing strings ("0.00000014") to numbers and surface
      // the cache fields that the eval cost calculator and admin UI
      // both rely on. Missing fields stay `undefined` rather than 0 so
      // callers can distinguish "free" from "unknown".
      const num = (v?: string) => (v && Number.isFinite(Number(v)) ? Number(v) : undefined)
      const models = (data.data || []).map((m) => ({
        id: m.id,
        name: m.name || m.id,
        description: m.description,
        contextLength: m.context_length,
        pricing: m.pricing
          ? {
              prompt: num(m.pricing.prompt),
              completion: num(m.pricing.completion),
              cacheRead: num(m.pricing.input_cache_read),
              cacheWrite: num(m.pricing.input_cache_write),
            }
          : undefined,
      }))
      return c.json({ ok: true, models })
    } catch (err: any) {
      return c.json({ ok: false, error: `Cannot reach OpenRouter: ${err.message || err}`, models: [] })
    }
  })

  // ── Local mode: model discovery ────────────────────────────────────────
  app.get('/api/local/models', async (c) => {
    const baseUrl = process.env.LOCAL_LLM_BASE_URL
    if (!baseUrl) {
      return c.json({ ok: false, error: 'No LLM base URL configured. Set LOCAL_LLM_BASE_URL first.', models: [] })
    }
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/models`, {
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) {
        return c.json({ ok: false, error: `LLM server returned ${res.status}`, models: [] })
      }
      const data = await res.json() as { data?: Array<{ id: string; object?: string }> }
      const models = (data.data || []).map((m) => ({ id: m.id, name: m.id }))
      return c.json({ ok: true, models })
    } catch (err: any) {
      return c.json({ ok: false, error: `Cannot reach LLM server: ${err.message}`, models: [] })
    }
  })

  // -------------------------------------------------------------------------
  // Security Preferences (local mode only)
  // -------------------------------------------------------------------------

  app.get('/api/local/security-prefs', async (c) => {
    try {
      const row = await localDb.localConfig.findUnique({ where: { key: 'SECURITY_PREFS' } })
      if (!row) {
        return c.json({ mode: 'full_autonomy', approvalTimeoutSeconds: 60 })
      }
      return c.json(JSON.parse(row.value))
    } catch (err: any) {
      return c.json({ error: err.message }, 500)
    }
  })

  app.post('/api/local/security-prefs', async (c) => {
    try {
      const body = await c.req.json<{
        mode?: string
        overrides?: Record<string, any>
        approvalTimeoutSeconds?: number
      }>()

      const validModes = ['strict', 'balanced', 'full_autonomy']
      if (body.mode && !validModes.includes(body.mode)) {
        return c.json({ error: `Invalid mode. Must be one of: ${validModes.join(', ')}` }, 400)
      }

      const value = JSON.stringify(body)
      await localDb.localConfig.upsert({
        where: { key: 'SECURITY_PREFS' },
        update: { value },
        create: { key: 'SECURITY_PREFS', value },
      })

      return c.json({ ok: true })
    } catch (err: any) {
      return c.json({ error: err.message }, 500)
    }
  })

  // ── Local mode: Shogo Cloud API key ──────────────────────────────────────
  // Cloud endpoint selection is centralized in `./lib/cloud-urls`: it is
  // sourced ONLY from `process.env.SHOGO_CLOUD_URL` (default: production
  // studio). Request bodies, persisted localConfig rows, and UI inputs
  // are NOT honored — to target staging or self-hosted, set the env var
  // on the API process.
  app.get('/api/local/shogo-key', async (c) => {
    try {
      const row = await localDb.localConfig.findUnique({ where: { key: 'SHOGO_API_KEY' } })
      const infoRow = await localDb.localConfig.findUnique({ where: { key: 'SHOGO_KEY_INFO' } })
      if (!row) {
        return c.json({ connected: false, cloudUrl: getShogoCloudUrl() })
      }
      const keyMask = row.value.slice(0, 17) + '...' + row.value.slice(-4)
      let info: any = null
      try { info = infoRow ? JSON.parse(infoRow.value) : null } catch {}
      return c.json({
        connected: true,
        keyMask,
        cloudUrl: getShogoCloudUrl(),
        workspace: info?.workspace || null,
      })
    } catch {
      return c.json({ connected: false, cloudUrl: getShogoCloudUrl() })
    }
  })

  app.put('/api/local/shogo-key', async (c) => {
    const body = await c.req.json<{ key: string }>()
    if (!body.key || !body.key.startsWith('shogo_sk_')) {
      return c.json({ ok: false, error: 'Invalid key format. Keys start with shogo_sk_' }, 400)
    }

    const cloudUrl = getShogoCloudUrl()
    const validateUrl = `${cloudUrl}/api/api-keys/validate`

    try {
      console.log(`[ShogoKey] Validating key against cloud: ${validateUrl}`)
      const validateRes = await fetch(validateUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: body.key }),
        signal: AbortSignal.timeout(10000),
      })
      let validateData: { valid: boolean; workspace?: any; user?: any; error?: string }
      try {
        validateData = await validateRes.json()
      } catch {
        console.error(`[ShogoKey] Cloud returned non-JSON (HTTP ${validateRes.status})`)
        return c.json({ ok: false, error: `Shogo Cloud (${cloudUrl}) returned an unexpected response (HTTP ${validateRes.status})`, cloudUrl }, 502)
      }
      if (!validateData.valid) {
        console.error(`[ShogoKey] Cloud at ${cloudUrl} rejected key: ${validateData.error}`)
        return c.json({ ok: false, error: `${validateData.error || 'Key validation failed'} (validated against ${cloudUrl})`, cloudUrl }, 400)
      }

      await Promise.all([
        localDb.localConfig.upsert({
          where: { key: 'SHOGO_API_KEY' },
          update: { value: body.key },
          create: { key: 'SHOGO_API_KEY', value: body.key },
        }),
        localDb.localConfig.upsert({
          where: { key: 'SHOGO_KEY_INFO' },
          // Persist `user` alongside `workspace` so the agent-runtime can scope
          // Composio to the cloud identity the key is bound to without a
          // validate round-trip (see lib/federated-upstream getUpstreamIdentity).
          update: { value: JSON.stringify({ workspace: validateData.workspace, user: validateData.user }) },
          create: { key: 'SHOGO_KEY_INFO', value: JSON.stringify({ workspace: validateData.workspace, user: validateData.user }) },
        }),
      ])

      process.env.SHOGO_API_KEY = body.key
      resetCloudKeyState()
      _resetUpstreamCredentialCache()
      _resetAgentModelDefaultsCache()

      // (Re)start instance tunnel with the new key
      import('./lib/instance-tunnel').then(({ stopInstanceTunnel, startInstanceTunnel }) => {
        stopInstanceTunnel()
        startInstanceTunnel()
      }).catch(() => {})

      return c.json({ ok: true, workspace: validateData.workspace, cloudUrl })
    } catch (err: any) {
      console.error(`[ShogoKey] Failed to reach cloud at ${validateUrl}:`, err.message)
      return c.json({ ok: false, error: `Cannot reach Shogo Cloud at ${cloudUrl}: ${err.message}`, cloudUrl }, 502)
    }
  })

  app.delete('/api/local/shogo-key', async (c) => {
    try {
      await Promise.all([
        localDb.localConfig.deleteMany({ where: { key: 'SHOGO_API_KEY' } }),
        localDb.localConfig.deleteMany({ where: { key: 'SHOGO_KEY_INFO' } }),
      ])
      delete process.env.SHOGO_API_KEY
      _resetUpstreamCredentialCache()
      _resetAgentModelDefaultsCache()

      import('./lib/instance-tunnel').then(({ stopInstanceTunnel }) => {
        stopInstanceTunnel()
      }).catch(() => {})

      return c.json({ ok: true })
    } catch (err: any) {
      return c.json({ ok: false, error: err.message }, 500)
    }
  })

  // Cloud-login routes (replacement UX for PUT /api/local/shogo-key). The
  // legacy PUT handler above is preserved as a CLI / headless escape hatch.
  app.route('/api', localAuthRoutes())
  app.route('/api', localCloudBillingRoutes())

  // ── Local mode: Instance info (how this machine is registered to cloud) ──

  app.get('/api/local/instance-info', async (c) => {
    const { hostname: osHostname, platform: osPlatform, arch: osArch } = await import('os')
    let tunnelConnected = false
    try {
      const { isTunnelConnected } = await import('./lib/instance-tunnel')
      tunnelConnected = isTunnelConnected()
    } catch {}

    const nameRow = await localDb.localConfig.findUnique({ where: { key: 'SHOGO_INSTANCE_NAME' } }).catch(() => null)
    const infoRow = await localDb.localConfig.findUnique({ where: { key: 'SHOGO_KEY_INFO' } }).catch(() => null)

    let workspaceName: string | null = null
    try { workspaceName = infoRow ? JSON.parse(infoRow.value)?.workspace?.name : null } catch {}

    return c.json({
      name: nameRow?.value || process.env.SHOGO_INSTANCE_NAME || osHostname(),
      hostname: osHostname(),
      os: osPlatform(),
      arch: osArch(),
      tunnelConnected,
      cloudUrl: getShogoCloudUrl(),
      workspaceName,
    })
  })

  app.put('/api/local/instance-name', async (c) => {
    const body = await c.req.json<{ name: string }>()
    if (!body.name?.trim()) {
      return c.json({ ok: false, error: 'Name is required' }, 400)
    }

    const name = body.name.trim()
    await localDb.localConfig.upsert({
      where: { key: 'SHOGO_INSTANCE_NAME' },
      update: { value: name },
      create: { key: 'SHOGO_INSTANCE_NAME', value: name },
    })
    process.env.SHOGO_INSTANCE_NAME = name

    try {
      const { stopInstanceTunnel, startInstanceTunnel } = await import('./lib/instance-tunnel')
      stopInstanceTunnel()
      startInstanceTunnel()
    } catch {}

    return c.json({ ok: true, name })
  })

  // ── Local mode: meeting recording & transcription ────────────────────────
  app.route('/', meetingRoutes)
}

// Marketplace
app.route('/api/marketplace', marketplaceRoutes())

// Tech stack catalog — public, no auth required. (The legacy
// /api/agent-templates surface was removed in the templates →
// marketplace consolidation; the mobile app now reads first-party
// agents from /api/marketplace?creatorId=<shogo-official>.)
app.route('/api', techStackRoutes())

// Eval output listing + import — for local dev/testing
app.route('/api', evalOutputRoutes())

// Project export/import — full project bundle (.shogo ZIP)
app.route('/api/projects', projectExportImportRoutes())

// External preview: saved + detected dev-server URL for the desktop
// folder-linked project view. Lives under /api/projects/:id so it can
// be consumed alongside the regular project APIs without any new
// middleware glue.
app.route('/api/projects', externalPreviewRoutes())

// Eval admin — run management, results viewer, trigger (super-admin only)
app.route('/api/admin/evals', evalAdminRoutes())

// Eval internal callbacks — progress/complete/fail from run-eval.ts (secret-authenticated)
app.use('/api/internal/evals/*', bodyLimit({ maxSize: 50 * 1024 * 1024 }))
app.route('/api/internal', evalInternalRoutes())

// API key management (for Shogo Local → Cloud authentication)
app.route('/api', apiKeyRoutes())

// The Shogo MCP server (SHO-724): an outside client — Claude Code, Cursor,
// Claude Desktop, VS Code — drives this workspace with a `shogo_sk_` key.
// Streamable HTTP, stateless, one server per request. Mounted on both surfaces
// (see create-local-app.ts): a key minted on a desktop works against its own
// local API.
app.route('/api/mcp', mcpRoutes())

// CLI device-code login flow (POST start / GET poll / POST approve|deny)
// Public start+poll, cookie-authed approve+deny. Mounted on the cloud
// tier — see packages/shogo-worker/src/lib/cloud-login.ts for the client.
app.route('/api', cliAuthRoutes())

// Remote Control — Instance registry, tunnel proxy, audit trail, push subscriptions
app.route('/api', instanceRoutes())
// Workspace compute usage (SHO-424): metered microVM time × machine size,
// billed as `vm_compute`. Owner/admin sees the split, a member the total.
app.route('/api', computeUsageRoutes())
// A paired desktop's own workspaces, owner-only (`/api/machines…`).
app.route('/api', machineRoutes())
app.route('/api', remoteAuditRoutes())
app.route('/api', mobilePushRoutes())
app.route('/api', appInstallRoutes())
// Sync engine — Phase 2 event-driven bidirectional sync
app.route('/api', syncRoutes())
// Workspace-scoped chat + session management (multi-project / parent-folder
// model). Session CRUD and the /chat proxy (+ turn/stream/stop) use the
// unconditional merged-root workspace runtime.
app.route('/api', workspaceChatRoutes({ resolveUserId: getAuthUserId, runtimeManager: getRuntimeManager() }))
// The Personal workspace's shared root (SHO-285 Update 2): the durable copy of
// AGENTS.md / MEMORY.md / memory/ that every device of the account hydrates from.
app.route('/api', workspaceRootRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', workspaceAgentRoutes({
  authorize: sessionAuthorize(getAuthUserId),
  saveAgentAvatar: cloud.saveAgentAvatar,
}))
// Workspace-level export/import (one archive of every model + every project's
// files). Mounted before the rest of the `/api/workspaces` routes so
// `POST /api/workspaces/import` is never shadowed by a `:workspaceId` route.
app.route('/api/workspaces', workspaceExportRoutes())
// The delete dialog's "what disappears" payload (SHO-688). Same handler as the
// desktop's; cloud's host has no workspace directories, so it reports the DB
// counts and the live billing subscriptions, not paths.
app.route('/api/workspaces', workspaceDeletionRoutes({ includeFiles: false }))
// Desktop <-> cloud workspace move: the driver's own endpoints plus the
// `/serve` and `/receive` halves the other side of the link calls. Mounted on
// both composers so a move can never work in one direction only.
app.route('/api/workspace-moves', workspaceMoveRoutes())
app.route('/api', workspaceMeetingRoutes({ authorize: sessionAuthorize(getAuthUserId) }))
app.route('/api', sharedMeetingRoutes())
// Workspace channels (team chat with @mentionable agents).
configureConversationAgentDispatcher({ runtimeManager: getRuntimeManager() })
// A reply another pod is still writing keeps its turn heartbeated, so the
// heartbeat — not a fixed age — is what tells a dead run from a live one.
void settleOrphanedAgentReplies(0).catch((err) => console.warn('[Channels] could not settle interrupted replies:', err?.message ?? err))
registerBuiltInChatProviders()
app.route('/api', conversationRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', workBoardRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', mailRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', mailWebhookRoutes())

app.route('/api', accessPolicyRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', chatProviderRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', createAgentTaskRoutes({ runtimeManager: getRuntimeManager() }))
// Resume queued agent tasks after API restarts and keep dueAt-backed work
// moving without relying on a request that happens to remain open.
startAgentTaskWorker(getRuntimeManager())
// Fire due agent-owned recurring schedules in the workspace runtime.
startAgentScheduleWorker(getRuntimeManager())
// Deliver workspace events (member.joined, Composio triggers) to their subscriptions.
startEventDeliveryWorker(getRuntimeManager())
void import('./services/composio-triggers.service').then((m) => m.startComposioTriggerReconciler()).catch(() => {})
// Warm the object-storage verdict at boot (SHO-514). /api/health only ever
// reads the cache — its probe timeout is 1s — so the first probe after a deploy
// finds an answer instead of starting a HeadBucket round trip.
refreshStorageHealthInBackground()
startChatQueueWorker()
startChatSweepWorker()
// Journal retention for cloud too (SHO-482): the desktop sweep was the only one
// that existed, so old frames accumulated here forever.
startTurnFrameSweepWorker()
startChannelWorkers()
// Forward chat realtime events and presence to sibling regions (no-op in single-region mode).
startConversationRelay()
app.route('/api', historyRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', chatMentionRoutes({ resolveUserId: getAuthUserId }))
// The cookie banner's public region/consent endpoints (SHO-635).
app.route('/api/analytics', analyticsConsentRoutes())
// Workspace-level Slack base agent. Slack's Events API must terminate at one
// stable API URL, then route each request to an enabled project runtime.
app.route('/api', slackAgentRoutes({ resolveUserId: getAuthUserId, runtimeManager: getRuntimeManager() }))

// WhatsApp platform routes (Meta Tech Provider — Embedded Signup)
{
  const { whatsappChannelRoutes } = await import('./routes/channels-whatsapp')
  app.route('/api', whatsappChannelRoutes({ resolveUserId: getAuthUserId }))
}
startTunnelHeartbeat()

// A blocked event loop here is invisible from the outside except as a tunnel
// dropping with 1006 and `/health` missing its probes — which is how the SHO-185
// incident looked. Log it at the moment the stall ends, with the size of the
// stall, so the next one is diagnosable. `SHOGO_EVENT_LOOP_LAG_MS=0` disables it.
if (process.env.SHOGO_EVENT_LOOP_LAG_MS !== '0') {
  void import('./lib/event-loop-lag').then(({ startEventLoopLagMonitor }) => {
    startEventLoopLagMonitor({
      thresholdMs: Number(process.env.SHOGO_EVENT_LOOP_LAG_THRESHOLD_MS) || undefined,
    })
  }).catch(() => {})
}

// SHO-105 / #1597: checkpoint repos seeded before this build still carry
// `.shogo/sessions.db` (+ its live WAL) in their history and in `.git/lfs`.
// `repairCheckpointRepo` rewrites the refs without touching a file on disk and
// prunes the orphaned LFS objects; the marker it writes makes every later boot a
// no-op. Off the readiness path, and killable with SHOGO_SKIP_CHECKPOINT_REPAIR=1.
void import('./services/checkpoint-repo-repair.service')
  .then((m) => m.startCheckpointRepoRepair(WORKSPACES_DIR))
  .catch((err) => console.warn('[checkpoint-repair] could not start:', err?.message ?? err))

// Warm pool + cluster capacity status (for operational dashboards and load testing)
app.get('/api/warm-pool/status', async (c) => {
  try {
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    const status = await controller.getExtendedStatus()
    return c.json(status)
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// =============================================================================
// Templates API - Serve SDK example templates
// =============================================================================

/**
 * Template metadata structure from template.json files
 */
interface TemplateMetadata {
  name: string
  description: string
  complexity: 'beginner' | 'intermediate' | 'advanced'
  features: string[]
  models: string[]
  tags: string[]
  useCases: string[]
  techStack: {
    database: string
    orm: string
    frontend: string
    router: string
    sdk: string
    [key: string]: string
  }
}

/**
 * Hardcoded fallback templates for environments where the SDK examples
 * directory is not available (e.g., Kubernetes deployments).
 */
const FALLBACK_TEMPLATES: TemplateMetadata[] = [
  {
    name: 'todo-app',
    description: 'Simple task management app with user authentication',
    complexity: 'beginner',
    features: ['prisma', 'user-auth', 'crud', 'one-to-many'],
    models: ['User', 'Todo'],
    tags: ['tasks', 'todo', 'checklist', 'productivity', 'simple', 'agent'],
    useCases: ['task list', 'todo app', 'checklist', 'simple crud app', 'getting started'],
    techStack: { database: 'postgresql', orm: 'prisma', frontend: 'react', router: 'hono', backend: 'hono', sdk: '@shogo-ai/sdk' },
  },
  {
    name: 'crm',
    description: 'Customer relationship management with contacts, companies, deals, tags, and activity notes',
    complexity: 'advanced',
    features: ['prisma', 'user-auth', 'crud', 'one-to-many', 'many-to-many', 'pipeline-stages'],
    models: ['User', 'Contact', 'Company', 'Tag', 'ContactTag', 'Note', 'Deal'],
    tags: ['crm', 'sales', 'contacts', 'customers', 'leads', 'deals', 'pipeline', 'agent'],
    useCases: ['crm', 'customer management', 'sales pipeline', 'contact management', 'lead tracking'],
    techStack: { database: 'postgresql', orm: 'prisma', frontend: 'react', router: 'hono', backend: 'hono', sdk: '@shogo-ai/sdk' },
  },
  {
    name: 'kanban',
    description: 'Kanban board with drag-and-drop task management',
    complexity: 'intermediate',
    features: ['prisma', 'user-auth', 'crud', 'one-to-many'],
    models: ['User', 'Board', 'Column', 'Card'],
    tags: ['kanban', 'project-management', 'board', 'tasks', 'agile', 'agent'],
    useCases: ['kanban board', 'project management', 'task board', 'agile board'],
    techStack: { database: 'postgresql', orm: 'prisma', frontend: 'react', router: 'hono', backend: 'hono', sdk: '@shogo-ai/sdk' },
  },
  {
    name: 'expense-tracker',
    description: 'Personal expense tracker with categories and budgets',
    complexity: 'intermediate',
    features: ['prisma', 'user-auth', 'crud', 'one-to-many', 'aggregations'],
    models: ['User', 'Category', 'Expense', 'Budget'],
    tags: ['finance', 'expenses', 'budget', 'money', 'tracker', 'agent'],
    useCases: ['expense tracking', 'budget management', 'personal finance', 'money tracker'],
    techStack: { database: 'postgresql', orm: 'prisma', frontend: 'react', router: 'hono', backend: 'hono', sdk: '@shogo-ai/sdk' },
  },
  {
    name: 'booking-app',
    description: 'Booking and reservation system with time slots and availability',
    complexity: 'intermediate',
    features: ['prisma', 'user-auth', 'crud', 'one-to-many'],
    models: ['User', 'Service', 'TimeSlot', 'Booking'],
    tags: ['booking', 'reservation', 'scheduling', 'appointments', 'agent'],
    useCases: ['booking system', 'reservation app', 'appointment scheduler', 'scheduling tool'],
    techStack: { database: 'postgresql', orm: 'prisma', frontend: 'react', router: 'hono', backend: 'hono', sdk: '@shogo-ai/sdk' },
  },
]

/**
 * Load all available templates from SDK examples directory
 */
async function loadTemplates(): Promise<TemplateMetadata[]> {
  const templatesDir = resolve(PROJECT_ROOT, 'packages/sdk/examples')
  const templates: TemplateMetadata[] = []

  try {
    const entries = await readdir(templatesDir, { withFileTypes: true })

    for (const entry of entries) {
      if (!entry.isDirectory()) continue

      const templateJsonPath = join(templatesDir, entry.name, 'template.json')
      try {
        const content = await Bun.file(templateJsonPath).text()
        const metadata: TemplateMetadata = JSON.parse(content)
        templates.push(metadata)
      } catch {
        // Skip if no template.json or invalid JSON
      }
    }
  } catch (err) {
    console.warn('[Templates] Could not read templates directory:', (err as Error).message)
  }

  if (templates.length === 0) {
    console.warn(`[Templates] No templates found at ${templatesDir}, using fallback list (${FALLBACK_TEMPLATES.length} templates)`)
    return FALLBACK_TEMPLATES
  }

  return templates
}

/**
 * GET /api/templates - List all available SDK templates
 * APP_MODE_DISABLED: Returns empty array while app mode is disabled.
 */
app.get('/api/templates', async (c) => {
  return c.json({ templates: [] }, 200)
})

/**
 * POST /api/projects/:projectId/apply-template
 * APP_MODE_DISABLED: App template application is disabled.
 * See APP_MODE_DISABLED.md for the original implementation.
 */
app.post('/api/projects/:projectId/apply-template', async (c) => {
  return c.json({ ok: false, error: 'App mode is currently disabled' }, 404)
})

// =============================================================================
// Publish routes - Project publishing to subdomain.shogo.one
// =============================================================================

// Check subdomain availability
app.get('/api/subdomains/:subdomain/check', async (c) => {
  const router = publishRoutes()
  // Forward with properly constructed URL
  const url = new URL(c.req.url)
  url.pathname = `/subdomains/${c.req.param('subdomain')}/check`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Current publish state (used by the publish panel)
app.get('/api/projects/:projectId/publish', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/publish`
  const newReq = new Request(url.toString(), {
    method: 'GET',
    headers: c.req.raw.headers,
  })
  return router.fetch(newReq)
})

// Publish a project
app.post('/api/projects/:projectId/publish', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/publish`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// Update publish settings
app.patch('/api/projects/:projectId/publish', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/publish`
  const newReq = new Request(url.toString(), {
    method: 'PATCH',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// Unpublish a project
app.post('/api/projects/:projectId/unpublish', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/unpublish`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// Republish a project (rebuild + re-upload to the same subdomain, re-tag HEAD)
app.post('/api/projects/:projectId/republish', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/republish`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// Published environments / Deployment tab (SHO-308). One catch-all: the
// environment sub-routes (status, metrics, logs, scale, rollback, redeploy,
// create, delete, promote) all live behind the same prefix in publishRoutes().
for (const method of ['GET', 'POST', 'DELETE', 'PATCH'] as const) {
  app.on(method, '/api/projects/:projectId/published/*', async (c) => {
    const router = publishRoutes()
    const url = new URL(c.req.url)
    url.pathname = url.pathname.replace(/^\/api/, '')
    const newReq = new Request(url.toString(), {
      method,
      headers: c.req.raw.headers,
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: c.req.raw.body }),
    })
    return router.fetch(newReq)
  })
}

// Desktop publishing (SHO-245): the desktop builds the bundle on the user's
// machine and uploads it here, and these routes host it. API-key auth only —
// machine-to-machine, never the browser.
app.post('/api/published-sites/:sourceProjectId', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.patch('/api/published-sites/:sourceProjectId', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}`
  const newReq = new Request(url.toString(), {
    method: 'PATCH',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.post('/api/published-sites/:sourceProjectId/unpublish', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/unpublish`
  const newReq = new Request(url.toString(), { method: 'POST', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.get('/api/published-sites/:sourceProjectId', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}`
  const newReq = new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

// Custom domains on a desktop-published site (SHO-304). The site is hosted on a
// hidden host project in the cloud, so these resolve that project and reuse the
// same domain handlers the cloud panel's own routes call. Without these mounts
// the desktop's local-publish proxies 404 in production.
app.get('/api/published-sites/:sourceProjectId/domains', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/domains`
  const newReq = new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.post('/api/published-sites/:sourceProjectId/domains', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/domains`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.post('/api/published-sites/:sourceProjectId/domains/:domainId/verify', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/domains/${c.req.param('domainId')}/verify`
  const newReq = new Request(url.toString(), { method: 'POST', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.post('/api/published-sites/:sourceProjectId/domains/:domainId/retrigger', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/domains/${c.req.param('domainId')}/retrigger`
  const newReq = new Request(url.toString(), { method: 'POST', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.patch('/api/published-sites/:sourceProjectId/domains/:domainId/primary', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/domains/${c.req.param('domainId')}/primary`
  const newReq = new Request(url.toString(), { method: 'PATCH', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.delete('/api/published-sites/:sourceProjectId/domains/:domainId', async (c) => {
  const router = publishedSitesRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/published-sites/${c.req.param('sourceProjectId')}/domains/${c.req.param('domainId')}`
  const newReq = new Request(url.toString(), { method: 'DELETE', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

// Custom domains (Cloudflare for SaaS bring-your-own-domain). List/add and
// per-domain verify/retrigger/primary/delete all forward into publishRoutes()
// like the publish endpoints above.
app.get('/api/projects/:projectId/domains', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/domains`
  const newReq = new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.post('/api/projects/:projectId/domains', async (c) => {
  // The caller decides whether a Shogo-operated hostname is allowed (SHO-721);
  // every other domain-add answers the same with or without a session.
  const router = publishRoutes({ resolveUserId: getAuthUserId })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/domains`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.post('/api/projects/:projectId/domains/:domainId/verify', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/domains/${c.req.param('domainId')}/verify`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.post('/api/projects/:projectId/domains/:domainId/retrigger', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/domains/${c.req.param('domainId')}/retrigger`
  const newReq = new Request(url.toString(), { method: 'POST', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.patch('/api/projects/:projectId/domains/:domainId/primary', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/domains/${c.req.param('domainId')}/primary`
  const newReq = new Request(url.toString(), { method: 'PATCH', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

app.delete('/api/projects/:projectId/domains/:domainId', async (c) => {
  const router = publishRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/domains/${c.req.param('domainId')}`
  const newReq = new Request(url.toString(), { method: 'DELETE', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

// =============================================================================
// Wake-on-visit (anonymous) — used by the edge Workers' loading interstitial.
//
// When a visitor lands on a sleeping published subdomain ({sub}.shogo.one) or a
// preview link ({projectId}.preview.shogo.ai), the page itself can't reach a
// scaled-to-zero / never-provisioned backend. The Worker serves a loading page
// that polls these endpoints; each call nudges the Knative activator (published)
// or provisions + wakes the runtime pod (preview), and reports readiness so the
// page can reload into the real app. Unauthenticated by design (visitors are
// anonymous); keyed only by a real published subdomain or a UUID project id,
// rate-limited by the global /api/* limiter, and exposes no tenant data.
// =============================================================================

const WAKE_RESPONSE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
}

// Probe a metal runtime's PUBLIC url to see whether its preview is serving.
// `/preview/status` is the runtime control endpoint (running/phase/apiReady); a
// running runtime serves the built SPA (or a self-refreshing "Building…" page —
// both stamped x-shogo-runtime) at `/`. So `running` is the gate for "let the
// preview-router Worker proxy straight to the box" instead of holding its own
// loading interstitial. The api pod reaches this url the same way it does for
// assign/agent-proxy (metal's public DNAT port), so the probe path is proven.
async function probeMetalPreviewReady(
  projectId: string,
  baseUrl: string,
  timeoutMs: number,
  runtimeKey?: string,
): Promise<boolean> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    // Guarded like every other runtime call: a `running:true` read from the
    // WRONG runtime is what tells the preview Worker it may proxy a visitor
    // straight to that box, so a misrouted probe must read as "not ready".
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const resp = await runtimeFetch({
      runtimeKey,
      logTag: 'preview/status',
      retryOnMisroute: false,
      init: {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'shogo-preview-wake' },
      },
      resolve: async () => `${baseUrl.replace(/\/+$/, '')}/preview/status`,
    })
    if (!resp.ok) return false
    const s: any = await resp.json().catch(() => null)
    return !!(s && s.running === true)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

// The edge steers `studio.shogo.ai` by latency, so a visitor's region is not the
// site's. Serve every published request from the workspace's home region, and
// make sure no other region keeps a copy (see lib/published-home-region).
async function pinPublishedToHomeRegion(c: any, projectId: string, subdomain: string): Promise<Response | null> {
  const { pinChatToHomeRegion } = await import('./lib/chat-region-pin')
  return pinChatToHomeRegion(c, projectId, undefined, {
    onForeignHome: (homeRegion) => {
      if (!isKubernetes()) return
      void import('./lib/metal-warm-pool-controller')
        .then((m) => m.getMetalWarmPoolController().releaseForeignPublished(projectId, subdomain, homeRegion))
        .catch((err) => console.warn(`[published] release ${subdomain} failed: ${err?.message ?? err}`))
    },
    onLocalHome: () => {
      if (!isKubernetes()) return
      void import('./lib/published-home-region')
        .then((m) => m.askPeersToReleasePublished(projectId, subdomain))
        .catch((err) => console.warn(`[published] asking peers to release ${subdomain} failed: ${err?.message ?? err}`))
    },
  })
}

/**
 * True while a site's production environment is frozen for a metal → Knative
 * cutover (SHO-308 §7). Both the wake probe and the published proxy consult it:
 * resuming the microVM mid-freeze would let it write past the export that is
 * being copied, which is the one thing the freeze exists to prevent.
 */
async function isPublishedMidCutover(projectId: string): Promise<boolean> {
  const env = await prisma.publishedEnvironment.findFirst({
    where: { projectId, name: 'production' },
    select: { publishStatus: true },
  })
  return isMidCutoverStatus(env?.publishStatus)
}

// Wake a published, server-backed app ({subdomain}.shogo.one -> published-{id}).
app.get('/api/published/:subdomain/wake', async (c) => {
  const subdomain = (c.req.param('subdomain') || '').toLowerCase()
  try {
    const project = await prisma.project.findUnique({
      where: { publishedSubdomain: subdomain },
      select: { id: true, publishedAlwaysOn: true },
    })
    if (!project) {
      return c.json({ ready: false, error: 'not_found' }, 404, WAKE_RESPONSE_HEADERS)
    }
    // Never resolve the runtime during a cutover: the Worker turns this into its
    // loading page, which polls until the switch finishes.
    if (await isPublishedMidCutover(project.id)) {
      return c.json({ ready: false, maintenance: true }, 503, {
        ...WAKE_RESPONSE_HEADERS,
        'Retry-After': '30',
      })
    }
    const pinned = await pinPublishedToHomeRegion(c, project.id, subdomain)
    if (pinned) return pinned
    // No cluster locally — nothing to wake; tell the page to proceed.
    if (!isKubernetes()) {
      return c.json({ ready: true }, 200, WAKE_RESPONSE_HEADERS)
    }

    // Metal substrate: the published site runs as a `published:{id}` microVM
    // with no Knative service. Resolve (resume/boot) it through the PUBLISH
    // substrate — that IS the wake — and report readiness. Publishing is metal-
    // authoritative fleet-wide (not the graduated preview rollout), and the
    // subdomain-router Worker only routes a `metal`-flagged app's wake here, so
    // this is the path for every migrated site. Never fall through to Knative
    // for a metal-owned publish (there is nothing there to route to).
    const { isPublishMetalAuthoritative } = await import('./lib/publish-substrate-config')
    if (isPublishMetalAuthoritative()) {
      const { getPublishSubstrate } = await import('./lib/substrate/router')
      const substrate = await getPublishSubstrate(project.id)
      if (substrate.kind === 'metal') {
        const { ready } = await substrate.wakePublished(project.id, subdomain, {
          alwaysOn: project.publishedAlwaysOn,
        })
        return c.json({ ready }, 200, WAKE_RESPONSE_HEADERS)
      }
    }

    const { getKnativeProjectManager } = await import('./lib/knative-project-manager')
    // A short probe against published-{id}/ready both reports readiness AND
    // triggers scale-from-zero via the activator. The page keeps polling rather
    // than holding one request open across a multi-minute cold start.
    const ready = await getKnativeProjectManager().healthCheckPublished(project.id, 5000)
    return c.json({ ready }, 200, WAKE_RESPONSE_HEADERS)
  } catch (err: any) {
    console.warn(`[published/wake] ${subdomain} failed:`, err?.message || err)
    return c.json({ ready: false, error: 'wake_failed' }, 200, WAKE_RESPONSE_HEADERS)
  }
})

// Record this (home) region in the preview-router KV so the Worker sends the
// project's metal wake/render calls here directly. Fire-and-forget.
function rememberMetalPreviewRegion(projectId: string): void {
  void import('./lib/cloudflare-preview-region-kv')
    .then((m) => m.rememberPreviewRegion(projectId))
    .catch((err) => console.warn(`[preview-region] remember ${projectId} failed (non-fatal): ${err?.message ?? err}`))
}

// Wake a dev preview ({projectId}.preview.shogo.ai). Unlike published apps, the
// preview DomainMapping + pod are provisioned lazily by getProjectPodUrl(), so a
// never-opened project has nothing for Kourier to route to. We kick provisioning
// in the background and report readiness as it comes up.
app.get('/api/preview/:projectId/wake', async (c) => {
  const projectId = c.req.param('projectId')
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    })
    if (!project) {
      return c.json({ ready: false, error: 'not_found' }, 404, WAKE_RESPONSE_HEADERS)
    }
    if (!isKubernetes()) {
      return c.json({ ready: true }, 200, WAKE_RESPONSE_HEADERS)
    }

    // Only the workspace's home region may resume/boot its runtime. Resolving
    // here from another region boots a second VM that serves the starter
    // template while the agent edits the home-region copy.
    const pinned = await pinChatToHomeRegion(c, projectId)
    if (pinned) return pinned

    // Metal substrate: a metal project has NO Knative service/route, so Kourier
    // can't serve its `{id}.preview.<base>` subdomain (a raw 404). Resolve its
    // PUBLIC runtime url — this resumes/claims the microVM — and hand it back so
    // the preview-router Worker proxies the subdomain straight to the box (its
    // public DNAT port). We must never fall through to Knative for a metal
    // project (there is nothing there to route to).
    const { isMetalEnabled, isMetalEligibleProject } = await import('./lib/metal-eligibility')
    if (isMetalEnabled() && isMetalEligibleProject(projectId)) {
      try {
        const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
        // Wait briefly so a warm resume reports ready within a single poll; a
        // slower cold boot rejoins the in-flight wake (singleflight) on the next
        // poll rather than stacking assigns.
        const resolved = await resolveProjectPodUrl(projectId, {
          logTag: 'preview/wake',
          metalWaitMs: 6000,
          metalRetryDelayMs: 1000,
        })
        if (resolved.mode === 'metal') {
          rememberMetalPreviewRegion(projectId)
          const ready = await probeMetalPreviewReady(projectId, resolved.url, 4000, resolved.runtimeKey)
          return c.json({ ready, url: resolved.url }, 200, WAKE_RESPONSE_HEADERS)
        }
        // Drain cutover yielded a LIVE Knative pod — Kourier can serve it, so
        // report ready the Knative way (no url; Worker uses the region anchor).
        if (resolved.mode === 'k8s') {
          return c.json({ ready: true }, 200, WAKE_RESPONSE_HEADERS)
        }
      } catch (err: any) {
        // Still starting (or an authoritative metal miss) — keep the loading
        // page polling; the next poll rejoins the in-flight wake.
        console.warn(`[preview/wake] metal resolve ${projectId} not ready:`, err?.message || err)
        return c.json({ ready: false }, 200, WAKE_RESPONSE_HEADERS)
      }
    }

    const { getProjectPodUrl, getKnativeProjectManager } = await import('./lib/knative-project-manager')
    const manager = getKnativeProjectManager()
    const status = await manager.getStatus(projectId)
    // Already serving — fast path.
    if (status.exists && status.ready && status.replicas > 0) {
      return c.json({ ready: true }, 200, WAKE_RESPONSE_HEADERS)
    }
    // Provision (if missing) and/or wake in the background. getProjectPodUrl
    // dedupes concurrent in-flight claims, so repeated polls don't stack pods.
    getProjectPodUrl(projectId).catch((err: any) => {
      console.warn(`[preview/wake] getProjectPodUrl(${projectId}) failed:`, err?.message || err)
    })
    // If the service exists and Knative reports Ready (but is scaled to zero),
    // an active probe wakes it via the activator and confirms readiness.
    const ready = status.exists && status.ready ? await manager.healthCheck(projectId) : false
    return c.json({ ready }, 200, WAKE_RESPONSE_HEADERS)
  } catch (err: any) {
    console.warn(`[preview/wake] ${projectId} failed:`, err?.message || err)
    return c.json({ ready: false, error: 'wake_failed' }, 200, WAKE_RESPONSE_HEADERS)
  }
})

// -----------------------------------------------------------------------------
// Preview loader — the warm-hostname landing page for a preview link.
// -----------------------------------------------------------------------------
// Sending a browser straight to `{projectId}.preview.<base>` makes the FIRST
// navigation depend on a hostname that is unique to one project: its DNS record,
// its wildcard cert, its Worker route, its DomainMapping. When any of those
// isn't ready the browser paints its own error page ("server IP address could
// not be found") and the Worker's waking interstitial — which lives behind all
// of them — never gets to run.
//
// This page moves that first navigation onto the API origin, which the client
// has already resolved and every app request keeps warm. It shows the waking
// state immediately, polls the wake endpoint above, and hands off only once the
// browser has proven it can reach the preview origin. Anonymous for the same
// reason as the wake endpoints (preview links are public, keyed by a UUID).
const previewOpenHandler = async (c: any) => {
  const projectId = c.req.param('projectId')
  const { renderPreviewLoaderPage, renderPreviewMissingPage } = await import('./lib/preview-loader-page')
  const page = (body: string, status: 200 | 404) =>
    c.html(body, status, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' })
  try {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return page(renderPreviewMissingPage(), 404)

    const { getPreviewUrl } = await import('./lib/knative-project-manager')
    const previewOrigin = getPreviewUrl(projectId)
    // Carry any sub-path and query (e.g. `?__preview_token=…`) through the
    // hand-off so a deep link survives the detour.
    const prefix = `/api/preview/${projectId}/open`
    const path = (c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : '') || '/'
    const search = new URL(c.req.url).search
    return page(
      renderPreviewLoaderPage({
        targetUrl: `${previewOrigin}${path}${search}`,
        // Same-origin, so it needs no host juggling and inherits this page's
        // scheme/port in local dev.
        wakeUrl: `/api/preview/${projectId}/wake`,
        probeUrl: `${previewOrigin}/__shogo/wake`,
        label: new URL(previewOrigin).host,
      }),
      200,
    )
  } catch (err: any) {
    console.error(`[preview/open] ${projectId} failed:`, err?.message || err)
    return page(renderPreviewMissingPage(), 404)
  }
}
app.get('/api/preview/:projectId/open', previewOpenHandler)
app.get('/api/preview/:projectId/open/*', previewOpenHandler)

// -----------------------------------------------------------------------------
// Preview render proxy — serves a project's preview subdomain via the API.
// -----------------------------------------------------------------------------
// The preview-router Worker proxies `{id}.preview.<base>/<path>` here rather than
// straight to the runtime, because a metal project's runtime is reached over the
// box's PUBLIC DNAT port and Cloudflare Workers cannot fetch() a raw IP:port
// (error 1003 "Direct IP Access Not Allowed") — only a hostname. Routing through
// the API (a real hostname) sidesteps that AND keeps the box's data ports locked
// to the OKE egress IP instead of the whole internet.
//
// resolveProjectPodUrl() picks the right substrate (metal / knative / drain), and
// we proxy to `${url}${path}` at the ROOT — the runtime serves the built SPA
// there, exactly as Kourier→ksvc did for the Knative subdomain. Anonymous by
// design (previews are public, keyed only by a UUID); mirrors the wake endpoints.
const previewRenderHandler = async (c: any) => {
  const projectId = c.req.param('projectId')
  try {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return c.json({ error: { code: 'not_found' } }, 404)
    if (!isKubernetes()) return c.json({ error: { code: 'not_supported_locally' } }, 404)

    const pinned = await pinChatToHomeRegion(c, projectId)
    if (pinned) return pinned

    const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
    const { runtimeFetch } = await import('./lib/runtime-fetch')

    const prefix = `/api/preview/${projectId}/render`
    const rawPath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ''
    const path = rawPath || '/'
    const search = new URL(c.req.url).search

    // Forward a conservative header allowlist (Host is derived from targetUrl).
    const headers = new Headers()
    for (const h of [
      'content-type', 'accept', 'accept-encoding', 'accept-language',
      'user-agent', 'range', 'if-none-match', 'if-modified-since', 'cache-control',
    ]) {
      const v = c.req.header(h)
      if (v) headers.set(h, v)
    }
    const init: RequestInit = { method: c.req.method, headers, redirect: 'manual' }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') init.body = await c.req.arrayBuffer()

    // Re-resolved on a misroute (SHO-699): a stale cached URL can point at a
    // forwarded port another project has since taken, and then that project's
    // runtime answers. `runtimeFetch` refuses those bytes and asks where the
    // project is NOW rather than serving the wrong app.
    let resp: Response
    try {
      resp = await runtimeFetch({
        logTag: 'preview/render',
        resolve: async () => {
          const resolved = await resolveProjectPodUrl(projectId, {
            logTag: 'preview/render',
            metalWaitMs: 8000,
            metalRetryDelayMs: 1000,
          })
          return {
            url: `${resolved.url.replace(/\/+$/, '')}${path}${search}`,
            runtimeKey: resolved.runtimeKey,
          }
        },
        init,
      })
    } catch (err: any) {
      // Backend still resuming/booting — retryable 503 so the Worker keeps its
      // loading interstitial polling rather than surfacing a hard error. A
      // misroute that survived the re-resolve lands here too: the visitor sees
      // "starting", never another project's page.
      console.warn(`[preview/render] ${projectId} not ready:`, err?.message || err)
      return c.json({ error: { code: 'pod_starting', message: 'preview backend starting' } }, 503, {
        'Cache-Control': 'no-store',
      })
    }

    // Strip hop-by-hop + set-cookie (same-origin cookie stomp guard, see the
    // Studio preview proxy) and pass the runtime marker header through untouched
    // so the Worker can tell an app response from an ingress error.
    //
    // Also drop the runtime's own framing restrictions: a dev server (Vite/Next)
    // commonly emits `X-Frame-Options: SAMEORIGIN` and/or a CSP `frame-ancestors`
    // that would refuse the preview iframe embedded in the Studio (a DIFFERENT
    // origin than the *.preview.<base> subdomain). Previews are meant to be
    // embedded; the SAMEORIGIN that our own secureHeaders() re-adds is stripped
    // again by the previewFrameStrip middleware on the way out.
    const outHeaders = new Headers()
    resp.headers.forEach((value, key) => {
      const k = key.toLowerCase()
      if (k === 'transfer-encoding' || k === 'connection' || k === 'set-cookie') return
      if (k === 'x-frame-options' || k === 'content-security-policy') return
      outHeaders.set(key, value)
    })
    outHeaders.set('access-control-allow-origin', '*')
    if (isNonEdgeUserAppProxyRequest(c.req.raw.headers)) outHeaders.set('content-security-policy', USER_APP_SANDBOX_CSP)
    return new Response(resp.body, { status: resp.status, headers: outHeaders })
  } catch (err: any) {
    console.error('[preview/render]', err?.message || err)
    return c.json({ error: { code: 'proxy_error', message: 'preview proxy failed' } }, 502)
  }
}
app.all('/api/preview/:projectId/render', previewRenderHandler)
app.all('/api/preview/:projectId/render/*', previewRenderHandler)

// -----------------------------------------------------------------------------
// Per-port preview render proxy (Phase 3, Tier 2 docker project class plan).
// -----------------------------------------------------------------------------
// Sibling of `previewRenderHandler` above for the `{port}--{projectId}.preview.<base>`
// hostname (see preview-router Worker) — same anonymous-by-UUID trust model, but
// scoped to ONE declared port instead of the runtime root, and gated by that
// port's current visibility (`project-ports.ts`): only a declared `protocol:
// 'http'` port whose visibility is `'preview'` is reachable here. Unlike the
// root proxy, the target route on the runtime (`/agent/ports/:port/http/*`)
// sits behind the runtime's own auth, so this forwards `x-runtime-token` —
// the anonymity boundary is enforced HERE (by the visibility gate), not by
// the runtime, which has no way to know a request came through the public
// preview surface vs. the authenticated tunnel.
const previewPortRenderHandler = async (c: any) => {
  const projectId = c.req.param('projectId')
  const port = Number(c.req.param('port'))
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return c.json({ error: { code: 'invalid_request', message: 'Invalid port' } }, 400)
    }
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, workspaceId: true, settings: true },
    })
    if (!project) return c.json({ error: { code: 'not_found' } }, 404)

    const settings = parseProjectSettings(project.settings)
    const techStackId = settings?.techStackId as string | undefined
    const exposed = resolveExposedPorts(techStackId, settings).find((p) => p.port === port)
    if (!exposed || exposed.protocol !== 'http' || exposed.visibility !== 'preview') {
      return c.json({ error: { code: 'not_found', message: 'Port is not publicly previewable' } }, 404)
    }

    const pinned = await pinChatToHomeRegion(c, projectId)
    if (pinned) return pinned

    const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
    const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
    const { runtimeFetch } = await import('./lib/runtime-fetch')

    const prefix = `/api/preview/${projectId}/ports/${port}/render`
    const rawPath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ''
    const path = rawPath || '/'
    const search = new URL(c.req.url).search

    // Forward the visitor's own headers (Authorization, apikey, Cookie, Origin)
    // so the app behind the port can authenticate the browser. The response
    // body is passed through unbuffered so Server-Sent Events stream.
    const headers = forwardClientHeaders(c.req.raw.headers)
    headers.set('x-runtime-token', await deriveProjectRuntimeToken(projectId, { workspaceId: project.workspaceId }))
    const init: RequestInit = { method: c.req.method, headers, redirect: 'manual' }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      init.body = c.req.raw.body
      ;(init as RequestInit & { duplex?: string }).duplex = 'half'
    }
    let resp: Response
    try {
      resp = await runtimeFetch({
        logTag: 'preview/port-render',
        resolve: async () => {
          const resolved = await resolveProjectPodUrl(projectId, {
            logTag: 'preview/port-render',
            metalWaitMs: 8000,
            metalRetryDelayMs: 1000,
          })
          return {
            url: `${resolved.url.replace(/\/+$/, '')}/agent/ports/${port}/http${path}${search}`,
            runtimeKey: resolved.runtimeKey,
          }
        },
        init,
      })
    } catch (err: any) {
      console.warn(`[preview/port-render] ${projectId}:${port} not ready:`, err?.message || err)
      return c.json({ error: { code: 'pod_starting', message: 'preview backend starting' } }, 503, {
        'Cache-Control': 'no-store',
      })
    }
    const outHeaders = filterUpstreamResponseHeaders(resp.headers, { passSetCookie: true })
    if (isNonEdgeUserAppProxyRequest(c.req.raw.headers)) outHeaders.set('content-security-policy', USER_APP_SANDBOX_CSP)
    return new Response(resp.body, { status: resp.status, headers: outHeaders })
  } catch (err: any) {
    console.error('[preview/port-render]', err?.message || err)
    return c.json({ error: { code: 'proxy_error', message: 'preview proxy failed' } }, 502)
  }
}
app.all('/api/preview/:projectId/ports/:port/render', previewPortRenderHandler)
app.all('/api/preview/:projectId/ports/:port/render/*', previewPortRenderHandler)

// -----------------------------------------------------------------------------
// Published API proxy — serves a metal-backed published site's `/api/*` via the API.
// -----------------------------------------------------------------------------
// For a SERVER-BACKED published app on the metal substrate, the subdomain-router
// Worker proxies `{subdomain}.shogo.one/api/<path>` here (the SERVER_BACKED KV
// value is `metal`) instead of to Kourier — because a metal microVM is reached
// over the box's PUBLIC DNAT port and Cloudflare Workers cannot fetch() a raw
// IP:port (error 1003). Routing through the API (a real hostname) sidesteps that
// AND keeps the box's data ports locked to the OKE egress IP.
//
// Static assets are served by the Worker straight from PUBLISH_BUCKET; only the
// dynamic `/api/*` calls reach here. We resolve (waking if needed) the project's
// `published:{id}` microVM and proxy to `${url}/api/<path>` at the root — exactly
// as Kourier→published-{id} did on Knative. The password gate / canonical
// redirect stay at the edge (Worker), unchanged.
// Shown to a visitor whose server-backed site is mid-cutover. Deliberately
// self-contained: the app's own bundle may be the thing being replaced.
const MAINTENANCE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Back in a moment</title>
<style>html,body{margin:0;height:100%;background:#0b0b0f;color:#e7e7ea;font:16px/1.5 ui-sans-serif,system-ui,sans-serif}
main{display:flex;min-height:100%;align-items:center;justify-content:center;padding:24px;text-align:center}
h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#9a9aa2}</style></head>
<body><main><div><h1>This site is being updated</h1>
<p>It will be back in less than a minute. This page retries on its own.</p></div></main>
<script>setTimeout(function(){location.reload()},15000)</script></body></html>`

const publishedApiHandler = async (c: any) => {
  const subdomain = (c.req.param('subdomain') || '').toLowerCase()
  try {
    const project = await prisma.project.findUnique({
      where: { publishedSubdomain: subdomain },
      select: { id: true, publishedAlwaysOn: true },
    })
    if (!project) return c.json({ error: { code: 'not_found' } }, 404)
    if (!isKubernetes()) return c.json({ error: { code: 'not_supported_locally' } }, 404)

    // Maintenance window during a metal → Knative cutover (SHO-308 §7). The site
    // is being frozen so its database can be exported and copied; waking the
    // microVM here would resume it mid-freeze and let it write past the export.
    // Answer without touching the runtime at all.
    if (await isPublishedMidCutover(project.id)) {
      return new Response(MAINTENANCE_HTML, {
        status: 503,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          // Short enough that a visitor retries automatically, long enough that a
          // page load cannot hammer the proxy while the copy runs.
          'retry-after': '30',
        },
      })
    }

    const pinned = await pinPublishedToHomeRegion(c, project.id, subdomain)
    if (pinned) return pinned

    const { getMetalPublishedUrl } = await import('./lib/metal-warm-pool-controller')
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    let target: string
    try {
      const resolved = await getMetalPublishedUrl(project.id, subdomain, {
        alwaysOn: (project as any).publishedAlwaysOn === true,
      })
      target = resolved.url
    } catch (err: any) {
      // Backend still resuming/booting — retryable 503 so the visitor's loading
      // interstitial keeps polling /wake rather than surfacing a hard error.
      console.warn(`[published/api] ${subdomain} not ready:`, err?.message || err)
      return c.json({ error: { code: 'pod_starting', message: 'published backend starting' } }, 503, {
        'Cache-Control': 'no-store',
      })
    }

    const prefix = `/api/published/${subdomain}`
    const rawPath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : ''
    const path = rawPath || '/'
    const search = new URL(c.req.url).search
    const targetUrl = `${target.replace(/\/+$/, '')}${path}${search}`
    console.log(`[published/api] ${c.req.method} ${subdomain}${path} → ${targetUrl}`)

    // Visitor credentials ride along only when the caller is trusted with them:
    // an edge-authenticated request, or — until the secret exists — every
    // request, exactly as this proxy behaved before the switch.
    const trustVisitor = !isNonEdgeUserAppProxyRequest(c.req.raw.headers)
    const headers = publishedProxyRequestHeaders(c.req.raw.headers, { trustVisitor })
    const init: RequestInit = { method: c.req.method, headers, redirect: 'manual' }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') init.body = await c.req.arrayBuffer()

    const { publishedRuntimeKey } = await import('./lib/runtime-key')
    const resp = await runtimeFetch({
      logTag: 'published/api',
      runtimeKey: publishedRuntimeKey(project.id),
      retryOnMisroute: c.req.method === 'GET' || c.req.method === 'HEAD',
      init,
      resolve: async () => {
        const fresh = await getMetalPublishedUrl(project.id, subdomain, {
          alwaysOn: (project as any).publishedAlwaysOn === true,
        })
        return `${fresh.url.replace(/\/+$/, '')}${path}${search}`
      },
    })
    const outHeaders = publishedProxyResponseHeaders(resp.headers, { trustVisitor })
    return new Response(resp.body, { status: resp.status, headers: outHeaders })
  } catch (err: any) {
    console.error('[published/api]', err?.message || err)
    return c.json({ error: { code: 'proxy_error', message: 'published proxy failed' } }, 502)
  }
}
app.all('/api/published/:subdomain/api', publishedApiHandler)
app.all('/api/published/:subdomain/api/*', publishedApiHandler)
// A `custom` project's own server can declare any route (`/signin`, `/signout`,
// `/share/*`, `/ingest/*`), and the edge forwards exactly those paths here. The
// handler strips the prefix and proxies them like `/api/*` — with
// `redirect: 'manual'`, so an SSO hand-off keeps its own `Location`. Registered
// after `/wake` and the `/api/*` handlers, which win for their own paths.
app.all('/api/published/:subdomain', publishedApiHandler)
app.all('/api/published/:subdomain/*', publishedApiHandler)

// =============================================================================
// Thumbnail routes
// =============================================================================

app.route('/api', chatAttachmentRoutes())
app.route('/', sharedFileRoutes())
// One-click lifecycle-email unsubscribe (SHO-615). Public; the HMAC-signed
// params are the credential (see middleware/api-auth-gate.ts).
app.route('/api/email', emailUnsubscribeRoutes())

app.post('/api/projects/:projectId/thumbnail', async (c) => {
  const router = thumbnailRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/thumbnail`
  const newReq = new Request(url.toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.post('/api/projects/:projectId/thumbnail/capture', async (c) => {
  const router = thumbnailRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/thumbnail/capture`
  const newReq = new Request(url.toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

app.get('/api/projects/:projectId/thumbnail.png', async (c) => {
  const router = thumbnailRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/thumbnail.png`
  const newReq = new Request(url.toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
  })
  return router.fetch(newReq)
})

app.get('/api/projects/:projectId/thumbnail', async (c) => {
  const router = thumbnailRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/thumbnail`
  const newReq = new Request(url.toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
  })
  return router.fetch(newReq)
})

// =============================================================================
// Runtime routes - Project Vite runtime management
// =============================================================================

// Start project runtime
app.post('/api/projects/:projectId/runtime/start', async (c) => {
  const projectId = c.req.param('projectId')

  if (isKubernetes()) {
    try {
      const { isMetalEnabled, isMetalEligibleProject } = await import('./lib/metal-eligibility')
      if (isMetalEnabled() && isMetalEligibleProject(projectId)) {
        // Metal substrate (incl. the drain cutover): never eagerly create a
        // Knative ksvc here — that would orphan a Service behind metal. Delegate
        // to the shared resolver, which in drain mode yields to a live Knative
        // pod and otherwise serves via metal (authoritative on a miss; rollout
        // mode still falls back to Knative if configured).
        const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
        const resolved = await resolveProjectPodUrl(projectId, { logTag: 'Runtime' })
        const { clientRuntimeUrl } = await import('./lib/host-tunnel')
        return c.json({
          success: true,
          projectId,
          status: 'running',
          // A workspace hosted on a paired desktop reports its mode and no URL:
          // its runtime URL is internal plumbing (see `lib/host-tunnel`).
          url: clientRuntimeUrl(resolved) ?? undefined,
          mode: resolved.mode,
        })
      }
      const { getKnativeProjectManager } = await import('./lib/knative-project-manager')
      const knativeManager = getKnativeProjectManager()
      await knativeManager.createProject(projectId)
      const podUrl = await knativeManager.resolveProjectPodUrl(projectId)
      return c.json({
        success: true,
        projectId,
        status: 'running',
        url: podUrl,
      })
    } catch (err: any) {
      console.error(`[Runtime] Failed to start project ${projectId} in K8s:`, err.message)
      return c.json({ error: `Failed to start runtime: ${err.message}` }, 500)
    }
  }

  const manager = getRuntimeManager()
  const router = runtimeRoutes({ runtimeManager: manager, workspacesDir: WORKSPACES_DIR })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/runtime/start`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.header('x-shogo-open-id')
      ? { 'x-shogo-open-id': c.req.header('x-shogo-open-id')! }
      : undefined,
  })
  return router.fetch(newReq)
})

/**
 * Preemptively warm a project runtime pod.
 *
 * Returns 202 immediately and resolves the pod URL in the background via
 * `getProjectPodUrl()` — the warm-pool-first resolver. This is the hook
 * the homepage composer calls as soon as the user starts a draft project
 * so a warm pod is being claimed/assigned (or cold-started) while they
 * are still typing or talking.
 *
 * Idempotent: repeated calls during pod resolution join the existing
 * `pendingPodRequests` entry inside `getProjectPodUrl`, so spamming
 * this endpoint does not multiply work.
 */
app.post('/api/projects/:projectId/runtime/prewarm', async (c) => {
  const projectId = c.req.param('projectId')

  if (isKubernetes()) {
    try {
      const { getProjectPodUrl } = await import('./lib/knative-project-manager')
      // Fire and forget: the resolver dedupes concurrent requests and
      // promotes a warm pod (or cold-starts) in the background. We
      // intentionally do not await so the homepage gets a snappy 202
      // and the pod warms while the user keeps composing.
      getProjectPodUrl(projectId).catch((err) => {
        console.error(`[Runtime Prewarm] Background prewarm failed for ${projectId}:`, err?.message ?? err)
      })
      return c.json({ success: true, projectId, status: 'warming' }, 202)
    } catch (err: any) {
      console.error(`[Runtime Prewarm] Failed to schedule prewarm for ${projectId}:`, err.message)
      return c.json({ error: `Failed to prewarm runtime: ${err.message}` }, 500)
    }
  }

  // Local desktop: start in the background as well. The project page's
  // sandbox/url request joins RuntimeManager's single-flight promise when it
  // needs the URL, while the prewarm caller returns immediately.
  const manager = getRuntimeManager()
  const openAttemptId = c.req.header('x-shogo-open-id')?.slice(0, 128)
  const existing = manager.status(projectId)
  if (existing?.status === 'running' && existing.agentPort) {
    return c.json({
      success: true,
      projectId,
      status: 'running',
      readyUrl: existing.url,
      url: existing.url,
    })
  }
  void manager.start(projectId, { openAttemptId }).catch((err: any) => {
    console.warn(`[Runtime Prewarm] Local start failed for ${projectId}:`, err?.message ?? err)
  })
  return c.json({ success: true, projectId, status: 'warming' }, 202)
})

// Stop project runtime
app.post('/api/projects/:projectId/runtime/stop', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    try {
      // Metal: explicit stop means suspend-to-snapshot (frees host RAM) — and
      // the agent saves the workspace source to the durable S3 backup on the way
      // down, so a later resume on a DIFFERENT metal host is safe. Knative has no
      // per-service manual stop here: it scales to zero on its own idle timeout,
      // so this stays a compatibility no-op for Knative-owned projects.
      const { isMetalEnabled, isMetalEligibleProject } = await import('./lib/metal-eligibility')
      if (isMetalEnabled() && isMetalEligibleProject(projectId)) {
        const { MetalSubstrate } = await import('./lib/substrate/metal-substrate')
        const { suspended, busy } = await new MetalSubstrate().suspend(projectId)
        return c.json({
          success: true,
          projectId,
          status: 'scaling_down',
          substrate: 'metal',
          suspended,
          busy,
          message: busy
            ? 'Project is mid-generation; left running'
            : suspended
              ? 'Project suspended to snapshot'
              : 'Project runtime is not running',
        })
      }
      // Knative: scales to zero automatically after idle timeout.
      return c.json({
        success: true,
        projectId,
        status: 'scaling_down',
        substrate: 'knative',
        message: 'Project will scale to zero after idle timeout',
      })
    } catch (error: any) {
      console.error('[Runtime] Stop error:', error)
      return c.json(
        { error: { code: 'stop_failed', message: error.message || 'Failed to stop runtime' } },
        500
      )
    }
  } else {
    // Local development: Use RuntimeManager (host mode).
    const manager = getRuntimeManager()
    const router = runtimeRoutes({ runtimeManager: manager, workspacesDir: WORKSPACES_DIR })
    const url = new URL(c.req.url)
    url.pathname = `/projects/${projectId}/runtime/stop`
    const newReq = new Request(url.toString(), { method: 'POST' })
    return router.fetch(newReq)
  }
})

/**
 * Metro / Expo device preview metadata.
 *
 * Studio's mobile preview pane fetches this to render the QR + `exp://`
 * link the user opens in Expo Go. The shape mirrors what the runtime pod
 * returns from `/preview/metro`, with one tweak: when running in K8s we
 * substitute the cloud-hosted public preview hostname into the device
 * URL so the phone connects to the tunneled endpoint, not localhost.
 */
app.get('/api/projects/:projectId/preview/metro', async (c) => {
  const projectId = c.req.param('projectId')

  // Cloud: device preview is intentionally not yet implemented in cloud
  // pods (DEVICE_PREVIEW_CLOUD_TODO). The runtime returns the cloud-todo
  // shape verbatim — we just forward it.
  if (isKubernetes()) {
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const response = await runtimeFetch({
        logTag: 'preview/metro',
        init: { method: 'GET' },
        resolve: async () => {
          const target = await getProjectPodTarget(projectId)
          return { url: `${target.url}/preview/metro`, runtimeKey: target.runtimeKey ?? null }
        },
      })
      if (!response.ok) {
        return c.json({ error: 'Metro metadata fetch failed' }, response.status as any)
      }
      return c.json(await response.json())
    } catch (err: any) {
      // Pod not reachable: still surface the cloud-todo shape so Studio
      // can render its hint instead of a generic 502.
      return c.json({
        devServer: 'metro',
        deviceMode: 'cloud-todo',
        metroUrl: null,
        metroPort: null,
        publicUrl: null,
        message: 'Cloud device preview is not yet supported. Use Shogo Local Mode for on-device preview.',
        docs: 'https://docs.shogo.ai/local-mode/device-preview',
        _detail: err?.message,
      })
    }
  }

  // Local dev: forward to the in-process agent-runtime via its agentPort.
  // The runtime, when in localMode, is running `expo start --tunnel` and
  // will return the captured `exp://...exp.direct/...` URL.
  try {
    const manager = getRuntimeManager()
    const runtime = manager.status(projectId)
    if (!runtime?.agentPort) {
      return c.json({
        devServer: 'unknown',
        deviceMode: 'not-applicable',
        metroUrl: null,
        metroPort: null,
        publicUrl: null,
        message:
          'Project runtime is not running locally — start the project to enable device preview.',
        docs: null,
      })
    }
    const response = await fetch(`http://localhost:${runtime.agentPort}/preview/metro`, {
      method: 'GET',
    })
    if (!response.ok) {
      return c.json({ error: 'Metro metadata fetch failed' }, response.status as any)
    }
    return c.json(await response.json())
  } catch (err: any) {
    return c.json({ error: 'Metro metadata fetch failed', detail: err?.message }, 502)
  }
})

// Restart project runtime (useful after template copy or file changes)
// In Kubernetes, this triggers a rebuild in the runtime pod
app.post('/api/projects/:projectId/runtime/restart', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod's /preview/restart endpoint
    // This triggers a rebuild (vite build) and restarts the preview server
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const podTarget = await getProjectPodTarget(projectId)
      const podUrl = podTarget.url

      console.log(`[Runtime Restart] Proxying to runtime pod: ${podUrl}/preview/restart`)

      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const response = await runtimeFetch({
        logTag: 'preview/restart',
        runtimeKey: podTarget.runtimeKey ?? null,
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/preview/restart`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      if (!response.ok) {
        const errorText = await response.text()
        console.error(`[Runtime Restart] Pod returned error:`, errorText)
        return c.json({
          error: { code: 'restart_failed', message: `Rebuild failed (HTTP ${response.status}): ${errorText}` },
        }, response.status as any)
      }
      
      const result = await response.json()
      return c.json({
        success: true,
        projectId,
        ...result,
      })
    } catch (err: any) {
      console.error('[Runtime Restart] Error:', err)
      return c.json({
        error: { code: 'restart_failed', message: err.message || `Failed to restart runtime for project ${projectId}` },
      }, 500)
    }
  }
  
  // Local development: use RuntimeManager
  const manager = getRuntimeManager()
  const router = runtimeRoutes({ runtimeManager: manager, workspacesDir: WORKSPACES_DIR })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/runtime/restart`
  const newReq = new Request(url.toString(), { method: 'POST' })
  return router.fetch(newReq)
})

/**
 * Sanitize raw Knative/Kubernetes status messages for end-user display.
 * Technical messages (e.g. "Configuration ... does not have any ready Revision")
 * are replaced with friendly text. Raw messages are still logged server-side.
 */
function friendlyRuntimeMessage(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback
  // Knative revision not ready yet — most common during cold start
  if (raw.includes('does not have any ready Revision')) return 'Your project is starting up — this usually takes a few seconds...'
  // Container still being created
  if (raw.includes('ContainerCreating') || raw.includes('PodInitializing')) return 'Setting up your project environment...'
  // Image pull in progress
  if (raw.includes('ImagePull') || raw.includes('Pulling image')) return 'Preparing your project environment...'
  // Catch-all for other Knative internals (Revision, Configuration, namespace references)
  if (raw.includes('Revision') || raw.includes('Configuration "')) return fallback
  // Message looks safe for users — pass it through
  return raw
}

// Get project runtime status
// This is a lightweight endpoint that doesn't create or wait for pods.
// Frontend should poll this to check if the pod is ready before making other requests.
app.get('/api/projects/:projectId/runtime/status', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    const pinned = await pinChatToHomeRegion(c, projectId)
    if (pinned) return pinned

    // Metal: read status straight from the owning host's node-agent (exists /
    // ready / replicas). Metal has no Knative Revision/health-check machinery, so
    // it maps onto the same not_found / starting / running shape the frontend
    // poller expects, then short-circuits before the Knative path below.
    try {
      const { isMetalEnabled, isMetalEligibleProject } = await import('./lib/metal-eligibility')
      if (isMetalEnabled() && isMetalEligibleProject(projectId)) {
        const { MetalSubstrate } = await import('./lib/substrate/metal-substrate')
        const s = await new MetalSubstrate().getStatus(projectId)
        // Durability says whether this VM's work has reached the durable repo.
        // A cold boot restores the durable copy, so a runtime that is not
        // durable is one stop away from losing the user's changes — the UI
        // needs to say so (SHO-442). Absent when the project has no assigned VM.
        const durability = s.durability
        if (!s.exists) {
          return c.json({ projectId, status: 'not_found', message: 'Project runtime not created yet', ready: false })
        }
        if (!s.ready) {
          return c.json({ projectId, status: 'starting', message: 'Project runtime is starting...', ready: false, replicas: s.replicas, ...(durability ? { durability } : {}) })
        }
        return c.json({ projectId, status: 'running', message: 'Project runtime is ready', ready: true, replicas: s.replicas, url: s.url, ...(durability ? { durability } : {}) })
      }
    } catch (error: any) {
      console.error('[Runtime] Metal status failed, falling back:', error?.message ?? error)
      // fall through to the Knative path below
    }
    // In Kubernetes: Get Knative service status AND verify with active health check
    try {
      const { getKnativeProjectManager } = await import('./lib/knative-project-manager')
      const manager = getKnativeProjectManager()
      const status = await manager.getStatus(projectId)
      
      if (!status.exists) {
        // Pod doesn't exist yet - return "not_found" (frontend should trigger creation)
        return c.json({
          projectId,
          status: 'not_found',
          message: 'Project runtime not created yet',
          ready: false,
        })
      } else if (!status.ready) {
        // Pod exists but Knative says it's not ready
        // Log raw Knative message for debugging, send friendly message to user
        if (status.message) {
          console.log(`[Runtime] Raw Knative status for ${projectId}: ${status.message}`)
        }
        return c.json({
          projectId,
          status: 'starting',
          message: friendlyRuntimeMessage(status.message, 'Project runtime is starting...'),
          ready: false,
          replicas: status.replicas,
        })
      } else {
        // Knative says ready - but verify with active health check
        // This ensures the pod is actually responding before we tell frontend to load iframe
        const healthy = await manager.healthCheck(projectId)
        
        if (healthy) {
          return c.json({
            projectId,
            status: 'running',
            message: 'Project runtime is ready',
            ready: true,
            replicas: status.replicas,
            url: status.url,
          })
        } else {
          // Knative says ready but health check failed - pod is still warming up
          return c.json({
            projectId,
            status: 'starting',
            message: 'Project runtime is warming up...',
            ready: false,
            replicas: status.replicas,
          })
        }
      }
    } catch (error: any) {
      console.error('[Runtime] Failed to get project status:', error)
      return c.json({
        projectId,
        status: 'error',
        message: friendlyRuntimeMessage(error.message, 'Failed to check project status'),
        ready: false,
      }, 500)
    }
  } else {
    // Local development: Use RuntimeManager
    const manager = getRuntimeManager()
    const router = runtimeRoutes({ runtimeManager: manager, workspacesDir: WORKSPACES_DIR })
    const url = new URL(c.req.url)
    url.pathname = `/projects/${c.req.param('projectId')}/runtime/status`
    const newReq = new Request(url.toString(), { method: 'GET' })
    return router.fetch(newReq)
  }
})

// Get project sandbox URL for iframe embedding
// Query params:
//   ?wait=true  - Wait for pod to be ready (default: true for backwards compatibility)
//   ?wait=false - Return immediately with status, don't wait
//   ?mode=subdomain - Return subdomain-based preview URL (new, recommended)
//   ?mode=proxy - Return proxy-based preview URL (legacy, default for backwards compat)
app.get('/api/projects/:projectId/sandbox/url', async (c) => {
  const projectId = c.req.param('projectId')

  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const wsId = await verifyProjectAccess(userId, projectId)
  if (!wsId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  // Funnel step between "sent a message" and "came back": the authenticated
  // preview fetch is the moment a user actually sees what was built, so it
  // stamps `firstPreviewSeenAt` once (SHO-258 §7) and sends PostHog
  // `preview_seen` once per user, project and day. Fire-and-forget — never
  // delay the preview on a metrics write.
  void import('./lib/usage-cap-events')
    .then(({ recordFirstPreviewSeen }) => recordFirstPreviewSeen(userId, projectId))
    .catch(() => {})

  // The canvas iframe must point at the runtime the agent edits, which only
  // the workspace's home region resolves (see the preview wake route).
  const pinned = await pinChatToHomeRegion(c, projectId)
  if (pinned) return pinned

  const shouldWait = c.req.query('wait') !== 'false' // Default to waiting for backwards compat
  const previewMode = c.req.query('mode') || 'subdomain' // Default to subdomain mode
  
  if (isKubernetes()) {
    // Metal microVM substrate: when this project is served by the bare-metal
    // warm pool (SHOGO_METAL_ALL_PROJECTS or per-project rollout), readiness is
    // owned by the metal controller — NOT Knative. Polling Knative here always
    // sees replicas:0 for a metal project, so `?wait=true` (the studio's open /
    // "is it online?" gate) waits the full 60s and returns 202 even though the
    // BM already has the project resumed and serving. Resolve via metal instead:
    // a successful assign/resume means the runtime is up; a miss is a fast
    // retryable 202. No Knative fallback here in metal-only mode.
    const { isMetalEnabled, isMetalEligibleProject } = await import('./lib/metal-eligibility')
    if (isMetalEnabled() && isMetalEligibleProject(projectId)) {
      const { generatePreviewToken } = await import('./lib/preview-token')
      const { getPreviewUrl } = await import('./lib/knative-project-manager')
      const host = c.req.header('x-original-host') || c.req.header('host') || 'localhost'
      const protocol = 'https'
      const previewToken = await generatePreviewToken(projectId)
      // In metal mode the browser reaches the runtime same-origin through this
      // API's agent-proxy (the BM is mesh-only, not publicly routable).
      const agentUrl = `${protocol}://${host}/api/projects/${projectId}/agent-proxy`
      let previewUrl: string
      let legacyProxyUrl: string
      if (previewMode === 'subdomain') {
        previewUrl = `${getPreviewUrl(projectId)}/?__preview_token=${previewToken}`
        legacyProxyUrl = `${protocol}://${host}/api/projects/${projectId}/preview/`
      } else {
        previewUrl = `${protocol}://${host}/api/projects/${projectId}/preview/`
        legacyProxyUrl = previewUrl
      }
      const canvasBaseUrl = previewMode === 'subdomain' ? getPreviewUrl(projectId) : agentUrl
      // Where to send a BROWSER for a top-level visit. The preview subdomain is
      // per-project and only routable once its pod, DomainMapping and edge
      // records are all live, so a cold link there can fail before any of our
      // code runs; the loader page on this origin waits that out instead.
      const loaderUrl =
        previewMode === 'subdomain' ? `${protocol}://${host}/api/preview/${projectId}/open` : null
      const metalBody = (ready: boolean) => ({
        url: previewUrl,
        proxyUrl: legacyProxyUrl,
        directUrl: agentUrl,
        agentUrl,
        canvasBaseUrl,
        ...(loaderUrl && { loaderUrl }),
        sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups',
        status: ready ? 'running' : 'starting',
        ready,
        mode: previewMode,
        ...(ready ? {} : { message: 'Runtime is still starting. Please retry this request.' }),
      })
      // Sticky-drain cutover: if this project still has a LIVE Knative pod,
      // yield to it (fall through to the Knative status path below) so the old
      // fleet drains without interruption. Only projects whose pod is gone (or
      // brand-new ones) are served via metal. Non-mutating probe (won't wake a
      // scaled-to-zero pod). On an unknown probe state, do NOT resume on metal
      // (would dual-run) — report retryable so the studio polls again.
      let drainYieldToKnative = false
      try {
        const { drainLiveKnativeUrl } = await import('./lib/metal-drain')
        drainYieldToKnative = (await drainLiveKnativeUrl(projectId)) != null
      } catch (err: any) {
        console.log(`[sandbox/url] ${projectId.slice(0, 8)} drain probe failed; retryable (no dual-run): ${err?.message ?? err}`)
        return c.json(metalBody(false), 202)
      }
      if (!drainYieldToKnative) {
      // wait=false is a non-blocking status poll — don't trigger a resume here;
      // report not-ready so the client polls again with wait=true (the open gate).
      if (!shouldWait) {
        return c.json(metalBody(false), 202)
      }
      try {
        // Resolves once the project's anchored workspace runtime
        // (`ws:proj:<projectId>`) is resumed/booted and reachable; throws while
        // starting. Must be the same resolver the preview wake/open/render and
        // agent-proxy routes use: a bare per-project assign here would boot a
        // second VM for the project that races the anchored one for the same
        // durable source archive.
        const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
        await resolveProjectPodUrl(projectId, { logTag: 'sandbox/url' })
        console.log(`[sandbox/url] ${projectId.slice(0, 8)} ready via metal`)
        rememberMetalPreviewRegion(projectId)
        // Per-user open cap: record this open and suspend the user's
        // least-recently-opened project(s) beyond METAL_MAX_OPEN_PROJECTS_PER_USER
        // so one user can't pin unbounded host RAM. Fire-and-forget: never blocks
        // or fails the open (suspend is reversible — resumes on next open).
        void import('./lib/metal-user-open-limit')
          .then((m) => m.enforceUserMetalOpenLimit(userId, projectId))
          .catch((err) => console.warn(`[sandbox/url] user open-limit enforce failed (non-fatal): ${err?.message ?? err}`))
        // Opening this project may have put others in the workspace to sleep
        // to fit its compute budget; tell the user once, with an upgrade path.
        let budgetNotice: unknown = null
        try {
          const { getMetalPlacementRegistry } = await import('./lib/metal-placement-registry')
          const { workspaceRuntimeKey } = await import('./lib/metal-warm-pool-controller')
          const { describeSleepNotice } = await import('./lib/workspace-compute-budget')
          const notice = await getMetalPlacementRegistry().takeBudgetNotice<
            import('./lib/workspace-compute-budget').BudgetNotice
          >(workspaceRuntimeKey('', projectId))
          if (notice) budgetNotice = await describeSleepNotice(notice)
        } catch (err: any) {
          console.warn(`[sandbox/url] budget notice failed (non-fatal): ${err?.message ?? err}`)
        }
        return c.json({ ...metalBody(true), ...(budgetNotice ? { budgetNotice } : {}) }, 200)
      } catch (err: any) {
        const { WorkspaceCapacityError, describeCapacityRefusal } = await import('./lib/workspace-compute-budget')
        if (err instanceof WorkspaceCapacityError) {
          const described = await describeCapacityRefusal(err).catch(() => null)
          return c.json(
            {
              error: 'workspace_capacity',
              message:
                described?.message ??
                'Your workspace is out of room for running projects. Stop a project or upgrade your instance size.',
              capacity: described,
            },
            409,
          )
        }
        console.log(`[sandbox/url] ${projectId.slice(0, 8)} metal still starting: ${err?.message ?? err}`)
        return c.json(metalBody(false), 202)
      }
      }
      // drain mode with a live Knative pod: fall through to the Knative path
      // below, which reports the running pod as ready.
    }

    // In Kubernetes: Return preview URL based on mode
    const { getProjectPodUrl, getKnativeProjectManager, getPreviewUrl } = await import('./lib/knative-project-manager')
    const { generatePreviewToken } = await import('./lib/preview-token')
    
    // First check current status
    const manager = getKnativeProjectManager()
    const status = await manager.getStatus(projectId)

    // All unified projects have an agent URL
    
    // Build the preview URL based on mode
    const host = c.req.header('x-original-host') || c.req.header('host') || 'localhost'
    const protocol = 'https'
    
    // Generate preview token (valid for 1 hour)
    const previewToken = await generatePreviewToken(projectId)
    
    let previewUrl: string
    let legacyProxyUrl: string
    
    if (previewMode === 'subdomain') {
      // New subdomain-based preview (recommended)
      // Format: https://preview--{projectId}--{env}.{domain}/?__preview_token=...
      const subdomainBaseUrl = getPreviewUrl(projectId)
      console.log(`[sandbox/url] getPreviewUrl(${projectId}) = ${subdomainBaseUrl}`)
      previewUrl = `${subdomainBaseUrl}/?__preview_token=${previewToken}`
      legacyProxyUrl = `${protocol}://${host}/api/projects/${projectId}/preview/`
    } else {
      // Legacy proxy-based preview (fallback)
      previewUrl = `${protocol}://${host}/api/projects/${projectId}/preview/`
      legacyProxyUrl = previewUrl
    }
    
    console.log(`[sandbox/url] projectId=${projectId} mode=${previewMode} host=${host}`)
    console.log(`[sandbox/url] previewUrl=${previewUrl}`)
    console.log(`[sandbox/url] legacyProxyUrl=${legacyProxyUrl}`)
    console.log(`[sandbox/url] status: exists=${status.exists} ready=${status.ready}`)
    
    // Agent URL for chat (proxied through API to avoid CORS issues)
    const agentUrl = `${protocol}://${host}/api/projects/${projectId}/agent-proxy`

    // Canvas iframe loads directly from the runtime (not through the proxy)
    // so fetch('/api/...') resolves same-origin to the project's API server.
    // In production this is the preview subdomain; locally it's the direct runtime port.
    const canvasBaseUrl = previewMode === 'subdomain'
      ? getPreviewUrl(projectId)
      : `${protocol}://${host}/api/projects/${projectId}/agent-proxy`

    // Where to send a BROWSER for a top-level visit (new tab, shared link) —
    // see the loader route above. The subdomain stays the iframe/canvas origin;
    // only the standalone navigation detours through this origin so a cold or
    // not-yet-routable preview hostname can't hand the user a browser error.
    const loaderUrl = previewMode === 'subdomain'
      ? `${protocol}://${host}/api/preview/${projectId}/open`
      : null

    // A Knative Service reports Ready=True even when scaled to zero
    // (actualReplicas=0). Returning ready:true for a cold service sends the
    // user to a URL that may show "site can't be reached" until the pod cold-
    // starts (prod: ~121 "can't be reached"/5d). Only fast-path when the pod
    // is actually serving; if it's Ready but scaled to zero, actively probe
    // (which wakes it via the Knative activator) and fall through to the
    // wake/wait path if it doesn't respond in time.
    let servingNow = status.exists && status.ready && status.replicas > 0
    if (status.exists && status.ready && status.replicas === 0) {
      console.log(`[sandbox/url] ${projectId} is Ready but scaled to zero — probing to wake before reporting ready`)
      servingNow = await manager.healthCheck(projectId)
    }

    // If pod is already running, return immediately
    if (servingNow) {
      console.log(`[sandbox/url] Returning ready response with url=${previewUrl}`)

      // Auto-capture thumbnail if missing (fire-and-forget)
      prisma.project.findUnique({ where: { id: projectId }, select: { thumbnailUrl: true } })
        .then((proj) => {
          if (proj && !proj.thumbnailUrl) {
            const captureUrl = agentUrl || previewUrl
            setTimeout(() => {
              fetch(`${protocol}://${host}/api/projects/${projectId}/thumbnail/capture`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: captureUrl }),
              }).catch(() => {})
            }, 3000)
          }
        })
        .catch(() => {})

      const resolvedDirectUrl = await manager.resolveProjectPodUrl(projectId)
      return c.json({
        url: previewUrl,
        proxyUrl: legacyProxyUrl, // Backwards compat - legacy proxy URL
        directUrl: resolvedDirectUrl,
        ...(agentUrl && { agentUrl }),
        ...(canvasBaseUrl && { canvasBaseUrl }),
        ...(loaderUrl && { loaderUrl }),
        sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups',
        status: 'running',
        ready: true,
        mode: previewMode,
      }, 200)
    }
    
    const resolvedDirectUrl = await manager.resolveProjectPodUrl(projectId)

    // Pod doesn't exist or isn't ready
    if (!shouldWait) {
      // Caller requested non-blocking - return current status
      // This triggers pod creation in the background if needed
      if (!status.exists) {
        getProjectPodUrl(projectId).catch(err => {
          console.error(`[Runtime] Background pod creation failed for ${projectId}:`, err)
        })
      } else if (status.ready && status.replicas === 0) {
        // Cold (scaled-to-zero) pod: kick a background probe to wake it via
        // the activator so the client's next poll finds it serving.
        manager.healthCheck(projectId).catch(() => {})
      }
      
      console.log(`[sandbox/url] Returning non-blocking response (wait=false) with url=${previewUrl}`)
      return c.json({
        url: previewUrl,
        proxyUrl: legacyProxyUrl,
        directUrl: resolvedDirectUrl,
        ...(agentUrl && { agentUrl }),
        ...(canvasBaseUrl && { canvasBaseUrl }),
        ...(loaderUrl && { loaderUrl }),
        sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups',
        status: status.exists ? 'starting' : 'creating',
        ready: false,
        mode: previewMode,
        message: status.exists 
          ? 'Project runtime is starting, please poll /runtime/status until ready'
          : 'Project runtime is being created, please poll /runtime/status until ready',
      }, 202)
    }
    
    // Wait for pod — cap at 60s to stay well under Cloudflare's 100s timeout.
    // If the pod isn't ready in time, return 202 so the client can poll.
    const SANDBOX_WAIT_MS = 60_000
    try {
      await Promise.race([
        getProjectPodUrl(projectId),
        new Promise((_, reject) => setTimeout(() => reject(new Error('sandbox_wait_timeout')), SANDBOX_WAIT_MS)),
      ])
      
      console.log(`[sandbox/url] Returning waited response with url=${previewUrl}`)
      return c.json({
        url: previewUrl,
        proxyUrl: legacyProxyUrl,
        directUrl: resolvedDirectUrl,
        ...(agentUrl && { agentUrl }),
        ...(canvasBaseUrl && { canvasBaseUrl }),
        ...(loaderUrl && { loaderUrl }),
        sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups',
        status: 'running',
        ready: true,
        mode: previewMode,
      }, 200)
    } catch (error: any) {
      if (error.message === 'sandbox_wait_timeout') {
        console.log(`[sandbox/url] Wait timed out after ${SANDBOX_WAIT_MS}ms, returning 202 for client retry`)
        return c.json({
          url: previewUrl,
          proxyUrl: legacyProxyUrl,
          directUrl: resolvedDirectUrl,
          ...(agentUrl && { agentUrl }),
        ...(canvasBaseUrl && { canvasBaseUrl }),
        ...(loaderUrl && { loaderUrl }),
          sandbox: 'allow-scripts allow-same-origin allow-forms allow-popups',
          status: 'starting',
          ready: false,
          mode: previewMode,
          message: 'Runtime is still starting. Please retry this request.',
        }, 202)
      }
      console.error('[Runtime] Failed to get project pod URL:', error)
      console.log(`[sandbox/url] Returning error response with url=${previewUrl}`)
      return c.json({
        url: previewUrl,
        proxyUrl: legacyProxyUrl,
        status: 'error',
        ready: false,
        mode: previewMode,
        error: { code: 'pod_unavailable', message: error.message || 'Failed to start project runtime' }
      }, 503)
    }
  } else {
    // Local development: Use RuntimeManager
    const manager = getRuntimeManager()
    const router = runtimeRoutes({ runtimeManager: manager, workspacesDir: WORKSPACES_DIR })
    const url = new URL(c.req.url)
    url.pathname = `/projects/${projectId}/sandbox/url`
    const newReq = new Request(url.toString(), {
      method: 'GET',
      headers: { host: c.req.header('host') || `localhost:${process.env.API_PORT || process.env.PORT || '8002'}` },
    })
    return router.fetch(newReq)
  }
})

// =============================================================================
// Preview Proxy - Proxies preview requests to project runtime pods (Kubernetes only)
// =============================================================================

// Preview proxy for project runtime (all methods, all paths)
// Routes to the /preview/ endpoint on the runtime server which proxies to Vite
app.all('/api/projects/:projectId/preview/*', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (!isKubernetes()) {
    // In local dev, redirect to the local Vite dev server directly
    const manager = getRuntimeManager()
    const runtime = manager.status(projectId)
    if (runtime?.url) {
      const path = c.req.path.replace(`/api/projects/${projectId}/preview`, '') || '/'
      return c.redirect(`${runtime.url}${path}`)
    }
    return c.json({ error: { code: 'not_running', message: 'Project runtime not running' } }, 404)
  }

  const pinned = await pinChatToHomeRegion(c, projectId)
  if (pinned) return pinned
  
  try {
    const { getProjectPodTarget } = await import('./lib/knative-project-manager')
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const target = await getProjectPodTarget(projectId)

    // Extract the path after /preview/ and route to /preview/ on the runtime
    // The runtime server proxies /preview/* to the Vite dev server on port 5173
    const path = c.req.path.replace(`/api/projects/${projectId}/preview`, '') || '/'
    const targetUrl = `${target.url}/preview${path}`
    
    // Tell runtime the external base path for URL rewriting in HTML
    const externalBasePath = `/api/projects/${projectId}/preview/`
    
    console.log(`[PreviewProxy] Proxying ${c.req.method} ${path} to ${targetUrl} (external base: ${externalBasePath})`)
    
    // Forward the request to the project pod's preview proxy
    const headers = new Headers()
    
    // Pass the external base path for HTML rewriting
    headers.set('X-Proxy-Base-Path', externalBasePath)
    
    // Copy relevant headers
    const contentType = c.req.header('content-type')
    if (contentType) headers.set('content-type', contentType)
    const accept = c.req.header('accept')
    if (accept) headers.set('accept', accept)
    const acceptEncoding = c.req.header('accept-encoding')
    if (acceptEncoding) headers.set('accept-encoding', acceptEncoding)
    
    // Handle WebSocket upgrade for HMR
    const upgrade = c.req.header('upgrade')
    if (upgrade) {
      headers.set('upgrade', upgrade)
      headers.set('connection', 'upgrade')
      const wsKey = c.req.header('sec-websocket-key')
      if (wsKey) headers.set('sec-websocket-key', wsKey)
      const wsVersion = c.req.header('sec-websocket-version')
      if (wsVersion) headers.set('sec-websocket-version', wsVersion)
    }
    
    const requestInit: RequestInit = {
      method: c.req.method,
      headers,
    }
    
    // Include body for non-GET requests
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      requestInit.body = await c.req.arrayBuffer()
    }
    
    const response = await runtimeFetch({
      logTag: 'preview/relay',
      runtimeKey: target.runtimeKey ?? null,
      init: requestInit,
      resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/preview${path}`, runtimeKey: fresh.runtimeKey }
        },
    })
    
    // Copy response headers
    //
    // We deliberately strip `set-cookie` from the app's responses: the preview
    // is served on the same origin as Studio, so any cookie the user app sets
    // would be stored against the Studio origin and would stomp the platform's
    // session cookie (and vice versa). The SDK uses Bearer tokens in local
    // storage for auth, so dropping cookies does not break functionality.
    // See also apps/api/src/auth.ts `advanced.cookiePrefix`.
    const responseHeaders = new Headers()
    response.headers.forEach((value, key) => {
      const k = key.toLowerCase()
      if (k === 'transfer-encoding' || k === 'connection') return
      if (k === 'set-cookie') return
      responseHeaders.set(key, value)
    })

    // Add CORS headers for preview
    responseHeaders.set('access-control-allow-origin', '*')
    responseHeaders.set('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS')
    responseHeaders.set('access-control-allow-headers', '*')
    
    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    })
  } catch (error: any) {
    console.error('[PreviewProxy] Error:', error)
    return c.json({
      error: { code: 'proxy_error', message: error.message || 'Failed to proxy request' }
    }, 502)
  }
})

// Handle the base preview path without trailing content
app.all('/api/projects/:projectId/preview', async (c) => {
  // Redirect to the path with trailing slash
  const projectId = c.req.param('projectId')
  return c.redirect(`/api/projects/${projectId}/preview/`)
})

// Agent proxy - forwards requests directly to agent-runtime pod without /preview prefix
// Includes retry logic for cold-start scenarios where the pod may be scaling up.
app.all('/api/projects/:projectId/agent-proxy/*', async (c) => {
  if (isShuttingDown) {
    return c.json({ error: { code: 'shutting_down', message: 'Server is shutting down, please retry', retryable: true } }, 503)
  }

  const projectId = c.req.param('projectId')
  const path = c.req.path.replace(`/api/projects/${projectId}/agent-proxy`, '') || '/'
  const qs = new URL(c.req.url).search

  const isWebchatPath =
    path === '/agent/channels/webchat/widget.js' ||
    path === '/agent/channels/webchat/health' ||
    path === '/agent/channels/webchat/config' ||
    path === '/agent/channels/webchat/session' ||
    path === '/agent/channels/webchat/message' ||
    path.startsWith('/agent/channels/webchat/events/')
  const isChannelIngressPath = isPublicChannelIngressPath(c.req.path)
  // Generic webhook channel is reachable without a Shogo session. If the
  // caller sent `Authorization: Bearer <non-shogo_sk>` but no X-Webhook-Secret
  // they are following the old docs — guide them to the right header.
  const isWebhookIngressPath =
    path === '/agent/channels/webhook/incoming' ||
    /^\/agent\/channels\/webhook\/outbox\/[^/]+$/.test(path)
  if (isWebhookIngressPath) {
    const authHeader = c.req.header('authorization') || ''
    const secretHeader = c.req.header('x-webhook-secret') || ''
    if (authHeader.startsWith('Bearer ') && !authHeader.startsWith('Bearer shogo_sk_') && !secretHeader) {
      return c.json({ error: 'Send the channel secret in the X-Webhook-Secret header (Authorization is not forwarded to the agent on this path)' }, 401)
    }
  }
  // Teams activities carry Bot Framework JWTs in Authorization; forward that
  // header to the runtime so botframework-auth.ts can validate it.
  const isTeamsIngressPath = path === '/agent/channels/teams/messages'
  let authedUserId: string | null = null
  let authedWorkspaceId: string | null = null
  if (!isWebchatPath && !isChannelIngressPath) {
    const userId = await getAuthUserId(c)
    if (!userId) {
      return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
    }
    const workspaceId = await verifyProjectAccess(userId, projectId)
    if (!workspaceId) {
      return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
    }
    authedUserId = userId
    authedWorkspaceId = workspaceId
  }

  // Region-pin: the agent-runtime pod this proxies to is ephemeral,
  // pod-local state (`.shogo/plans`, worktrees, quick-actions, etc.) — not
  // durable cross-region data. Chat writes/reads are already pinned to the
  // project's home region (see `pinChatToHomeRegion` call sites below); this
  // route was the one gap: an unpinned GET landing in a peer region resolves
  // (or cold-spawns) a *different* pod there, so a plan/file created via a
  // home-region chat turn 404s when the Plans panel's poll lands elsewhere.
  // Reuses the same helper — it only needs `projectId`, nothing chat-specific.
  const agentProxyPinned = await pinChatToHomeRegion(c, projectId)
  if (agentProxyPinned) return agentProxyPinned

  // Detect chat-stream calls so we can bracket them with a billing session.
  // The runtime accumulates many AI proxy calls per turn; without a session
  // each LLM round-trip would emit its own `ai_proxy_completion` row.
  const isChatStream = c.req.method === 'POST' && path === '/agent/chat' && !!authedWorkspaceId && !!authedUserId

  // Refresh the idle-eviction window before fan-out. Every proxied
  // request — chat turn, sidebar refresh, file fetch, runtime
  // health check — counts as the user "interacting with the
  // project", so the embedded WorkerRuntimeManager should not see
  // the slot as idle. Stream chunks separately reset the timer
  // below so a single 16-minute Opus turn also stays alive.
  try { getRuntimeManager().touch(projectId) } catch { /* runtime not local */ }

  const { resolveAgentProxyPodUrl } = await import('./lib/agent-proxy-resolver')
  const { runtimeFetch } = await import('./lib/runtime-fetch')
  const resolution = await resolveAgentProxyPodUrl(projectId)
  if (!resolution.ok) {
    return c.json(resolution.body, resolution.status)
  }

  // Shared between cloud-pod and tunnel branches: header capture, runtime
  // token derivation, and the billing-session lifecycle. Hoisting them
  // here keeps the two branches semantically identical from the runtime's
  // perspective (same auth, same billing) — the only difference is the
  // transport.
  const contentType = c.req.header('content-type')
  const accept = c.req.header('accept')
  // Conditional reads: the IDE asks the runtime "is this file still the
  // version I have?" with `If-None-Match`, and a 304 lets it skip the body.
  // Only the header carrying it needs forwarding; the `ETag` on the way back
  // already survives the response-header copy below.
  const ifNoneMatch = c.req.header('if-none-match')
  // Media playback through the tunnel asks for byte ranges; the runtime already
  // answers 206s, but the range never reached it (SHO-526).
  const rangeHeader = c.req.header('range')
  const ifRangeHeader = c.req.header('if-range')
  // Every project is served by a merged-root runtime that authenticates with
  // the WORKSPACE token, not the project token — sending the project token
  // here 401s every proxied call (config, quick-actions, workspace
  // tree/search, chat). `authedWorkspaceId` is set for all non-webchat paths;
  // webchat falls back to a (cached) lookup.
  const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
  const runtimeToken = await deriveProjectRuntimeToken(projectId, { workspaceId: authedWorkspaceId })

  // Read the chat-session id from the client. The billing-session map is
  // keyed by `(projectId, chatSessionId)` so concurrent chat sessions on
  // the same project bill independently; without this id we fall back to
  // the legacy projectId-only key, which collides across concurrent turns.
  // We also forward the header to the runtime so its outbound ai-proxy
  // calls stamp the same id.
  const chatSessionIdHeader = isChatStream ? (c.req.header('x-chat-session-id') || undefined) : undefined

  // Open the billing session for chat turns before fanning out to either
  // branch. The handler-level `finally` guard closes it if neither branch
  // hands it off to a tracker (e.g. retry exhaustion, client disconnect).
  let billingSessionHandedOff = false
  if (isChatStream && authedWorkspaceId && authedUserId) {
    // Awaited: the request is about to be forwarded to the runtime, whose
    // very first `accumulateUsage` call must find this session already
    // written (Redis or local) or it will fall through to per-call charging.
    await openSession(projectId, authedWorkspaceId, authedUserId, chatSessionIdHeader)
  }

  // ─── Tunnel branch ─────────────────────────────────────────────────
  // The project is pinned to a paired Instance (VPS / laptop) and the
  // tunnel is live. Forward through the worker's outbound WebSocket
  // instead of fetching a cloud pod — this is what makes a single
  // canonical project URL work for external webhooks regardless of
  // where the agent actually runs.
  if (resolution.kind === 'tunnel') {
    // A raw file body — a chat attachment, or an IDE drop sent as octet-stream —
    // is bytes, and the tunnel relays bodies as text frames, which would corrupt
    // them. Refuse explicitly so the client can fall back to its
    // base64-over-JSON path instead of hanging on a mangled upload. A plain
    // `writeFile` save is the same method+path with a JSON envelope, which the
    // tunnel carries fine, so the refusal has to look at the body's type.
    if (isRawFileUpload(c.req.method, path, contentType)) {
      return c.json(
        {
          error: {
            code: 'attachment_upload_unsupported',
            message:
              'Streamed attachment uploads are not available through a paired machine tunnel — send the file inline instead.',
          },
        },
        501,
      )
    }
    try {
      const { relayAgentProxyViaTunnel } = await import('./lib/tunnel-relay')
      const tunnelHeaders: Record<string, string> = {}
      if (contentType) tunnelHeaders['content-type'] = contentType
      if (accept) tunnelHeaders['accept'] = accept
      if (ifNoneMatch) tunnelHeaders['if-none-match'] = ifNoneMatch
      if (rangeHeader) tunnelHeaders['range'] = rangeHeader
      if (ifRangeHeader) tunnelHeaders['if-range'] = ifRangeHeader
      tunnelHeaders['x-runtime-token'] = runtimeToken
      if (isChatStream && authedUserId) tunnelHeaders['x-billing-user-id'] = authedUserId
      if (chatSessionIdHeader) tunnelHeaders['x-chat-session-id'] = chatSessionIdHeader
      if (isWebchatPath) {
        for (const h of ['origin', 'x-webchat-widget-key', 'x-webchat-session-token', 'x-webchat-session'] as const) {
          const v = c.req.header(h)
          if (v) tunnelHeaders[h] = v
        }
      }
      if (isChannelIngressPath) {
        const sig = c.req.header('x-hub-signature-256')
        if (sig) tunnelHeaders['x-hub-signature-256'] = sig
        if (isTeamsIngressPath) {
          const auth = c.req.header('authorization')
          if (auth) tunnelHeaders['authorization'] = auth
        }
      }
      if (isWebhookIngressPath) {
        const webhookSecret = c.req.header('x-webhook-secret')
        if (webhookSecret) tunnelHeaders['x-webhook-secret'] = webhookSecret
      }
      const tunnelBody = c.req.method === 'GET' || c.req.method === 'HEAD'
        ? undefined
        : await c.req.text()
      return await relayAgentProxyViaTunnel({
        c,
        instanceId: resolution.instanceId,
        workspaceId: resolution.workspaceId,
        projectId,
        agentPath: `${path}${qs}`,
        cleanPath: path,
        method: c.req.method,
        body: tunnelBody,
        headers: tunnelHeaders,
        userId: authedUserId,
        isChatTurn: isChatStream,
        chatSessionId: chatSessionIdHeader,
        onBillingHandoff: () => { billingSessionHandedOff = true },
      })
    } finally {
      if (isChatStream && !billingSessionHandedOff && (await hasSession(projectId, chatSessionIdHeader))) {
        closeSession(projectId, { discardPartial: true, chatSessionId: chatSessionIdHeader }).catch((err) =>
          console.error(`[AgentProxy] Failed to close orphaned tunnel billing session for ${projectId}:`, err),
        )
      }
    }
  }

  const podUrl = resolution.url

  const targetUrl = `${podUrl}${path}${qs}`

  const headers = new Headers()
  if (contentType) headers.set('content-type', contentType)
  if (accept) headers.set('accept', accept)
  if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch)
  if (isWebchatPath) {
    const fwdHeaders = ['origin', 'x-webchat-widget-key', 'x-webchat-session-token', 'x-webchat-session'] as const
    for (const h of fwdHeaders) {
      const v = c.req.header(h)
      if (v) headers.set(h, v)
    }
  }
  if (isChannelIngressPath) {
    const sig = c.req.header('x-hub-signature-256')
    if (sig) headers.set('x-hub-signature-256', sig)
    if (isTeamsIngressPath) {
      const auth = c.req.header('authorization')
      if (auth) headers.set('authorization', auth)
    }
  }
  if (isWebhookIngressPath) {
    const webhookSecret = c.req.header('x-webhook-secret')
    if (webhookSecret) headers.set('x-webhook-secret', webhookSecret)
  }
  headers.set('x-runtime-token', runtimeToken)

  // Forward the real billing user so the runtime can include it in AI proxy
  // calls — same convention as `project-chat.ts`.
  if (isChatStream && authedUserId) {
    headers.set('x-billing-user-id', authedUserId)
  }
  // Forward the chat-session id so the runtime can stamp it on its outbound
  // ai-proxy calls. `accumulateUsage` keys on `(projectId, chatSessionId)`
  // and needs both ends to agree on the id.
  if (chatSessionIdHeader) {
    headers.set('x-chat-session-id', chatSessionIdHeader)
  }

  // A file upload's bytes are streamed, never buffered: a 200 MB archive would
  // otherwise sit in this process's memory twice (SHO-213), and a local-mode
  // IDE drop has no ceiling at all (SHO-627). A stream can only be forwarded
  // once, so that path also skips the cold-start retry loop.
  const streamUpload = isFileUpload(c.req.method, path)
  let requestBody: ArrayBuffer | ReadableStream<Uint8Array> | undefined
  if (streamUpload) {
    const declaredLength = c.req.header('content-length')
    if (isChatAttachmentUpload(c.req.method, path)) {
      // Plan-gated cap (SHO-370): Free is a hard 100 MB on every attachment,
      // paid tiers get the 500 MB body ceiling. Local mode has none (SHO-627),
      // and then no `x-attachment-max-bytes` header goes to the runtime either.
      // Refuse a declared over-cap upload before reading a byte, and hand the
      // runtime the same cap so a chunked body with no `content-length` is still
      // cut off on real bytes.
      const cap = await resolveChatAttachmentCap(authedWorkspaceId ?? '')
      const capBytes = cap.capBytes
      if (capBytes !== null && declaredLength && Number(declaredLength) > capBytes) {
        return c.json(chatAttachmentTooLargeBody({ ...cap, capBytes }), 413)
      }
      if (capBytes !== null) headers.set(CHAT_ATTACHMENT_MAX_BYTES_HEADER, String(capBytes))
    }
    if (declaredLength) headers.set('content-length', declaredLength)
    requestBody = c.req.raw.body ?? undefined
  } else if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    requestBody = await c.req.arrayBuffer()
  }

  try {

  // Retry with exponential backoff for cold-start transient errors.
  // Knative pods can take 60-90s to cold start (S3 restore + deps install).
  const MAX_RETRIES = streamUpload ? 1 : 24
  const BASE_DELAY_MS = 500
  const MAX_DELAY_MS = 5000
  const FETCH_TIMEOUT_MS = 1_800_000
  let lastError: Error | null = null

  const proxyClientSignal = c.req.raw.signal

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    // Per-attempt timeout. Sharing one `AbortSignal.timeout` across all
    // retries means a single timeout aborts every subsequent attempt
    // instantly (the signal is already in the aborted state), wasting the
    // cold-start retry budget. Build a fresh combined signal each attempt.
    const proxyFetchSignal = proxyClientSignal
      ? AbortSignal.any([AbortSignal.timeout(FETCH_TIMEOUT_MS), proxyClientSignal])
      : AbortSignal.timeout(FETCH_TIMEOUT_MS)

    try {
      const response = await runtimeFetch({
        logTag: 'agent-proxy',
        runtimeKey: resolution.runtimeKey ?? null,
        // A body that was streamed cannot be replayed; a buffered one can, and a
        // misroute refused it before any handler ran.
        retryOnMisroute: !streamUpload,
        init: {
          method: c.req.method,
          headers,
          body: requestBody as any,
          signal: proxyFetchSignal,
          ...(streamUpload ? { duplex: 'half' } : {}),
        } as RequestInit,
        resolve: async () => {
          const fresh = await resolveAgentProxyPodUrl(projectId)
          if (!fresh.ok) {
            // A ban that lands mid-retry is a refusal, not a dead pod: throw the
            // hold so the loop below stops and answers 403 (SHO-713) instead of
            // 502 `proxy_error` telling the client to retry a permanent ban.
            const hold = signupTrustHoldOfResult(fresh)
            if (hold) throw new SignupTrustHoldError(hold)
            throw new Error(
              `[AgentProxy] ${projectId} no longer resolves to a pod (${fresh.status} ${fresh.body.error.code})`,
            )
          }
          if (fresh.kind !== 'pod') {
            throw new Error(`[AgentProxy] ${projectId} no longer resolves to a pod`)
          }
          return { url: `${fresh.url}${path}${qs}`, runtimeKey: fresh.runtimeKey }
        },
      })

      if (!response.ok && response.status >= 500 && attempt < MAX_RETRIES) {
        const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
        if (attempt === 1) {
          console.log(`[AgentProxy] ${c.req.method} ${path} → ${response.status}, retrying (cold start?)...`)
        }
        await new Promise(resolve => setTimeout(resolve, delay))
        continue
      }

      // Strip `set-cookie` for the same reason as the preview proxy above:
      // responses from the user's runtime must not be able to set cookies on
      // the Studio origin. Runtime auth uses headers (x-runtime-token /
      // x-webchat-*), not cookies.
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        const k = key.toLowerCase()
        if (k === 'transfer-encoding' || k === 'connection') return
        if (k === 'set-cookie') return
        responseHeaders.set(key, value)
      })
      const reqOrigin = c.req.header('origin')
      responseHeaders.set('access-control-allow-origin', reqOrigin || '*')
      responseHeaders.set('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS')
      responseHeaders.set('access-control-allow-headers', '*')
      if (reqOrigin) responseHeaders.set('access-control-allow-credentials', 'true')
      responseHeaders.set('cross-origin-resource-policy', 'cross-origin')

      const responseContentType = response.headers.get('content-type') || ''
      if (responseContentType.includes('text/event-stream') || responseContentType.includes('text/plain')) {
        responseHeaders.set('X-Accel-Buffering', 'no')
        responseHeaders.set('Cache-Control', 'no-cache, no-transform')
      }

      if (attempt > 1) {
        console.log(`[AgentProxy] ${c.req.method} ${path} succeeded after ${attempt} attempts`)
      }

      const isStreaming = responseContentType.includes('text/event-stream') ||
        (response.body && responseContentType.includes('text/plain'))
      if (isStreaming && response.body) {
        activeProxyConnections++
        // Each forwarded chunk is direct evidence the agent is still
        // producing output — refresh the idle window so the runtime
        // isn't reaped at 15 min during a long Opus turn. The
        // `try/catch` keeps a future RuntimeManager change that
        // throws on `touch()` from breaking active streams.
        let outBody: ReadableStream<Uint8Array> = response.body.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            try { getRuntimeManager().touch(projectId) } catch { /* ignore */ }
            controller.enqueue(chunk)
          },
          flush() { activeProxyConnections-- },
        }))
        // For chat-stream calls, tee the body through the billing tracker
        // so it sees the full SSE stream and closes the session exactly
        // once when the runtime emits `data-turn-complete`. The tracker
        // takes ownership of `closeSession`; mark the handoff so the
        // finally guard below does not double-close.
        if (isChatStream && response.ok) {
          const trackerProject = chatSessionIdHeader
            ? await prisma.project.findUnique({
                where: { id: projectId },
                select: { id: true, workspaceId: true },
              }).catch(() => null)
            : null

          if (trackerProject) {
            let parsedBodyForTracker: any = {}
            if (requestBody) {
              try {
                parsedBodyForTracker = JSON.parse(new TextDecoder().decode(requestBody))
              } catch {
                parsedBodyForTracker = {}
              }
            }
            outBody = teeChatStreamForBilling(
              outBody,
              projectId,
              chatSessionIdHeader,
              (stream) => trackUsageFromStream(stream, parsedBodyForTracker, trackerProject, {
                chatSessionId: chatSessionIdHeader,
              }),
            )
          } else {
            outBody = teeChatStreamForBilling(outBody, projectId, chatSessionIdHeader)
          }
          billingSessionHandedOff = true
        }
        proxyClientSignal?.addEventListener('abort', () => { activeProxyConnections = Math.max(0, activeProxyConnections - 1) })
        return new Response(outBody, { status: response.status, headers: responseHeaders })
      }

      // 304 must carry no body at all (RFC 9110); `fetch` already gives us a
      // null body for it, but be explicit so a future change can't attach one.
      return new Response(response.status === 304 ? null : response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (fetchError: any) {
      lastError = fetchError

      const isTransient =
        fetchError.code === 'ECONNREFUSED' ||
        fetchError.code === 'ECONNRESET' ||
        fetchError.code === 'ETIMEDOUT' ||
        fetchError.cause?.code === 'ECONNREFUSED' ||
        fetchError.cause?.code === 'ECONNRESET' ||
        fetchError.cause?.code === 'ETIMEDOUT' ||
        fetchError.message?.includes('ECONNREFUSED') ||
        fetchError.message?.includes('connection refused')

      const isClientAbort = fetchError.name === 'AbortError' && proxyClientSignal?.aborted
      if (isClientAbort) break

      const isTimeout = fetchError.name === 'TimeoutError' || fetchError.name === 'AbortError'

      if ((isTransient || isTimeout) && attempt < MAX_RETRIES) {
        const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
        if (attempt <= 2) {
          console.log(`[AgentProxy] ${c.req.method} ${path} ${isTimeout ? 'timeout' : 'connection failed'}, retrying in ${delay}ms (attempt ${attempt}/${MAX_RETRIES})`)
        }
        await new Promise(resolve => setTimeout(resolve, delay))
        continue
      }

      break
    }
  }

  if (proxyClientSignal?.aborted) {
    return new Response(null, { status: 499 })
  }
  // A hold raised by the re-resolve above is a refusal: answer its 403 instead of
  // a retryable 502 (SHO-713).
  const heldResponse = signupTrustHoldResponse(lastError)
  if (heldResponse) return heldResponse
  console.error(`[AgentProxy] ${c.req.method} ${path} failed after ${MAX_RETRIES} attempts:`, lastError?.message)
  return c.json(
    { error: { code: 'proxy_error', message: lastError?.message || 'Agent runtime unavailable after retries', retryable: true } },
    502,
  )

  } finally {
    // Guard: discard the billing session if the chat handler exits without
    // handing it off to the tracker (retry exhaustion, client disconnect,
    // non-2xx response, thrown error). We pass `discardPartial: true` so
    // we don't bill for a turn the client never saw.
    if (isChatStream && !billingSessionHandedOff && (await hasSession(projectId, chatSessionIdHeader))) {
      closeSession(projectId, { discardPartial: true, chatSessionId: chatSessionIdHeader }).catch((err) =>
        console.error(`[AgentProxy] Failed to close orphaned billing session for ${projectId}:`, err),
      )
    }
  }
})

// =============================================================================
// Preferred-instance routes — "Run on" selector for external-trigger routing
//
// PUT  /api/projects/:projectId/preferred-instance { instanceId, policy? }
//   Pins a project to a paired Instance. Future /agent-proxy/* requests
//   relay through that Instance's tunnel until cleared. Used by Studio's
//   "Run on" selector and by SDK callers (`client.machines.pinProject`).
//
// DELETE /api/projects/:projectId/preferred-instance
//   Unpins, restoring cloud-pod routing.
//
// Auth: standard `/api/*` middleware applies; we re-verify project
// access (workspace membership) the same way `agent-proxy` does.
// =============================================================================

app.get('/api/projects/:projectId/preferred-instance', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      preferredInstanceId: true,
      preferredInstancePolicy: true,
      preferredInstance: { select: { id: true, name: true, kind: true, hostname: true } },
    },
  })
  if (!project) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }

  return c.json({
    preferredInstanceId: project.preferredInstanceId,
    preferredInstancePolicy: project.preferredInstancePolicy,
    instance: project.preferredInstance,
  })
})

app.put('/api/projects/:projectId/preferred-instance', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const projectWorkspaceId = await verifyProjectAccess(userId, projectId)
  if (!projectWorkspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  const body = await c.req
    .json<{ instanceId?: string; policy?: string }>()
    .catch(() => ({}) as { instanceId?: string; policy?: string })
  if (!body.instanceId || typeof body.instanceId !== 'string') {
    return c.json({ error: { code: 'invalid_request', message: 'instanceId required' } }, 400)
  }

  // Whitelist policy strings here (not on the column) so the API stays
  // backward-compatible as we grow the set. See agent-proxy-resolver.ts
  // for how each value behaves at request time.
  const policy = body.policy ?? 'pinned'
  if (policy !== 'pinned' && policy !== 'prefer') {
    return c.json(
      { error: { code: 'invalid_request', message: "policy must be 'pinned' or 'prefer'" } },
      400,
    )
  }

  // Tie the pin to an Instance the caller actually owns. Anything else
  // would let workspace A route requests through workspace B's worker.
  const instance = await prisma.instance.findUnique({
    where: { id: body.instanceId },
    select: { id: true, workspaceId: true, name: true },
  })
  if (!instance || instance.workspaceId !== projectWorkspaceId) {
    return c.json({ error: { code: 'not_found', message: 'Instance not found in workspace' } }, 404)
  }

  await prisma.project.update({
    where: { id: projectId },
    data: {
      preferredInstanceId: instance.id,
      preferredInstancePolicy: policy,
    },
  })

  return c.json({
    ok: true,
    preferredInstanceId: instance.id,
    preferredInstancePolicy: policy,
    instance: { id: instance.id, name: instance.name },
  })
})

app.delete('/api/projects/:projectId/preferred-instance', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const projectWorkspaceId = await verifyProjectAccess(userId, projectId)
  if (!projectWorkspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  await prisma.project.update({
    where: { id: projectId },
    data: {
      preferredInstanceId: null,
      preferredInstancePolicy: 'pinned',
    },
  })

  return c.json({ ok: true })
})

// =============================================================================
// Workspace drive (SHO-349)
//
// Per-project disk size on metal. A project's files live on its own sparse
// ext4 drive, whose size used to be one setting for the whole fleet. Now a
// project can ask for more from Settings → Disk, and the host grows the live
// drive (fsfreeze → ftruncate → PATCH /drives → resize2fs).
//
// The column is dedicated (not `settings` JSON) because the value is plan
// limited, so only this validated route may write it — the generic project
// PATCH drops the field (see generated/project.hooks.ts).
// =============================================================================

/** Which substrate owns this project's runtime, for the Disk panel. */
async function projectDiskSubstrate(projectId: string): Promise<'local' | 'metal' | 'knative'> {
  return diskSubstrateFor({ kind: 'project', id: projectId })
}

app.get('/api/projects/:projectId/disk', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      workspaceDiskGiB: true,
      diskAutoGrewAt: true,
      workspace: {
        select: { instanceSize: true, diskAutoGrow: true, diskAutoGrowMaxGiB: true },
      },
    },
  })
  if (!project) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }
  const instanceSize = (project.workspace?.instanceSize ?? 'micro') as InstanceSizeName
  const substrate = await projectDiskSubstrate(projectId)
  const eligibility = await resolveDiskAddonEligibility(workspaceId)
  // Never wake a VM just to measure it: a stopped project answers with the
  // size only, and the panel says usage appears while the project is running.
  const usage = substrate === 'metal' ? await readRuntimeDiskUsage(projectId, workspaceId) : null

  return c.json(
    describeProjectDisk({
      requestedGiB: project.workspaceDiskGiB,
      instanceSize,
      substrate,
      canBuyAddon: eligibility.canBuyAddon,
      buyBlockedReason: eligibility.buyBlockedReason,
      usage,
      autoGrow: project.workspace?.diskAutoGrow !== false,
      autoGrowMaxGiB: project.workspace?.diskAutoGrowMaxGiB ?? null,
      lastGrewAt: project.diskAutoGrewAt,
      billedTo: await diskBilledTo(workspaceId),
      workspaceId,
    }),
  )
})

app.put('/api/projects/:projectId/disk', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const principal = { userId, via: 'session' as const }
  const access = await loadAccess(principal, { projectId })
  if (!access.exists) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }
  if (!access.permissions.has('project:update')) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }
  // Raising disk is a spend decision: workspace owners/admins only.
  if (!governsAllProjects(access.workspaceRole)) {
    return c.json(
      { error: { code: 'forbidden', message: 'Only workspace owners and admins can change disk size' } },
      403,
    )
  }
  const workspaceId = access.workspaceId
  if (!workspaceId) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }

  const body = await c.req
    .json<{ sizeGiB?: number | string }>()
    .catch(() => ({}) as { sizeGiB?: number | string })
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      workspaceDiskGiB: true,
      diskAutoGrewAt: true,
      workspace: {
        select: { instanceSize: true, diskAutoGrow: true, diskAutoGrowMaxGiB: true },
      },
    },
  })
  if (!project) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }
  const instanceSize = (project.workspace?.instanceSize ?? 'micro') as InstanceSizeName
  const eligibility = await resolveDiskAddonEligibility(workspaceId)
  const currentEffectiveGiB = resolveWorkspaceDiskMiB(project.workspaceDiskGiB, instanceSize) / 1024
  const plan = planDiskChange(body.sizeGiB, instanceSize, {
    canBuyAddon: eligibility.canBuyAddon,
    currentEffectiveGiB,
  })
  if (!plan.ok) {
    return c.json({ error: { code: plan.code, message: plan.message } }, plan.status)
  }

  // Spend pre-flight: the workspace that PAYS must be able to afford the delta
  // (SHO-697). It gates on one day's accrual, because the add-on is billed
  // daily to the family wallet — an Enterprise child is uncapped, and a purchase
  // beyond a spend cap is refused with the fix that applies.
  const spend = await diskSpendPreflight(workspaceId, {
    fromGiB: currentEffectiveGiB,
    toGiB: plan.sizeGiB,
    instanceSize,
  })
  if (!spend.ok) {
    return c.json(
      {
        error: {
          code: spend.code,
          message: spend.message,
          requiredUsd: spend.requiredUsd,
        },
      },
      spend.status,
    )
  }

  const substrate = await projectDiskSubstrate(projectId)
  const { growError, pending } = await applyDiskSize(
    { kind: 'project', id: projectId },
    { sizeGiB: plan.sizeGiB, instanceSize, substrate },
  )

  const usage = substrate === 'metal' ? await readRuntimeDiskUsage(projectId, workspaceId) : null
  return c.json({
    ...describeProjectDisk({
      requestedGiB: plan.sizeGiB,
      instanceSize,
      substrate,
      canBuyAddon: eligibility.canBuyAddon,
      buyBlockedReason: eligibility.buyBlockedReason,
      usage,
      autoGrow: project.workspace?.diskAutoGrow !== false,
      autoGrowMaxGiB: project.workspace?.diskAutoGrowMaxGiB ?? null,
      lastGrewAt: project.diskAutoGrewAt,
      billedTo: await diskBilledTo(workspaceId),
      workspaceId,
    }),
    // The column is saved either way; a failed live grow retries on next open,
    // and `pending` says the size was only saved (nothing was live to grow).
    ...(growError ? { growError } : {}),
    ...(pending ? { pending } : {}),
  })
})

// =============================================================================
// Workspace-runtime disk (SHO-401), for Settings → Workspace → Disk.
//
// A bare `ws:<workspaceId>` runtime has its own workspace drive, sized by
// Workspace.runtimeDiskGiB (falling back to the largest member project's
// setting). Only these routes write it — the generic workspace PATCH drops it
// (see generated/workspace.hooks.ts). Owner/admin only, like the project route.
// =============================================================================

async function workspaceDiskSubstrate(workspaceId: string): Promise<'local' | 'metal' | 'knative'> {
  return diskSubstrateFor({ kind: 'workspace', id: workspaceId })
}

app.get('/api/workspaces/:workspaceId/disk', async (c) => {
  const workspaceId = c.req.param('workspaceId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const access = await loadAccess({ userId, via: 'session' as const }, { workspaceId })
  if (!access.exists) {
    return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
  }
  if (!access.permissions.has('workspace:read')) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this workspace' } }, 403)
  }
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      runtimeDiskGiB: true,
      runtimeDiskAutoGrewAt: true,
      instanceSize: true,
      diskAutoGrow: true,
      diskAutoGrowMaxGiB: true,
    },
  })
  if (!workspace) {
    return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
  }
  const instanceSize = (workspace.instanceSize ?? 'micro') as InstanceSizeName
  const substrate = await workspaceDiskSubstrate(workspaceId)
  const eligibility = await resolveDiskAddonEligibility(workspaceId)
  const usage = substrate === 'metal' ? await readWorkspaceRuntimeDiskUsage(workspaceId) : null
  return c.json(
    describeProjectDisk({
      requestedGiB: workspace.runtimeDiskGiB,
      instanceSize,
      substrate,
      canBuyAddon: eligibility.canBuyAddon,
      buyBlockedReason: eligibility.buyBlockedReason,
      usage,
      autoGrow: workspace.diskAutoGrow !== false,
      autoGrowMaxGiB: workspace.diskAutoGrowMaxGiB ?? null,
      lastGrewAt: workspace.runtimeDiskAutoGrewAt,
      billedTo: await diskBilledTo(workspaceId),
      workspaceId,
    }),
  )
})

app.put('/api/workspaces/:workspaceId/disk', async (c) => {
  const workspaceId = c.req.param('workspaceId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const access = await loadAccess({ userId, via: 'session' as const }, { workspaceId })
  if (!access.exists) {
    return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
  }
  // Raising disk is a spend decision: workspace owners/admins only. So is
  // turning auto-grow off — it is the same bill.
  if (!governsAllProjects(access.workspaceRole)) {
    return c.json(
      { error: { code: 'forbidden', message: 'Only workspace owners and admins can change disk size' } },
      403,
    )
  }
  const body = await c.req
    .json<{ sizeGiB?: number | string; autoGrow?: boolean; autoGrowMaxGiB?: number | string | null }>()
    .catch(() => ({}) as { sizeGiB?: number | string; autoGrow?: boolean; autoGrowMaxGiB?: number | string | null })
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      runtimeDiskGiB: true,
      runtimeDiskAutoGrewAt: true,
      instanceSize: true,
      diskAutoGrow: true,
      diskAutoGrowMaxGiB: true,
    },
  })
  if (!workspace) {
    return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
  }
  const instanceSize = (workspace.instanceSize ?? 'micro') as InstanceSizeName
  const eligibility = await resolveDiskAddonEligibility(workspaceId)
  const currentEffectiveGiB = resolveWorkspaceDiskMiB(workspace.runtimeDiskGiB, instanceSize) / 1024

  // Auto-grow settings (§D). Validated here like the size is: a cap below the
  // size already in force would be a shrink, and one above the ceiling can
  // never be reached.
  let settings: { diskAutoGrow?: boolean; diskAutoGrowMaxGiB?: number | null } = {}
  if (body.autoGrow !== undefined) {
    if (typeof body.autoGrow !== 'boolean') {
      return c.json({ error: { code: 'invalid_request', message: 'autoGrow must be true or false' } }, 400)
    }
    settings.diskAutoGrow = body.autoGrow
  }
  if ('autoGrowMaxGiB' in body) {
    const raw = body.autoGrowMaxGiB
    if (raw === null) {
      settings.diskAutoGrowMaxGiB = null
    } else {
      const value = typeof raw === 'string' ? Number(raw) : raw
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return c.json({ error: { code: 'invalid_request', message: 'autoGrowMaxGiB must be a number' } }, 400)
      }
      const whole = Math.floor(value)
      if (whole < currentEffectiveGiB) {
        return c.json(
          {
            error: {
              code: 'cannot_shrink',
              message: `The auto-grow limit can't be below the current size (${currentEffectiveGiB} GiB).`,
            },
          },
          422,
        )
      }
      const ceilingGiB = workspaceDiskCeilingGiB(instanceSize, {
        canBuyAddon: eligibility.canBuyAddon,
      })
      if (whole > ceilingGiB) {
        return c.json(
          {
            error: {
              code: eligibility.canBuyAddon ? 'plan_ceiling' : 'plan_required',
              message: eligibility.canBuyAddon
                ? `Workspace disks can be at most ${ceilingGiB} GiB.`
                : `This workspace's plan includes ${workspaceDiskIncludedGiB(instanceSize)} GiB. Upgrade to grow past it.`,
            },
          },
          eligibility.canBuyAddon ? 422 : 402,
        )
      }
      settings.diskAutoGrowMaxGiB = whole
    }
  }

  const hasSettings = Object.keys(settings).length > 0
  if (body.sizeGiB === undefined) {
    if (!hasSettings) {
      return c.json({ error: { code: 'invalid_request', message: 'sizeGiB or autoGrow is required' } }, 400)
    }
    const updated = await prisma.workspace.update({
      where: { id: workspaceId },
      data: settings,
      select: { runtimeDiskGiB: true, runtimeDiskAutoGrewAt: true, diskAutoGrow: true, diskAutoGrowMaxGiB: true },
    })
    return c.json(
      describeProjectDisk({
        requestedGiB: updated.runtimeDiskGiB,
        instanceSize,
        substrate: await workspaceDiskSubstrate(workspaceId),
        canBuyAddon: eligibility.canBuyAddon,
        buyBlockedReason: eligibility.buyBlockedReason,
        usage: null,
        autoGrow: updated.diskAutoGrow !== false,
        autoGrowMaxGiB: updated.diskAutoGrowMaxGiB ?? null,
        lastGrewAt: updated.runtimeDiskAutoGrewAt,
        billedTo: await diskBilledTo(workspaceId),
        workspaceId,
      }),
    )
  }

  const plan = planDiskChange(body.sizeGiB, instanceSize, {
    canBuyAddon: eligibility.canBuyAddon,
    currentEffectiveGiB,
  })
  if (!plan.ok) {
    return c.json({ error: { code: plan.code, message: plan.message } }, plan.status)
  }

  // Spend pre-flight: the workspace that pays, not the one that owns the drive
  // (SHO-697). One day's accrual, because the add-on is billed daily.
  const spend = await diskSpendPreflight(workspaceId, {
    fromGiB: currentEffectiveGiB,
    toGiB: plan.sizeGiB,
    instanceSize,
  })
  if (!spend.ok) {
    return c.json(
      { error: { code: spend.code, message: spend.message, requiredUsd: spend.requiredUsd } },
      spend.status,
    )
  }

  if (hasSettings) {
    await prisma.workspace.update({ where: { id: workspaceId }, data: settings })
  }
  const substrate = await workspaceDiskSubstrate(workspaceId)
  const { growError, pending } = await applyDiskSize(
    { kind: 'workspace', id: workspaceId },
    { sizeGiB: plan.sizeGiB, instanceSize, substrate },
  )

  const usage = substrate === 'metal' ? await readWorkspaceRuntimeDiskUsage(workspaceId) : null
  return c.json({
    ...describeProjectDisk({
      requestedGiB: plan.sizeGiB,
      instanceSize,
      substrate,
      canBuyAddon: eligibility.canBuyAddon,
      buyBlockedReason: eligibility.buyBlockedReason,
      usage,
      autoGrow: (settings.diskAutoGrow ?? workspace.diskAutoGrow) !== false,
      autoGrowMaxGiB:
        settings.diskAutoGrowMaxGiB !== undefined
          ? settings.diskAutoGrowMaxGiB
          : (workspace.diskAutoGrowMaxGiB ?? null),
      lastGrewAt: workspace.runtimeDiskAutoGrewAt,
      billedTo: await diskBilledTo(workspaceId),
      workspaceId,
    }),
    // Saved either way; `pending` when nothing was live to grow (SHO-701).
    ...(growError ? { growError } : {}),
    ...(pending ? { pending } : {}),
  })
})

// =============================================================================
// Machine size (vCPU + RAM) and restart, for Settings → Machine.
//
// Project.vmVcpus / vmMemoryMiB are plan limited (a bigger machine draws more
// of the workspace's memory budget), so only these routes write them. The host
// applies a size when it boots the VM, so PUT reports `restartRequired` while
// the project is running and the panel offers POST /machine/restart.
// =============================================================================

async function loadMachineState(projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { vmMemoryMiB: true, vmVcpus: true, workspace: { select: { instanceSize: true } } },
  })
  if (!project) return null
  const instanceSize = (project.workspace?.instanceSize ?? 'micro') as InstanceSizeName
  const substrate = await projectDiskSubstrate(projectId)
  let running = false
  if (substrate === 'metal') {
    // The URL cache is per API replica; ask the host when this one hasn't seen it.
    const { peekMetalProjectUrl, getMetalProjectStatus } = await import('./lib/metal-warm-pool-controller')
    running = !!peekMetalProjectUrl(projectId) || (await getMetalProjectStatus(projectId)).ready
  }
  return describeProjectMachine({
    vmMemoryMiB: project.vmMemoryMiB,
    vmVcpus: project.vmVcpus,
    instanceSize,
    substrate,
    running,
  })
}

/** project:update plus, when `spend`, workspace owner/admin. Returns an error response or the access. */
async function machineAccess(c: any, projectId: string, spend: boolean) {
  const userId = await getAuthUserId(c)
  if (!userId) {
    return { res: c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401) }
  }
  const access = await loadAccess({ userId, via: 'session' as const }, { projectId })
  if (!access.exists) {
    return { res: c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404) }
  }
  if (!access.permissions.has('project:update')) {
    return { res: c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403) }
  }
  if (spend && !governsAllProjects(access.workspaceRole)) {
    return {
      res: c.json(
        { error: { code: 'forbidden', message: 'Only workspace owners and admins can change the machine size' } },
        403,
      ),
    }
  }
  return { userId }
}

app.get('/api/projects/:projectId/machine', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  if (!(await verifyProjectAccess(userId, projectId))) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }
  const state = await loadMachineState(projectId)
  if (!state) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  return c.json(state)
})

app.put('/api/projects/:projectId/machine', async (c) => {
  const projectId = c.req.param('projectId')
  const gate = await machineAccess(c, projectId, true)
  if ('res' in gate) return gate.res

  const before = await loadMachineState(projectId)
  if (!before) return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  if (!before.canChange) {
    return c.json(
      {
        error: {
          code: 'unsupported',
          message:
            before.substrate === 'local'
              ? 'This project runs on your computer, so it uses your computer\'s own CPU and memory.'
              : 'Machine size can only be changed for projects on Shogo Cloud machines.',
        },
      },
      412,
    )
  }
  const body = await c.req.json<{ size?: string }>().catch(() => ({}) as { size?: string })
  const plan = planMachineChange(body.size)
  if (!plan.ok) return c.json({ error: { code: plan.code, message: plan.message } }, plan.status)

  await prisma.project.update({
    where: { id: projectId },
    data: { vmMemoryMiB: plan.vmMemoryMiB, vmVcpus: plan.vmVcpus },
  })
  const after = (await loadMachineState(projectId))!
  const changed = after.current.vcpus !== before.current.vcpus || after.current.memMiB !== before.current.memMiB
  return c.json({ ...after, restartRequired: changed && after.running })
})

app.post('/api/projects/:projectId/machine/restart', async (c) => {
  const projectId = c.req.param('projectId')
  const gate = await machineAccess(c, projectId, false)
  if ('res' in gate) return gate.res
  const substrate = await projectDiskSubstrate(projectId)
  if (substrate !== 'metal') {
    return c.json(
      { error: { code: 'unsupported', message: 'Restart from here is only available for projects on Shogo Cloud machines.' } },
      412,
    )
  }
  const auth = c.get('auth') as any
  const outcome = await restartProjectMachine(projectId, { id: gate.userId, email: auth?.user?.email })
  if (!outcome.ok) {
    return c.json({ error: { code: 'restart_failed', message: outcome.message } }, outcome.status as any)
  }
  return c.json(outcome)
})

// =============================================================================
// Exposed ports (Phase 3, Tier 2 docker project class plan)
//
// Stack defaults plus ports the project added (`lib/project-ports.ts`).
// POST adds a port as tunnel-only. PATCH toggles visibility; `preview` is
// the step that makes an http port public. DELETE removes a project-added
// port. Stack defaults cannot be deleted.
// =============================================================================

app.get('/api/projects/:projectId/ports', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { settings: true },
  })
  if (!project) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }

  const settings = parseProjectSettings(project.settings)
  const techStackId = settings?.techStackId as string | undefined
  return c.json({ ports: await withPreviewUrls(projectId, resolveExposedPorts(techStackId, settings)) })
})

app.patch('/api/projects/:projectId/ports/:port', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }

  const port = Number(c.req.param('port'))
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return c.json({ error: { code: 'invalid_request', message: 'Invalid port' } }, 400)
  }

  const body = await c.req
    .json<{ visibility?: string }>()
    .catch(() => ({}) as { visibility?: string })
  if (body.visibility !== 'tunnel' && body.visibility !== 'preview') {
    return c.json(
      { error: { code: 'invalid_request', message: "visibility must be 'tunnel' or 'preview'" } },
      400,
    )
  }
  const visibility: PortVisibility = body.visibility

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { settings: true },
  })
  if (!project) {
    return c.json({ error: { code: 'not_found', message: 'Project not found' } }, 404)
  }

  const result = await setProjectPortVisibility(projectId, port, visibility)
  if (!result.ok) {
    return c.json({ error: { code: result.status === 404 ? 'not_found' : 'invalid_request', message: result.message } }, result.status as any)
  }
  return c.json({ ports: await withPreviewUrls(projectId, result.ports) })
})

app.post('/api/projects/:projectId/ports', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }
  const body = await c.req.json<{ port?: number; protocol?: string; label?: string }>().catch(() => ({} as { port?: number; protocol?: string; label?: string }))
  if (body.protocol !== 'http' && body.protocol !== 'tcp') {
    return c.json({ error: { code: 'invalid_request', message: "protocol must be 'http' or 'tcp'" } }, 400)
  }
  const result = await createProjectPort(projectId, {
    port: Number(body.port),
    protocol: body.protocol,
    label: body.label,
  })
  if (!result.ok) {
    return c.json({ error: { code: 'invalid_request', message: result.message } }, result.status as any)
  }
  return c.json({ ports: await withPreviewUrls(projectId, result.ports) }, 201)
})

app.delete('/api/projects/:projectId/ports/:port', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }
  const port = Number(c.req.param('port'))
  const result = await deleteProjectPort(projectId, port)
  if (!result.ok) {
    return c.json({ error: { code: result.status === 404 ? 'not_found' : 'invalid_request', message: result.message } }, result.status as any)
  }
  return c.json({ ports: await withPreviewUrls(projectId, result.ports) })
})

app.get('/api/projects/:projectId/ports/listening', async (c) => {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const workspaceId = await verifyProjectAccess(userId, projectId)
  if (!workspaceId) {
    return c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403)
  }
  const pinned = await pinChatToHomeRegion(c, projectId)
  if (pinned) return pinned
  try {
    const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
    const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
    const resolved = await resolveProjectPodUrl(projectId, { logTag: 'ports/listening', metalWaitMs: 1500 })
    const token = await deriveProjectRuntimeToken(projectId, { workspaceId })
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const resp = await runtimeFetch({
      logTag: 'ports/listening',
      init: { headers: { 'x-runtime-token': token }, signal: AbortSignal.timeout(4000) },
      resolve: async () => {
        const resolved = await resolveProjectPodUrl(projectId, { logTag: 'ports/listening', metalWaitMs: 1500 })
        return { url: `${resolved.url.replace(/\/+$/, '')}/agent/ports/listening`, runtimeKey: resolved.runtimeKey }
      },
    })
    if (!resp.ok) return c.json({ ports: [] })
    return c.json(await resp.json())
  } catch {
    return c.json({ ports: [] })
  }
})

/** Annotate each `preview`-visibility http port with its public preview URL. */
async function withPreviewUrls(
  projectId: string,
  ports: ReturnType<typeof resolveExposedPorts>,
): Promise<Array<ReturnType<typeof resolveExposedPorts>[number] & { previewUrl?: string }>> {
  if (!ports.some((p) => p.visibility === 'preview')) return ports
  const { getPortPreviewUrl } = await import('./lib/knative-project-manager')
  return ports.map((p) =>
    p.visibility === 'preview' && p.protocol === 'http'
      ? { ...p, previewUrl: getPortPreviewUrl(projectId, p.port) }
      : p,
  )
}

// =============================================================================
// Files routes - Project file listing and reading
// In Kubernetes mode, proxies to runtime pod's /files endpoint
// =============================================================================

// List project files
app.get('/api/projects/:projectId/files', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podUrl = (await getProjectPodTarget(projectId)).url
      const targetUrl = `${podUrl}/files`

      console.log(`[FilesProxy] Proxying file list to ${targetUrl}`)

      const response = await runtimeFetch({
        logTag: 'files/list',
        resolve: async () => {
          const target = await getProjectPodTarget(projectId)
          return { url: `${target.url}/files`, runtimeKey: target.runtimeKey ?? null }
        },
      })
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error('[FilesProxy] Error:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to list files' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = filesRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/files`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Get file content
app.get('/api/projects/:projectId/files/*', async (c) => {
  const projectId = c.req.param('projectId')
  const filePath = c.req.path.replace(`/api/projects/${projectId}/files/`, '')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podUrl = (await getProjectPodTarget(projectId)).url
      const targetUrl = `${podUrl}/files/${filePath}`

      console.log(`[FilesProxy] Proxying file read to ${targetUrl}`)

      const response = await runtimeFetch({
        logTag: 'files/read',
        resolve: async () => {
          const target = await getProjectPodTarget(projectId)
          return { url: `${target.url}/files/${filePath}`, runtimeKey: target.runtimeKey ?? null }
        },
      })
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error('[FilesProxy] Error:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to read file' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = filesRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/files/${filePath}`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Write file content
app.put('/api/projects/:projectId/files/*', async (c) => {
  const projectId = c.req.param('projectId')
  const filePath = c.req.path.replace(`/api/projects/${projectId}/files/`, '')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const target = await getProjectPodTarget(projectId)
      const targetUrl = `${target.url}/files/${filePath}`

      console.log(`[FilesProxy] Proxying file write to ${targetUrl}`)

      // Clone the body for proxying
      const body = await c.req.text()

      const response = await runtimeFetch({
        logTag: 'files/write',
        runtimeKey: target.runtimeKey ?? null,
        retryOnMisroute: true,
        init: {
          method: 'PUT',
          headers: {
            'Content-Type': c.req.header('Content-Type') || 'application/json',
          },
          body: body,
        },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/files/${filePath}`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error('[FilesProxy] Error writing file:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to write file' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = filesRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/files/${filePath}`
  const newReq = new Request(url.toString(), {
    method: 'PUT',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// Download project source code as a ZIP archive.
//
// Historically this returned a tar.gz: locally via `tar`, and in Kubernetes by
// proxying to a pod `GET /download` handler. That pod handler does not exist,
// so the k8s path always 404'd. We now delegate to the source-only export
// (`POST /api/projects/:id/export` with `sourceOnly: true`), which is k8s-safe
// (it pulls files via the agent pod's `/agent/workspace/bundle`) and returns a
// plain project ZIP. The original request headers (cookies/session) are
// forwarded so `requireProjectAccess` re-validates on the internal dispatch.
app.get('/api/projects/:projectId/download', async (c) => {
  const projectId = c.req.param('projectId')

  const url = new URL(c.req.url)
  url.pathname = `/api/projects/${projectId}/export`
  url.search = ''

  const headers = new Headers(c.req.raw.headers)
  headers.set('content-type', 'application/json')

  const exportReq = new Request(url.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({ sourceOnly: true }),
  })

  return app.fetch(exportReq)
})

// =============================================================================
// S3 Files routes - Project file listing and access via S3 pre-signed URLs
// =============================================================================

// List project files from S3
app.get('/api/projects/:projectId/s3/files', async (c) => {
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = filesRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/s3/files`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Get pre-signed URLs for S3 file read/write
app.post('/api/projects/:projectId/s3/presign', async (c) => {
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = filesRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/s3/presign`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// Full workspace manifest.
//
// The runtime answers it: it is the copy publish builds from, the preview
// serves and the agent edits, so a caller who pulls or diffs against this sees
// what the project actually is. `?source=s3` still reads the legacy per-file
// mirror, on purpose — the worker's auto-pull and the desktop's cloud-pull
// download through `/s3/presign`, so their manifest has to come from the same
// mirror, and no cloud runtime hydrates from that mirror (SHO-656).
app.get('/api/projects/:projectId/workspace/manifest', async (c) => {
  const projectId = c.req.param('projectId')

  if (c.req.query('source') === 's3') {
    const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
    const router = filesRoutes({ workspacesDir })
    const url = new URL(c.req.url)
    url.pathname = `/projects/${projectId}/workspace/manifest`
    const newReq = new Request(url.toString(), { method: 'GET' })
    return router.fetch(newReq)
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { workspaceId: true },
  })
  if (!project) {
    return c.json({ error: { code: 'project_not_found', message: 'Project not found' } }, 404)
  }

  const { runtimeWorkspaceManifest } = await import('./lib/project-runtime-files')
  const manifest = await runtimeWorkspaceManifest(projectId, project.workspaceId)
  if (!manifest.ok) {
    return c.json({ error: { code: manifest.code, message: manifest.message } }, manifest.status)
  }

  return c.json({
    ok: true,
    projectId,
    files: manifest.value.files,
    source: 'runtime',
    // A truncated list must be visible to the caller: a `--delete-remote` diff
    // against it would treat real files as absent.
    truncated: manifest.value.truncated,
    generatedAt: new Date().toISOString(),
  })
})

// Delete file (used by `shogo project push --delete-remote` and by
// `client.projects.deleteFile`). The runtime is authoritative, so it goes
// first; the mirror delete stays as a best-effort cleanup of legacy objects.
app.delete('/api/projects/:projectId/files/*', async (c) => {
  const projectId = c.req.param('projectId')
  const filePath = c.req.path.replace(`/api/projects/${projectId}/files/`, '')
  if (!filePath || filePath.split('/').some((part) => part === '..')) {
    return c.json({ error: { code: 'invalid_path', message: 'Invalid file path' } }, 400)
  }

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { workspaceId: true },
  })
  const { deleteRuntimeWorkspaceFile } = await import('./lib/project-runtime-files')
  const runtime = await deleteRuntimeWorkspaceFile(projectId, project?.workspaceId ?? null, filePath)

  // Best-effort mirror delete: one object that predates the runtime path, and
  // never a reason to fail a delete the runtime already did.
  try {
    const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
    const router = filesRoutes({ workspacesDir })
    const url = new URL(c.req.url)
    url.pathname = `/projects/${projectId}/files/${filePath}`
    await router.fetch(new Request(url.toString(), { method: 'DELETE' }))
  } catch (err: any) {
    console.warn(`[Files] mirror delete failed for ${projectId}/${filePath}:`, err?.message ?? err)
  }

  if (!runtime.ok) {
    return c.json({ error: { code: runtime.code, message: runtime.message } }, runtime.status)
  }
  return c.json({ ok: true, path: filePath, deleted: runtime.value.deleted })
})

// =============================================================================
// Terminal routes - Execute preset shell commands on project workspaces
// =============================================================================

// List available terminal commands
app.get('/api/projects/:projectId/terminal/commands', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const target = await getProjectPodTarget(projectId)
      const targetUrl = `${target.url}/terminal/commands`

      console.log(`[TerminalProxy] Proxying commands list to ${targetUrl}`)

      const response = await runtimeFetch({
        logTag: 'terminal/commands',
        runtimeKey: target.runtimeKey ?? null,
        init: { headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) } },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/terminal/commands`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses with proper JSON errors
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        
        // If response is JSON, pass it through
        if (contentType.includes('application/json')) {
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })
          return new Response(response.body, { status: response.status, headers: responseHeaders })
        }
        
        // Non-JSON error (like Knative 503) - return proper JSON
        const errorCode = response.status === 503 ? 'service_starting' 
          : response.status === 502 ? 'service_unavailable' : 'upstream_error'
        
        // Only log non-503 errors (503 is expected during pod startup)
        if (response.status !== 503) {
          console.error(`[TerminalProxy] Upstream error ${response.status}`)
        }
        
        const headers = new Headers({ 'Content-Type': 'application/json' })
        if (response.status === 503) {
          headers.set('Retry-After', '5') // Tell clients to retry after 5 seconds
        }
        
        return c.json({
          error: { code: errorCode, message: `Terminal service unavailable (${response.status})` }
        }, response.status as any)
      }
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      // Check if error is pod not ready vs actual failure
      const isPodNotReady = error.message?.includes('not ready') || 
        error.message?.includes('not found') ||
        error.message?.includes('starting')
      
      if (isPodNotReady) {
        return c.json({
          error: { code: 'service_starting', message: 'Project runtime is starting...' }
        }, 503)
      }
      
      console.error('[TerminalProxy] Error:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to get terminal commands' }
      }, 502)
    }
  }
  
  // Local development: build the per-workspace preset list inline. The
  // dynamic shape (package.json scripts + Prisma/Playwright/Python file
  // probes + .tech-stack quickCommands) lives in `quick-commands.ts` so
  // both the API and the runtime pod produce identical responses.
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const projectDir = join(workspacesDir, projectId)
  const { buildQuickCommands, groupQuickCommandsByCategory } = await import(
    '@shogo/agent-runtime/src/quick-commands'
  )
  const commands = groupQuickCommandsByCategory(buildQuickCommands(projectDir))
  return c.json({ commands })
})

// =============================================================================
// PTY terminal sessions — long-lived shells (real PTY) over WebSockets
// =============================================================================
//
// Lifecycle endpoints are JSON; the byte stream (keystrokes ↔ PTY output) lives
// on a WebSocket at /api/projects/:projectId/terminal/sessions/:sessionId/ws,
// upgraded inside the Bun.serve fetch handler at the bottom of this file.
//
// Both local-dev and Kubernetes proxy to the per-project agent-runtime: locally
// that's a child process spawned by RuntimeManager on http://localhost:<agentPort>,
// in K8s it's the project pod resolved via getProjectPodUrl(). Either way the
// runtime's /terminal/sessions[...] REST and WS routes (defined in
// packages/agent-runtime/src/runtime-terminal-routes.ts and pty-ws-handler.ts)
// own the real PTY. The bridge here is just a pipe — see lib/pty-pod-bridge.ts
// for the WS half and lib/pty-pod-rest-proxy.ts for the REST half.

/**
 * Resolve the base URL of the per-project runtime (local child process or
 * K8s pod). Throws if the local runtime is not running so the gateway can
 * surface a structured 503 — same convention used by the preview/diagnostics
 * proxies. The K8s branch delegates to the existing pod resolver.
 */
async function resolveRuntimeBaseUrl(projectId: string): Promise<string> {
  if (isKubernetes()) {
    const { getProjectPodUrl } = await import('./lib/knative-project-manager')
    return getProjectPodUrl(projectId)
  }
  const runtime = getRuntimeManager().status(projectId)
  if (!runtime?.agentPort) {
    throw new Error('Project runtime is not running — open the project first')
  }
  return `http://localhost:${runtime.agentPort}`
}

/**
 * Build the dependency bundle for `proxyTerminalSessionsToPod`. The imports
 * are already cached by the module loader; the wrapper exists so each handler
 * stays a one-liner.
 */
async function ptyPodRestDeps() {
  const [{ deriveProjectRuntimeToken }, { proxyTerminalSessionsToPod }] = await Promise.all([
    import('./lib/project-runtime-token'),
    import('./lib/pty-pod-rest-proxy'),
  ])
  return {
    proxyTerminalSessionsToPod,
    deps: { resolvePodUrl: resolveRuntimeBaseUrl, deriveRuntimeToken: deriveProjectRuntimeToken, isSafeProjectId },
  }
}

app.post('/api/projects/:projectId/terminal/sessions', async (c) => {
  const projectId = c.req.param('projectId')
  const body = await c.req.text()
  const { proxyTerminalSessionsToPod, deps } = await ptyPodRestDeps()
  return proxyTerminalSessionsToPod(deps, {
    projectId, method: 'POST', pathSuffix: '', body, contentType: c.req.header('content-type'),
  })
})

app.get('/api/projects/:projectId/terminal/sessions', async (c) => {
  const projectId = c.req.param('projectId')
  const { proxyTerminalSessionsToPod, deps } = await ptyPodRestDeps()
  return proxyTerminalSessionsToPod(deps, {
    projectId, method: 'GET', pathSuffix: '', body: undefined, contentType: undefined,
  })
})

app.delete('/api/projects/:projectId/terminal/sessions/:id', async (c) => {
  const projectId = c.req.param('projectId')
  const id = c.req.param('id')
  if (!/^[A-Za-z0-9_-]+$/.test(id) || id.length > 128) {
    return c.json({ error: { code: 'invalid_session_id', message: 'Invalid session id' } }, 400)
  }
  const { proxyTerminalSessionsToPod, deps } = await ptyPodRestDeps()
  return proxyTerminalSessionsToPod(deps, {
    projectId, method: 'DELETE', pathSuffix: `/${encodeURIComponent(id)}`, body: undefined, contentType: undefined,
  })
})

// =============================================================================
// Diagnostics routes — IDE Problems tab (TS + ESLint + Vite build errors)
// =============================================================================

/**
 * Race a promise against an AbortSignal so a client disconnect doesn't keep
 * us blocked inside `getProjectPodUrl` (which has no signal parameter — it's
 * called from too many places to change). On abort the promise rejects with
 * a DOMException('AbortError') just like a `fetch` would.
 */
/**
 * Project ids are surfaced into `path.join(workspacesDir, projectId)` and
 * forwarded into the runtime URL. Reject anything that could escape the
 * workspaces root or smuggle a path segment. Matches the cuid/uuid shapes
 * we mint elsewhere — alphanumerics, hyphens, underscores only, length-bounded.
 */
function isSafeProjectId(id: string): boolean {
  return typeof id === 'string'
    && id.length > 0
    && id.length <= 128
    && /^[A-Za-z0-9_-]+$/.test(id)
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise
      .then((value) => { signal.removeEventListener('abort', onAbort); resolve(value) })
      .catch((err) => { signal.removeEventListener('abort', onAbort); reject(err) })
  })
}
//
// Architecture mirrors the terminal block above: in Kubernetes we proxy to the
// project's runtime pod with `x-runtime-token` (= deriveRuntimeToken(projectId),
// which equals the pod's RUNTIME_AUTH_SECRET), and locally we run the same
// `diagnosticsRoutes` factory in-process. The pod side mounts the matching
// `runtimeDiagnosticsRoutes` BEFORE the SPA static fallback and registers
// `/diagnostics` in `authPrefixes` — see PR #458 for the staging-404 trap
// this avoids.

/**
 * Forward an upstream `fetch` Response to the client, converting non-JSON
 * 5xx errors (e.g. Knative HTML 503) into structured JSON the mobile app
 * can render. Mirrors the inline blocks in the terminal proxies above —
 * extracted for the diagnostics handlers to keep them readable. We didn't
 * touch the terminal callers to avoid widening this PR's blast radius.
 */
async function forwardDiagnosticsResponse(c: any, response: Response, label: string): Promise<Response> {
  if (!response.ok) {
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      const headers = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          headers.set(key, value)
        }
      })
      return new Response(response.body, { status: response.status, headers })
    }
    const errorCode = response.status === 503 ? 'service_starting'
      : response.status === 502 ? 'service_unavailable' : 'upstream_error'
    if (response.status !== 503) {
      console.error(`[DiagnosticsProxy] ${label} upstream error ${response.status}`)
    }
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (response.status === 503) headers.set('Retry-After', '5')
    return c.json({
      error: { code: errorCode, message: `Diagnostics service unavailable (${response.status})` },
    }, response.status as any)
  }
  const headers = new Headers()
  response.headers.forEach((value, key) => {
    if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
      headers.set(key, value)
    }
  })
  return new Response(response.body, { status: response.status, headers })
}

// GET /api/projects/:projectId/diagnostics
const terminalDiagnostics = new Map<string, any[]>()

app.get('/api/projects/:projectId/diagnostics', async (c) => {
  const projectId = c.req.param('projectId')
  // Containment: the path is later joined with workspacesDir; reject obvious traversal/escape.
  if (!isSafeProjectId(projectId)) {
    return c.json({ error: { code: 'invalid_project_id', message: 'Invalid project id' } }, 400)
  }
  if (isKubernetes()) {
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await raceAbort(getProjectPodTarget(projectId), c.req.raw.signal)
      // Forward the original query string verbatim (?source=, ?since=).
      const inUrl = new URL(c.req.url)
      const target = new URL(`${podTarget.url}/diagnostics`)
      inUrl.searchParams.forEach((v, k) => target.searchParams.set(k, v))
      const response = await runtimeFetch({
        logTag: 'diagnostics/get',
        runtimeKey: podTarget.runtimeKey ?? null,
        init: {
          headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
          signal: c.req.raw.signal,
        },
        resolve: async () => {
          const fresh = await raceAbort(getProjectPodTarget(projectId), c.req.raw.signal)
          const url = new URL(`${fresh.url}/diagnostics`)
          inUrl.searchParams.forEach((v, k) => url.searchParams.set(k, v))
          return { url: url.toString(), runtimeKey: fresh.runtimeKey }
        },
      })
      return forwardDiagnosticsResponse(c, response, 'GET /diagnostics')
    } catch (error: any) {
      // Client cancellation — return 499 (nginx convention) without logging an
      // error. Don't burn a "proxy_error" toast on a normal navigation away.
      if (error?.name === 'AbortError') {
        return c.json({ error: { code: 'aborted', message: 'Request aborted' } }, 499 as any)
      }
      const isPodNotReady = error?.message?.includes('not ready')
        || error?.message?.includes('not found')
        || error?.message?.includes('starting')
      if (isPodNotReady) {
        return c.json({ error: { code: 'service_starting', message: 'Project runtime is starting...' } }, 503)
      }
      console.error('[DiagnosticsProxy] GET error:', error)
      return c.json({ error: { code: 'proxy_error', message: error?.message ?? 'Failed to get diagnostics' } }, 502)
    }
  }

  // Local: in-process router
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = diagnosticsRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/diagnostics`
  const newReq = new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
  const response = await router.fetch(newReq)
  const sourceFilter = url.searchParams.get('source')
  if (!response.ok || (sourceFilter && !sourceFilter.split(',').includes('terminal'))) return response
  const body = await response.json() as any
  const extra = terminalDiagnostics.get(projectId) ?? []
  if (extra.length === 0) return c.json(body)
  return c.json({
    ...body,
    diagnostics: [...(body.diagnostics ?? []), ...extra],
    sources: Array.from(new Set([...(body.sources ?? []), 'terminal'])),
    notes: body.notes,
  })
})

app.post('/api/projects/:projectId/diagnostics/terminal', async (c) => {
  const projectId = c.req.param('projectId')
  if (!isSafeProjectId(projectId)) {
    return c.json({ error: { code: 'invalid_project_id', message: 'Invalid project id' } }, 400)
  }
  let body: { diagnostics?: any[]; clear?: boolean } = {}
  try { body = await c.req.json() } catch {}
  if (body.clear) terminalDiagnostics.delete(projectId)
  else terminalDiagnostics.set(projectId, Array.isArray(body.diagnostics) ? body.diagnostics : [])
  return c.json({ ok: true })
})

// POST /api/projects/:projectId/diagnostics/refresh
app.post('/api/projects/:projectId/diagnostics/refresh', async (c) => {
  const projectId = c.req.param('projectId')
  if (!isSafeProjectId(projectId)) {
    return c.json({ error: { code: 'invalid_project_id', message: 'Invalid project id' } }, 400)
  }
  if (isKubernetes()) {
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await raceAbort(getProjectPodTarget(projectId), c.req.raw.signal)
      const target = `${podTarget.url}/diagnostics/refresh`
      const body = await c.req.text()
      const response = await runtimeFetch({
        logTag: 'diagnostics/refresh',
        runtimeKey: podTarget.runtimeKey ?? null,
        retryOnMisroute: true,
        init: {
          method: 'POST',
          headers: {
            'x-runtime-token': await deriveProjectRuntimeToken(projectId),
            'content-type': c.req.header('content-type') ?? 'application/json',
          },
          body,
          signal: c.req.raw.signal,
        },
        resolve: async () => {
          const fresh = await raceAbort(getProjectPodTarget(projectId), c.req.raw.signal)
          return { url: `${fresh.url}/diagnostics/refresh`, runtimeKey: fresh.runtimeKey }
        },
      })
      return forwardDiagnosticsResponse(c, response, 'POST /diagnostics/refresh')
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        return c.json({ error: { code: 'aborted', message: 'Request aborted' } }, 499 as any)
      }
      const isPodNotReady = error?.message?.includes('not ready')
        || error?.message?.includes('not found')
        || error?.message?.includes('starting')
      if (isPodNotReady) {
        return c.json({ error: { code: 'service_starting', message: 'Project runtime is starting...' } }, 503)
      }
      console.error('[DiagnosticsProxy] POST error:', error)
      return c.json({ error: { code: 'proxy_error', message: error?.message ?? 'Failed to refresh diagnostics' } }, 502)
    }
  }

  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = diagnosticsRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/diagnostics/refresh`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
    // @ts-expect-error - required when forwarding a streaming request body in Node
    duplex: 'half',
    signal: c.req.raw.signal,
  })
  return router.fetch(newReq)
})

// =============================================================================
// TypeScript Types Proxy - Proxy type definitions for Monaco ATA (avoids CORS)
// =============================================================================

/**
 * Proxy requests to external CDNs to avoid CORS issues.
 * Monaco's Automatic Type Acquisition (ATA) needs to fetch @types packages.
 * 
 * Usage: GET /api/types-proxy?url=<encoded-url>
 * Example: /api/types-proxy?url=https%3A%2F%2Fcdn.jsdelivr.net%2Fnpm%2F%40types%2Freact%2Findex.d.ts
 */
app.get('/api/types-proxy', async (c) => {
  const targetUrl = c.req.query('url')
  
  if (!targetUrl) {
    return c.json({ error: { code: 'missing_url', message: 'URL query parameter is required' } }, 400)
  }
  
  // Validate URL is from allowed CDNs
  const allowedHosts = ['cdn.jsdelivr.net', 'unpkg.com', 'esm.sh']
  let parsedUrl: URL
  try {
    parsedUrl = new URL(targetUrl)
  } catch {
    return c.json({ error: { code: 'invalid_url', message: 'Invalid URL format' } }, 400)
  }
  
  if (!allowedHosts.includes(parsedUrl.hostname)) {
    return c.json({ error: { code: 'forbidden_host', message: `Host ${parsedUrl.hostname} is not allowed` } }, 403)
  }
  
  console.log(`[TypesProxy] Proxying: ${targetUrl}`)
  
  try {
    const response = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Shogo-Studio-TypesProxy/1.0',
      },
      signal: AbortSignal.timeout(10000), // 10 second timeout
    })
    
    if (response.ok) {
      const content = await response.text()
      const contentType = response.headers.get('content-type') || 'text/plain'
      
      return c.text(content, 200, {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=86400', // Cache for 24 hours
      })
    }
    
    return c.json({ 
      error: { code: 'upstream_error', message: `Upstream returned ${response.status}` } 
    }, response.status as any)
  } catch (err: any) {
    console.error(`[TypesProxy] Error fetching ${targetUrl}:`, err.message)
    return c.json({ 
      error: { code: 'fetch_error', message: err.message || 'Failed to fetch from CDN' } 
    }, 502)
  }
})

// =============================================================================
// Tests routes - E2E test management and execution
// =============================================================================

// List test files
app.get('/api/projects/:projectId/tests/list', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/tests/list`
      
      console.log(`[TestsProxy] Proxying tests list to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'tests/list',
        runtimeKey: podTarget.runtimeKey ?? null,
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/tests/list`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses with proper JSON errors
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        
        // If response is JSON, pass it through
        if (contentType.includes('application/json')) {
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })
          return new Response(response.body, { status: response.status, headers: responseHeaders })
        }
        
        // Non-JSON error (like Knative 503) - return proper JSON
        const errorCode = response.status === 503 ? 'service_starting' 
          : response.status === 502 ? 'service_unavailable' : 'upstream_error'
        
        // Only log non-503 errors (503 is expected during pod startup)
        if (response.status !== 503) {
          console.error(`[TestsProxy] Upstream error ${response.status}`)
        }
        
        const headers = new Headers({ 'Content-Type': 'application/json' })
        if (response.status === 503) {
          headers.set('Retry-After', '5') // Tell clients to retry after 5 seconds
        }
        
        return c.json({
          error: { code: errorCode, message: `Tests service unavailable (${response.status})` }
        }, response.status as any)
      }
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      // Check if error is pod not ready vs actual failure
      const isPodNotReady = error.message?.includes('not ready') || 
        error.message?.includes('not found') ||
        error.message?.includes('starting')
      
      if (isPodNotReady) {
        return c.json({
          error: { code: 'service_starting', message: 'Project runtime is starting...' }
        }, 503)
      }
      
      console.error(`[TestsProxy] Error proxying tests list:`, error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to proxy to project runtime' }
      }, 502)
    }
  }
  
  // Local/development mode: use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = testsRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/tests/list`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Run tests with options
app.post('/api/projects/:projectId/tests/run', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/tests/run`
      
      console.log(`[TestsProxy] Proxying tests run to ${targetUrl}`)
      
      // Read body first to avoid streaming issues
      const body = await c.req.text()
      
      const response = await runtimeFetch({
        logTag: 'tests/run',
        runtimeKey: podTarget.runtimeKey ?? null,
        // The runtime refused this before any handler ran, so the buffered body
        // can be replayed onto the address we re-resolve.
        retryOnMisroute: true,
        init: {
          method: 'POST',
          headers: {
            'Content-Type': c.req.header('Content-Type') || 'application/json',
          },
          body,
        },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/tests/run`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      console.log(`[TestsProxy] Response status: ${response.status}`)
      
      // Return streaming response
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error(`[TestsProxy] Error proxying tests run:`, error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to proxy to project runtime' }
      }, 502)
    }
  }
  
  // Local/development mode: use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = testsRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/tests/run`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// List test traces
app.get('/api/projects/:projectId/tests/traces', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/tests/traces`
      
      console.log(`[TestsProxy] Proxying traces list to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'tests/traces',
        runtimeKey: podTarget.runtimeKey ?? null,
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/tests/traces`, runtimeKey: fresh.runtimeKey }
        },
      })
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error(`[TestsProxy] Error proxying traces list:`, error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to proxy to project runtime' }
      }, 502)
    }
  }
  
  // Local development: Return empty for now
  return c.json({ traces: [] })
})

// CORS headers for trace viewer (trace.playwright.dev)
const traceViewerCorsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
}

// Handle CORS preflight for trace files
app.options('/api/projects/:projectId/tests/traces/*', (c) => {
  return new Response(null, {
    status: 204,
    headers: traceViewerCorsHeaders,
  })
})

// Download a specific trace file
app.get('/api/projects/:projectId/tests/traces/*', async (c) => {
  const projectId = c.req.param('projectId')
  // Get the trace path from the URL (everything after /tests/traces/)
  const tracePath = c.req.path.replace(`/api/projects/${projectId}/tests/traces/`, '')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/tests/traces/${tracePath}`
      
      console.log(`[TestsProxy] Proxying trace download to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'tests/trace',
        runtimeKey: podTarget.runtimeKey ?? null,
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/tests/traces/${tracePath}`, runtimeKey: fresh.runtimeKey }
        },
      })
      const responseHeaders = new Headers()
      // Pass through all headers from runtime
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      // Ensure CORS headers are set
      Object.entries(traceViewerCorsHeaders).forEach(([key, value]) => {
        responseHeaders.set(key, value)
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error(`[TestsProxy] Error proxying trace download:`, error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to proxy to project runtime' }
      }, 502)
    }
  }
  
  // Local development: Not implemented
  return c.json({ error: 'Not implemented' }, 501)
})

// Clear all traces
app.delete('/api/projects/:projectId/tests/traces', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/tests/traces`
      
      console.log(`[TestsProxy] Proxying traces clear to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'tests/traces-clear',
        runtimeKey: podTarget.runtimeKey ?? null,
        // Refused before any handler ran, and a DELETE carries no body.
        retryOnMisroute: true,
        init: { method: 'DELETE' },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/tests/traces`, runtimeKey: fresh.runtimeKey }
        },
      })
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error(`[TestsProxy] Error proxying traces clear:`, error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to proxy to project runtime' }
      }, 502)
    }
  }
  
  // Local development: Not implemented
  return c.json({ ok: true, message: 'Not implemented in local mode' })
})

// =============================================================================
// Security scanning routes - Automated security analysis
// =============================================================================

// Rate limiting: one scan at a time, 10s cooldown (protects LLM spend)
let _scanInProgress = false
let _lastScanTimestamp = 0
const SCAN_COOLDOWN = 10_000

app.post('/api/projects/:projectId/security/scan', async (c) => {
  const projectId = c.req.param('projectId')

  // In local mode: enforce rate limiting (K8s pods handle their own)
  if (!isKubernetes()) {
    if (_scanInProgress) {
      return c.json({ ok: false, error: { code: 'scan_in_progress', message: 'A security scan is already running.' } }, 429)
    }
    const now = Date.now()
    if (now - _lastScanTimestamp < SCAN_COOLDOWN) {
      const wait = Math.ceil((SCAN_COOLDOWN - (now - _lastScanTimestamp)) / 1000)
      return c.json({ ok: false, error: { code: 'rate_limited', message: `Please wait ${wait}s before re-scanning.` } }, 429)
    }
  }

  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/security/scan`
      
      console.log(`[SecurityProxy] Proxying security scan to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'security/scan',
        runtimeKey: podTarget.runtimeKey ?? null,
        // Refused before any handler ran, so nothing was sent and a retry is safe.
        retryOnMisroute: true,
        init: { method: 'POST' },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/security/scan`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        if (contentType.includes('application/json')) {
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })
          return new Response(response.body, { status: response.status, headers: responseHeaders })
        }
        
        return c.json({
          error: { code: 'upstream_error', message: `Security scan service unavailable (${response.status})` }
        }, response.status as any)
      }
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      const isPodNotReady = error.message?.includes('not ready') || 
        error.message?.includes('not found') ||
        error.message?.includes('starting')
      
      if (isPodNotReady) {
        return c.json({
          error: { code: 'service_starting', message: 'Project runtime is starting...' }
        }, 503)
      }
      
      console.error(`[SecurityProxy] Error proxying security scan:`, error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to proxy to project runtime' }
      }, 502)
    }
  }
  
  // Local/development mode: use local filesystem
  _scanInProgress = true
  try {
    const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
    const router = securityRoutes({ workspacesDir })
    const url = new URL(c.req.url)
    url.pathname = `/projects/${projectId}/security/scan`
    const newReq = new Request(url.toString(), { method: 'POST' })
    const result = await router.fetch(newReq)
    _lastScanTimestamp = Date.now()
    return result
  } finally {
    _scanInProgress = false
  }
})


// =============================================================================
// Database routes - Prisma Studio management for project workspaces
// =============================================================================

// Start Prisma Studio
app.post('/api/projects/:projectId/database/start', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/database/start`
      
      console.log(`[DatabaseProxy] Proxying start to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'database/start',
        runtimeKey: podTarget.runtimeKey ?? null,
        // Refused before any handler ran, so nothing was sent and a retry is safe.
        retryOnMisroute: true,
        init: { method: 'POST' },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/database/start`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses with proper JSON errors
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        
        // If response is JSON, pass it through
        if (contentType.includes('application/json')) {
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })
          return new Response(response.body, { status: response.status, headers: responseHeaders })
        }
        
        // Non-JSON error (like Knative 503) - return proper JSON
        const errorCode = response.status === 503 ? 'pod_starting' 
          : response.status === 502 ? 'pod_unavailable' : 'upstream_error'
        
        return c.json({
          error: { code: errorCode, message: `Database service unavailable (${response.status})` }
        }, response.status as any)
      }
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error('[DatabaseProxy] Error:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to start database' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = databaseRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/database/start`
  const newReq = new Request(url.toString(), { method: 'POST' })
  return router.fetch(newReq)
})

// Stop Prisma Studio
app.post('/api/projects/:projectId/database/stop', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/database/stop`
      
      console.log(`[DatabaseProxy] Proxying stop to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'database/stop',
        runtimeKey: podTarget.runtimeKey ?? null,
        // Refused before any handler ran, so nothing was sent and a retry is safe.
        retryOnMisroute: true,
        init: { method: 'POST' },
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/database/stop`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses with proper JSON errors
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        
        // If response is JSON, pass it through
        if (contentType.includes('application/json')) {
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })
          return new Response(response.body, { status: response.status, headers: responseHeaders })
        }
        
        // Non-JSON error (like Knative 503) - return proper JSON
        const errorCode = response.status === 503 ? 'pod_starting' 
          : response.status === 502 ? 'pod_unavailable' : 'upstream_error'
        
        return c.json({
          error: { code: errorCode, message: `Database service unavailable (${response.status})` }
        }, response.status as any)
      }
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error('[DatabaseProxy] Error:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to stop database' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = databaseRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/database/stop`
  const newReq = new Request(url.toString(), { method: 'POST' })
  return router.fetch(newReq)
})

// Get Prisma Studio status
app.get('/api/projects/:projectId/database/status', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/database/status`
      
      console.log(`[DatabaseProxy] Proxying status to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'database/status',
        runtimeKey: podTarget.runtimeKey ?? null,
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/database/status`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses with proper JSON errors
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        
        // If response is JSON, pass it through
        if (contentType.includes('application/json')) {
          const responseHeaders = new Headers()
          response.headers.forEach((value, key) => {
            if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
              responseHeaders.set(key, value)
            }
          })
          return new Response(response.body, { status: response.status, headers: responseHeaders })
        }
        
        // Non-JSON error (like Knative 503) - return proper JSON
        const errorCode = response.status === 503 ? 'pod_starting' 
          : response.status === 502 ? 'pod_unavailable' : 'upstream_error'
        
        return c.json({
          status: 'error',
          error: { code: errorCode, message: `Database service unavailable (${response.status})` }
        }, response.status as any)
      }
      
      const responseHeaders = new Headers()
      response.headers.forEach((value, key) => {
        if (!['transfer-encoding', 'connection'].includes(key.toLowerCase())) {
          responseHeaders.set(key, value)
        }
      })
      
      return new Response(response.body, {
        status: response.status,
        headers: responseHeaders,
      })
    } catch (error: any) {
      console.error('[DatabaseProxy] Error:', error)
      return c.json({
        error: { code: 'proxy_error', message: error.message || 'Failed to get database status' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = databaseRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/database/status`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Get Prisma Studio URL (starts if needed)
app.get('/api/projects/:projectId/database/url', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (isKubernetes()) {
    // In Kubernetes: Proxy to runtime pod
    try {
      const { getProjectPodTarget } = await import('./lib/knative-project-manager')
      const { runtimeFetch } = await import('./lib/runtime-fetch')
      const podTarget = await getProjectPodTarget(projectId)
      const targetUrl = `${podTarget.url}/database/url`
      
      console.log(`[DatabaseProxy] Proxying URL request to ${targetUrl}`)
      
      const response = await runtimeFetch({
        logTag: 'database/url',
        runtimeKey: podTarget.runtimeKey ?? null,
        resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/database/url`, runtimeKey: fresh.runtimeKey }
        },
      })
      
      // Handle non-OK responses before trying to parse JSON
      // Knative returns 503 with HTML/text when pod is starting
      if (!response.ok) {
        const contentType = response.headers.get('content-type') || ''
        
        // Try to parse JSON error response from runtime
        if (contentType.includes('application/json')) {
          try {
            const errorData = await response.json()
            return c.json(errorData, response.status as any)
          } catch {
            // Fall through to text handling
          }
        }
        
        // Non-JSON error response (like Knative 503)
        let errorMessage = `Upstream returned ${response.status}`
        try {
          const errorText = await response.text()
          // Truncate long HTML error pages
          errorMessage = errorText.slice(0, 200) || errorMessage
        } catch {
          // Ignore text read errors
        }
        
        // Map common status codes to appropriate error codes
        const errorCode = response.status === 503 ? 'pod_starting' 
          : response.status === 502 ? 'pod_unavailable'
          : response.status === 504 ? 'pod_timeout'
          : 'upstream_error'
        
        // Only log non-503 errors (503 is expected during pod startup)
        if (response.status !== 503) {
          console.error(`[DatabaseProxy] Upstream error ${response.status}: ${errorMessage}`)
        }
        
        return c.json({
          status: 'error',
          url: null,
          error: { code: errorCode, message: errorMessage }
        }, response.status as any)
      }
      
      // Verify response is JSON before parsing
      const contentType = response.headers.get('content-type') || ''
      if (!contentType.includes('application/json')) {
        console.error(`[DatabaseProxy] Unexpected content-type: ${contentType}`)
        return c.json({
          status: 'error',
          url: null,
          error: { code: 'invalid_response', message: `Unexpected content-type: ${contentType}` }
        }, 502)
      }
      
      const data = await response.json()
      
      // Transform 'proxy' URL to actual proxy path through API
      if (data.url === 'proxy') {
        data.url = `/api/projects/${projectId}/database/proxy/`
      }
      
      return c.json(data, response.status as any)
    } catch (error: any) {
      console.error('[DatabaseProxy] Error:', error)
      return c.json({
        status: 'error',
        url: null,
        error: { code: 'proxy_error', message: error.message || 'Failed to get database URL' }
      }, 502)
    }
  }
  
  // Local development: Use local filesystem
  const workspacesDir = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')
  const router = databaseRoutes({ workspacesDir })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${projectId}/database/url`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// Proxy requests to Prisma Studio running on project pod
app.all('/api/projects/:projectId/database/proxy', async (c) => {
  const projectId = c.req.param('projectId')
  
  if (!isKubernetes()) {
    // Local development not supported for proxy yet
    return c.json({ error: 'Database proxy not available in local development' }, 501)
  }
  
  try {
    const { getProjectPodTarget } = await import('./lib/knative-project-manager')
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const podTarget = await getProjectPodTarget(projectId)
    const targetUrl = `${podTarget.url}/database/proxy`
    
    // Tell runtime the external base path for URL rewriting
    const externalBasePath = `/api/projects/${projectId}/database/proxy/`
    
    console.log(`[DatabaseProxy] Proxying to ${targetUrl} (external base: ${externalBasePath})`)
    
    const reqHeaders: Record<string, string> = {
      'Accept': c.req.header('Accept') || '*/*',
      'X-Proxy-Base-Path': externalBasePath,
    }
    const contentType = c.req.header('Content-Type')
    if (contentType) {
      reqHeaders['Content-Type'] = contentType
    }
    
    const response = await runtimeFetch({
      logTag: 'database/proxy',
      runtimeKey: podTarget.runtimeKey ?? null,
      init: {
        method: c.req.method,
        headers: reqHeaders,
        body: ['POST', 'PUT', 'PATCH'].includes(c.req.method) ? await c.req.arrayBuffer() : undefined,
      },
      resolve: async () => {
          const fresh = await getProjectPodTarget(projectId)
          return { url: `${fresh.url}/database/proxy`, runtimeKey: fresh.runtimeKey }
        },
    })

    const responseHeaders = new Headers()
    response.headers.forEach((value, key) => {
      if (!['transfer-encoding', 'connection', 'content-encoding'].includes(key.toLowerCase())) {
        responseHeaders.set(key, value)
      }
    })

    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    })
  } catch (error: any) {
    console.error('[DatabaseProxy] Error:', error)
    return c.json({ error: 'Failed to proxy to Prisma Studio' }, 502)
  }
})

app.all('/api/projects/:projectId/database/proxy/*', async (c) => {
  const projectId = c.req.param('projectId')

  if (!isKubernetes()) {
    return c.json({ error: 'Database proxy not available in local development' }, 501)
  }

  try {
    const { getProjectPodTarget } = await import('./lib/knative-project-manager')
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const podTarget = await getProjectPodTarget(projectId)

    // Get the path after /database/proxy
    const fullPath = c.req.path
    const proxyPath = fullPath.replace(`/api/projects/${projectId}/database/proxy`, '') || '/'
    const query = c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : ''
    const targetUrl = `${podTarget.url}/database/proxy${proxyPath}${query}`
    
    // Tell runtime the external base path for URL rewriting
    const externalBasePath = `/api/projects/${projectId}/database/proxy/`
    
    console.log(`[DatabaseProxy] Proxying to ${targetUrl}`)
    
    const reqHeaders: Record<string, string> = {
      'Accept': c.req.header('Accept') || '*/*',
      'X-Proxy-Base-Path': externalBasePath,
    }
    const contentType = c.req.header('Content-Type')
    if (contentType) {
      reqHeaders['Content-Type'] = contentType
    }
    
    const response = await runtimeFetch({
      logTag: 'database/proxy/*',
      runtimeKey: podTarget.runtimeKey ?? null,
      init: {
        method: c.req.method,
        headers: reqHeaders,
        body: ['POST', 'PUT', 'PATCH'].includes(c.req.method) ? await c.req.arrayBuffer() : undefined,
      },
      resolve: async () => {
        const fresh = await getProjectPodTarget(projectId)
        return `${fresh.url}/database/proxy${proxyPath}${query}`
      },
    })
    
    const responseHeaders = new Headers()
    response.headers.forEach((value, key) => {
      if (!['transfer-encoding', 'connection', 'content-encoding'].includes(key.toLowerCase())) {
        responseHeaders.set(key, value)
      }
    })
    
    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    })
  } catch (error: any) {
    console.error('[DatabaseProxy] Error:', error)
    return c.json({ error: 'Failed to proxy to Prisma Studio' }, 502)
  }
})

// =============================================================================
// Checkpoint Routes (version control for projects)
// =============================================================================

const workspacesDirResolved = process.env.WORKSPACES_DIR || resolve(PROJECT_ROOT, 'workspaces')

// Mount checkpoint routes
const checkpointRouter = checkpointRoutes({
  workspacesDir: workspacesDirResolved,
  hydrateRepo: cloud.hydrateRepo,
})
app.route('/api', checkpointRouter)

// Mount git smart-HTTP backend (clone/fetch/push from paired workers).
// See routes/git-http.ts for the wire-protocol bridge to `git http-backend`.
const gitHttpRouter = gitHttpRoutes({ workspacesDir: workspacesDirResolved })
app.route('/api', gitHttpRouter)

// Mount the Git LFS batch API (presigned OCI URLs for large-file objects).
// See routes/git-lfs.ts. Object bytes flow pod<->OCI directly; the API only
// mints the batch response, so no git-lfs binary is needed here.
const gitLfsRouter = gitLfsRoutes({ workspacesDir: workspacesDirResolved })
app.route('/api', gitLfsRouter)

// Mount the project bucket API (SHO-491). Object bytes never pass through the
// API on cloud — `POST /uploads` mints a presigned PUT (or a multipart upload
// for big files) and the client streams straight to object storage. Desktop has
// no object storage, so the same ticket points at this API's upload route,
// which streams to `<dataDir>/project-buckets/`. Auth is the project's own
// session or runtime token, applied by `requireProjectAccess`.
const projectBucketRouter = projectBucketRoutes()
app.route('/api', projectBucketRouter)
// The desktop stand-in for `cdn.<publish domain>`: public objects only, bytes
// streamed from disk with `Range`. Cloud answers 404 here.
app.route('/', projectBucketPublicRoutes())

// Mount GitHub routes
const githubRouter = githubRoutes()
app.route('/api', githubRouter)

// "Acts as" policies for agent integrations, and personal connections.
app.route('/api', integrationCredentialRoutes({ loadGitHub: () => import('./services/github.service') }))

// Mount project auth-config routes (Studio Settings -> Auth & Database).
app.route('/api', projectAuthConfigRoutes())

// =============================================================================
// Project Chat Proxy Routes (pod-per-project architecture)
// =============================================================================

// Auth guard shared by all chat proxy routes
async function requireProjectAuth(c: any): Promise<{ error: Response } | { projectId: string }> {
  const projectId = c.req.param('projectId')
  const userId = await getAuthUserId(c)
  if (!userId) {
    return { error: c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401) }
  }
  const wsId = await verifyProjectAccess(userId, projectId)
  if (!wsId) {
    return { error: c.json({ error: { code: 'forbidden', message: 'No access to this project' } }, 403) }
  }
  return { projectId }
}

// =============================================================================
// Heartbeat Config Routes (session-authenticated, for the mobile/web UI)
// =============================================================================

app.get('/api/projects/:projectId/heartbeat', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  const config = await prisma.agentConfig.findUnique({
    where: { projectId: authResult.projectId },
    select: {
      heartbeatEnabled: true,
      heartbeatInterval: true,
      nextHeartbeatAt: true,
      lastHeartbeatAt: true,
      quietHoursStart: true,
      quietHoursEnd: true,
      quietHoursTimezone: true,
      modelName: true,
    },
  })

  if (!config) {
    return c.json({ error: 'Agent config not found' }, 404)
  }

  // modelName is an opaque UUID for DB models post catalog-uuid migration; attach
  // a display label (id kept intact for any model picker).
  const { resolveModelLabel } = await import('./services/model-registry.service')
  return c.json({
    ...config,
    modelLabel: config.modelName ? await resolveModelLabel(config.modelName) : null,
  })
})

app.patch('/api/projects/:projectId/heartbeat', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  const body = await c.req.json()

  const { updateHeartbeatConfig, HeartbeatConfigError } = await import('./services/heartbeat-config.service')
  let updated: any
  try {
    ;({ config: updated } = await updateHeartbeatConfig(
      authResult.projectId,
      {
        heartbeatEnabled: typeof body.heartbeatEnabled === 'boolean' ? body.heartbeatEnabled : undefined,
        heartbeatInterval: typeof body.heartbeatInterval === 'number' ? body.heartbeatInterval : undefined,
        quietHoursStart: body.quietHoursStart,
        quietHoursEnd: body.quietHoursEnd,
        quietHoursTimezone: body.quietHoursTimezone,
      },
      { alwaysReschedule: true, createIfMissing: true },
    ))
  } catch (err) {
    if (err instanceof HeartbeatConfigError) {
      if (err.code === 'paywall') {
        return c.json({ error: { code: 'paywall', message: err.message } }, 402)
      }
      if (err.code === 'not_found') return c.json({ error: err.message }, 404)
    }
    throw err
  }

  const { resolveModelLabel } = await import('./services/model-registry.service')
  return c.json({
    heartbeatEnabled: updated.heartbeatEnabled,
    heartbeatInterval: updated.heartbeatInterval,
    nextHeartbeatAt: updated.nextHeartbeatAt,
    lastHeartbeatAt: updated.lastHeartbeatAt,
    quietHoursStart: updated.quietHoursStart,
    quietHoursEnd: updated.quietHoursEnd,
    quietHoursTimezone: updated.quietHoursTimezone,
    modelName: updated.modelName,
    modelLabel: updated.modelName ? await resolveModelLabel(updated.modelName) : null,
  })
})

// DEPRECATED: heartbeat settings now live only in the database, written
// through the heartbeat config service. Kept for one release because cloud
// runtime images can lag behind API deploys and still push config.json
// heartbeat fields here. Authenticated via x-runtime-token (project or
// workspace token scoped to the project's workspace).
app.put('/api/projects/:projectId/heartbeat/sync', async (c) => {
  const projectId = c.req.param('projectId')

  const { authenticateRuntimeToken } = await import('./routes/internal-runtime-auth')
  if (!(await authenticateRuntimeToken(c, projectId))) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  const body = await c.req.json()

  const { updateHeartbeatConfig, HeartbeatConfigError } = await import('./services/heartbeat-config.service')
  try {
    await updateHeartbeatConfig(
      projectId,
      {
        heartbeatEnabled: typeof body.heartbeatEnabled === 'boolean' ? body.heartbeatEnabled : undefined,
        heartbeatInterval: typeof body.heartbeatInterval === 'number' ? body.heartbeatInterval : undefined,
      },
      { createIfMissing: true, alwaysReschedule: true },
    )
  } catch (err) {
    if (err instanceof HeartbeatConfigError && err.code === 'paywall') {
      return c.json({ error: { code: 'paywall', message: err.message } }, 402)
    }
    throw err
  }

  return c.json({ ok: true })
})

// POST /api/projects/:projectId/chat - Proxy chat to project pod
app.post('/api/projects/:projectId/chat', async (c) => {
  if (isShuttingDown) {
    return c.json({ error: { code: 'shutting_down', message: 'Server is shutting down, please retry', retryable: true } }, 503)
  }

  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  // Region-pin: if this session's workspace lives in a peer region, proxy the
  // whole turn there so the runtime that owns the stream buffer serves it.
  const pinned = await pinChatToHomeRegion(c, authResult.projectId)
  if (pinned) return pinned

  activeProxyConnections++
  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat`
  const clientSignal = c.req.raw.signal
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
    signal: clientSignal,
  })
  try {
    const resp = await router.fetch(newReq)
    if (resp.body) {
      const trackedBody = resp.body.pipeThrough(new TransformStream({
        flush() { activeProxyConnections-- },
      }))
      clientSignal.addEventListener('abort', () => { activeProxyConnections = Math.max(0, activeProxyConnections - 1) })
      return new Response(trackedBody, { status: resp.status, headers: resp.headers })
    }
    activeProxyConnections--
    return resp
  } catch (err) {
    activeProxyConnections--
    throw err
  }
})

// GET /api/projects/:projectId/chat/status - Check project runtime status
app.get('/api/projects/:projectId/chat/status', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  const pinned = await pinChatToHomeRegion(c, authResult.projectId)
  if (pinned) return pinned

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat/status`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// =============================================================================
// Demo tool-mocks proxy
// =============================================================================
// POST/DELETE /api/projects/:projectId/agent/tool-mocks
//
// Forwards to the project's agent-runtime `/agent/tool-mocks` endpoint so
// Playwright demo specs (and the eval runner via the same path) can install
// deterministic tool mocks before driving the agent. The runtime endpoint is
// defined in packages/agent-runtime/src/server.ts and merely populates the
// in-memory `AgentGateway.toolMocks` map.
//
// Gated by `DEMO_MODE_ENABLED`. Local dev defaults this on; production stays
// off. There is no user/session auth on top of the gate because the only
// caller is the local Playwright recorder talking to its own runtime, and
// installing mocks has no externally visible side effects beyond the project
// pod itself.
async function resolveAgentRuntimeUrl(projectId: string): Promise<string | null> {
  return (await resolveAgentRuntimeTarget(projectId))?.url ?? null
}

/** `resolveAgentRuntimeUrl` plus the runtime identity behind the URL (SHO-699). */
async function resolveAgentRuntimeTarget(
  projectId: string,
): Promise<{ url: string; runtimeKey?: string } | null> {
  try {
    const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
    // Tool-mocks installer is best-effort: if K8s/host resolution
    // fails, return null and let the caller log and skip rather than
    // 503ing the (demo-mode-only) caller.
    const res = await resolveProjectPodUrl(projectId, {
      logTag: 'ToolMocks',
    })
    return { url: res.url, runtimeKey: res.runtimeKey }
  } catch (err: any) {
    console.warn(`[ToolMocks] Failed to resolve runtime URL for ${projectId}: ${err?.message ?? err}`)
    return null
  }
}

function demoModeEnabled(): boolean {
  // On in local dev unless explicitly disabled. Off in any deployed
  // environment (k8s, staging, production) unless explicitly turned on.
  if (process.env.DEMO_MODE_ENABLED === '1' || process.env.DEMO_MODE_ENABLED === 'true') return true
  if (process.env.DEMO_MODE_ENABLED === '0' || process.env.DEMO_MODE_ENABLED === 'false') return false
  return !isKubernetes() && process.env.NODE_ENV !== 'production'
}

app.post('/api/projects/:projectId/agent/tool-mocks', async (c) => {
  if (!demoModeEnabled()) {
    return c.json({ error: 'tool-mocks proxy disabled (set DEMO_MODE_ENABLED=1 to enable)' }, 403)
  }
  const projectId = c.req.param('projectId')
  const body = await c.req.text()

  const target = await resolveAgentRuntimeTarget(projectId)
  if (!target) {
    return c.json({ error: 'Project runtime is not available' }, 503)
  }

  try {
    const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const resp = await runtimeFetch({
      logTag: 'tool-mocks',
      runtimeKey: target.runtimeKey ?? null,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-runtime-token': await deriveProjectRuntimeToken(projectId),
        },
        body,
      },
      resolve: async () => `${(await resolveAgentRuntimeUrl(projectId)) ?? target.url}/agent/tool-mocks`,
    })
    const text = await resp.text()
    return new Response(text, {
      status: resp.status,
      headers: { 'Content-Type': resp.headers.get('content-type') ?? 'application/json' },
    })
  } catch (err: any) {
    return c.json({ error: `Failed to install tool mocks: ${err?.message ?? err}` }, 502)
  }
})

app.delete('/api/projects/:projectId/agent/tool-mocks', async (c) => {
  if (!demoModeEnabled()) {
    return c.json({ error: 'tool-mocks proxy disabled (set DEMO_MODE_ENABLED=1 to enable)' }, 403)
  }
  const projectId = c.req.param('projectId')

  const target = await resolveAgentRuntimeTarget(projectId)
  if (!target) {
    return c.json({ error: 'Project runtime is not available' }, 503)
  }

  try {
    const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
    const { runtimeFetch } = await import('./lib/runtime-fetch')
    const resp = await runtimeFetch({
      logTag: 'tool-mocks',
      runtimeKey: target.runtimeKey ?? null,
      init: {
        method: 'DELETE',
        headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
      },
      resolve: async () => `${(await resolveAgentRuntimeUrl(projectId)) ?? target.url}/agent/tool-mocks`,
    })
    const text = await resp.text()
    return new Response(text, {
      status: resp.status,
      headers: { 'Content-Type': resp.headers.get('content-type') ?? 'application/json' },
    })
  } catch (err: any) {
    return c.json({ error: `Failed to clear tool mocks: ${err?.message ?? err}` }, 502)
  }
})

// GET /api/projects/:projectId/chat/:chatSessionId/turn - Read-only durable
// turn snapshot. Lets the client probe whether a session has an in-progress
// turn buffered in the runtime *before* deciding to attach to /stream. Without
// this registration the route 404s at the app router (the inner router under
// `projectChatRoutes` is only reachable via the explicit forwarders below).
app.get('/api/projects/:projectId/chat/:chatSessionId/turn', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  // Region-pin: the turn snapshot lives in the region that owns the buffer.
  const pinned = await pinChatToHomeRegion(c, authResult.projectId)
  if (pinned) return pinned

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat/${c.req.param('chatSessionId')}/turn`
  const newReq = new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
  return router.fetch(newReq)
})

// GET /api/projects/:projectId/chat/:chatSessionId/stream - Resume active stream
// URL pattern matches AI SDK's default: ${api}/${chatId}/stream
app.get('/api/projects/:projectId/chat/:chatSessionId/stream', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  // Region-pin: resume must hit the region that holds the in-memory stream
  // buffer. Serving it locally in the wrong region 204s (no buffer) or 404s
  // (project row not yet replicated) — the resume-storm root cause.
  const pinned = await pinChatToHomeRegion(c, authResult.projectId)
  if (pinned) return pinned

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat/${c.req.param('chatSessionId')}/stream`
  const newReq = new Request(url.toString(), { method: 'GET', headers: c.req.raw.headers })
  const resp = await router.fetch(newReq)

  if (resp.body && resp.status !== 204) {
    const trackedBody = resp.body.pipeThrough(new TransformStream({
      flush() { activeProxyConnections-- },
    }))
    activeProxyConnections++
    c.req.raw.signal.addEventListener('abort', () => { activeProxyConnections = Math.max(0, activeProxyConnections - 1) })
    return new Response(trackedBody, { status: resp.status, headers: resp.headers })
  }

  return resp
})

// POST /api/projects/:projectId/chat/stop - Stop/interrupt active generation
app.post('/api/projects/:projectId/chat/stop', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  // Region-pin: stop must reach the region running the turn's agent loop.
  const pinned = await pinChatToHomeRegion(c, authResult.projectId)
  if (pinned) return pinned

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat/stop`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// POST /api/projects/:projectId/chat/compact - Summarize this chat's context now
// (the context-usage dock's "Summarize now"). The inner router under
// `projectChatRoutes` is only reachable through explicit forwarders, so this
// registration is what makes the route exist at all.
app.post('/api/projects/:projectId/chat/compact', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  // Region-pin: the session's history lives in the runtime that owns the turn.
  const pinned = await pinChatToHomeRegion(c, authResult.projectId)
  if (pinned) return pinned

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat/compact`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// POST /api/projects/:projectId/chat/wake - Wake up a scaled-to-zero pod
app.post('/api/projects/:projectId/chat/wake', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/chat/wake`
  const newReq = new Request(url.toString(), { method: 'POST' })
  return router.fetch(newReq)
})

// POST /api/projects/:projectId/permission-response - Proxy permission approval to agent runtime
app.post('/api/projects/:projectId/permission-response', async (c) => {
  const authResult = await requireProjectAuth(c)
  if ('error' in authResult) return authResult.error

  const manager = getRuntimeManager()
  const router = projectChatRoutes({ runtimeManager: manager })
  const url = new URL(c.req.url)
  url.pathname = `/projects/${c.req.param('projectId')}/permission-response`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// =============================================================================
// Project Admin Routes (Kubernetes pod management)
// Require super_admin role for all project admin endpoints
// =============================================================================

app.use('/api/admin/pods/*', authMiddleware, requireAuth, requireSuperAdmin)
// Signup risk review (cloud only: the desktop schema has no risk tables).
if (!LOCAL_MODE) {
  app.use('/api/admin/signup-risk', authMiddleware, requireAuth, requireSuperAdmin)
  app.use('/api/admin/signup-risk/*', authMiddleware, requireAuth, requireSuperAdmin)
  app.route('/api/admin/signup-risk', adminSignupRiskRoutes())
}
app.use('/api/admin/pods', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/pod-stats', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/warm-pool', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/warm-pool/*', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/settings/*', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/regions', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/regions/*', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/metal', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/metal/*', authMiddleware, requireAuth, requireSuperAdmin)
app.use('/api/admin/runtimes/*', authMiddleware, requireAuth, requireSuperAdmin)

// GET /api/admin/pods - List all project pods
app.get('/api/admin/pods', async (c) => {
  const router = projectAdminRoutes()
  const url = new URL(c.req.url)
  url.pathname = '/admin/pods'
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// GET /api/admin/pod-stats - Get aggregate pod stats
app.get('/api/admin/pod-stats', async (c) => {
  const router = projectAdminRoutes()
  const url = new URL(c.req.url)
  url.pathname = '/admin/pod-stats'
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// GET /api/admin/pods/:projectId - Get project pod status
app.get('/api/admin/pods/:projectId', async (c) => {
  const router = projectAdminRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/admin/pods/${c.req.param('projectId')}`
  const newReq = new Request(url.toString(), { method: 'GET' })
  return router.fetch(newReq)
})

// POST /api/admin/pods/:projectId/scale - Scale project pod
app.post('/api/admin/pods/:projectId/scale', async (c) => {
  const router = projectAdminRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/admin/pods/${c.req.param('projectId')}/scale`
  const newReq = new Request(url.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: c.req.raw.body,
  })
  return router.fetch(newReq)
})

// POST /api/admin/pods/:projectId/warmup - Warm up a project pod
app.post('/api/admin/pods/:projectId/warmup', async (c) => {
  const router = projectAdminRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/admin/pods/${c.req.param('projectId')}/warmup`
  const newReq = new Request(url.toString(), { method: 'POST' })
  return router.fetch(newReq)
})

// =============================================================================
// Region Management Routes
// =============================================================================

// Region identity/config + the cross-region proxy now live in ./lib/region and
// ./lib/region-peer-proxy so the home-region write router shares them.

app.get('/api/admin/regions', (c) => {
  return c.json({
    current: { id: REGION_ID, label: REGION_LABEL },
    peers: REGION_PEERS.map(({ id, label }) => ({ id, label })),
  })
})

app.all('/api/admin/regions/:regionId/*', async (c) => {
  const targetRegionId = c.req.param('regionId')
  if (!getPeer(targetRegionId)) {
    return c.json({ error: `Unknown region: ${targetRegionId}` }, 404)
  }
  return proxyToPeer(c, targetRegionId, {
    stripPrefix: `/api/admin/regions/${targetRegionId}`,
  })
})

// =============================================================================
// Metal Fleet Admin (bare-metal Firecracker hosts) — mirrors the Knative
// warm-pool admin surface: view live hosts + control (cordon/drain). The
// desired baseline comes from the committed config (config/metal-fleet.ts); the
// live view comes from the registry (node-agent heartbeats). Super-admin only.
// =============================================================================

// GET /api/admin/metal/fleet — desired baseline vs live registry + drift.
app.get('/api/admin/metal/fleet', async (c) => {
  try {
    const { getMetalFleetStatus, MAX_VMS_PER_HOST, activeLoad } = await import('./lib/metal-warm-pool-controller')
    const { getHomeFleetEnv, fleetEnvKey, METAL_FLEET } = await import('./config/metal-fleet')
    const { getMetalHostRecordMap } = await import('./lib/metal-fleet-hosts')

    const status = await getMetalFleetStatus()
    const envKey = fleetEnvKey()
    // Scope the baseline to THIS control plane's region. Each region runs its own
    // control plane (separate registry) and hosts only heartbeat to their own; the
    // full multi-region baseline would otherwise list every other region's
    // (healthy, live-elsewhere) hosts as permanent phantom "missing" drift.
    const env = getHomeFleetEnv(envKey)
    // Provider/ops identity (serverId, publicIp, enable flag, notes) is stored in
    // the DB (super-admin managed), NOT in the committed config — keeps server
    // IPs out of source control on this public repo.
    const dbRecords = await getMetalHostRecordMap()

    const liveById = new Map(status.hosts.map((h) => [h.hostId, h]))
    const desiredIds = new Set(env.baseline.map((h) => h.hostId))

    // Merge desired baseline (config) + DB identity + live heartbeat; flag drift.
    const baseline = env.baseline.map((d) => {
      const live = liveById.get(d.hostId)
      const rec = dbRecords.get(d.hostId)
      const enabled = rec?.enabled !== false
      return {
        ...d,
        // DB overlays: sensitive/mutable fields never come from config.
        serverId: rec?.serverId ?? null,
        publicIp: rec?.publicIp ?? null,
        role: rec?.role ?? d.role,
        site: rec?.site ?? d.site,
        notes: rec?.notes ?? null,
        enabled,
        kind: 'baseline' as const,
        present: !!live,
        provisioned: !!rec?.serverId,
        live: live ?? null,
      }
    })
    // Live hosts not declared in baseline = burst/unmanaged (informational).
    const extra = status.hosts
      .filter((h) => !desiredIds.has(h.hostId))
      .map((h) => ({ hostId: h.hostId, region: h.region, kind: 'burst' as const, present: true, provisioned: true, live: h }))

    // Region rollups (utilization for burst decisions). utilPct is ACTIVE live
    // microVMs over REAL capacity (live hosts × MAX_VMS_PER_HOST), NOT the
    // warm-pool poolSize (which is just the idle pre-boot target and made util
    // read >100% on lightly-loaded regions). poolSize is still surfaced for ops.
    // `assigned` is the resident total and `evictable` the warm-but-free part of
    // it (SHO-444), so the gap between utilPct and assignedUtilPct IS the bucket.
    const byRegion: Record<
      string,
      {
        hosts: number
        live: number
        assigned: number
        active: number
        evictable: number
        poolSize: number
        capacity: number
        utilPct: number
        assignedUtilPct: number
      }
    > = {}
    for (const h of status.hosts) {
      const r = (byRegion[h.region] ||= {
        hosts: 0,
        live: 0,
        assigned: 0,
        active: 0,
        evictable: 0,
        poolSize: 0,
        capacity: 0,
        utilPct: 0,
        assignedUtilPct: 0,
      })
      r.hosts++
      r.live++
      r.assigned += h.load?.assigned ?? 0
      r.active += activeLoad(h)
      r.evictable += h.load?.evictable ?? 0
      r.poolSize += h.capacity?.poolSize ?? 0
    }
    for (const r of Object.values(byRegion)) {
      r.capacity = r.live * MAX_VMS_PER_HOST
      r.utilPct = r.capacity > 0 ? Math.round((r.active / r.capacity) * 100) : 0
      r.assignedUtilPct = r.capacity > 0 ? Math.round((r.assigned / r.capacity) * 100) : 0
    }

    return c.json({
      ok: true,
      data: {
        env: envKey,
        provider: METAL_FLEET.provider,
        defaults: METAL_FLEET.defaults,
        burst: env.burst,
        hosts: [...baseline, ...extra],
        regions: byRegion,
        stats: status.stats,
        config: status.config,
        drift: {
          // Disabled hosts (super-admin toggled off) are not expected to be live.
          missing: baseline.filter((h) => h.enabled && !h.present).map((h) => h.hostId),
          unmanaged: extra.map((h) => h.hostId),
        },
      },
    })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'metal fleet unavailable' }, 500)
  }
})

// POST /api/admin/metal/hosts/:hostId/cordon — drain (no new placements).
// POST /api/admin/metal/hosts/:hostId/uncordon — resume placements.
app.post('/api/admin/metal/hosts/:hostId/:action', async (c) => {
  const hostId = c.req.param('hostId')
  const action = c.req.param('action')
  if (action !== 'cordon' && action !== 'uncordon') {
    return c.json({ ok: false, error: 'unknown_action' }, 400)
  }
  try {
    const { setMetalHostCordon } = await import('./lib/metal-warm-pool-controller')
    await setMetalHostCordon(hostId, action === 'cordon')
    return c.json({ ok: true, hostId, cordoned: action === 'cordon' })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'cordon failed' }, 500)
  }
})

// -----------------------------------------------------------------------------
// Metal host identity/ops metadata (serverId, publicIp, enabled, notes) — stored
// in the DB (super-admin managed), never committed. These let an operator record
// provider identity + control a host without editing source. Live IP still comes
// from the heartbeat; publicIp here is the recorded/informational value.
// -----------------------------------------------------------------------------

// GET /api/admin/metal/hosts-config — raw DB identity records (all hosts).
app.get('/api/admin/metal/hosts-config', async (c) => {
  try {
    const { getMetalHostRecords } = await import('./lib/metal-fleet-hosts')
    return c.json({ ok: true, data: await getMetalHostRecords() })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'unavailable' }, 500)
  }
})

// PUT /api/admin/metal/hosts/:hostId/config — upsert identity/ops metadata.
app.put('/api/admin/metal/hosts/:hostId/config', async (c) => {
  const hostId = c.req.param('hostId')
  try {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
    const { upsertMetalHostRecord } = await import('./lib/metal-fleet-hosts')
    const userId = await getAuthUserId(c)
    const records = await upsertMetalHostRecord(
      {
        hostId,
        region: body.region as string | undefined,
        site: body.site as string | undefined,
        serverId: (body.serverId as string | null | undefined) ?? undefined,
        publicIp: (body.publicIp as string | null | undefined) ?? undefined,
        billing: body.billing as 'monthly' | 'hourly' | undefined,
        role: body.role as string | undefined,
        enabled: body.enabled as boolean | undefined,
        provider: body.provider as string | undefined,
        notes: body.notes as string | undefined,
      },
      userId ?? null,
    )
    return c.json({ ok: true, data: records })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'update failed' }, 500)
  }
})

// DELETE /api/admin/metal/hosts/:hostId/config — remove identity metadata.
app.delete('/api/admin/metal/hosts/:hostId/config', async (c) => {
  const hostId = c.req.param('hostId')
  try {
    const { deleteMetalHostRecord } = await import('./lib/metal-fleet-hosts')
    const userId = await getAuthUserId(c)
    const records = await deleteMetalHostRecord(hostId, userId ?? null)
    return c.json({ ok: true, data: records })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'delete failed' }, 500)
  }
})

// Rollout re-warm (lib/metal-rewarm.ts): boot and re-suspend recently active
// runtimes on the current rootfs so their next open resumes a fresh snapshot.
// POST   /api/admin/metal/rewarm         start ({ sinceHours?, region?, dryRun?, concurrency?, maxRuntimes?, maxBytes?, reason? })
// GET    /api/admin/metal/rewarm         status of the latest job
// DELETE /api/admin/metal/rewarm         cancel
// POST   /api/admin/metal/rewarm/pause   pause (in-flight runtimes finish)
// POST   /api/admin/metal/rewarm/resume  resume
function rewarmActor(c: any): { id: string; email?: string } {
  const auth = c.get('auth') as any
  return { id: auth?.user?.id ?? auth?.userId ?? 'unknown', email: auth?.user?.email }
}

app.post('/api/admin/metal/rewarm', async (c) => {
  try {
    const { parseRewarmRequest, startRewarmJob } = await import('./lib/metal-rewarm')
    const parsed = parseRewarmRequest(await c.req.json().catch(() => ({})), rewarmActor(c))
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400)
    const result = await startRewarmJob(parsed.input)
    if (result.dryRun) return c.json({ ok: true, ...result })
    if (!result.started) return c.json({ ok: false, ...result }, 409)
    return c.json({ ok: true, ...result }, 202)
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'rewarm failed' }, 500)
  }
})

app.get('/api/admin/metal/rewarm', async (c) => {
  try {
    const { getRewarmStatus, getSwitchoverStatus, getRefreshStatus } = await import('./lib/metal-rewarm')
    const { getMetalWarmPoolController } = await import('./lib/metal-warm-pool-controller')
    const hosts = (await getMetalWarmPoolController().getFleetStatus().catch(() => null))?.hosts ?? []
    const regions = [...new Set(hosts.map((h) => h.region))]
    return c.json({
      ok: true,
      data: await getRewarmStatus(),
      switchover: await getSwitchoverStatus(undefined, regions),
      refresh: await getRefreshStatus(),
      staged: hosts.map((h) => ({ hostId: h.hostId, region: h.region, rootfsSha: h.rootfsSha, stagedRootfs: h.stagedRootfs ?? null, restarting: h.restarting ?? false })),
    })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'unavailable' }, 500)
  }
})

app.delete('/api/admin/metal/rewarm', async (c) => {
  try {
    const { setRewarmControl } = await import('./lib/metal-rewarm')
    await setRewarmControl('cancel')
    console.log(`[admin-audit] ${JSON.stringify({ event: 'admin.metal.rewarm.cancel', actorId: rewarmActor(c).id, actorEmail: rewarmActor(c).email })}`)
    return c.json({ ok: true, control: 'cancel' })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'cancel failed' }, 500)
  }
})

app.post('/api/admin/metal/rewarm/:action', async (c) => {
  const action = c.req.param('action')
  if (action !== 'pause' && action !== 'resume') return c.json({ ok: false, error: 'unknown_action' }, 400)
  try {
    const { setRewarmControl } = await import('./lib/metal-rewarm')
    await setRewarmControl(action === 'pause' ? 'pause' : null)
    console.log(`[admin-audit] ${JSON.stringify({ event: `admin.metal.rewarm.${action}`, actorId: rewarmActor(c).id, actorEmail: rewarmActor(c).email })}`)
    return c.json({ ok: true, control: action === 'pause' ? 'pause' : null })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? `${action} failed` }, 500)
  }
})

// POST /api/admin/metal/drain-foreign-members — unmount every project that is
// mounted into a runtime other than its own `ws:proj:<id>`, on every live host.
// Returns { ok, hosts: [{ hostId, ok, results?, error? }] }.
app.post('/api/admin/metal/drain-foreign-members', async (c) => {
  try {
    const { getMetalWarmPoolController } = await import('./lib/metal-warm-pool-controller')
    const hosts = await getMetalWarmPoolController().drainForeignMembers()
    console.log(`[admin-audit] ${JSON.stringify({ event: 'admin.metal.drain_foreign_members', actorId: rewarmActor(c).id, actorEmail: rewarmActor(c).email, hosts: hosts.length })}`)
    return c.json({ ok: hosts.every((h) => h.ok), hosts })
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'drain failed' }, 500)
  }
})

// POST /api/admin/runtimes/recycle — restart a stuck runtime from a clean cold
// boot without touching code, schema, database or data. Body:
// { projectId?, workspaceId?, force?, reason?, coldBoot? }. See
// lib/admin-runtime-recycle.ts and docs/runbooks/metal-fleet.md.
app.post('/api/admin/runtimes/recycle', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const auth = c.get('auth') as any
    const { recycleRuntimes, defaultRecycleDeps } = await import('./lib/admin-runtime-recycle')
    const result = await recycleRuntimes(
      {
        projectId: typeof body?.projectId === 'string' ? body.projectId : undefined,
        workspaceId: typeof body?.workspaceId === 'string' ? body.workspaceId : undefined,
        force: body?.force === true,
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
        coldBoot: body?.coldBoot !== false,
      },
      { id: auth?.user?.id ?? auth?.userId ?? 'unknown', email: auth?.user?.email },
      await defaultRecycleDeps('admin-audit'),
    )
    return c.json(result.body, result.status as any)
  } catch (err: any) {
    return c.json({ ok: false, error: err?.message ?? 'recycle failed' }, 500)
  }
})

// GET /api/admin/warm-pool - Extended warm pool status with promoted pods and GC stats
app.get('/api/admin/warm-pool', async (c) => {
  try {
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    const extended = await controller.getExtendedStatus()

    // Enrich promoted pods with project names from DB
    const promotedPods = controller.getPromotedPods()
    let enrichedPods = promotedPods.map((p) => ({
      ...p,
      projectName: null as string | null,
      idleSeconds: null as number | null,
    }))

    try {
      const { prisma } = await import('./lib/prisma')
      const projectIds = [...new Set(promotedPods.map((p) => p.projectId).filter(Boolean))]
      if (projectIds.length > 0) {
        const projects = await prisma.project.findMany({
          where: { id: { in: projectIds } },
          select: { id: true, name: true },
        })
        const nameMap = new Map(projects.map((p) => [p.id, p.name]))
        enrichedPods = enrichedPods.map((p) => ({
          ...p,
          projectName: nameMap.get(p.projectId) ?? null,
        }))
      }
    } catch { /* non-fatal */ }

    // Probe promoted pods for activity (parallel, 3s timeout)
    const probeResults = await Promise.allSettled(
      enrichedPods.map(async (pod) => {
        try {
          const resp = await fetch(`${pod.url}/pool/activity`, {
            signal: AbortSignal.timeout(3000),
          })
          if (resp.ok) {
            const data = await resp.json() as { idleSeconds: number }
            return { serviceName: pod.serviceName, idleSeconds: data.idleSeconds }
          }
        } catch { /* pod unreachable */ }
        return { serviceName: pod.serviceName, idleSeconds: null }
      })
    )
    const idleMap = new Map<string, number | null>()
    for (const result of probeResults) {
      if (result.status === 'fulfilled') {
        idleMap.set(result.value.serviceName, result.value.idleSeconds)
      }
    }
    enrichedPods = enrichedPods.map((p) => ({
      ...p,
      idleSeconds: idleMap.get(p.serviceName) ?? null,
    }))

    return c.json({
      pool: {
        enabled: extended.enabled,
        available: extended.available,
        assigned: extended.assigned,
        targetSize: extended.targetSize,
      },
      cluster: extended.cluster,
      promotedPods: enrichedPods,
      gcStats: extended.gcStats,
    })
  } catch (err: any) {
    return c.json({ enabled: false, error: err.message })
  }
})

// POST /api/admin/warm-pool/gc - Manually trigger promoted pod GC
app.post('/api/admin/warm-pool/gc', async (c) => {
  try {
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    const result = await controller.gcPromotedPods()
    return c.json({ ok: true, ...result })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// POST /api/admin/warm-pool/evict/:projectId - Evict project from its current pod
// The next request for this project will claim a fresh warm pod.
app.post('/api/admin/warm-pool/evict/:projectId', async (c) => {
  const projectId = c.req.param('projectId')
  try {
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    const result = await controller.evictProject(projectId)
    return c.json({ ok: true, projectId, ...result })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// POST /api/admin/warm-pool/evict-all - Evict all projects from old pods
// Useful after deploys to force all projects onto fresh pods.
app.post('/api/admin/warm-pool/evict-all', async (c) => {
  try {
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    const { prisma } = await import('./lib/prisma')

    const projects = await prisma.project.findMany({
      where: { knativeServiceName: { not: null } },
      select: { id: true, knativeServiceName: true },
    })

    const results: Array<{ projectId: string; oldService: string | null; evicted: boolean }> = []
    for (const project of projects) {
      const result = await controller.evictProject(project.id)
      results.push({
        projectId: project.id,
        oldService: project.knativeServiceName,
        evicted: result.evicted,
      })
    }

    return c.json({ ok: true, evicted: results.length, results })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// =============================================================================
// Infrastructure Settings (runtime-configurable, persisted to DB)
// =============================================================================

const INFRA_SETTINGS_KEYS = [
  'warmPoolMinPods',
  'reconcileIntervalMs',
  'maxPodAgeMs',
  'promotedPodIdleTimeoutMs',
  'promotedPodGcEnabled',
] as const

// GET /api/admin/settings/infrastructure - Read current infra config
app.get('/api/admin/settings/infrastructure', async (c) => {
  try {
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    return c.json(controller.getConfig())
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PATCH /api/admin/settings/infrastructure - Update infra config at runtime
app.patch('/api/admin/settings/infrastructure', async (c) => {
  try {
    const body = await c.req.json()

    // Validate: only allow known keys, with type checks
    const patch: Record<string, any> = {}
    for (const key of INFRA_SETTINGS_KEYS) {
      if (body[key] === undefined) continue
      if (key === 'promotedPodGcEnabled') {
        if (typeof body[key] !== 'boolean') {
          return c.json({ error: `${key} must be a boolean` }, 400)
        }
        patch[key] = body[key]
      } else {
        const val = Number(body[key])
        if (!Number.isFinite(val) || val < 0) {
          return c.json({ error: `${key} must be a non-negative number` }, 400)
        }
        patch[key] = Math.round(val)
      }
    }

    if (Object.keys(patch).length === 0) {
      return c.json({ error: 'No valid settings provided' }, 400)
    }

    // Apply to controller
    const { getWarmPoolController } = await import('./lib/warm-pool-controller')
    const controller = getWarmPoolController()
    controller.updateConfig(patch)

    // Persist each setting to DB, scoped to THIS region. Infra settings are
    // per-region operational knobs, and this endpoint always runs in the region
    // it configures (cross-region admin lands here via the /api/admin/regions
    // proxy), so REGION_ID is the correct scope. Writing `infra.<REGION_ID>.<key>`
    // (instead of the legacy shared `infra.<key>`) stops one region's change from
    // bleeding into the others — loadPersistedSettings reads regional > global.
    const { prisma } = await import('./lib/prisma')
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'

    for (const [key, value] of Object.entries(patch)) {
      const scopedKey = `infra.${REGION_ID}.${key}`
      await prisma.platformSetting.upsert({
        where: { key: scopedKey },
        create: { key: scopedKey, value: String(value), updatedBy: userId },
        update: { value: String(value), updatedBy: userId },
      })
    }

    return c.json({ ok: true, applied: patch, region: REGION_ID, config: controller.getConfig() })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// GET /api/admin/settings/agent-models - Read agent mode model overrides
app.get('/api/admin/settings/agent-models', async (c) => {
  try {
    const rows = await prisma.platformSetting.findMany({
      where: {
        key: {
          in: [
            'agent-model.basic',
            'agent-model.advanced',
            'agent-model.default-mode',
            'agent-model.auto-economy',
            'agent-model.auto-standard',
            'agent-model.auto-premium',
          ],
        },
      },
    })
    const overrides: Record<string, string | null> = {
      basic: null,
      advanced: null,
      defaultMode: null,
      autoEconomy: null,
      autoStandard: null,
      autoPremium: null,
    }
    for (const row of rows) {
      if (row.key === 'agent-model.basic') overrides.basic = row.value
      if (row.key === 'agent-model.advanced') overrides.advanced = row.value
      if (row.key === 'agent-model.default-mode') overrides.defaultMode = row.value
      if (row.key === 'agent-model.auto-economy') overrides.autoEconomy = row.value
      if (row.key === 'agent-model.auto-standard') overrides.autoStandard = row.value
      if (row.key === 'agent-model.auto-premium') overrides.autoPremium = row.value
    }
    return c.json(overrides)
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// GET /api/admin/settings/sandbox-exec - Read the super-admin sandbox-exec override
app.get('/api/admin/settings/sandbox-exec', async (c) => {
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: SANDBOX_EXEC_SETTING_KEY } })
    return c.json({ enabled: row ? row.value === 'true' : null })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/sandbox-exec - Set/clear the super-admin sandbox-exec override.
// `enabled: true/false` pins Docker sandbox-exec platform-wide; `null` clears the
// override and falls back to the KUBERNETES_SERVICE_HOST heuristic in sandbox-exec.ts.
app.put('/api/admin/settings/sandbox-exec', async (c) => {
  try {
    const body = await c.req.json()
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'
    const { enabled } = body as { enabled: boolean | null }

    if (enabled === null) {
      await prisma.platformSetting.deleteMany({ where: { key: SANDBOX_EXEC_SETTING_KEY } })
    } else {
      await prisma.platformSetting.upsert({
        where: { key: SANDBOX_EXEC_SETTING_KEY },
        create: { key: SANDBOX_EXEC_SETTING_KEY, value: String(enabled), updatedBy: userId },
        update: { value: String(enabled), updatedBy: userId },
      })
    }
    setSandboxExecOverride(enabled)
    return c.json({ ok: true, enabled })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// GET /api/admin/settings/learn-rewards - Read the LinkedIn share-reward switch.
// `enabled` is the persisted setting (null when never written = off);
// `effective` also accounts for the LinkedIn app's keys, which the offer needs.
app.get('/api/admin/settings/learn-rewards', async (c) => {
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: LEARN_REWARDS_SETTING_KEY } })
    const enabled = row ? row.value === 'true' : null
    return c.json({ enabled, effective: enabled === true && linkedinConfigured() })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/learn-rewards - Turn the offer on or off (SHO-573).
// `enabled: true|false` pins it; `null` clears the row, which is also "off".
// The value is a PlatformSetting rather than an env var so it flips without a
// deploy — the read is cached for ~30s per replica.
app.put('/api/admin/settings/learn-rewards', async (c) => {
  try {
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean | null }
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'
    if (body.enabled !== null && typeof body.enabled !== 'boolean') {
      return c.json({ error: 'enabled must be true, false or null' }, 400)
    }
    if (body.enabled === null) {
      await prisma.platformSetting.deleteMany({ where: { key: LEARN_REWARDS_SETTING_KEY } })
      await setLearnRewardsEnabled(false, userId)
    } else {
      await setLearnRewardsEnabled(body.enabled, userId)
    }
    const effective = (body.enabled === true) && linkedinConfigured()
    if (body.enabled === true && !linkedinConfigured()) {
      console.log('[LearnReward] switch on but LINKEDIN_CLIENT_ID/SECRET/REDIRECT_URI are unset; the offer stays off')
    }
    return c.json({ ok: true, enabled: body.enabled, effective })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// GET /api/admin/settings/docker-class - Read the Docker-capable ("Tier 2") project class gate
app.get('/api/admin/settings/docker-class', async (c) => {
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: DOCKER_CLASS_SETTING_KEY } })
    return c.json({ enabled: row ? row.value === 'true' : null })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/docker-class - Set/clear the Docker-capable project class gate.
// `enabled: true` allows new/existing projects to request the docker-compose
// stack's `vmClass: 'docker'`; `enabled: false`/`null` refuses it platform-wide
// (falls back to `DOCKER_CLASS_ENABLED` env, then off). See runtime-class-setting.ts
// for why this defaults to off.
app.put('/api/admin/settings/docker-class', async (c) => {
  try {
    const body = await c.req.json()
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'
    const { enabled } = body as { enabled: boolean | null }

    if (enabled === null) {
      await prisma.platformSetting.deleteMany({ where: { key: DOCKER_CLASS_SETTING_KEY } })
    } else {
      await prisma.platformSetting.upsert({
        where: { key: DOCKER_CLASS_SETTING_KEY },
        create: { key: DOCKER_CLASS_SETTING_KEY, value: String(enabled), updatedBy: userId },
        update: { value: String(enabled), updatedBy: userId },
      })
    }
    setDockerClassOverride(enabled)
    return c.json({ ok: true, enabled })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// GET /api/admin/settings/workspace-budget - Read the metal pooled workspace budget gate
app.get('/api/admin/settings/workspace-budget', async (c) => {
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: WORKSPACE_BUDGET_SETTING_KEY } })
    return c.json({ enabled: row ? row.value === 'true' : null })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/workspace-budget - Set/clear the metal pooled workspace budget.
// `enabled: true` makes each workspace's instance-size memory a budget shared by
// its running microVMs (see workspace-compute-budget.ts); `null` falls back to
// `METAL_WORKSPACE_BUDGET_ENABLED`, then off.
app.put('/api/admin/settings/workspace-budget', async (c) => {
  try {
    const body = await c.req.json()
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'
    const { enabled } = body as { enabled: boolean | null }

    if (enabled === null) {
      await prisma.platformSetting.deleteMany({ where: { key: WORKSPACE_BUDGET_SETTING_KEY } })
    } else {
      await prisma.platformSetting.upsert({
        where: { key: WORKSPACE_BUDGET_SETTING_KEY },
        create: { key: WORKSPACE_BUDGET_SETTING_KEY, value: String(enabled), updatedBy: userId },
        update: { value: String(enabled), updatedBy: userId },
      })
    }
    setWorkspaceBudgetOverride(enabled)
    return c.json({ ok: true, enabled })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/agent-models - Update agent mode model overrides
app.put('/api/admin/settings/agent-models', async (c) => {
  try {
    const body = await c.req.json()
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'

    const { setAgentModeOverrides, setAutoTierOverrides } = await import('@shogo/model-catalog')
    const overrides: Partial<Record<string, string>> = {}

    for (const mode of ['basic', 'advanced'] as const) {
      if (body[mode] === undefined) continue
      const value = body[mode]
      if (value === null || value === '') {
        await prisma.platformSetting.deleteMany({ where: { key: `agent-model.${mode}` } })
      } else {
        await prisma.platformSetting.upsert({
          where: { key: `agent-model.${mode}` },
          create: { key: `agent-model.${mode}`, value: String(value), updatedBy: userId },
          update: { value: String(value), updatedBy: userId },
        })
        overrides[mode] = String(value)
      }
    }

    // Auto-mode tier overrides (economy/standard/premium → model id, which may
    // be a public alias like `hoshi-1.0`). Persisted under agent-model.auto-*
    // and held in memory so the runtime env builder can resolve + inject them.
    const autoTierKeys: Record<string, 'economy' | 'standard' | 'premium'> = {
      autoEconomy: 'economy',
      autoStandard: 'standard',
      autoPremium: 'premium',
    }
    const autoTierOverrides: Partial<Record<'economy' | 'standard' | 'premium', string>> = {}
    for (const [bodyKey, tier] of Object.entries(autoTierKeys)) {
      if (body[bodyKey] === undefined) continue
      const value = body[bodyKey]
      const settingKey = `agent-model.auto-${tier}`
      if (value === null || value === '') {
        await prisma.platformSetting.deleteMany({ where: { key: settingKey } })
      } else {
        await prisma.platformSetting.upsert({
          where: { key: settingKey },
          create: { key: settingKey, value: String(value), updatedBy: userId },
          update: { value: String(value), updatedBy: userId },
        })
        autoTierOverrides[tier] = String(value)
      }
    }

    // Handle defaultMode separately (not a model override, just a mode preference)
    if (body.defaultMode !== undefined) {
      const modeValue = body.defaultMode
      if (modeValue === null || modeValue === '') {
        await prisma.platformSetting.deleteMany({ where: { key: 'agent-model.default-mode' } })
      } else {
        await prisma.platformSetting.upsert({
          where: { key: 'agent-model.default-mode' },
          create: { key: 'agent-model.default-mode', value: String(modeValue), updatedBy: userId },
          update: { value: String(modeValue), updatedBy: userId },
        })
      }
    }

    setAgentModeOverrides(overrides)
    // Reload the full auto-tier override set from DB so partial updates and
    // deletions both take effect in memory immediately.
    const autoRows = await prisma.platformSetting.findMany({
      where: { key: { in: ['agent-model.auto-economy', 'agent-model.auto-standard', 'agent-model.auto-premium'] } },
    })
    const liveAutoTiers: Partial<Record<'economy' | 'standard' | 'premium', string>> = {}
    for (const row of autoRows) {
      if (row.key === 'agent-model.auto-economy') liveAutoTiers.economy = row.value
      if (row.key === 'agent-model.auto-standard') liveAutoTiers.standard = row.value
      if (row.key === 'agent-model.auto-premium') liveAutoTiers.premium = row.value
    }
    setAutoTierOverrides(liveAutoTiers)
    return c.json({ ok: true, overrides, autoTierOverrides })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// =============================================================================
// Single-model admin settings, each one PlatformSetting row; an empty value
// resets to the feature default.
//   title-generation-model     — chat/project titles (default Haiku)
//   personal-companion-model   — personal companion chat (default Hoshi 2.0)
//   summarizer-model           — agent context compaction (default Hoshi 2.0);
//                                runtimes pick it up on their next spawn
// =============================================================================

const titleModelSetting = { settingKey: TITLE_MODEL_SETTING_KEY, apply: setTitleGenerationModelId }
const personalCompanionModelSetting = {
  settingKey: PERSONAL_COMPANION_MODEL_SETTING_KEY,
  apply: setPersonalCompanionModelId,
}
app.route('/api/admin/settings/title-generation-model', platformModelSettingRoutes(titleModelSetting))
app.route('/api/admin/settings/personal-companion-model', platformModelSettingRoutes(personalCompanionModelSetting))
app.route(
  '/api/admin/settings/summarizer-model',
  platformModelSettingRoutes({ settingKey: SUMMARIZER_MODEL_SETTING_KEY, apply: setSummarizerModelId }),
)

// =============================================================================
// Visible Models Config — admin-curated model allowlist for the user picker.
// =============================================================================
//
// `models.visible` is a single PlatformSetting row holding a JSON-encoded
// VisibleModelsConfig. Stored shape:
//   {
//     "catalogIds": null | string[],          // null = show all catalog models
//     "openrouterModels": [                    // admin-curated extras
//       { "id": "openrouter:anthropic/claude-3.5-sonnet",
//         "displayName": "Claude 3.5 Sonnet (OpenRouter)",
//         "contextLength": 200000, "tier": "standard" }
//     ]
//   }
//
// Same shape works for both cloud (super-admin sets it for all workspaces)
// and local (admin sets it for their local users). PlatformSetting exists
// in both schemas so the same handlers work without branching.
//
// The resolution algorithm (allowlist parsing, catalog merge, provider-key
// gating) lives in `services/visible-models.service.ts` — shared with the
// `GET /ai/v1/models` gateway listing, which can't import from `server.ts`.

// GET /api/admin/settings/visible-models — read the configured allowlist.
app.get('/api/admin/settings/visible-models', async (c) => {
  try {
    const config = await readVisibleModelsConfig()
    return c.json(config)
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/visible-models — replace the configured allowlist.
// Body shape: VisibleModelsConfig (catalogIds, openrouterModels). Pass
// `catalogIds: null` (or omit) to revert to "show all catalog models".
app.put('/api/admin/settings/visible-models', async (c) => {
  try {
    const body = await c.req.json()
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'

    const next = await writeVisibleModelsConfig(body, userId)

    return c.json({ ok: true, config: next })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// DB-defined model catalog CRUD (super-admin). Lets new models — including
// custom OpenAI-compatible providers (e.g. MiMo) — be added entirely from the
// admin UI without a code release. Mounted under /api/admin/settings/* so it
// inherits the super-admin guard registered above. See
// routes/admin-model-catalog.ts for the handlers (extracted so they can be
// route-tested in isolation).
app.route('/api/admin/settings', adminModelCatalogRoutes())

const FEATURE_FLAG_KEYS = {
  marketplace: 'feature.marketplace',
  ezMode: 'feature.ez_mode',
  phoneChannel: 'feature.phone_channel',
  personalShell: 'feature.personal_shell',
  agentShell: 'feature.agent_shell',
  mobileAgentShell: 'feature.mobile_agent_shell',
  workBoards: 'feature.work_boards',
} as const

type FeatureFlagName = keyof typeof FEATURE_FLAG_KEYS

// GET /api/admin/settings/features - Read feature flag overrides (null = use default)
app.get('/api/admin/settings/features', async (c) => {
  try {
    const rows = await prisma.platformSetting.findMany({
      where: { key: { in: Object.values(FEATURE_FLAG_KEYS) } },
    })
    const flags: Record<FeatureFlagName, boolean | null> = {
      marketplace: null,
      ezMode: null,
      phoneChannel: null,
      personalShell: null,
      agentShell: null,
      mobileAgentShell: null,
      workBoards: null,
    }
    for (const row of rows) {
      const bool = row.value === 'true'
      for (const [name, key] of Object.entries(FEATURE_FLAG_KEYS) as Array<[FeatureFlagName, string]>) {
        if (row.key === key) flags[name] = bool
      }
    }
    return c.json(flags)
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/features - Update feature flag overrides. `null`/`""` deletes (= use default).
app.put('/api/admin/settings/features', async (c) => {
  try {
    const body = await c.req.json()
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'

    for (const [name, key] of Object.entries(FEATURE_FLAG_KEYS) as Array<[FeatureFlagName, string]>) {
      if (body[name] === undefined) continue
      const value = body[name]
      if (value === null || value === '') {
        await prisma.platformSetting.deleteMany({ where: { key } })
      } else if (typeof value === 'boolean') {
        await prisma.platformSetting.upsert({
          where: { key },
          create: { key, value: String(value), updatedBy: userId },
          update: { value: String(value), updatedBy: userId },
        })
      } else {
        return c.json({ error: `${name} must be a boolean or null` }, 400)
      }
    }

    const rows = await prisma.platformSetting.findMany({
      where: { key: { in: Object.values(FEATURE_FLAG_KEYS) } },
    })
    const flags: Record<FeatureFlagName, boolean | null> = {
      marketplace: null,
      ezMode: null,
      phoneChannel: null,
      personalShell: null,
      agentShell: null,
      mobileAgentShell: null,
      workBoards: null,
    }
    for (const row of rows) {
      const bool = row.value === 'true'
      for (const [name, key] of Object.entries(FEATURE_FLAG_KEYS) as Array<[FeatureFlagName, string]>) {
        if (row.key === key) flags[name] = bool
      }
    }
    return c.json({ ok: true, flags })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// GET /api/admin/settings/ez-mode-voice-provider
app.get('/api/admin/settings/ez-mode-voice-provider', async (c) => {
  try {
    const row = await prisma.platformSetting.findUnique({
      where: { key: EZ_MODE_VOICE_PROVIDER_KEY },
    })
    const provider = isEzModeVoiceProvider(row?.value) ? row.value : null
    return c.json({ provider })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// PUT /api/admin/settings/ez-mode-voice-provider
app.put('/api/admin/settings/ez-mode-voice-provider', async (c) => {
  try {
    const body = await c.req.json()
    const provider = body?.provider
    const auth = c.get('auth') as any
    const userId = auth?.user?.id || 'unknown'
    if (provider === null || provider === '') {
      await prisma.platformSetting.deleteMany({ where: { key: EZ_MODE_VOICE_PROVIDER_KEY } })
      return c.json({ ok: true, provider: null })
    }
    if (!isEzModeVoiceProvider(provider)) {
      return c.json({ error: 'provider must be gpt-live, gemini-live, elevenlabs, or null' }, 400)
    }
    await prisma.platformSetting.upsert({
      where: { key: EZ_MODE_VOICE_PROVIDER_KEY },
      create: { key: EZ_MODE_VOICE_PROVIDER_KEY, value: provider, updatedBy: userId },
      update: { value: provider, updatedBy: userId },
    })
    return c.json({ ok: true, provider })
  } catch (err: any) {
    return c.json({ error: err.message }, 500)
  }
})

// DELETE /api/admin/pods/:projectId - Delete project pod
// DESTRUCTIVE: this is project-deletion teardown (Knative service + storage,
// and the project's custom-domain Cloudflare hostnames), not a restart, and it
// does nothing for a metal runtime. To restart a stuck runtime without losing
// data use POST /api/admin/runtimes/recycle.
app.delete('/api/admin/pods/:projectId', async (c) => {
  const router = projectAdminRoutes()
  const url = new URL(c.req.url)
  url.pathname = `/admin/pods/${c.req.param('projectId')}`
  const newReq = new Request(url.toString(), { method: 'DELETE' })
  return router.fetch(newReq)
})

/** How much of the first message the title model sees; a title needs the opening, not a pasted file. */
const MAX_TITLE_SOURCE_CHARS = 2_000

/**
 * Generate a project name from a user prompt using a small language model.
 * This endpoint provides a fast, lightweight way to generate meaningful project names
 * without the overhead of the full chat interface.
 * 
 * Request body:
 * - prompt: string - The user's description of what they want to build
 * 
 * Response:
 * - name: string - A short, descriptive project name (2-4 words)
 */
app.post('/api/generate-project-name', async (c) => {
  // Captured outside the try so the catch can build a prompt-based heuristic
  // without re-reading the (already-consumed) request body.
  let promptForFallback = ''
  try {
    const authCtx = c.get('auth') as any
    const authUserId = authCtx?.userId
    const { prompt, workspaceId, projectId } = await c.req.json()
    if (typeof prompt === 'string') promptForFallback = prompt

    if (!prompt || typeof prompt !== 'string') {
      return c.json({ error: 'Prompt is required' }, 400)
    }

    if (projectId && authUserId) {
      const access = await verifyProjectAccess(authUserId, projectId)
      if (!access) {
        return c.json({ error: { code: 'forbidden', message: 'Access denied to this project' } }, 403)
      }
    }

    if (workspaceId && !await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }

    // Run the admin-configured title-generation model (super-admin selectable
    // via the `title-generation.model` PlatformSetting; defaults to the shared
    // assistant model). Provider handling (Anthropic + custom OpenAI-compatible
    // like Hoshi) is delegated to `resolveLanguageModel`; the helper falls back
    // to the default model and, failing that, throws so the outer catch returns
    // a heuristic name.
    const result = await generateTitleCompletion({
      maxTokens: 300,
      system: `You generate short titles for chat conversations. The user will provide the first message from a conversation. Your job is to generate a short title summarizing the topic.

CRITICAL: You are a labeling function, NOT a conversational assistant. NEVER explain yourself, NEVER refuse, NEVER ask questions, NEVER describe your capabilities. Just output JSON.

You MUST respond with valid JSON only, no other text. Use this exact format:
{"title": "Short Title", "description": "A one-sentence description."}

Rules for the title:
- Use 2-4 words maximum
- Make it descriptive but concise
- Use Title Case (capitalize each word)
- Summarize the TOPIC of the message, not its intent
- Do NOT include words like "App", "Application", "Project", "System" unless essential

Rules for the description:
- One sentence, under 100 characters
- Describe the topic of the conversation

Examples:
- "create a todo app" → {"title": "Task Tracker", "description": "Organize and track daily tasks and to-dos."}
- "build a recipe manager" → {"title": "Recipe Book", "description": "Store and browse your favorite recipes."}
- "review my repo and commit pending changes" → {"title": "Repo Review", "description": "Review repository and commit pending changes."}
- "fix the login bug on the dashboard" → {"title": "Login Bug Fix", "description": "Fix authentication issue on the dashboard."}
- "help me understand how kubernetes works" → {"title": "Kubernetes Intro", "description": "Learning how Kubernetes orchestration works."}
- "build a dashboard for monitoring servers" → {"title": "Server Monitor", "description": "Monitor server health and performance metrics."}`,
      prompt: "Here is the first message from a conversation: " + prompt.trim().slice(0, MAX_TITLE_SOURCE_CHARS) + ". Generate a short title and description for this message.",
    })

    const parsedTitle = parseTitleResponse(result.text, prompt)
    if (parsedTitle.source === 'heuristic') {
      console.warn('[generate-project-name] Model output was not a valid title', {
        model: result.billingModelId,
        finishReason: result.finishReason,
        outputTokens: result.outputTokens,
        textLength: result.text.length,
      })
    }
    const { name, description, source } = parsedTitle

    // Usage is metered by the AI proxy: `generateTitleCompletion` now routes
    // through `resolveLanguageModel` (proxy `/ai/v1` or `/ai/anthropic/v1`),
    // which records the completion server-side. No explicit `consumeUsage`
    // here — billing it again would double-charge.

    // When projectId is provided, persist the generated name and description —
    // but only when the project hasn't been named yet. This endpoint is hit
    // for every "Untitled" chat session's first assistant response, including
    // "New Chat" / debug threads started inside an already-named project.
    // Without this guard, every one of those threads would clobber the
    // project's real title with whatever it happens to generate (mirrors the
    // client-side guard in ChatPanel.tsx's auto-naming effect).
    if (projectId) {
      try {
        const existingProject = await prisma.project.findUnique({
          where: { id: projectId },
          select: { name: true },
        })
        if (shouldPersistGeneratedProjectName(existingProject?.name)) {
          await prisma.project.update({
            where: { id: projectId },
            data: { name, description },
          })
          console.log(`[/api/generate-project-name] Updated project ${projectId}: "${name}"`)
        } else {
          console.log(`[/api/generate-project-name] Skipped renaming already-named project ${projectId} (current name: "${existingProject?.name}")`)
        }
      } catch (dbErr) {
        console.error('[/api/generate-project-name] Failed to update project:', dbErr)
      }
    }

    return c.json({ name, description, source })
  } catch (error: any) {
    console.error('[/api/generate-project-name] Error:', error)
    const name = fallbackGenerateProjectName(promptForFallback)
    return c.json({ name, description: '', source: 'heuristic' })
  }
})

// Usage cost calculation imported from ./lib/usage-cost

/**
 * AI Chat endpoint — stub pending agent-runtime migration.
 * The previous Claude Code SDK V2 session implementation has been removed.
 * Chat is now handled via the agent-runtime's tool orchestration layer,
 * routed through the project agent-proxy endpoints.
 */
app.post('/api/chat', async (c) => {
  return c.json({
    error: {
      message: 'This endpoint is pending migration to the agent-runtime backend.',
      code: 'NOT_IMPLEMENTED',
    }
  }, 501)
})

// =============================================================================
// Billing routes (simplified - accepts workspaceId in body)
// =============================================================================
// Only initialize Stripe if the API key is set. Pin the API version so the
// webhook payload shape and our request shapes stay stable across SDK bumps.
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: STRIPE_API_VERSION })
  : null

/**
 * Look up the affiliate attribution for `userId` and, if present,
 * return a partial Stripe Checkout session payload that tags both the
 * Customer (`customer_creation: 'always'` + metadata) and the
 * subscription (`subscription_data.metadata.affiliateId`). Defense in
 * depth — the subscription metadata survives even if the Customer
 * record is later mutated.
 *
 * Source is hard-coded to `web_stripe` here; the iOS IAP path writes
 * `source: 'ios_iap'` from apple-iap.service and that's what
 * affiliateService.recordCommissionsForInvoice short-circuits on.
 *
 * Returns `{}` (an empty spread) when:
 *   - the affiliate feature flag is off, OR
 *   - the user has no AffiliateAttribution row
 */
async function affiliateCheckoutOverrides(
  userId: string | null | undefined,
): Promise<{
  customer_creation?: 'always'
  subscription_data?: { metadata: Record<string, string> }
  metadata?: Record<string, string>
}> {
  if (process.env.SHOGO_AFFILIATES_NATIVE !== 'true') return {}
  if (!userId) return {}
  try {
    const attribution = await prisma.affiliateAttribution.findUnique({ where: { userId } })
    if (!attribution) return {}
    const tag = { affiliateId: attribution.affiliateId, source: 'web_stripe' }
    return {
      customer_creation: 'always',
      subscription_data: { metadata: tag },
      metadata: tag,
    }
  } catch (err) {
    console.error('[Affiliate] checkout tag lookup failed', err)
    return {}
  }
}

/** Owner email and workspace name for a billing email, or null when there is no owner. */
async function workspaceOwnerContact(
  workspaceId: string,
): Promise<{ email: string; workspaceName: string } | null> {
  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      name: true,
      members: {
        where: { role: 'owner', projectId: null },
        select: { user: { select: { email: true } } },
        orderBy: { createdAt: 'asc' },
        take: 1,
      },
    },
  })
  const email = workspace?.members?.[0]?.user?.email
  return email && workspace ? { email, workspaceName: workspace.name } : null
}

function planDisplayName(planId: string): string {
  return planId.charAt(0).toUpperCase() + planId.slice(1)
}

/**
 * The workspace's live subscription, if it has one (SHO-451, widened in SHO-687).
 *
 * The row answers the common case in one query. When it holds nothing live,
 * Stripe is asked too, because two live statuses have nowhere to live in our
 * row: `unpaid` is stored as `past_due` and `incomplete` is never written at
 * all (the subscription is not provisioned until Stripe says it is paid). A
 * liveness check that only read the row would let either start a second
 * Checkout. A workspace that has never reached Stripe makes no API call.
 */
async function findLiveSubscription(
  billingWorkspaceId: string,
): Promise<{ planId: string | null } | null> {
  const row = await prisma.subscription.findFirst({
    where: {
      workspaceId: billingWorkspaceId,
      status: { in: billingService.LIVE_DB_SUBSCRIPTION_STATUSES },
    },
    select: { planId: true },
  })
  if (row) return row
  if (!stripe) return null
  try {
    const live = await billingService.findLiveStripeSubscription({
      stripe,
      workspaceId: billingWorkspaceId,
    })
    return live ? { planId: live.planId } : null
  } catch (err: any) {
    // Stripe being unreachable must not block a purchase. The provisioning
    // paths supersede a duplicate once the session completes, so a second
    // Checkout that slips through here is still caught before it doubles a bill.
    console.error('[Billing] live-subscription lookup at checkout failed, continuing:', err?.message ?? err)
    return null
  }
}

/**
 * Fire-and-forget: the trial checkout was cancelled (duplicate card/user, or a
 * prepaid card); tell the owner why.
 */
function notifyTrialBlocked(workspaceId: string, planId: string, reason: string | null): void {
  workspaceOwnerContact(workspaceId)
    .then((owner) => owner && sendTrialUnavailableEmail({
      to: owner.email,
      workspaceName: owner.workspaceName,
      planName: planDisplayName(planId),
      dashboardUrl: `${getFrontendUrl()}/billing`,
      reason,
    }))
    .catch((err: any) => console.error('[Webhook] trial-unavailable email failed:', err?.message ?? err))
}

/**
 * The 400 body for a trial checkout that asked for more seats than a trial may
 * hold (SHO-422). One code, one message, on both checkout routes.
 */
function trialSeatLimitResponse(c: any) {
  return c.json({
    error: {
      code: TRIAL_SEAT_LIMIT_CODE,
      message: trialSeatLimitMessage(TRIAL_MAX_SEATS),
      maxSeats: TRIAL_MAX_SEATS,
    },
  }, 400)
}

/**
 * The entry points that can open a checkout, so `/api/billing/checkout` can
 * record which one did (SHO-727). A client value that is not on this list is
 * dropped rather than trusted: it ends up in Stripe metadata and in the offer
 * report's per-entry totals.
 */
const CHECKOUT_ENTRIES = ['billing_basic', 'billing_deeplink', 'chat_usage_notice', 'offer_link', 'trial_offer_card', 'sidebar'] as const
type CheckoutEntry = (typeof CHECKOUT_ENTRIES)[number]

/**
 * Server-side `InitiateCheckout` for a Checkout session this request just
 * created (SHO-709).
 *
 * Fired here rather than in the webhook because the funnel starts the moment
 * Checkout opens — most sessions never reach `checkout.session.completed`. The
 * id is the session id, the same one the browser pixel uses, so Meta counts one
 * checkout instead of two; a refused or failed session never gets this far.
 *
 * Best-effort: a conversion must never fail a checkout, so every error is
 * logged and swallowed. EEA/UK/CH buyers without ad consent are skipped, like
 * every other server conversion (SHO-635).
 */
async function reportInitiateCheckout(
  session: { id: string; created?: number | null; metadata?: Record<string, string | null> | null; customer_details?: { email?: string | null } | null },
  email?: string | null,
): Promise<void> {
  if (!isMetaCapiConfigured()) return
  try {
    const userId = session.metadata?.userId ?? null
    const attribution = userId
      ? await prisma.signupAttribution.findUnique({
          where: { userId },
          select: { country: true, adConsent: true },
        })
      : null
    if (!adConversionsAllowed(attribution)) return
    void sendMetaEvents([buildInitiateCheckoutEvent(session, { email })]).catch(() => {})
  } catch (err: any) {
    console.warn('[Billing] InitiateCheckout conversion failed:', err?.message ?? err)
  }
}

app.post('/api/billing/checkout', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const authCtx = c.get('auth') as any
    const userId = authCtx?.userId as string | undefined

    const body = await c.req.json()
    const {
      workspaceId,
      planId,
      seats: rawSeats,
      billingInterval: requestedInterval,
      userEmail,
      referralId,
      successUrl: clientSuccessUrl,
      cancelUrl: clientCancelUrl,
      trial: wantsTrial,
      // `offer: 'solo_founder'` is the $99 Solo Founder checkout (SHO-428). It is
      // the same route, not a second one: membership, affiliate attribution and
      // the success/cancel URLs are the same, and the server decides every
      // value the client would otherwise send.
      offer: requestedOffer,
      promoCode,
      entry: requestedEntry,
    } = body

    const carriedOffer = requestedOffer ? null : await carriedIntroOfferForUser(userId)
    const effectiveOffer = requestedOffer ?? carriedOffer
    if (!workspaceId || (!effectiveOffer && (!planId || !requestedInterval))) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing required fields' } }, 400)
    }

    // Where the buyer is, and which CTA sent them (SHO-727). Both are stamped on
    // every session below, so a report can count opens and payments per country
    // and per entry point from Stripe alone, without a second event pipeline.
    // A request with no country header (desktop, local dev, a stripping proxy)
    // simply has none, and an unknown entry is dropped rather than trusted.
    const requestCountry =
      (c.req.header('cf-ipcountry') || c.req.header('x-forwarded-country') || '').trim().toUpperCase() || null
    const checkoutEntry: CheckoutEntry | null = (CHECKOUT_ENTRIES as readonly string[]).includes(
      typeof requestedEntry === 'string' ? requestedEntry : '',
    )
      ? (requestedEntry as CheckoutEntry)
      : null
    const placementMetadata: Record<string, string> = {
      ...(requestCountry ? { country: requestCountry } : {}),
      ...(checkoutEntry ? { entry: checkoutEntry } : {}),
    }

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }

    // A workspace that already has a live Stripe subscription must change that
    // subscription, not start a second Checkout (SHO-451). A second Checkout
    // created a second subscription; `syncFromStripe` upserts by workspaceId,
    // so the new row overwrote the old one and the original kept billing.
    // Grant-only workspaces have no Stripe subscription and keep Checkout.
    const billingWorkspaceId = await billingService.resolveBillingWorkspaceId(workspaceId)
    const existingSubscription = await findLiveSubscription(billingWorkspaceId)
    if (existingSubscription) {
      return c.json({
        error: {
          code: 'already_subscribed',
          message: 'This workspace already has a subscription. Use Change plan to switch plans.',
          planId: existingSubscription.planId ?? undefined,
        },
      }, 409)
    }

    const isSoloFounder = effectiveOffer === soloFounderService.SOLO_FOUNDER_OFFER

    // An offer this server does not know must not slide into a full-price
    // Checkout: the page that sent it promised a discount, so paying list price
    // is the one outcome worse than an error. Refuse instead. A desktop/local
    // API has no `isIntroOfferKey` (no cloud deps) and keeps its old behaviour.
    const isKnownIntroOffer = typeof basicIntroOfferService.isIntroOfferKey === 'function'
      && basicIntroOfferService.isIntroOfferKey(effectiveOffer)
    if (effectiveOffer && !isSoloFounder && typeof basicIntroOfferService.isIntroOfferKey === 'function' && !isKnownIntroOffer) {
      return c.json({ error: { code: 'invalid_offer', message: `Unknown offer: ${effectiveOffer}` } }, 400)
    }

    // The intro offers: a cheap first period on a real paid subscription, no
    // trial. `basic_intro` is the USD Meta offer ($3/mo for 3 months, then
    // $8/mo); `india_intro` is the India-only ₹99 first month, then ₹699/mo.
    // One branch for both — the specs, the coupon and the session shape live in
    // `basic-intro-offer.service`, so a third offer is data, not code.
    // `isIntroOfferKey` is absent on a desktop/local API with no cloud deps.
    const introOffer = typeof basicIntroOfferService.isIntroOfferKey === 'function'
      && basicIntroOfferService.isIntroOfferKey(effectiveOffer)
      ? effectiveOffer
      : null
    if (introOffer) {
      const offerSpec = basicIntroOfferService.introOfferSpec(introOffer)
      const introPlan = basicIntroOfferService.introOfferPlan(introOffer, planId)
      if (!introPlan) {
        return c.json({ error: { code: 'invalid_plan', message: `The intro offer is not available on ${planId}` } }, 400)
      }
      // A country-scoped offer is sold in its own country. Checkout refuses a
      // buyer we can place somewhere else; a request with no country header
      // (desktop, local dev) is let through, since the offer page already
      // gated it and the session is otherwise identical.
      if (!basicIntroOfferService.isIntroOfferAvailableIn(introOffer, requestCountry)) {
        return c.json(
          {
            error: {
              code: 'offer_not_available_in_country',
              message: `The ${introOffer} offer is only sold in ${offerSpec.country}.`,
            },
          },
          403,
        )
      }
      const eligibility = await basicIntroOfferService.checkEligibility({ userId, workspaceId: billingWorkspaceId })
      if (!eligibility.eligible) {
        return c.json(
          {
            error: {
              code: eligibility.code,
              message: basicIntroOfferService.eligibilityMessage(eligibility.reason),
              reason: eligibility.reason,
            },
          },
          basicIntroOfferService.BASIC_INTRO_ERROR_STATUS[eligibility.reason] as any,
        )
      }
      // An offer with its own price (India's INR price) is resolved by its
      // lookup key; the USD one bills the plan's ordinary monthly price.
      const introPriceId = await basicIntroOfferService.resolveIntroOfferPriceId(stripe, introOffer, introPlan)
      if (!introPriceId) {
        return c.json({ error: { code: 'price_not_provisioned', message: `The ${introPlan} monthly price has not been created in Stripe yet` } }, 503)
      }
      const couponId = await basicIntroOfferService.ensureIntroCouponId(stripe, introOffer)
      if (!couponId) {
        return c.json({ error: { code: 'price_not_provisioned', message: 'The intro offer coupon is not available' } }, 503)
      }
      const frontendUrl = getFrontendUrl()
      const offerTag = introOffer
      const offerCurrency = String(offerSpec.currency).toUpperCase()
      const offerValue = basicIntroOfferService.introOfferPrices(introOffer).plans[introPlan]?.intro
      const affiliate = await affiliateCheckoutOverrides(userId)
      const reuseCustomer = await billingService.findStripeCustomerId(billingWorkspaceId)
      if (reuseCustomer && affiliate.metadata) {
        try {
          await stripe.customers.update(reuseCustomer, { metadata: affiliate.metadata })
        } catch (err: any) {
          console.error('[Billing] affiliate tag on the existing customer failed:', err?.message ?? err)
        }
      }
      // Attribution first so it never overrides the offer's own keys.
      const attribution = await checkoutAttributionMetadata(userId)
      const session = await stripe.checkout.sessions.create(
        basicIntroOfferService.buildIntroCheckoutParams({
          offer: introOffer,
          plan: introPlan,
          priceId: introPriceId,
          couponId,
          successUrl: clientSuccessUrl
            || `${frontendUrl}/?workspace=${billingWorkspaceId}&checkout=success&offer=${offerTag}&session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: clientCancelUrl || `${frontendUrl}/?workspace=${billingWorkspaceId}&checkout=canceled&offer=${offerTag}`,
          metadata: {
            ...attribution,
            workspaceId: billingWorkspaceId,
            planId: introPlan,
            billingInterval: 'monthly',
            seats: '1',
            ...(userId ? { userId } : {}),
            ...metaBrowserCookies(c.req.raw.headers.get('cookie')),
            ...(affiliate.metadata ?? {}),
            ...placementMetadata,
          },
          userEmail,
          referralId,
          customerCreation: affiliate.customer_creation ?? null,
          customerId: reuseCustomer,
        }),
      )
      trackBillingEvent(userId, BILLING_EVENTS.CHECKOUT_STARTED, {
        offer: offerTag,
        plan: introPlan,
        billing_interval: 'monthly',
        trial: false,
        ...(requestCountry ? { country: requestCountry } : {}),
        ...(checkoutEntry ? { entry: checkoutEntry } : {}),
        // The currency and the first-period value, so an offer that is not USD
        // is not summed into the dollar revenue in a report.
        currency: offerCurrency,
        ...(offerValue !== undefined ? { value: offerValue } : {}),
        checkout_session_id: session.id,
        workspace_id: billingWorkspaceId,
        ...billingAttributionProperties(attribution),
      })
      await reportInitiateCheckout(session, userEmail)
      return c.json(
        {
          sessionId: session.id,
          url: session.url,
          offer: offerTag,
          currency: offerCurrency,
          ...(offerValue !== undefined ? { amount: offerValue } : {}),
        },
        200,
      )
    }

    if (!isSoloFounder && planId !== 'basic' && planId !== 'pro' && planId !== 'business') {
      return c.json({ error: { code: 'invalid_plan', message: `Unknown plan: ${planId}` } }, 400)
    }
    // Pro is retired (SHO-339/SHO-397). Older web, desktop and Android builds
    // still post `pro`; remap it to Business so they land on the price we
    // actually sell instead of a 400 or the retired $20 price.
    const checkoutPlanId = isSoloFounder ? 'business' : normalizeCheckoutPlanId(planId)
    if (!isSoloFounder && checkoutPlanId !== planId) {
      console.log(`[Billing] ${planId} checkout remapped to ${checkoutPlanId}`)
    }
    const billingInterval: 'monthly' | 'annual' = isSoloFounder ? 'annual' : requestedInterval
    // Basic is single-user, always 1 seat. Business defaults to 1, can be more.
    // The Solo Founder offer is one person, one seat, no exceptions.
    const seats = checkoutPlanId === 'basic' || isSoloFounder ? 1 : Math.max(1, Math.floor(Number(rawSeats) || 1))

    if (isSoloFounder) {
      const eligibility = await soloFounderService.checkEligibility({ userId, workspaceId: billingWorkspaceId })
      if (!eligibility.eligible) {
        const status = soloFounderService.SOLO_FOUNDER_ERROR_STATUS[eligibility.reason]
        return c.json(
          {
            error: {
              code: eligibility.code,
              message: soloFounderService.eligibilityMessage(eligibility.reason),
              reason: eligibility.reason,
            },
          },
          status as any,
        )
      }
    }

    // The trial is the default for every seat-plan checkout (SHO-692): an
    // omitted `trial` flag asks the server to decide, `true` is an explicit
    // request and `false` is the "or pay now" opt-out.
    const trialMode = trialService.checkoutTrialMode(wantsTrial)

    // A trial never holds more than TRIAL_MAX_SEATS seats (SHO-422). Refuse
    // rather than quietly charging them: they asked for a trial, and a paid
    // checkout is a different decision. Paid checkouts keep any seat count —
    // including the default trial an over-cap checkout silently falls back to
    // (SHO-692).
    if (trialMode === 'requested' && seats > TRIAL_MAX_SEATS) {
      return trialSeatLimitResponse(c)
    }

    // Resolved from the configured id, or by `lookup_key` when the v2.5.0
    // price's id has not been deployed as an env var yet (SHO-339). Never
    // falls back to the legacy price — a checkout either gets the new price
    // or fails loudly.
    const priceId = await resolveCheckoutPriceId(stripe, checkoutPlanId as 'basic' | 'pro' | 'business', billingInterval as 'monthly' | 'annual')

    if (!priceId) {
      return c.json({ error: { code: 'price_not_provisioned', message: `The ${checkoutPlanId} ${billingInterval} price has not been created in Stripe yet` } }, 503)
    }

    const metadata: Record<string, string> = {
      // The workspace that actually pays (SHO-689). A hosted workspace's
      // entitlements come from `resolveBillingWorkspaceId`, so a subscription
      // written to the hosted workspace id was charged to the buyer and then
      // ignored — his desktop's workspace never saw the plan.
      workspaceId: billingWorkspaceId,
      planId: checkoutPlanId,
      billingInterval,
      seats: String(seats),
      // Lets `checkout.session.expired` resolve the person without a lookup by
      // email (SHO-615). Absent on an unauthenticated attempt; the webhook falls
      // back to `customer_details.email` then.
      ...(userId ? { userId } : {}),
      ...(isSoloFounder ? { offer: soloFounderService.SOLO_FOUNDER_OFFER } : {}),
      // Meta's browser cookies, carried onto the session so the webhook can
      // send the purchase with the click that produced it (SHO-611). The
      // session's `metadata` is the only place the webhook can read them: it
      // has no browser cookies of its own.
      ...metaBrowserCookies(c.req.raw.headers.get('cookie')),
      // Country + entry point (SHO-727), so paid and trial sessions are counted
      // the same way as an intro offer's.
      ...placementMetadata,
    }

    // Use client-provided URLs (native apps pass deep link URLs), fall back to web URLs
    const frontendUrl = getFrontendUrl()
    const successUrl = clientSuccessUrl
      || (isSoloFounder
        // Land the buyer in #course, not on a generic billing page.
        ? `${frontendUrl}/?workspace=${billingWorkspaceId}&checkout=success&offer=solo_founder&session_id={CHECKOUT_SESSION_ID}`
        : `${frontendUrl}/?workspace=${billingWorkspaceId}&checkout=success&session_id={CHECKOUT_SESSION_ID}`)
    const cancelUrl = clientCancelUrl
      || `${frontendUrl}/?workspace=${billingWorkspaceId}&checkout=canceled`

    const affiliateOverrides = await affiliateCheckoutOverrides(userId)

    // Reuse the workspace's Stripe customer (SHO-687). Every checkout used to
    // send `customer_email`, which makes a *new* customer each time — including a
    // re-subscribe after a cancel — so invoices, the billing portal and refunds
    // were split across records for one workspace. Any customer we have billed
    // it on works, a canceled subscription's included.
    const reuseCustomerId = await billingService.findStripeCustomerId(billingWorkspaceId)
    if (reuseCustomerId && affiliateOverrides.metadata) {
      // Checkout cannot create or tag a customer it did not make, so an affiliate
      // attribution is written onto the existing customer instead.
      try {
        await stripe.customers.update(reuseCustomerId, { metadata: affiliateOverrides.metadata })
      } catch (err: any) {
        console.error('[Billing] affiliate tag on the existing customer failed:', err?.message ?? err)
      }
    }

    if (isSoloFounder) {
      // The course line and the first-year discount are provisioned objects,
      // resolved by lookup on every attempt. A missing one is a 503 — the offer
      // never quietly falls back to "just a year of Business for $156".
      const coursePriceId = await soloFounderService.resolveCoursePriceId(stripe)
      if (!coursePriceId) {
        return c.json({ error: { code: 'price_not_provisioned', message: 'The Solo Founder course price has not been created in Stripe yet' } }, 503)
      }
      let discount: StripeTypes.Checkout.SessionCreateParams.Discount
      if (promoCode) {
        try {
          const promotion = await soloFounderService.resolveOfferPromotionCode(stripe, String(promoCode))
          discount = { promotion_code: promotion.promotionCodeId }
        } catch (err: any) {
          if (err instanceof soloFounderService.InvalidPromoCodeError) {
            return c.json({ error: { code: 'invalid_promo_code', message: err.message } }, 400)
          }
          throw err
        }
      } else {
        const couponId = await soloFounderService.resolveFirstYearCouponId(stripe)
        if (!couponId) {
          return c.json({ error: { code: 'price_not_provisioned', message: 'The Solo Founder first-year coupon has not been created in Stripe yet' } }, 503)
        }
        discount = { coupon: couponId }
      }

      // Where the account came from (SHO-683): funnel letter, `ph_did` and the
      // UTMs. First, so they never override the offer's own keys; the builder
      // copies the result onto the session and `subscription_data.metadata`.
      const attribution = await checkoutAttributionMetadata(userId)
      const subscriptionMetadata = { ...attribution, ...metadata, ...(affiliateOverrides.metadata ?? {}) }
      const session = await stripe.checkout.sessions.create(
        soloFounderService.buildSoloFounderCheckoutParams({
          priceId,
          coursePriceId,
          discount,
          successUrl,
          cancelUrl,
          metadata: subscriptionMetadata,
          userEmail,
          referralId,
          customerCreation: affiliateOverrides.customer_creation ?? null,
          customerId: reuseCustomerId,
        }),
      )
      trackBillingEvent(userId, BILLING_EVENTS.CHECKOUT_STARTED, {
        offer: soloFounderService.SOLO_FOUNDER_OFFER,
        plan: 'business',
        billing_interval: 'annual',
        trial: false,
        ...(requestCountry ? { country: requestCountry } : {}),
        ...(checkoutEntry ? { entry: checkoutEntry } : {}),
        checkout_session_id: session.id,
        workspace_id: billingWorkspaceId,
        ...billingAttributionProperties(attribution),
      })
      await reportInitiateCheckout(session, userEmail)
      return c.json({ sessionId: session.id, url: session.url, offer: soloFounderService.SOLO_FOUNDER_OFFER }, 200)
    }

    const trialFields = await trialService.buildCheckoutTrialFields({
      trialMode,
      userId,
      // The subscription lands on the paying workspace, so trial eligibility is
      // its history — not the hosted workspace's, which can never have any.
      workspaceId: billingWorkspaceId,
      planId: checkoutPlanId,
      metadata,
      request: readSignupRequestInfo(c.req.raw.headers),
      affiliate: affiliateOverrides,
    })

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: seats }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      // One customer per workspace (SHO-687). Stripe rejects `customer` together
      // with `customer_email`/`customer_creation`, so those only apply when this
      // workspace has never been billed and Checkout has to make the customer.
      ...(reuseCustomerId
        ? { customer: reuseCustomerId }
        : {
            ...(userEmail && { customer_email: userEmail }),
            ...(affiliateOverrides.customer_creation && { customer_creation: affiliateOverrides.customer_creation }),
          }),
      // `referralId` was the Rewardful query parameter. Kept for one
      // release so in-flight mobile clients don't 500; ignored server-side
      // when the native affiliate flag is on (affiliateCheckoutOverrides
      // is authoritative).
      ...(referralId && { client_reference_id: referralId }),
      // Session metadata, subscription_data (affiliate + trial) and, for a
      // trial, card-or-Link payment collection with risk-based 3DS (SHO-709).
      ...trialFields,
      // Keep the abandoned-checkout recovery link on the expired session so
      // `checkout.session.expired` can offer a working resume URL (SHO-615).
      after_expiration: { recovery: { enabled: true } },
    })

    trackBillingEvent(userId, BILLING_EVENTS.CHECKOUT_STARTED, {
      offer: 'none',
      plan: checkoutPlanId,
      billing_interval: billingInterval,
      seats,
      trial: trialFields.metadata?.trial === 'true',
      ...(requestCountry ? { country: requestCountry } : {}),
      ...(checkoutEntry ? { entry: checkoutEntry } : {}),
      checkout_session_id: session.id,
      workspace_id: billingWorkspaceId,
      ...billingAttributionProperties(trialFields.metadata),
    })
    await reportInitiateCheckout(session, userEmail)
    return c.json({ sessionId: session.id, url: session.url }, 200)
  } catch (error: any) {
    // The second seat check in `buildCheckoutTrialFields` (SHO-422).
    if (error?.code === TRIAL_SEAT_LIMIT_CODE) return trialSeatLimitResponse(c)
    console.error('[Billing] Checkout error:', error)
    return c.json({ error: { code: 'stripe_error', message: error.message } }, 500)
  }
})

function planDecoration<T>(label: string, value: Promise<T> | T, fallback: T): Promise<T> {
  return Promise.resolve(value).catch((err) => {
    console.error(`[Billing] workspace-plan: ${label} failed, serving the plan without it:`, err)
    return fallback
  })
}

/**
 * The country-scoped offer that replaces the trial here, priced and
 * eligibility-checked, as `/api/billing/workspace-plan` publishes it (SHO-727).
 *
 * Null when this visitor is not in such an offer's country, when the API has no
 * cloud deps (desktop/local: no Stripe, no intro offers), or when the offer
 * cannot be priced. The client renders a CTA from this and nothing else — the
 * checkout route re-checks eligibility and refuses, so `eligible` here is a
 * label, never the gate.
 */
async function carriedIntroOfferForUser(userId?: string | null): Promise<string | null> {
  if (!userId || typeof basicIntroOfferService.isIntroOfferKey !== 'function') return null
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { signupIntent: true } })
  const offer = parseStoredSignupIntent(user?.signupIntent)?.offer
  return basicIntroOfferService.isIntroOfferKey(offer) ? offer ?? null : null
}

async function trialReplacementForVisitor(params: {
  country: string | null
  userId?: string | null
  workspaceId: string
}) {
  const geographicKey = trialReplacementOffer(params.country)
  const carriedKey = geographicKey ? null : await carriedIntroOfferForUser(params.userId)
  const key = geographicKey ?? carriedKey
  if (!key) return null
  if (!basicIntroOfferService.isIntroOfferAvailableIn?.(key, params.country)) return null

  const priced = regionalOffers(params.country).find((offer: any) => offer.key === key && offer.plan === 'basic')
    ?? (() => {
      const spec = basicIntroOfferService.introOfferSpec?.(key)
      const price = basicIntroOfferService.introOfferPrices?.(key)?.plans?.basic
      if (!spec || !price) return null
      return {
        key,
        plan: 'basic',
        currency: String(spec.currency ?? 'usd').toUpperCase(),
        amount: price.intro,
        renewalAmount: price.renewal,
        months: spec.months,
        disclosure: basicIntroOfferService.introOfferDisclosure?.(key, 'basic') ?? '',
      }
    })()
  if (!priced) return null
  if (typeof basicIntroOfferService.checkEligibility !== 'function') return null
  const eligibility = await basicIntroOfferService.checkEligibility({
    userId: params.userId,
    workspaceId: params.workspaceId,
  })
  return {
    key: priced.key,
    plan: priced.plan,
    currency: priced.currency,
    amount: priced.amount,
    renewalAmount: priced.renewalAmount,
    months: priced.months,
    disclosure: priced.disclosure,
    eligible: Boolean(eligibility.eligible),
    ineligibleReason: eligibility.eligible ? null : eligibility.reason ?? null,
  }
}

app.get('/api/billing/workspace-plan', async (c) => {
  try {
    const auth = c.get('auth') as any
    const userId = auth?.userId
    const url = new URL(c.req.url)
    const workspaceId = url.searchParams.get('workspaceId')
    const workspaceIds = url.searchParams.get('workspaceIds')

    if (workspaceIds) {
      const ids = workspaceIds.split(',').filter(Boolean)
      // Filter to only workspaces the user is a member of
      const memberships = userId
        ? await prisma.member.findMany({
            where: { userId, workspaceId: { in: ids }, projectId: null },
            select: { workspaceId: true, role: true, isBillingAdmin: true },
          })
        : []
      const allowedIds = new Set(memberships.map((m: any) => m.workspaceId))
      // Mirrors the owner/admin/billing-admin check in
      // `validateChildWorkspaceCreation` so the client can skip offering the
      // pooled "create workspace" flow to plain members.
      const manageableIds = new Set(
        memberships
          .filter((m: any) => m.role === 'owner' || m.role === 'admin' || m.isBillingAdmin)
          .map((m: any) => m.workspaceId),
      )
      // `planId` here is the *effective* plan: a paid Stripe subscription
      // wins, otherwise an active super-admin grant's `planId` confers the
      // tier. `source` lets the client distinguish so it doesn't try to send
      // a grant-only workspace through Stripe portal/checkout flows.
      //
      // `includedWorkspaces` carries the plan's workspace cap and how many are
      // already in use (1 = the parent itself). The client uses it to decide
      // whether to offer the pooled-creation flow and what to show at cap (SHO-474).
      const plans: Record<string, { planId: string; status: string | null; source: 'subscription' | 'grant' | 'free'; canManageChildren: boolean; includedWorkspaces: { limit: number | null; used: number } }> = {}
      await Promise.all(ids.filter(id => allowedIds.has(id)).map(async (id) => {
        const [sub, effective, childCount] = await Promise.all([
          billingService.getSubscription(id),
          billingService.getEffectivePlanId(id),
          prisma.workspace.count({ where: { parentWorkspaceId: id } }),
        ])
        const source: 'subscription' | 'grant' | 'free' =
          sub ? 'subscription' : effective !== 'free' ? 'grant' : 'free'
        const planId = sub?.planId ?? effective
        const normalizedPlan = normalizePlanId(planId) ?? 'free'
        const wsLimit = WORKSPACE_LIMITS[normalizedPlan]
        plans[id] = {
          planId,
          status: sub?.status ?? (source === 'grant' ? 'active' : null),
          source,
          canManageChildren: manageableIds.has(id),
          includedWorkspaces: { limit: wsLimit, used: 1 + childCount },
        }
      }))
      return c.json({ ok: true, plans })
    }

    if (!workspaceId) return c.json({ error: 'missing workspaceId or workspaceIds' }, 400)

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }
    const [sub, wallet, effective, usageWindows, overageStatus] = await Promise.all([
      billingService.getSubscription(workspaceId),
      billingService.getUsageWallet(workspaceId),
      billingService.getEffectivePlanId(workspaceId),
      billingService.getUsageWindows(workspaceId, userId ?? undefined),
      billingService.getOverageStatus(workspaceId),
    ])
    // Signup promo credit + trial eligibility for the billing UI. Cloud only
    // (local mode has no signup risk rows and no Stripe).
    // These only decorate the billing UI. The plan above is what unlocks
    // models, so a failure here is logged and must not fail the response: a
    // throwing trial check once 500'd this route and every grant workspace
    // looked Free (SHO-459).
    const cloudUserId = userId && !LOCAL_MODE ? userId : null
    const [promoUser, promoRisk, trialCheck, newWorkspaceTrialCheck] = await Promise.all([
      planDecoration('promo user', cloudUserId
        ? prisma.user.findUnique({ where: { id: cloudUserId }, select: { emailVerified: true } })
        : null, null),
      planDecoration('promo risk', cloudUserId
        ? prisma.signupRiskAssessment.findUnique({ where: { userId: cloudUserId }, select: { decision: true } })
        : null, null),
      planDecoration('trial eligibility', !sub && cloudUserId
        ? trialService.trialEligibility({
            userId: cloudUserId,
            workspaceId,
            request: readSignupRequestInfo(c.req.raw.headers),
          })
        : { eligible: false }, { eligible: false }),
      // Whether a *brand-new* workspace would start on a trial (SHO-692): it
      // has no redemption and no subscription of its own, so only the
      // user-level rules apply. The New workspace page labels its button from
      // this; the checkout route re-checks the real id it creates.
      planDecoration('new workspace trial eligibility', cloudUserId
        ? trialService.trialEligibility({
            userId: cloudUserId,
            request: readSignupRequestInfo(c.req.raw.headers),
          })
        : { eligible: false }, { eligible: false }),
    ])
    const promoEmailVerified = Boolean(promoUser?.emailVerified)
    const promoPendingUsd = promoEmailVerified
      ? 0
      : promoRisk?.decision === 'credit_initial'
        ? SIGNUP_CREDIT_VERIFIED_USD
        : promoRisk?.decision === 'credit_held'
          ? SIGNUP_CREDIT_TOTAL_USD
          : 0
    // Shogo credit (SHO-572): the sum of live grants on the wallet that funds
    // this workspace — a personal workspace sees the credit granted on its
    // owner's team workspace, because that is the credit it spends.
    const now = new Date()
    const creditBillingWorkspaceId = await billingService.resolveBillingWorkspaceId(workspaceId).catch(() => workspaceId)
    // A hosted workspace is billed through the workspace that pays for it, and
    // the billing page says which one that is (SHO-689). Null for the common
    // case, where the workspace pays for itself.
    const payer = creditBillingWorkspaceId !== workspaceId
      ? await prisma.workspace.findUnique({
          where: { id: creditBillingWorkspaceId },
          select: { name: true },
        }).catch(() => null)
      : null
    const ownShogoCreditUsd = await shogoCreditService.availableShogoCredit(prisma, creditBillingWorkspaceId, now).catch(() => 0)
    const creditSource = await shogoCreditService.resolveShogoCreditSource(
      prisma,
      creditBillingWorkspaceId,
      ownShogoCreditUsd,
      now,
    ).catch(() => null)
    const shogoCreditUsd = creditSource?.availableUsd ?? 0
    const shogoCreditExpiresAt =
      shogoCreditUsd > 0
        ? await shogoCreditService.soonestShogoCreditExpiry(prisma, creditSource!.workspaceId, now).catch(() => null)
        : null
    const shogoCreditPayload = {
      availableUsd: shogoCreditUsd,
      // Soonest-expiring live grant, or null when none of them expires (a learn
      // reward never does).
      expiresAt: shogoCreditExpiresAt,
      // What the credit may buy. Not a client preference: it pays for Hoshi
      // models only.
      hoshiOnly: true as const,
      pendingVerificationUsd: promoPendingUsd,
      emailVerified: promoEmailVerified,
    }
    const source: 'subscription' | 'grant' | 'free' =
      sub ? 'subscription' : effective !== 'free' ? 'grant' : 'free'
    // Which checkout a "Start trial" opens for this visitor, when the trial is
    // not the right one (SHO-727): India's ₹99 INR intro, the only offer where
    // UPI is a payment method. The client has no country list (SHO-709), so the
    // server answers once here and every CTA renders what it says. Decorating
    // only: a failure must not fail the plan (SHO-459).
    const introOffer = await planDecoration(
      'trial replacement offer',
      trialReplacementForVisitor({
        country: c.req.header('cf-ipcountry') || c.req.header('x-forwarded-country') || null,
        userId: cloudUserId,
        workspaceId: creditBillingWorkspaceId,
      }),
      null,
    )
    return c.json({
      ok: true,
      // Effective plan: subscription wins, else grant tier, else 'free'.
      planId: sub?.planId ?? effective,
      // `source` tells the client whether this came from Stripe or a grant
      // so portal/checkout buttons can adapt without inferring from shape.
      source,
      status: sub?.status ?? (source === 'grant' ? 'active' : null),
      billingInterval: sub?.billingInterval ?? null,
      seats: (sub as any)?.seats ?? 1,
      // The workspace this one's plan and wallet come from, when it is not
      // itself (a hosted workspace under its host owner's paid workspace).
      billingWorkspace: payer?.name ? { id: creditBillingWorkspaceId, name: payer.name } : null,
      monthlyIncludedUsd: wallet?.monthlyIncludedUsd ?? 0,
      dailyIncludedUsd: wallet?.dailyIncludedUsd ?? 0,
      monthlyIncludedAllocationUsd: wallet?.monthlyIncludedAllocationUsd ?? 0,
      // Raw persisted toggle value — kept for back-compat with clients that
      // read this as "what did the user set". Prefer `overageActive` for
      // "is on-demand usage actually in effect right now", since this can
      // be stale once the paid entitlement backing it lapses (see
      // `billingService.getOverageStatus`).
      overageEnabled: wallet?.overageEnabled ?? false,
      // Whether overage will actually apply the next time a window is
      // exhausted — `overageEnabled && paidTier`. This is what the "usage
      // limit reached" enforcement in `checkUsageBalance` actually checks,
      // so the UI should treat this (not `overageEnabled`) as the signal
      // for whether on-demand usage is on.
      overageActive: overageStatus.overageActive,
      // Whether a live paid entitlement (subscription or grant) backs the
      // workspace right now. When this is `false` but `overageEnabled` is
      // `true`, the user turned on-demand usage on but their entitlement
      // has since expired — surface a reactivate prompt instead of "enable
      // usage-based pricing".
      paidTier: overageStatus.paidTier,
      // Why a paid workspace cannot spend overage right now (SHO-694):
      // `trialing`, `subscription_not_active`, `no_paid_invoice`,
      // `no_payment_method` or `unpaid_overage_invoice`. `null` means overage is
      // eligible; the UI shows one line of copy per reason next to the
      // on-demand control instead of letting it be switched on.
      overageBlockedReason: overageStatus.overageBlockedReason,
      overageHardLimitUsd: wallet?.overageHardLimitUsd ?? null,
      overageAccumulatedUsd: wallet?.overageAccumulatedUsd ?? 0,
      // Current overage block: the most unpaid overage the workspace can
      // carry before usage pauses for payment. Grows as blocks get paid.
      overageBlockUsd: billingService.overageBlockUsd(wallet?.overagePaidBlocks ?? 0),
      overagePaymentPending: Boolean(wallet?.overageOutstandingInvoiceId),
      overageOutstandingUsd: wallet?.overageOutstandingUsd ?? 0,
      // Stripe's hosted invoice page for the pending block: pay it or confirm
      // a bank-required authentication there.
      overageOutstandingInvoiceUrl: wallet?.overageOutstandingInvoiceUrl ?? null,
      // The first block is prepaid (SHO-694 §E): overage is on and eligible but
      // no block has ever been paid, so the next dollar past the limits is
      // charged as a $25 block up front. The UI says so before it happens.
      overagePrepayRequired: overageStatus.overagePrepayRequired,
      // Rolling usage windows (time-gated "unlimited"). `limitUsd: null`
      // means the window is uncapped (enterprise).
      usageWindows,
      // Signup credit is Shogo credit now (SHO-572): one Hoshi-only balance,
      // spendable for 30 days after signup.
      shogoCredit: shogoCreditPayload,
      // Deprecated alias, same numbers, kept one release so an older mobile
      // build keeps rendering the balance. Remove with the `promoCredit*`
      // columns.
      promoCredit: {
        availableUsd: shogoCreditPayload.availableUsd,
        grantedUsd:
          (await shogoCreditService
            .grantedShogoCreditUsd(prisma, creditSource?.workspaceId ?? creditBillingWorkspaceId, 'signup')
            .catch(() => 0)) ?? 0,
        expiresAt: shogoCreditPayload.expiresAt,
        emailVerified: promoEmailVerified,
        pendingVerificationUsd: promoPendingUsd,
      },
      // Free trial: eligible to start one (card required), and when the
      // current trial ends.
      trialEligible: trialCheck.eligible,
      // The checkout that replaces the trial for this visitor, priced and
      // eligibility-checked by the server (SHO-727). Null outside its country —
      // then `trialEligible` above is what every CTA reads, as before. When not
      // null the CTAs label and route themselves from it and never say "free
      // trial": the first invoice is a charge.
      introOffer,
      // Whether a workspace created now would start on a trial (SHO-692). The
      // New workspace page labels its button from this, so it never promises a
      // trial the checkout would turn into a sale.
      newWorkspaceTrialEligible: newWorkspaceTrialCheck.eligible,
      // Why the trial is unavailable (`already_used`, `existing_subscription`,
      // `risk_review`, `plan_not_eligible`), so a `?trial=` deep link on an
      // ineligible account can say so instead of doing nothing (SHO-662). Never
      // carries the internal risk `detail`.
      trialIneligibleReason: trialCheck.eligible ? null : trialCheck.reason ?? null,
      trialEndsAt: sub?.status === 'trialing' ? (sub as any).currentPeriodEnd ?? null : null,
      // Plan-gated limits the client reads instead of computing (SHO-370).
      // Free = 100 MB per chat attachment; Basic+ = 500 MB.
      limits: {
        chatAttachmentBytes: getChatAttachmentCap(sub?.planId ?? effective),
        // Most seats a trial may hold (SHO-422), so the client never hardcodes
        // the number: the trial button disables above it.
        trialMaxSeats: TRIAL_MAX_SEATS,
      },
    })
  } catch (error: any) {
    return c.json({ error: { code: 'plan_query_failed', message: error.message } }, 500)
  }
})

/**
 * Lightweight usage-windows endpoint for polling the rolling 5-hour and
 * weekly windows (used for "% remaining" bars + reset countdowns, mirroring
 * the Codex / Claude Code usage endpoints).
 */
app.get('/api/billing/usage-windows', async (c) => {
  try {
    const url = new URL(c.req.url)
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) return c.json({ error: 'missing workspaceId' }, 400)
    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }
    // Paid plans meter the caller's own seat, so the polled windows are theirs.
    const userId = (c.get('auth') as any)?.userId as string | undefined
    const windows = await billingService.getUsageWindows(workspaceId, userId)
    return c.json({ ok: true, windows })
  } catch (error: any) {
    return c.json({ error: { code: 'usage_windows_failed', message: error.message } }, 500)
  }
})

app.post('/api/billing/workspace-checkout', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const authCtx = c.get('auth') as any
    const userId = authCtx?.userId
    if (!userId) {
      return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
    }

    const body = await c.req.json()
    const { workspaceName, planId, seats: rawSeats, billingInterval, userEmail, referralId, successUrl: clientSuccessUrl, cancelUrl: clientCancelUrl, trial: wantsTrial } = body

    if (!workspaceName || !planId || !billingInterval) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing required fields: workspaceName, planId, billingInterval' } }, 400)
    }

    if (planId !== 'basic' && planId !== 'pro' && planId !== 'business') {
      return c.json({ error: { code: 'invalid_plan', message: `Unknown plan: ${planId}` } }, 400)
    }
    // Pro is retired (SHO-339/SHO-397) — remap an old client's `pro` to
    // Business so it lands on the price we actually sell.
    const checkoutPlanId = normalizeCheckoutPlanId(planId)
    if (checkoutPlanId !== planId) {
      console.log(`[Billing] ${planId} workspace checkout remapped to ${checkoutPlanId}`)
    }
    const seats = checkoutPlanId === 'basic' ? 1 : Math.max(1, Math.floor(Number(rawSeats) || 1))

    // The trial is the default for every seat-plan checkout (SHO-692): an
    // omitted `trial` flag asks the server to decide, `true` is an explicit
    // request and `false` is the "or pay now" opt-out.
    const trialMode = trialService.checkoutTrialMode(wantsTrial)

    // A trial never holds more than TRIAL_MAX_SEATS seats (SHO-422). Refuse
    // an explicit request above the cap before `createPaidWorkspace` so the
    // refusal leaves no orphan workspace behind. A default trial above the cap
    // is simply a paid checkout, decided inside the builder (SHO-692).
    if (trialMode === 'requested' && seats > TRIAL_MAX_SEATS) return trialSeatLimitResponse(c)

    const priceId = await resolveCheckoutPriceId(stripe, checkoutPlanId as 'basic' | 'pro' | 'business', billingInterval as 'monthly' | 'annual')
    if (!priceId) {
      return c.json({ error: { code: 'price_not_provisioned', message: `The ${checkoutPlanId} ${billingInterval} price has not been created in Stripe yet` } }, 503)
    }

    // Create workspace + owner membership immediately (bypasses hook limit)
    const wsResult = await workspaceService.createPaidWorkspace(userId, workspaceName)
    const newWorkspaceId = wsResult.workspace.id
    console.log('[Billing] Created paid workspace:', newWorkspaceId, 'for user:', userId)

    // Allocate free-tier wallet so the workspace is usable while subscription provisions
    await billingService.allocateFreeWallet(newWorkspaceId)

    const metadata: Record<string, string> = {
      workspaceId: newWorkspaceId,
      planId: checkoutPlanId,
      billingInterval,
      seats: String(seats),
      // Same reason as the plan checkout above: this session's `metadata` is
      // the webhook's only source of the click's `_fbc`/`_fbp` (SHO-611).
      ...metaBrowserCookies(c.req.raw.headers.get('cookie')),
      // The workspace is created before Stripe pays, so an expired session leaves
      // it paid-free. `userId` lets `checkout.session.expired` still resolve the
      // owner (SHO-615).
      userId,
    }

    // Use client-provided URLs (native apps pass deep link URLs), fall back to web URLs
    // For workspace checkout, replace placeholder workspace ID in client URLs with the newly created one
    const frontendUrl = getFrontendUrl()
    const successUrl = clientSuccessUrl
      ? clientSuccessUrl.replace('{WORKSPACE_ID}', newWorkspaceId)
      : `${frontendUrl}/?workspace=${newWorkspaceId}&checkout=workspace_created&session_id={CHECKOUT_SESSION_ID}`
    const cancelUrl = clientCancelUrl
      ? clientCancelUrl.replace('{WORKSPACE_ID}', newWorkspaceId)
      : `${frontendUrl}/?workspace=${newWorkspaceId}&checkout=canceled`

    const affiliateOverrides = await affiliateCheckoutOverrides(userId)
    const trialFields = await trialService.buildCheckoutTrialFields({
      trialMode,
      userId,
      workspaceId: newWorkspaceId,
      planId: checkoutPlanId,
      metadata,
      request: readSignupRequestInfo(c.req.raw.headers),
      affiliate: affiliateOverrides,
    })

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: seats }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      ...(userEmail && { customer_email: userEmail }),
      ...(referralId && { client_reference_id: referralId }),
      ...(affiliateOverrides.customer_creation && { customer_creation: affiliateOverrides.customer_creation }),
      // Session metadata, subscription_data (affiliate + trial) and, for a
      // trial, card-or-Link payment collection with risk-based 3DS (SHO-709).
      ...trialFields,
      // Keep the abandoned-checkout recovery link on the expired session so
      // `checkout.session.expired` can offer a working resume URL (SHO-615).
      after_expiration: { recovery: { enabled: true } },
    })

    await reportInitiateCheckout(session, userEmail)
    return c.json({ sessionId: session.id, url: session.url, workspaceId: newWorkspaceId }, 200)
  } catch (error: any) {
    // The second seat check in `buildCheckoutTrialFields` (SHO-422).
    if (error?.code === TRIAL_SEAT_LIMIT_CODE) return trialSeatLimitResponse(c)
    console.error('[Billing] Workspace checkout error:', error)
    return c.json({ error: { code: 'stripe_error', message: error.message } }, 500)
  }
})

// ============================================================
// iOS App Store In-App Purchase routes (Guideline 3.1.1)
// ============================================================
app.post('/api/billing/ios/verify-receipt', authMiddleware, requireAuth, async (c) => {
  let body: any
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, error: { code: 'invalid_json', message: 'Request body must be JSON' } }, 400)
  }
  const { workspaceId, productId, transactionId, transactionReceipt, appAccountToken } = body || {}
  if (!workspaceId || !productId || !transactionId || !transactionReceipt) {
    return c.json({ ok: false, error: { code: 'invalid_request', message: 'workspaceId, productId, transactionId, transactionReceipt are required' } }, 400)
  }
  if (typeof transactionReceipt !== 'string' || typeof productId !== 'string' || typeof workspaceId !== 'string') {
    return c.json({ ok: false, error: { code: 'invalid_request', message: 'workspaceId, productId, transactionReceipt must be strings' } }, 400)
  }
  // Critical: the caller must be a member of the workspace they're activating
  // the subscription on. Without this check, anyone with a valid Apple receipt
  // could activate a subscription on any workspaceId.
  if (!await verifyWorkspaceMembership(c, workspaceId)) {
    return c.json({ ok: false, error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
  }
  try {
    const result = await appleIap.verifyAndSyncReceipt({
      workspaceId,
      productId,
      transactionId,
      transactionReceipt,
      appAccountToken,
    })
    if (!result.ok) {
      console.warn('[IAP] verify-receipt failed:', { workspaceId, productId, reason: result.reason, appleStatus: 'appleStatus' in result ? result.appleStatus : undefined })
      return c.json({ ok: false, error: { code: 'verification_failed', message: result.reason, appleStatus: 'appleStatus' in result ? result.appleStatus : undefined } }, 400)
    }
    return c.json({
      ok: true,
      planId: result.planId,
      interval: result.interval,
      expiresAt: result.expiresAt.toISOString(),
      alreadyProcessed: result.alreadyProcessed ?? false,
    })
  } catch (error: any) {
    console.error('[IAP] verify-receipt error:', error)
    return c.json({ ok: false, error: { code: 'server_error', message: 'Verification failed' } }, 500)
  }
})

// App Store Server Notifications V2 webhook. Configure URL in App Store Connect:
// My Apps → app → App Information → App Store Server Notifications → Production Server URL.
//
// Auth: the signedPayload IS the auth. We verify Apple's JWS signature against
// Apple's Root CA G3 inside handleAppStoreNotification — forged payloads are
// rejected. No session auth (Apple has no session with us).
//
// We always return 200 OK once we've parsed the body so Apple stops retrying.
// Signature failures are still logged but acked — Apple's retry policy is
// aggressive and we'd rather investigate via logs than thrash.
app.post('/api/billing/ios/notifications', async (c) => {
  let body: any
  try {
    body = await c.req.json()
  } catch {
    // Malformed body — don't ack; Apple will retry once (we'd want to know).
    return c.json({ ok: false, error: 'invalid_json' }, 400)
  }
  const signedPayload = body?.signedPayload
  if (!signedPayload || typeof signedPayload !== 'string') {
    // Ack structurally invalid notification attempts so Apple does not retry
    // indefinitely. Legitimate ASSN V2 requests always include signedPayload.
    return c.json({ ok: false, processed: false, reason: 'signedPayload_missing' }, 200)
  }
  try {
    const result = await appleIap.handleAppStoreNotification(signedPayload)
    // 200 even on signature failure — Apple keeps retrying otherwise; we log & investigate.
    return c.json(result)
  } catch (error: any) {
    console.error('[IAP] notification error:', error)
    return c.json({ ok: false, error: 'internal' }, 200)
  }
})

const STRIPE_ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
])

app.post('/api/billing/verify-checkout', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const body = await c.req.json()
    const { sessionId } = body
    if (!sessionId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing sessionId' } }, 400)
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId)
    if (session.payment_status !== 'paid') {
      return c.json({ error: { code: 'not_paid', message: 'Checkout session not paid' } }, 400)
    }

    const { workspaceId, planId, billingInterval, seats: seatsRaw } = session.metadata || {}
    if (!workspaceId || !planId || !billingInterval || !session.subscription || !session.customer) {
      return c.json({ error: { code: 'invalid_session', message: 'Missing metadata in session' } }, 400)
    }
    const seats = Math.max(1, Math.floor(Number(seatsRaw) || 1))

    // GA4 purchase `value` excludes tax and shipping.
    const currency = (session.currency ?? 'usd').toUpperCase()
    const minorUnitDivisor = STRIPE_ZERO_DECIMAL_CURRENCIES.has(currency) ? 1 : 100
    const chargedMinor = (session.amount_total ?? 0)
      - (session.total_details?.amount_tax ?? 0)
      - (session.total_details?.amount_shipping ?? 0)
    const amountPaid = Math.max(0, chargedMinor) / minorUnitDivisor

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }

    const existing = await billingService.getSubscription(workspaceId)
    if (existing?.stripeSubscriptionId === (session.subscription as string)) {
      // `trialing` tells the app which conversion this checkout was: a $0
      // trial sends StartTrial, a paid one sends Purchase (SHO-635).
      return c.json({
        ok: true,
        workspaceId,
        planId,
        seats,
        billingInterval,
        amountPaid,
        currency,
        trialing: existing.status === 'trialing',
        offer: session.metadata?.offer ?? null,
        alreadyProvisioned: true,
      }, 200)
    }

    const stripeSubscription = await stripe.subscriptions.retrieve(session.subscription as string) as StripeTypes.Subscription

    // Trial seat cap (SHO-422): a session opened before the deploy, or one made
    // in the Stripe dashboard, can arrive here with more seats than a trial may
    // hold. Block it like any other refused trial and report the refusal.
    if (stripeSubscription.status === 'trialing') {
      const cap = await trialService.enforceTrialSeatCap({
        stripe,
        event: 'created',
        workspaceId,
        planId,
        subscriptionId: stripeSubscription.id,
        stripeCustomerId: session.customer as string,
        seats,
        seatItemId: selectPlanItem(stripeSubscription as any)?.id ?? null,
      })
      if (cap.action === 'blocked') {
        console.warn('[Billing] Trial blocked over the seat cap:', workspaceId, seats)
        notifyTrialBlocked(workspaceId, planId, 'blocked_seat_limit')
      }
      if (cap.action !== 'none') return trialSeatLimitResponse(c)
    }

    // Stripe puts the real period on the subscription's items since
    // 2025-03-31.basil, so read it through the shared helper (SHO-686).
    const { start: currentPeriodStart, end: currentPeriodEnd } =
      subscriptionPeriodOf(stripeSubscription as any)

    // The buyer's return trip provisions the same subscription the webhooks do,
    // so the prepaid refusal has to hold here too (SHO-428) — otherwise landing
    // back in the app would buy the year the webhook just refunded.
    if (session.metadata?.offer === soloFounderService.SOLO_FOUNDER_OFFER) {
      const refusal = await soloFounderService.refuseIfPrepaidOffer({
        stripe,
        workspaceId,
        userId: (c.get('auth') as any)?.userId ?? session.metadata?.userId ?? null,
        subscriptionId: stripeSubscription.id,
        purchasedAt: new Date((session.created || Math.floor(Date.now() / 1000)) * 1000),
      })
      if (refusal.refused) {
        return c.json({
          error: {
            code: 'prepaid_refused',
            // Only claim the money is back when it actually is. A refund that
            // did not go through is recorded and retried by the next delivery.
            message: refusal.refundId
              ? 'That card cannot be used for this offer. The payment was refunded in full and your plan is still Free.'
              : 'That card cannot be used for this offer, so your plan is still Free. The refund has not completed yet — it is retried automatically, and it will appear on your statement once it does.',
          },
        }, 402)
      }
    }

    // A session paid after another one completed would add a second live
    // subscription; retire the older one before it is written (SHO-687).
    const supersede = await billingService.supersedeDuplicateSubscription({
      stripe,
      workspaceId,
      incoming: {
        id: stripeSubscription.id,
        customer: (session.customer as string) ?? null,
        created: Number(stripeSubscription.created) || Math.floor(Date.now() / 1000),
        status: stripeSubscription.status,
        planId,
      },
    })
    if (supersede.action === 'kept-existing') {
      // This session's subscription is the older one: the workspace already has
      // the plan it should follow, so provision nothing and say so plainly.
      return c.json({
        ok: true,
        workspaceId,
        planId,
        seats,
        billingInterval,
        amountPaid,
        currency,
        trialing: false,
        offer: session.metadata?.offer ?? null,
        alreadyProvisioned: true,
      }, 200)
    }

    await billingService.syncFromStripe({
      stripeSubscriptionId: stripeSubscription.id,
      stripeCustomerId: session.customer as string,
      workspaceId,
      planId,
      seats,
      status: stripeSubscription.status as 'active' | 'past_due' | 'canceled' | 'trialing' | 'paused',
      billingInterval: billingInterval as 'monthly' | 'annual',
      currentPeriodStart: new Date(currentPeriodStart),
      currentPeriodEnd: new Date(currentPeriodEnd),
      cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end ?? false,
    }, { supersedes: supersede.supersededSubscriptionId })

    await billingService.allocateMonthlyIncluded(workspaceId, planId, seats)
    console.log('[Billing] Verify-checkout: subscription provisioned for workspace:', workspaceId, 'plan:', planId, 'seats:', seats)

    // The Solo Founder purchase also owns a course, and its install runs after
    // the webhook returns 200. If that install was lost, the buyer's return trip
    // is where it recovers (SHO-428).
    if (session.metadata?.offer === soloFounderService.SOLO_FOUNDER_OFFER) {
      const uid = (c.get('auth') as any)?.userId as string | undefined
      if (uid) {
        soloFounderService.retryInstallIfNeeded({ userId: uid, workspaceId }).catch((err: any) =>
          console.error('[Billing] Solo Founder install retry failed:', err?.message ?? err),
        )
      }
    }

    return c.json({
      ok: true,
      workspaceId,
      planId,
      seats,
      billingInterval,
      amountPaid,
      currency,
      trialing: stripeSubscription.status === 'trialing',
      offer: session.metadata?.offer ?? null,
    }, 200)
  } catch (error: any) {
    console.error('[Billing] Verify-checkout error:', error)
    return c.json({ error: { code: 'verify_error', message: error.message } }, 500)
  }
})

/**
 * The $99 Solo Founder offer's state for the billing panel (SHO-428): whether
 * the caller is enrolled, how the install went, where the Course board is, and
 * which lessons are done. Also retries a pending/failed install, so opening
 * Billing recovers a lost background install.
 */
app.get('/api/billing/solo-founder', async (c) => {
  try {
    const userId = (c.get('auth') as any)?.userId as string | undefined
    const workspaceId = new URL(c.req.url).searchParams.get('workspaceId')
    if (!workspaceId) return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }
    const [state, eligibility] = await Promise.all([
      userId
        ? soloFounderService.retryInstallIfNeeded({ userId, workspaceId })
        : soloFounderService.getOfferState({ workspaceId }),
      soloFounderService.checkEligibility({ userId, workspaceId }),
    ])
    return c.json({
      ok: true,
      offer: soloFounderService.SOLO_FOUNDER_OFFER,
      pricing: soloFounderService.SOLO_FOUNDER_PRICING,
      ...state,
      eligibility,
    })
  } catch (error: any) {
    console.error('[Billing] solo-founder state error:', error)
    return c.json({ error: { code: 'offer_state_failed', message: error.message } }, 500)
  }
})

app.post('/api/billing/usage-based-pricing', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as {
      workspaceId?: string
      overageEnabled?: boolean
      overageHardLimitUsd?: number | null
    }
    const { workspaceId, overageEnabled, overageHardLimitUsd } = body
    if (!workspaceId || typeof overageEnabled !== 'boolean') {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId or overageEnabled' } }, 400)
    }
    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }
    const limit = overageHardLimitUsd == null
      ? null
      : (typeof overageHardLimitUsd === 'number' && overageHardLimitUsd >= 0 ? overageHardLimitUsd : null)
    const wallet = await billingService.setUsageBasedPricing(workspaceId, {
      overageEnabled,
      overageHardLimitUsd: limit,
    })
    return c.json({
      ok: true,
      overageEnabled: wallet.overageEnabled,
      overageHardLimitUsd: wallet.overageHardLimitUsd,
      overageAccumulatedUsd: wallet.overageAccumulatedUsd,
    })
  } catch (error: any) {
    if (error?.message === billingService.OVERAGE_REQUIRES_PAID_PLAN) {
      const reason = error instanceof billingService.OverageRequiresPaidPlanError ? error.reason : null
      return c.json({
        error: {
          code: billingService.OVERAGE_REQUIRES_PAID_PLAN,
          reason,
          message: billingService.overageBlockedReasonMessage(reason),
        },
      }, 409)
    }
    if (error?.message === billingService.OVERAGE_REQUIRES_SUBSCRIPTION) {
      return c.json({
        error: {
          code: billingService.OVERAGE_REQUIRES_SUBSCRIPTION,
          message: 'Usage-based pricing requires an active paid plan with a payment method on file.',
        },
      }, 409)
    }
    console.error('[Billing] usage-based-pricing error:', error)
    return c.json({ error: { code: 'usage_based_pricing_failed', message: error.message } }, 500)
  }
})

app.post('/api/billing/portal', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const url = new URL(c.req.url)
    const workspaceId = url.searchParams.get('workspaceId')

    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }

    // Get return URL from request body if provided
    let returnUrl = `${getFrontendUrl()}/billing`
    try {
      const body = await c.req.json<{ returnUrl?: string }>()
      if (body?.returnUrl) {
        returnUrl = body.returnUrl
      }
    } catch {
      // Body parsing failed, use default return URL
    }

    // Look up Stripe customer ID from the subscription record in our database
    const subscription = await billingService.getSubscription(workspaceId)
    if (!subscription?.stripeCustomerId) {
      return c.json({ 
        error: { 
          code: 'customer_not_found', 
          message: 'No billing subscription found for this workspace. Please subscribe first.' 
        } 
      }, 404)
    }

    // Create Stripe billing portal session
    const session = await stripe.billingPortal.sessions.create({
      customer: subscription.stripeCustomerId,
      return_url: returnUrl,
    })

    return c.json({ url: session.url }, 200)
  } catch (error: any) {
    console.error('[Billing] Portal error:', error)
    return c.json({ error: { code: 'stripe_error', message: error.message } }, 500)
  }
})

/**
 * End a free trial and pay now (SHO-422).
 *
 * A trial is capped at `TRIAL_MAX_SEATS` seats, so the way to buy more is to
 * end the trial and start the paid plan. Stripe charges the subscription
 * immediately; the existing `invoice.payment_succeeded` path does the
 * trial -> paid conversion (`markTrialConverted`, monthly allocation). If the
 * charge fails the subscription goes `past_due`/`incomplete` per Stripe and
 * this route says so — it never reports success it did not get.
 *
 * Owners and billing admins only. No agent tool: this is a billing-page action.
 */
app.post('/api/billing/end-trial', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const auth = c.get('auth') as any
    const userId = auth?.userId
    if (!userId) return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)

    const url = new URL(c.req.url)
    const body = await c.req.json().catch(() => ({} as any))
    const workspaceId = url.searchParams.get('workspaceId') ?? body?.workspaceId
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }

    const member = await prisma.member.findFirst({
      where: { workspaceId, userId, projectId: null },
      select: { role: true, isBillingAdmin: true },
    })
    if (!billingService.canManageBilling(member)) {
      return c.json({ error: { code: 'forbidden', message: 'Only owners and billing admins can end a trial' } }, 403)
    }

    const billingWorkspaceId = await billingService.resolveBillingWorkspaceId(workspaceId)
    const sub = await prisma.subscription.findFirst({
      where: { workspaceId: billingWorkspaceId, status: 'trialing' },
      select: { stripeSubscriptionId: true },
    })
    if (!sub) {
      return c.json({ error: { code: 'not_trialing', message: 'This workspace is not on a free trial.' } }, 409)
    }

    const { status, latestInvoiceStatus } = await trialService.endTrialNow({
      stripe,
      stripeSubscriptionId: sub.stripeSubscriptionId,
    })

    console.log('[Billing] Trial ended by owner:', {
      workspaceId: billingWorkspaceId,
      subscriptionId: sub.stripeSubscriptionId,
      status,
      latestInvoiceStatus,
    })

    return c.json({ ok: true, status, latestInvoiceStatus }, 200)
  } catch (error: any) {
    console.error('[Billing] End-trial error:', error)
    return c.json({ error: { code: 'stripe_error', message: error.message } }, 500)
  }
})

// In-app billing history: recent Stripe invoices for a workspace, sanitized
// for the client. Lets users see what they were charged (and grab the hosted
// invoice / PDF) without leaving the app or opening the Stripe portal.
app.get('/api/billing/invoices', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const url = new URL(c.req.url)
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }
    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }

    const limitParam = parseInt(url.searchParams.get('limit') || '12', 10)
    const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 12, 1), 50)

    // Resolve the Stripe customer from our subscription record. No customer yet
    // → return an empty list (clean "no history" state) rather than a 404.
    const subscription = await billingService.getSubscription(workspaceId)
    const customerId = subscription?.stripeCustomerId
    if (!customerId) {
      return c.json({ ok: true, invoices: [] }, 200)
    }

    const list = await stripe.invoices.list({ customer: customerId, limit })
    const invoices = list.data.map((inv: any) => ({
      id: inv.id,
      number: inv.number ?? null,
      status: inv.status ?? null,
      total: (inv.total ?? 0) / 100,
      amountPaid: (inv.amount_paid ?? 0) / 100,
      amountDue: (inv.amount_due ?? 0) / 100,
      currency: (inv.currency ?? 'usd').toUpperCase(),
      created: inv.created ? inv.created * 1000 : null,
      periodStart: inv.period_start ? inv.period_start * 1000 : null,
      periodEnd: inv.period_end ? inv.period_end * 1000 : null,
      hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
      invoicePdf: inv.invoice_pdf ?? null,
      description: inv.description ?? null,
      // Tax is reported per invoice; a VAT-registered customer needs to see it
      // on the row, not only on the PDF (SHO-451).
      tax: typeof inv.tax === 'number' ? inv.tax / 100 : null,
      totalExcludingTax:
        typeof inv.total_excluding_tax === 'number' ? inv.total_excluding_tax / 100 : null,
      lines: (inv.lines?.data ?? []).map((line: any) => ({
        description: line.description ?? null,
        amount: (line.amount ?? 0) / 100,
      })),
    }))

    return c.json({ ok: true, invoices }, 200)
  } catch (error: any) {
    console.error('[Billing] invoices error:', error)
    return c.json({ error: { code: 'stripe_error', message: error.message } }, 500)
  }
})

// ============================================================
// Billing summary + in-app plan change (SHO-451)
// ============================================================

/**
 * Turn a `BillingError` from `billing-summary.service` into its HTTP shape.
 * Anything else is a 500 with the real message — never a 200 with `{}`.
 */
function billingServiceError(c: any, error: any, fallbackCode: string) {
  const BillingError = billingSummaryService.BillingError
  if (BillingError && error instanceof BillingError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status)
  }
  console.error(`[Billing] ${fallbackCode}:`, error)
  return c.json(
    { error: { code: fallbackCode, message: error?.message ?? 'Billing request failed' } },
    500,
  )
}

/**
 * Owner / admin / billing-admin gate for the routes that spend money on the
 * workspace's card. Mirrors `/api/billing/end-trial`.
 */
async function requireBillingManager(c: any, workspaceId: string) {
  const userId = (c.get('auth') as any)?.userId as string | undefined
  if (!userId) {
    return {
      response: c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401),
    }
  }
  const member = await prisma.member.findFirst({
    where: { workspaceId, userId, projectId: null },
    select: { role: true, isBillingAdmin: true },
  })
  if (!billingService.canManageBilling(member)) {
    return {
      response: c.json(
        { error: { code: 'forbidden', message: 'Only owners and billing admins can change billing' } },
        403,
      ),
    }
  }
  return { userId }
}

/**
 * What the billing page's summary card and payment banner need: plan, seats,
 * period, next invoice, card on file, and any payment problem. Grant-only and
 * free workspaces get nulls rather than a 404.
 */
app.get('/api/billing/summary', async (c) => {
  try {
    const workspaceId = new URL(c.req.url).searchParams.get('workspaceId')
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }
    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }
    const summary = await billingSummaryService.getBillingSummary({ workspaceId, stripe })
    return c.json({ ok: true, ...summary })
  } catch (error: any) {
    return billingServiceError(c, error, 'summary_failed')
  }
})

/**
 * Price a plan change before the customer confirms it: old price, new price,
 * what is charged today, and when it takes effect.
 */
app.post('/api/billing/change-plan/preview', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }
    const body = await c.req.json().catch(() => ({} as any))
    const workspaceId = body?.workspaceId
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }
    const gate = await requireBillingManager(c, workspaceId)
    if (gate.response) return gate.response

    const preview = await billingSummaryService.previewPlanChange({
      workspaceId,
      stripe,
      planId: body.planId,
      billingInterval: body.billingInterval,
      seats: body.seats,
    })
    return c.json({ ok: true, ...preview })
  } catch (error: any) {
    return billingServiceError(c, error, 'change_plan_preview_failed')
  }
})

/**
 * Apply a plan change to the existing Stripe subscription. Never creates a
 * second subscription — that was the bug this route exists to remove.
 */
app.post('/api/billing/change-plan', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }
    const body = await c.req.json().catch(() => ({} as any))
    const workspaceId = body?.workspaceId
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }
    const gate = await requireBillingManager(c, workspaceId)
    if (gate.response) return gate.response

    const result = await billingSummaryService.applyPlanChange({
      workspaceId,
      stripe,
      planId: body.planId,
      billingInterval: body.billingInterval,
      seats: body.seats,
      prorationDate: body.prorationDate,
    })
    return c.json(result)
  } catch (error: any) {
    return billingServiceError(c, error, 'change_plan_failed')
  }
})

/** Self-serve cancel: access runs to the end of the paid period. */
app.post('/api/billing/cancel', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }
    const body = await c.req.json().catch(() => ({} as any))
    const workspaceId = body?.workspaceId
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }
    const gate = await requireBillingManager(c, workspaceId)
    if (gate.response) return gate.response

    const result = await billingSummaryService.setCancelAtPeriodEnd({
      workspaceId,
      stripe,
      cancel: true,
    })
    return c.json(result)
  } catch (error: any) {
    return billingServiceError(c, error, 'cancel_failed')
  }
})

/** Undo a scheduled cancellation. */
app.post('/api/billing/resume', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }
    const body = await c.req.json().catch(() => ({} as any))
    const workspaceId = body?.workspaceId
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }
    const gate = await requireBillingManager(c, workspaceId)
    if (gate.response) return gate.response

    const result = await billingSummaryService.setCancelAtPeriodEnd({
      workspaceId,
      stripe,
      cancel: false,
    })
    return c.json(result)
  } catch (error: any) {
    return billingServiceError(c, error, 'resume_failed')
  }
})

// Regional pricing endpoint (public, no auth required)
app.get('/api/billing/regional-pricing', async (c) => {
  try {
    const country = (
      c.req.header('cf-ipcountry') ||
      c.req.header('x-forwarded-country') ||
      new URL(c.req.url).searchParams.get('country') ||
      'US'
    ).toUpperCase()

    const currency = getCurrencyForCountry(country)
    const rates = await getExchangeRates()
    const rate = rates[currency.code] ?? 1

    const convert = (usd: number) => {
      const converted = usd * rate
      return currency.decimalPlaces === 0 ? Math.round(converted) : Math.round(converted * 100) / 100
    }

    const plans = buildRegionalPlans(convert)

    return c.json({
      country,
      currency: {
        code: currency.code,
        symbol: currency.symbol,
        name: currency.name,
        symbolPosition: currency.symbolPosition,
        decimalPlaces: currency.decimalPlaces,
      },
      rate,
      plans,
      // Country-driven copy the app shows before Checkout (SHO-709): the app
      // has no country list of its own.
      notices: regionalNotices(country),
      // The paid offers this country may buy, priced in that country's
      // currency. Only country-scoped offers are listed (today: the India-only
      // ₹99 first month), so the app renders an offer page from server data
      // instead of hardcoding a price we might change.
      offers: regionalOffers(country),
    })
  } catch (error: any) {
    console.error('[Billing] Regional pricing error:', error)
    return c.json({ error: { code: 'internal_error', message: 'Failed to get regional pricing' } }, 500)
  }
})

// =============================================================================
// Instance size routes
//
// The sizes are no longer a purchasable add-on (SHO-424): they remain the
// admin-set CAP on what a workspace may run at once (pooled memory budget in
// lib/workspace-compute-budget.ts) and the label the settings page shows. The
// webhook below still resolves a size from an in-flight legacy checkout, so a
// subscription created before the switch still lands on a real tier.
// =============================================================================

function resolveInstanceSizeFromStripeMetadata(raw: string): InstanceSizeName | null {
  const legacy: Record<string, InstanceSizeName> = {
    free: 'micro',
    basic: 'small',
    pro: 'medium',
    business: 'large',
  }
  if (legacy[raw]) return legacy[raw]
  const all: readonly string[] = ['micro', 'small', 'medium', 'large', 'xlarge']
  return all.includes(raw) ? (raw as InstanceSizeName) : null
}

// Instance sizes are no longer sold (SHO-424, Russell 2026-11-18): compute is
// billed on the VM time a workspace actually uses (vcpu-hour + GiB-hour, agent
// and app time only) instead of a flat monthly size. The route is kept as an
// explicit 410 rather than deleted so an old client — a cached web bundle, a
// desktop build — gets a truthful answer instead of a 404 it might retry.
app.post('/api/billing/instance-checkout', async (c) => {
  return c.json(
    {
      error: {
        code: 'instance_sizes_retired',
        message:
          'Instance sizes are no longer sold. Compute is billed on the VM time a workspace uses — see Settings → Compute for the current period.',
      },
    },
    410,
  )
})

app.post('/api/billing/instance-portal', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: { code: 'stripe_not_configured', message: 'Stripe is not configured' } }, 503)
    }

    const url = new URL(c.req.url)
    const workspaceId = url.searchParams.get('workspaceId')
    if (!workspaceId) {
      return c.json({ error: { code: 'invalid_request', message: 'Missing workspaceId' } }, 400)
    }

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied to this workspace' } }, 403)
    }

    const capSub = await instanceService.getInstanceSubscription(workspaceId)
    if (!capSub?.stripeCustomerId) {
      return c.json({
        error: { code: 'customer_not_found', message: 'No instance subscription found for this workspace.' },
      }, 404)
    }

    let returnUrl = `${getFrontendUrl()}/billing`
    try {
      const body = await c.req.json<{ returnUrl?: string }>()
      if (body?.returnUrl) returnUrl = body.returnUrl
    } catch { /* use default */ }

    const session = await stripe.billingPortal.sessions.create({
      customer: capSub.stripeCustomerId,
      return_url: returnUrl,
    })

    return c.json({ url: session.url }, 200)
  } catch (error: any) {
    console.error('[Instance] Portal error:', error)
    return c.json({ error: { code: 'stripe_error', message: error.message } }, 500)
  }
})

// =============================================================================
// Workspace-scoped visible models — owner/admin curated subset of the
// platform-visible set.
// =============================================================================
//
// The picker reads GET; the workspace settings UI reads GET (for the resolved
// set + the raw allowlist) and writes PUT. The selection can only narrow what
// the super-admin has made platform-visible (the subset rule is enforced on
// write). Hard enforcement of "can't use a hidden model" lives in the AI proxy.

// GET /api/workspaces/:id/visible-models — resolved set for this workspace
// (platform-visible ∩ workspace allowlist ∩ the member's own grant). Any member
// may read it (drives the chat picker). `allowedModelIds` is the raw workspace
// allowlist: `null` = inherit all.
app.get('/api/workspaces/:id/visible-models', async (c) => {
  try {
    const workspaceId = c.req.param('id')
    const userId = await verifyWorkspaceMembership(c, workspaceId)
    if (!userId) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied' } }, 403)
    }

    const platform = await resolvePlatformVisibleModelsForRequest()
    const allowed = await workspaceModelsService.getAllowedModelIds(workspaceId)
    const ceiling = workspaceModelsService.filterToAllowlist(platform, allowed)

    // The picker must not offer a model the person cannot use (SHO-417). A
    // member with no policy row resolves to their role default, which is the
    // whole ceiling, so this is a no-op for them.
    const personal = await allowedModelIdsFor(workspaceId, userId)
    const narrowed = workspaceModelsService.filterToAllowlist(ceiling, new Set(personal))

    return c.json({
      catalogIds: platform.catalogIds,
      catalogModels: narrowed.catalogModels,
      openrouterModels: narrowed.openrouterModels,
      allowedModelIds: allowed === null ? null : Array.from(allowed),
    })
  } catch (error: any) {
    console.error('[WorkspaceModels] Get visible-models error:', error)
    return c.json({ error: { code: 'internal_error', message: error.message } }, 500)
  }
})

// PUT /api/workspaces/:id/visible-models — replace the workspace allowlist.
// Body: { allowedModelIds: string[] | null }. `null` or `[]` reverts to
// "inherit all platform-visible models". Owner/admin only. Every id must be in
// the current platform-visible set (the subset rule).
app.put('/api/workspaces/:id/visible-models', async (c) => {
  try {
    const workspaceId = c.req.param('id')
    const userId = await verifyWorkspaceMembership(c, workspaceId)
    if (!userId) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied' } }, 403)
    }
    if (!(await getAccess(c, { workspaceId })).permissions.has('workspace.settings:manage')) {
      return c.json({ error: { code: 'forbidden', message: 'Workspace admin access required' } }, 403)
    }

    const body = await c.req.json().catch(() => ({}))
    const rawIds = Array.isArray(body?.allowedModelIds)
      ? (body.allowedModelIds as unknown[]).filter((x): x is string => typeof x === 'string')
      : null

    // null / empty => inherit (clear all rows).
    if (!rawIds || rawIds.length === 0) {
      await workspaceModelsService.setAllowedModelIds(workspaceId, [], userId)
      return c.json({ ok: true, allowedModelIds: null })
    }

    // Subset rule: a workspace can only narrow the platform-visible set.
    const platform = await resolvePlatformVisibleModelsForRequest()
    const invalid = workspaceModelsService.modelsOutsidePlatform(rawIds, platform)
    if (invalid.length > 0) {
      return c.json(
        {
          error: {
            code: 'invalid_models',
            message: `These models are not in the platform-visible set: ${invalid.join(', ')}`,
          },
        },
        400,
      )
    }

    await workspaceModelsService.setAllowedModelIds(workspaceId, rawIds, userId)
    return c.json({ ok: true, allowedModelIds: rawIds })
  } catch (error: any) {
    console.error('[WorkspaceModels] Put visible-models error:', error)
    return c.json({ error: { code: 'internal_error', message: error.message } }, 500)
  }
})

app.get('/api/workspaces/:id/instance', async (c) => {
  try {
    const workspaceId = c.req.param('id')

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied' } }, 403)
    }

    const instance = await instanceService.getInstanceForWorkspace(workspaceId)
    if (!instance) {
      return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
    }

    const sub = await instanceService.getInstanceSubscription(workspaceId)

    return c.json({
      ...instance,
      subscription: sub
        ? {
            status: sub.status,
            billingInterval: sub.billingInterval,
            currentPeriodEnd: sub.currentPeriodEnd,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          }
        : null,
    })
  } catch (error: any) {
    console.error('[Instance] Get instance error:', error)
    return c.json({ error: { code: 'internal_error', message: error.message } }, 500)
  }
})

app.get('/api/workspaces/:id/metrics', async (c) => {
  try {
    const workspaceId = c.req.param('id')

    if (!await verifyWorkspaceMembership(c, workspaceId)) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied' } }, 403)
    }

    const url = new URL(c.req.url)
    const period = (url.searchParams.get('period') || '24h') as MetricsPeriod

    const metrics = await nodeMetricsService.getWorkspaceMetrics(workspaceId, period)
    if (!metrics) {
      return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
    }

    return c.json(metrics)
  } catch (error: any) {
    console.error('[Metrics] Get metrics error:', error)
    return c.json({ error: { code: 'internal_error', message: error.message } }, 500)
  }
})

app.get('/api/workspaces/:id/storage', async (c) => {
  try {
    const workspaceId = c.req.param('id')

    const userId = await verifyWorkspaceMembership(c, workspaceId)
    if (!userId) {
      return c.json({ error: { code: 'forbidden', message: 'Access denied' } }, 403)
    }

    // Owner/admin (and a billing admin) get the full picture: category
    // breakdown, real per-project bytes, history and the month-to-date
    // estimate. A plain member keeps the total-only view — the breakdown names
    // every project in the workspace, including ones they cannot open (SHO-423).
    const access = await getAccess(c, { workspaceId })
    const detail =
      access.workspaceRole === 'owner' ||
      access.workspaceRole === 'admin' ||
      access.permissions.has('workspace.billing:manage')

    const storage = await storageService.getStorageUsage(workspaceId, { detail })
    if (!storage) {
      return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
    }

    return c.json(storage)
  } catch (error: any) {
    console.error('[Storage] Get storage error:', error)
    return c.json({ error: { code: 'internal_error', message: error.message } }, 500)
  }
})

// Composio trigger firings → workspace events (see services/composio-triggers.service.ts)
app.post('/api/webhooks/composio', async (c) => {
  const { handleComposioWebhook } = await import('./services/composio-triggers.service')
  const result = await handleComposioWebhook({
    rawBody: await c.req.text(),
    headers: {
      id: c.req.header('webhook-id'),
      timestamp: c.req.header('webhook-timestamp'),
      signature: c.req.header('webhook-signature'),
    },
  })
  return c.json(result.body, result.status)
})

// LiveKit room/participant events → huddle rosters (see services/huddle.service.ts)
app.post('/api/webhooks/livekit', async (c) => {
  const { handleLiveKitWebhook } = await import('./services/huddle.service')
  const result = await handleLiveKitWebhook({
    rawBody: await c.req.text(),
    authorization: c.req.header('authorization'),
  })
  return c.json(result.body, result.status)
})

// Stripe webhook endpoint
app.post('/api/webhooks/stripe', async (c) => {
  try {
    if (!stripe) {
      return c.json({ error: 'Stripe is not configured' }, 503)
    }

    const payload = await c.req.text()
    const signature = c.req.header('stripe-signature') || ''
    // The platform account endpoint (billing events) and the Connect endpoint
    // (connected-account events like `account.updated`) point at this same URL
    // but each has its own signing secret. Try both so either source verifies.
    const secrets = [
      process.env.STRIPE_WEBHOOK_SECRET,
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET,
    ].filter((s): s is string => !!s)
    if (secrets.length === 0) {
      console.error('[Stripe] STRIPE_WEBHOOK_SECRET is not configured')
      return c.json({ error: 'Webhook verification not configured' }, 500)
    }

    let event: StripeTypes.Event | null = null
    let lastErr: any = null
    for (const secret of secrets) {
      try {
        // Use async version for Bun/SubtleCrypto compatibility
        event = await stripe.webhooks.constructEventAsync(payload, signature, secret)
        break
      } catch (err: any) {
        lastErr = err
      }
    }
    if (!event) {
      console.error('[Webhook] Signature verification failed:', lastErr?.message)
      return c.json({ error: 'Invalid signature' }, 400)
    }

    console.log('[Webhook] Received event:', event.type)

    // Handle subscription events
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subscription = event.data.object as StripeTypes.Subscription
        console.log('[Webhook] Subscription event:', {
          type: event.type,
          subscriptionId: subscription.id,
          status: subscription.status,
          customerId: subscription.customer,
          metadata: subscription.metadata,
        })

        // Plan-changes & seat-quantity changes show up here. We re-sync the
        // local Subscription row + UsageWallet for anything that resolves to a
        // Shogo plan. Resolution is price-first (see
        // `resolveSubscriptionContext`) so a scheduled price flip reaches a
        // subscription whose metadata is stale or missing.
        const existingRowRef: {
          value: { workspaceId: string; planId: string | null; billingInterval: string | null } | null
        } = { value: null }
        const resolved = await resolveSubscriptionContext(subscription, async (stripeSubscriptionId) => {
          const row = await prisma.subscription.findUnique({
            where: { stripeSubscriptionId },
            select: { workspaceId: true, planId: true, billingInterval: true },
          })
          existingRowRef.value = row
          return row
        })
        const wsId = resolved?.workspaceId
        const metaPlanId = resolved?.planId
        if (!resolved) {
          await warnIfUnresolvedSubscription(subscription as any, {
            hadDbRow: existingRowRef.value !== null,
            findInstanceSubscription: (id) => instanceService.findInstanceSubscriptionByStripeId(id),
          })
        }
        // Solo Founder (SHO-428): a prepaid card is refused here as well as in
        // `checkout.session.completed`, because Stripe may deliver this event
        // first. Without this the plan and its allowance would be provisioned
        // before the refusal that follows. The call is idempotent, so whichever
        // event comes second finds the refusal already recorded and provisions
        // nothing.
        if (wsId && subscription.metadata?.offer === soloFounderService.SOLO_FOUNDER_OFFER) {
          const refusal = await soloFounderService.refuseIfPrepaidOffer({
            stripe,
            workspaceId: wsId,
            userId: subscription.metadata?.userId ?? null,
            subscriptionId: subscription.id,
          })
          if (refusal.refused) {
            console.log('[Webhook] Solo Founder prepaid subscription left unprovisioned:', subscription.id)
            break
          }
        }
        if (wsId && metaPlanId) {
          try {
            let quantity = resolved.seats
            // The price's own `recurring.interval` is the truth; metadata is only
            // a fallback (an annual sub without `metadata.billingInterval` used to
            // be saved as monthly), then the row we already have, then monthly.
            const billingInterval = billingIntervalOf(
              subscription as any,
              existingRowRef.value?.billingInterval ?? 'monthly',
            )

            // Free trial: enforce one trial per card/user before provisioning.
            // A blocked card's subscription is cancelled inside recordTrialStart.
            if (subscription.status === 'trialing') {
              const trialOutcome = await trialService.recordTrialStart({
                stripe,
                workspaceId: wsId,
                userId: null,
                planId: metaPlanId,
                subscriptionId: subscription.id,
                stripeCustomerId: subscription.customer as string,
              })
              if (trialOutcome === 'blocked' || trialOutcome === 'already_blocked') {
                if (trialOutcome === 'blocked') {
                  const reason = await trialService.getTrialBlockStatus(wsId)
                  console.warn('[Webhook] Trial blocked:', wsId, reason)
                  notifyTrialBlocked(wsId, metaPlanId, reason)
                }
                break
              }
            }

            // Trial seat cap (SHO-422). A trialing subscription never holds more
            // than TRIAL_MAX_SEATS seats: `created` over the cap is blocked like
            // any other refused trial, `updated` over it is clamped back.
            if (subscription.status === 'trialing') {
              const cap = await trialService.enforceTrialSeatCap({
                stripe,
                event: event.type === 'customer.subscription.created' ? 'created' : 'updated',
                workspaceId: wsId,
                planId: metaPlanId,
                subscriptionId: subscription.id,
                stripeCustomerId: subscription.customer as string,
                seats: quantity,
                seatItemId: selectPlanItem(subscription as any)?.id ?? null,
              })
              if (cap.action === 'blocked') {
                console.warn('[Webhook] Trial blocked over the seat cap:', wsId, quantity)
                notifyTrialBlocked(wsId, metaPlanId, 'blocked_seat_limit')
                break
              }
              if (cap.action === 'already_blocked') break
              if (cap.action === 'clamped') quantity = cap.seats
            }

            const { start: currentPeriodStart, end: currentPeriodEnd } =
              subscriptionPeriodOf(subscription as any)

            // A late event for a subscription we already retired must never flip
            // the row back (SHO-687): the newest live sub wins, and the older one
            // is cancelled and refunded rather than written.
            const supersede = await billingService.supersedeDuplicateSubscription({
              stripe,
              workspaceId: wsId,
              incoming: {
                id: subscription.id,
                customer: (subscription.customer as string) ?? null,
                created: Number(subscription.created) || Math.floor(Date.now() / 1000),
                status: subscription.status,
                planId: metaPlanId,
              },
            })
            if (supersede.action === 'kept-existing') {
              console.log('[Webhook] Subscription event is for a superseded subscription:', subscription.id)
              break
            }

            await billingService.syncFromStripe({
              stripeSubscriptionId: subscription.id,
              stripeCustomerId: subscription.customer as string,
              workspaceId: wsId,
              planId: metaPlanId,
              seats: quantity,
              stripePriceId: resolved.priceId,
              status: subscription.status as 'active' | 'past_due' | 'canceled' | 'trialing' | 'paused',
              billingInterval,
              currentPeriodStart: new Date(currentPeriodStart),
              currentPeriodEnd: new Date(currentPeriodEnd),
              cancelAtPeriodEnd: subscription.cancel_at_period_end ?? false,
            }, { supersedes: supersede.supersededSubscriptionId })

            // Recompute the wallet's monthly included USD when seats / plan
            // changed mid-cycle. `allocateMonthlyIncluded` resets overage; for
            // mid-cycle quantity changes we want to preserve overage, so we
            // call it only on `created` (provisioning) — `updated` skips the
            // reset and only updates the included totals.
            if (subscription.status === 'trialing') {
              // Trial: keep the free allowance. The paid monthly allocation and
              // overage start with the first paid invoice (refill below).
              await billingService.allocateFreeWallet(wsId)
            } else if (event.type === 'customer.subscription.created') {
              await billingService.allocateMonthlyIncluded(wsId, metaPlanId, quantity, resolved.priceId)
            } else {
              // Stack any active super-admin grants on top of the plan's
              // per-seat included USD, mirroring `allocateMonthlyIncluded`.
              // Omitting grants here silently wiped a workspace's credit
              // grant on the next Stripe `customer.subscription.updated`
              // event (e.g. a seat change), making applied credits vanish.
              const grant = await billingService.getActiveGrantsForWorkspace(wsId)
              const totalSeats = Math.max(1, Math.floor(quantity || 1)) + grant.freeSeats
              const includedUsd =
                getMonthlyIncludedForPlanAndPrice(metaPlanId, totalSeats, resolved.priceId) +
                grant.monthlyIncludedUsd
              await prisma.usageWallet.updateMany({
                where: { workspaceId: wsId },
                data: {
                  monthlyIncludedUsd: includedUsd,
                  monthlyIncludedAllocationUsd: includedUsd,
                },
              })
            }
            console.log('[Webhook] Synced subscription:', { wsId, plan: metaPlanId, seats: quantity })
          } catch (err: any) {
            console.error('[Webhook] Failed to sync subscription event:', err.message)
          }
        }

        // Instance/capacity add-on lifecycle. Identified by the
        // `InstanceSubscription` row's `stripeSubscriptionId`, NOT
        // `subscription.metadata` (the `wsId && metaPlanId` branch above
        // never matches an instance sub — see `findInstanceSubscriptionByStripeId`'s
        // doc comment for why). Keeps status/period/cancel-at-period-end
        // fresh for renewals, `past_due`, portal-initiated pauses, etc. — a
        // TIER change still arrives via `checkout.session.completed` below.
        try {
          const instanceSub = await instanceService.findInstanceSubscriptionByStripeId(subscription.id)
          if (instanceSub) {
            const { start: currentPeriodStart, end: currentPeriodEnd } =
              subscriptionPeriodOf(subscription as any)
            await instanceService.syncInstanceSubscriptionStatus(
              subscription.id,
              subscription.status as any,
              subscription.cancel_at_period_end ?? false,
              new Date(currentPeriodStart),
              new Date(currentPeriodEnd),
            )
            console.log('[Webhook] Instance subscription status synced:', {
              workspaceId: instanceSub.workspaceId,
              status: subscription.status,
              cancelAtPeriodEnd: subscription.cancel_at_period_end ?? false,
            })
          }
        } catch (err: any) {
          console.error('[Webhook] Failed to sync instance subscription status:', err.message)
        }
        break
      }
      case 'customer.subscription.trial_will_end': {
        // Stripe fires this ~3 days before a trial ends. Remind the workspace
        // owner so the charge isn't a surprise. The workspace is found through
        // the local Subscription row (subscription metadata is not always set).
        const subscription = event.data.object as StripeTypes.Subscription
        try {
          const sub = await prisma.subscription.findFirst({
            where: { stripeSubscriptionId: subscription.id },
            select: { workspaceId: true, planId: true },
          })
          const owner = sub ? await workspaceOwnerContact(sub.workspaceId) : null
          if (sub && owner) {
            sendTrialEndingEmail({
              to: owner.email,
              workspaceName: owner.workspaceName,
              planName: planDisplayName(sub.planId),
              trialEndsAt: new Date((subscription.trial_end ?? 0) * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
              dashboardUrl: `${getFrontendUrl()}/billing`,
            }).catch((err: any) => console.error('[Webhook] trial-ending email failed:', err))
          }
        } catch (err: any) {
          console.error('[Webhook] trial_will_end handling failed:', err.message)
        }
        break
      }
      case 'customer.subscription.deleted': {
        // Instance/capacity add-on cancellation (immediate cancel, or the
        // final event at period end for a `cancel_at_period_end` sub).
        // `downgradeToMicro()` existed but had zero production callers
        // before this — nothing synced a canceled instance add-on back to
        // `workspace.instanceSize`, so a workspace that canceled kept
        // running (and being billed floor-wise) at its old tier forever.
        const subscription = event.data.object as StripeTypes.Subscription
        // Seat-plan cancellation: mark the local row canceled so
        // `resolveEffectivePlan` drops the workspace to free (and overage stops).
        try {
          const canceled = await prisma.subscription.updateMany({
            where: { stripeSubscriptionId: subscription.id, status: { not: 'canceled' } },
            data: { status: 'canceled', cancelAtPeriodEnd: false },
          })
          if (canceled.count > 0) {
            console.log('[Webhook] Plan subscription canceled:', { subscriptionId: subscription.id })
          }
        } catch (err: any) {
          console.error('[Webhook] Failed to cancel plan subscription:', err.message)
        }
        try {
          await trialService.markTrialEndedForSubscription(subscription.id)
        } catch (err: any) {
          console.error('[Webhook] Failed to mark trial ended:', err.message)
        }
        // Invoice the sub-block overage remainder at subscription end. Without
        // this it carries forward forever: `chargeOverageBlocks` defers while
        // the sub is not active, and nothing else ever bills it. `final`
        // ignores the row's status, so it works after the cancel above.
        try {
          const localSub = await prisma.subscription.findFirst({
            where: { stripeSubscriptionId: subscription.id },
            select: { workspaceId: true },
          })
          if (localSub?.workspaceId) {
            const invoiced = await billingService.chargeOverage(localSub.workspaceId, 'final')
            if (invoiced > 0) {
              console.log('[Webhook] Final overage invoice at subscription end:', {
                subscriptionId: subscription.id,
                workspaceId: localSub.workspaceId,
              })
            }
          }
        } catch (err: any) {
          console.error('[Webhook] Failed to invoice final overage:', err.message)
        }
        try {
          const instanceSub = await instanceService.findInstanceSubscriptionByStripeId(subscription.id)
          if (instanceSub) {
            await instanceService.downgradeToMicro(instanceSub.workspaceId)
            instanceService.applyInstanceToRuntime(instanceSub.workspaceId).catch((err: any) =>
              console.error('[Webhook] Failed to apply micro downgrade to runtime:', err.message),
            )
            console.log('[Webhook] Instance subscription canceled, downgraded to micro:', instanceSub.workspaceId)
          }
        } catch (err: any) {
          console.error('[Webhook] Failed to downgrade canceled instance subscription:', err.message)
        }
        break
      }
      case 'checkout.session.completed': {
        const session = event.data.object as StripeTypes.Checkout.Session
        console.log('[Webhook] Checkout completed:', {
          sessionId: session.id,
          subscriptionId: session.subscription,
          customerId: session.customer,
          metadata: session.metadata,
        })

        // Handle instance size add-on checkout
        if (session.metadata?.checkoutType === 'instance' || session.metadata?.checkoutType === 'capacity') {
          const rawSize =
            session.metadata.instanceSize || session.metadata.capacityTier || ''
          const normalizedSize = rawSize ? resolveInstanceSizeFromStripeMetadata(String(rawSize)) : null
          const { workspaceId, billingInterval } = session.metadata
          if (workspaceId && normalizedSize && billingInterval && session.subscription && session.customer) {
            try {
              const stripeSubscription = await stripe!.subscriptions.retrieve(session.subscription as string) as StripeTypes.Subscription
              const { start: currentPeriodStart, end: currentPeriodEnd } =
                subscriptionPeriodOf(stripeSubscription as any)

              await instanceService.syncInstanceFromStripe(
                workspaceId,
                stripeSubscription.id,
                session.customer as string,
                normalizedSize,
                stripeSubscription.status as any,
                billingInterval as any,
                new Date(currentPeriodStart),
                new Date(currentPeriodEnd),
              )

              instanceService.applyInstanceToRuntime(workspaceId).catch((err: any) =>
                console.error('[Webhook] Failed to apply instance size to runtime:', err.message)
              )

              console.log('[Webhook] Instance subscription created for workspace:', workspaceId, 'size:', normalizedSize)
            } catch (err: any) {
              console.error('[Webhook] Failed to create instance subscription:', err.message)
            }
          }
          break
        }

        // Workspace is already created by the checkout endpoint; webhook only provisions the subscription
        const { workspaceId, planId, billingInterval, seats: seatsRaw } = session.metadata || {}
        if (workspaceId && planId && billingInterval && session.subscription && session.customer) {
          try {
            const stripeSubscription = await stripe!.subscriptions.retrieve(session.subscription as string) as StripeTypes.Subscription
            // The licensed (plan) item's price — never the metered overage
            // item. Stored on the Subscription row so `getPlanAllowance`
            // knows whether this seat was sold before or after v2.5.0.
            const planItem = selectPlanItem(stripeSubscription as any)
            const checkoutPriceId = planItem?.price && typeof planItem.price !== 'string'
              ? (planItem.price.id ?? null)
              : (typeof planItem?.price === 'string' ? planItem.price : null)
            const checkoutSeats = Math.max(1, Math.floor(Number(seatsRaw) || planItem?.quantity || 1))

            const { start: currentPeriodStart, end: currentPeriodEnd } =
              subscriptionPeriodOf(stripeSubscription as any)

            // Solo Founder (SHO-428): the cheap year of Business must not be a
            // prepaid card. Checkout cannot filter by funding type, so the card
            // is read here, before anything is provisioned: cancel, refund the
            // first invoice in full, write a rejected enrollment, tell the
            // owner, and leave the workspace exactly as it was.
            if (session.metadata?.offer === soloFounderService.SOLO_FOUNDER_OFFER) {
              const refusal = await soloFounderService.refuseIfPrepaidOffer({
                stripe,
                workspaceId,
                userId: session.metadata?.userId ?? null,
                subscriptionId: stripeSubscription.id,
                purchasedAt: new Date((session.created || Math.floor(Date.now() / 1000)) * 1000),
              })
              if (refusal.refused) {
                console.log('[Webhook] Solo Founder prepaid purchase refused:', {
                  workspaceId,
                  refunded: !!refusal.refundId,
                  refundId: refusal.refundId,
                })
                break
              }
            }

            // Free trial: record it first (one trial per user/workspace/card). A
            // card already used for a trial elsewhere gets cancelled inside
            // recordTrialStart, so skip provisioning entirely in that case.
            const trialing = stripeSubscription.status === 'trialing'
            if (trialing) {
              const trialOutcome = await trialService.recordTrialStart({
                stripe,
                workspaceId,
                userId: null,
                planId,
                subscriptionId: stripeSubscription.id,
                stripeCustomerId: session.customer as string,
              })
              if (trialOutcome === 'blocked' || trialOutcome === 'already_blocked') {
                if (trialOutcome === 'blocked') {
                  const reason = await trialService.getTrialBlockStatus(workspaceId)
                  console.warn('[Webhook] Trial blocked:', workspaceId, reason)
                  notifyTrialBlocked(workspaceId, planId, reason)
                }
                break
              }
              // Trial seat cap (SHO-422): a session opened before the deploy, or
              // one made in the Stripe dashboard, can still arrive with 123
              // seats. Block it like any other refused trial — no wallet.
              const cap = await trialService.enforceTrialSeatCap({
                stripe,
                event: 'created',
                workspaceId,
                planId,
                subscriptionId: stripeSubscription.id,
                stripeCustomerId: session.customer as string,
                seats: checkoutSeats,
                seatItemId: planItem?.id ?? null,
              })
              if (cap.action === 'blocked') {
                console.warn('[Webhook] Trial blocked over the seat cap:', workspaceId, checkoutSeats)
                notifyTrialBlocked(workspaceId, planId, 'blocked_seat_limit')
                break
              }
              if (cap.action === 'already_blocked') break
            }

            // Two sessions completed for one workspace (two tabs, two checkout
            // attempts, or a recovered abandoned session): the newest subscription
            // wins and the older one is cancelled and refunded (SHO-687).
            const supersede = await billingService.supersedeDuplicateSubscription({
              stripe,
              workspaceId,
              incoming: {
                id: stripeSubscription.id,
                customer: (session.customer as string) ?? null,
                created: Number(stripeSubscription.created)
                  || Number(session.created)
                  || Math.floor(Date.now() / 1000),
                status: stripeSubscription.status,
                planId,
              },
            })
            if (supersede.action === 'kept-existing') {
              console.log('[Webhook] Checkout completed for a superseded subscription:', stripeSubscription.id)
              break
            }

            await billingService.syncFromStripe({
              stripeSubscriptionId: stripeSubscription.id,
              stripeCustomerId: session.customer as string,
              workspaceId,
              planId,
              seats: checkoutSeats,
              stripePriceId: checkoutPriceId,
              status: stripeSubscription.status as 'active' | 'past_due' | 'canceled' | 'trialing' | 'paused',
              billingInterval: billingInterval as 'monthly' | 'annual',
              currentPeriodStart: new Date(currentPeriodStart),
              currentPeriodEnd: new Date(currentPeriodEnd),
              cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end ?? false,
            }, { supersedes: supersede.supersededSubscriptionId })

            if (trialing) {
              // No paid invoice yet: keep the free allowance. The monthly
              // allocation (and overage) starts with the first paid cycle, in
              // invoice.payment_succeeded.
              await billingService.allocateFreeWallet(workspaceId)
              console.log('[Webhook] Trial started for workspace:', workspaceId, 'plan:', planId, 'seats:', checkoutSeats)
            } else {
              await billingService.allocateMonthlyIncluded(workspaceId, planId, checkoutSeats, checkoutPriceId)
              console.log('[Webhook] Subscription created + monthly included USD allocated for workspace:', workspaceId, 'plan:', planId, 'seats:', checkoutSeats)
            }

            // Ad conversions (SHO-611): report the purchase server-side, because
            // the browser cannot be trusted to (ad blockers, a tab closed on the
            // redirect) and Meta trains on what it sees. The ids match the
            // pixel's, so whatever did reach Meta is deduped, not counted twice.
            // Fire-and-forget, and inside its own try: a conversion must never
            // stop a plan from being provisioned. With neither vendor configured
            // — desktop, CI, a stack with no secret — this does nothing at all,
            // not even the two lookups (QA round 1, AC6).
            if (isMetaCapiConfigured() || isCometlyConfigured()) {
              try {
                const buyerUserId = session.metadata?.userId
                  || (await prisma.member.findFirst({
                    where: { workspaceId, projectId: null, role: 'owner' },
                    select: { userId: true },
                  }))?.userId
                  || null
                const attribution = buyerUserId
                  ? await prisma.signupAttribution.findUnique({
                    where: { userId: buyerUserId },
                    select: { fbclid: true, fbc: true, fbp: true, country: true, adConsent: true },
                  })
                  : null
                // EEA/UK/CH buyers get no Meta event until they accept the
                // cookie banner (SHO-635). Cometly is a separate vendor and is
                // not gated here.
                const metaAllowed = adConversionsAllowed(attribution)
                if (trialing) {
                  // A $0 trial charges nothing, so it is not a Purchase: it is
                  // one StartTrial, with `trial_<session>` — the id the success
                  // page fires too, so the two dedupe (SHO-635).
                  const trialEvent = buildStartTrialEvent(session, {
                    userId: buyerUserId,
                    fbclid: attribution?.fbclid ?? null,
                    fbc: attribution?.fbc ?? null,
                    fbp: attribution?.fbp ?? null,
                  })
                  if (trialEvent && metaAllowed) {
                    void sendMetaEvents([trialEvent]).catch(() => {})
                  }
                } else {
                  const conversions = buildCheckoutConversionEvents(session, {
                    userId: buyerUserId,
                    fbclid: attribution?.fbclid ?? null,
                    fbc: attribution?.fbc ?? null,
                    fbp: attribution?.fbp ?? null,
                  })
                  if (conversions.meta.length > 0 && metaAllowed) {
                    void sendMetaEvents(conversions.meta).catch(() => {})
                  }
                  if (conversions.cometly) {
                    void sendCometlyEvent(conversions.cometly).catch(() => {})
                  }
                }
              } catch (conversionErr: any) {
                console.warn('[Webhook] ad conversion lookup failed:', conversionErr?.message ?? conversionErr)
              }
            }

            // The checkout_started → subscription_started funnel in PostHog,
            // split by offer. Keyed on the session and stamped with the
            // subscription's own time, so a redelivery is the same event.
            try {
              const startedBy = session.metadata?.userId
                || (await prisma.member.findFirst({
                  where: { workspaceId, projectId: null, role: 'owner' },
                  select: { userId: true },
                }))?.userId
              const currency = (session.currency ?? 'usd').toUpperCase()
              const divisor = STRIPE_ZERO_DECIMAL_CURRENCIES.has(currency) ? 1 : 100
              trackBillingEvent(startedBy, BILLING_EVENTS.SUBSCRIPTION_STARTED, {
                offer: session.metadata?.offer || 'none',
                plan: planId,
                billing_interval: session.metadata?.billingInterval,
                seats: checkoutSeats,
                trial: trialing,
                value: (session.amount_total ?? 0) / divisor,
                currency,
                checkout_session_id: session.id,
                workspace_id: workspaceId,
                ...billingAttributionProperties(session.metadata as Record<string, string> | null),
              }, {
                dedupeKey: session.id,
                timestamp: new Date((Number(stripeSubscription.created) || Math.floor(Date.now() / 1000)) * 1000),
              })
            } catch (eventErr: any) {
              console.warn('[Webhook] subscription_started event failed:', eventErr?.message ?? eventErr)
            }

            // Solo Founder fulfilment (SHO-428): the plan is provisioned above,
            // so now the course. The enrollment row is written synchronously and
            // the install (which creates projects) runs after this webhook has
            // returned — a lost install is retried by `verify-checkout` and the
            // offer panel. `enroll()` is idempotent, so a redelivery or the
            // sibling subscription event cannot duplicate it.
            if (session.metadata?.offer === soloFounderService.SOLO_FOUNDER_OFFER) {
              const offerUserId = session.metadata?.userId
                || (await prisma.member.findFirst({
                  where: { workspaceId, projectId: null, role: 'owner' },
                  select: { userId: true },
                }))?.userId
              if (offerUserId) {
                await soloFounderService.enroll({
                  workspaceId,
                  userId: offerUserId,
                  source: 'stripe',
                  stripeCheckoutSessionId: session.id,
                  stripeSubscriptionId: stripeSubscription.id,
                  purchasedAt: new Date((session.created || Math.floor(Date.now() / 1000)) * 1000),
                })
                console.log('[Webhook] Solo Founder enrollment written for workspace:', workspaceId)
              } else {
                console.error('[Webhook] Solo Founder purchase with no owner to enroll:', { workspaceId, sessionId: session.id })
              }
            }

            // Send plan-upgraded email to workspace owner
            try {
              const workspace = await prisma.workspace.findUnique({
                where: { id: workspaceId },
                include: { members: { where: { role: 'owner', projectId: null }, include: { user: { select: { id: true, email: true } } } } },
              })
              const ownerEmail = workspace?.members?.[0]?.user?.email
              if (ownerEmail) {
                const planLabel = planId.charAt(0).toUpperCase() + planId.slice(1)
                const baseUrl = getFrontendUrl()
                const includedUsd = getMonthlyIncludedForPlanAndPrice(planId, checkoutSeats, checkoutPriceId)
                sendPlanUpgradedEmail({
                  to: ownerEmail,
                  workspaceName: workspace!.name,
                  planName: planLabel,
                  billingInterval: billingInterval === 'annual' ? 'Annual' : 'Monthly',
                  seats: checkoutSeats,
                  includedUsdTotal: `$${includedUsd}`,
                  dashboardUrl: `${baseUrl}/billing`,
                }).catch((err: any) => console.error('[Webhook] plan-upgraded email failed:', err))

                // FIRE-AND-FORGET: update Loops contact with new plan
                // and unsubscribe from free-user drip/conversion sequences
                const ownerId = workspace?.members?.[0]?.user?.id
                if (ownerId) {
                  identifyUser(ownerId, { email: ownerEmail, plan: planId })
                    .catch((err: any) => console.error('[Loops] identify failed:', err))
                  unsubscribeUser(ownerId)
                    .catch((err: any) => console.error('[Loops] unsubscribe failed:', err))
                }
              }
            } catch (emailErr: any) {
              console.error('[Webhook] plan-upgraded email lookup failed:', emailErr.message)
            }
          } catch (err: any) {
            console.error('[Webhook] Failed to create subscription:', err.message)
          }
        }
        break
      }
      case 'checkout.session.expired': {
        // The person opened Checkout and never paid (SHO-615). Send one recovery
        // email with Stripe's resume link — once per user per plan, ever. The
        // service enforces the gates and the ledger; wrap it so a failed send
        // never 500s the webhook (Stripe would retry forever).
        const session = event.data.object as StripeTypes.Checkout.Session
        trackBillingEvent(session.metadata?.userId, BILLING_EVENTS.CHECKOUT_EXPIRED, {
          offer: session.metadata?.offer || 'none',
          plan: session.metadata?.planId,
          billing_interval: session.metadata?.billingInterval,
          trial: session.metadata?.trial === 'true',
          checkout_session_id: session.id,
          workspace_id: session.metadata?.workspaceId,
          ...billingAttributionProperties(session.metadata),
        }, { dedupeKey: session.id, timestamp: new Date(event.created * 1000) })
        try {
          const { handleCheckoutSessionExpired } = await import('./services/abandoned-checkout.service')
          const result = await handleCheckoutSessionExpired(session)
          console.log('[Webhook] Abandoned checkout processed:', { sessionId: session.id, ...result })
        } catch (err: any) {
          console.error('[Webhook] abandoned-checkout handling failed:', err.message)
        }
        break
      }
      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as StripeTypes.Invoice & { billing_reason?: string }
        const customerId = typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer as any)?.id
        // Resolve the subscription id across Stripe API versions: it moved from
        // `invoice.subscription` to `invoice.parent.subscription_details` in
        // 2025+. The old code only read the legacy field (null on the current
        // version), so this entire receipt + monthly-refill path never ran.
        const subscriptionId = resolveInvoiceSubscriptionId(invoice)
        const overageWorkspaceId = invoice.metadata?.kind === 'overage_block' ? invoice.metadata?.workspaceId : undefined
        if (overageWorkspaceId && invoice.id) {
          try {
            const settled = await billingService.markOverageInvoicePaid(
              overageWorkspaceId,
              invoice.id,
              invoice.hosted_invoice_url ?? undefined,
            )
            console.log('[Webhook] Overage invoice paid:', { workspaceId: overageWorkspaceId, invoiceId: invoice.id, settled })
          } catch (err: any) {
            console.error('[Webhook] Failed to settle overage invoice:', err.message)
          }
        }
        // The card has now paid a real invoice, so overage is trusted from here
        // on (SHO-409). A trial's $0 invoices never set this.
        if (customerId) {
          try {
            const count = await billingService.markSubscriptionFirstPaid(customerId, invoice.amount_paid ?? 0)
            if (count > 0) {
              console.log('[Webhook] Marked subscription firstPaidAt:', { customerId, count })
            }
          } catch (err: any) {
            console.error('[Webhook] Failed to set firstPaidAt:', err?.message ?? err)
          }
        }
        if (customerId && subscriptionId) {
          try {
            const sub = await stripe!.subscriptions.retrieve(subscriptionId)
            // Price-first resolution: an invoice on a subscription with no
            // `metadata.workspaceId` must still refill the right workspace.
            const resolved = await resolveSubscriptionContext(sub as any, async (stripeSubscriptionId) => {
              const row = await prisma.subscription.findUnique({
                where: { stripeSubscriptionId },
                select: { workspaceId: true, planId: true },
              })
              return row
            })
            const wsId = resolved?.workspaceId
            const planId = resolved?.planId
            if (wsId && planId) {
              // Refill monthly included USD on every successful subscription
              // payment cycle. `subscription_create` already allocates via the
              // checkout.session.completed handler above, so only refill on
              // the recurring cycle events.
              const reason = invoice.billing_reason
              // A trial's $0 invoices (including a mid-trial seat or plan
              // change) must not unlock the paid allowance or overage early.
              const trialing = sub.status === 'trialing'
              if (!trialing && (reason === 'subscription_cycle' || reason === 'subscription_update')) {
                try {
                  const cycleSeats = Math.max(1, Math.floor(resolved.seats ?? 1))
                  await billingService.allocateMonthlyIncluded(wsId, planId, cycleSeats, resolved.priceId)
                  console.log('[Webhook] Monthly USD refilled for workspace:', wsId, 'plan:', planId, 'seats:', cycleSeats, 'reason:', reason)
                  if (reason === 'subscription_cycle') {
                    // First paid cycle after a trial (no-op for non-trial workspaces).
                    await trialService.markTrialConverted(wsId)
                  }
                } catch (allocErr: any) {
                  console.error('[Webhook] Failed to refill monthly included USD:', allocErr.message)
                }
              }
              // Receipt: in-app notification + email to all billing admins,
              // deduped on the invoice id so Stripe webhook retries can't
              // double-send. Fire-and-forget (already inside the webhook 200).
              // Skipped for a trial's $0 invoices: nothing was charged.
              if (!(trialing && !invoice.amount_paid)) {
                const planLabel = planId.charAt(0).toUpperCase() + planId.slice(1)
                void notifyPaymentReceipt(wsId, {
                  planName: planLabel,
                  amountUsd: (invoice.amount_paid || 0) / 100,
                  invoiceDate: new Date((invoice.created || 0) * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
                  invoiceId: invoice.id,
                  invoiceUrl: invoice.hosted_invoice_url ?? undefined,
                })
              }

              // Ad conversions (SHO-618): a free trial's checkout reports no
              // purchase (amount_total is 0), and the first real money arrives
              // here, as the first recurring invoice after the trial. Only the
              // first period after the trial qualifies; `isTrialConversionInvoice`
              // is pure and checked before the buyer lookups, so a direct
              // (non-trial) subscription's renewals and the trial's own later
              // renewals spend no queries and send nothing. Same gate and
              // fire-and-forget contract as the checkout path (SHO-611): a
              // conversion can never stop billing. The same invoice is the
              // `trial_converted` PostHog event, so the trial → paid step is
              // readable per landing page, not only in Meta.
              if (isTrialConversionInvoice(invoice, { id: subscriptionId, trialEnd: sub.trial_end ?? null })) {
                try {
                  const buyerUserId = await prisma.member.findFirst({
                    where: { workspaceId: wsId, projectId: null, role: 'owner' },
                    select: { userId: true },
                  }).then((m) => m?.userId ?? null)
                  const attribution = buyerUserId
                    ? await prisma.signupAttribution.findUnique({
                      where: { userId: buyerUserId },
                      select: {
                        fbclid: true, fbc: true, fbp: true, country: true, adConsent: true,
                        utmSource: true, utmCampaign: true, utmContent: true, utmTerm: true,
                        signupIntentTag: true, funnel: true, sourceTag: true,
                      },
                    })
                    : null
                  if (isMetaCapiConfigured() || isCometlyConfigured()) {
                    const conversion = buildInvoiceConversionEvents(
                      invoice,
                      { id: subscriptionId, trialEnd: sub.trial_end ?? null, planId },
                      {
                        userId: buyerUserId,
                        fbclid: attribution?.fbclid ?? null,
                        fbc: attribution?.fbc ?? null,
                        fbp: attribution?.fbp ?? null,
                      },
                    )
                    if (conversion.meta.length > 0 && adConversionsAllowed(attribution)) {
                      void sendMetaEvents(conversion.meta).catch(() => {})
                    }
                    if (conversion.cometly) {
                      void sendCometlyEvent(conversion.cometly).catch(() => {})
                    }
                  }
                  const invoiceCurrency = (invoice.currency ?? 'usd').toUpperCase()
                  trackBillingEvent(buyerUserId, BILLING_EVENTS.TRIAL_CONVERTED, trialConvertedProperties({
                    amountPaid: invoice.amount_paid as number,
                    currency: invoiceCurrency,
                    zeroDecimal: STRIPE_ZERO_DECIMAL_CURRENCIES.has(invoiceCurrency),
                    planId,
                    subscriptionId,
                    invoiceId: invoice.id,
                    workspaceId: wsId,
                    attribution,
                  }), {
                    dedupeKey: subscriptionId,
                    timestamp: new Date(((invoice.period_start ?? invoice.created) || Math.floor(Date.now() / 1000)) * 1000),
                  })
                } catch (conversionErr: any) {
                  console.warn('[Webhook] trial conversion lookup failed:', conversionErr?.message ?? conversionErr)
                }
              }
            }
          } catch (err: any) {
            console.error('[Webhook] payment-receipt lookup failed:', err.message)
          }
        }
        // Native MLM affiliate commissions. Best-effort: errors are
        // logged but swallowed so we still 200 the webhook (Stripe
        // would otherwise retry, but the reconciliation cron picks
        // missed invoices up the next day). Service is idempotent on
        // the (invoice, affiliate, level) unique key so duplicate
        // webhook deliveries can't double-pay.
        try {
          await affiliateService.recordCommissionsForInvoice(invoice as any, stripe!)
        } catch (err: any) {
          console.error('[Webhook] affiliate commission failed:', err?.message ?? err)
        }
        break
      }
      case 'charge.refunded':
      case 'charge.dispute.created': {
        // Affiliate clawback path. `pending`/`approved` commissions
        // become `refunded` and the affiliate's pendingPayoutCents
        // decrements. `paid` commissions become `clawed_back` and the
        // negative balance nets out on the next payout batch (the
        // platform can't pull money back from a connected account).
        const obj = event.data.object as any
        const chargeId =
          event.type === 'charge.refunded'
            ? (obj.id as string)
            : (typeof obj.charge === 'string' ? obj.charge : obj.charge?.id)
        if (chargeId) {
          try {
            await affiliateService.handleClawback(
              chargeId,
              event.type === 'charge.refunded' ? 'refund' : 'dispute',
            )
          } catch (err: any) {
            console.error('[Webhook] affiliate clawback failed:', err?.message ?? err)
          }
        }
        // The 30-day guarantee: a full refund of the offer's first invoice
        // closes the course. Partial refunds, renewals and other charges are
        // left alone, and a redelivery is a no-op (SHO-446).
        if (event.type === 'charge.refunded') {
          try {
            const refund = await soloFounderService.handleOfferChargeRefunded({ stripe, charge: obj })
            if (refund.refunded) {
              console.log('[Webhook] Solo Founder enrollment refunded:', {
                subscriptionId: refund.subscriptionId,
                chargeId,
              })
            }
          } catch (err: any) {
            console.error('[Webhook] Solo Founder refund handling failed:', err?.message ?? err)
          }
        }
        break
      }
      case 'account.updated': {
        // Connect account lifecycle. As hosted onboarding clears KYC/bank
        // requirements, this maps the account's payout capability back onto
        // the owning CreatorProfile or Affiliate's payoutStatus (so the
        // affiliate payout cron can start paying a now-verified affiliate).
        const acct = event.data.object as StripeTypes.Account
        try {
          const { handleAccountUpdated } = await import('./services/stripe-connect.service')
          await handleAccountUpdated(acct.id)
        } catch (err: any) {
          console.error('[Webhook] account.updated sync failed:', err?.message ?? err)
        }
        break
      }
      case 'invoice.payment_failed':
      case 'invoice.payment_action_required': {
        const invoice = event.data.object as StripeTypes.Invoice
        const customerId = typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer as any)?.id
        const subscriptionId = resolveInvoiceSubscriptionId(invoice)
        // Off-session charges on cards whose bank demands authentication
        // (3-D Secure; most Indian cards under RBI rules) land here as
        // `payment_action_required`: the customer has to approve the charge
        // on the hosted invoice page, so that link is the call to action.
        const invoiceUrl = invoice.hosted_invoice_url ?? undefined
        const notify = (wsId: string, planName: string) => {
          const params = { planName, amountUsd: (invoice.amount_due || 0) / 100, invoiceId: invoice.id, invoiceUrl }
          if (event.type === 'invoice.payment_action_required' && invoiceUrl) {
            void notifyPaymentActionRequired(wsId, { ...params, invoiceUrl })
          } else {
            void notifyPaymentFailed(wsId, params)
          }
        }
        if (invoice.metadata?.kind === 'overage_block' && invoice.metadata?.workspaceId) {
          notify(invoice.metadata.workspaceId, 'On-demand usage')
        }
        if (customerId && subscriptionId) {
          try {
            const sub = await stripe!.subscriptions.retrieve(subscriptionId)
            const resolved = await resolveSubscriptionContext(sub as any, async (stripeSubscriptionId) => {
              const row = await prisma.subscription.findUnique({
                where: { stripeSubscriptionId },
                select: { workspaceId: true, planId: true },
              })
              return row
            })
            const wsId = resolved?.workspaceId
            if (wsId) {
              // In-app notification + email to all billing admins, deduped
              // on the invoice id.
              const planLabel = (resolved.planId || 'Pro').charAt(0).toUpperCase() + (resolved.planId || 'pro').slice(1)
              notify(wsId, planLabel)
            }
          } catch (err: any) {
            console.error('[Webhook] payment-failed lookup failed:', err.message)
          }
        }
        break
      }
      case 'invoice.voided':
      case 'invoice.marked_uncollectible': {
        const invoice = event.data.object as StripeTypes.Invoice
        const wsId = invoice.metadata?.kind === 'overage_block' ? invoice.metadata?.workspaceId : undefined
        if (wsId && invoice.id) {
          // The hold stays (SHO-694): a void or uncollectible block is a
          // default, and releasing it would let the workspace run up another
          // one. An `uncollectible` invoice paid later clears it through
          // `invoice.payment_succeeded`; a voided one is released by a
          // super-admin (`POST /api/admin/workspaces/:id/overage/release`).
          console.warn('[Webhook] Overage invoice defaulted; hold kept, overage stays paused:', {
            workspaceId: wsId,
            invoiceId: invoice.id,
            type: event.type,
          })
        }
        break
      }
      default:
        console.log('[Webhook] Unhandled event type:', event.type)
    }

    return c.json({ received: true }, 200)
  } catch (error: any) {
    console.error('[Webhook] Error:', error)
    return c.json({ error: 'Webhook error' }, 500)
  }
})

// =============================================================================
// AI Model Proxy Routes (OpenAI-compatible, project-scoped token auth)
// =============================================================================

// Mount AI proxy routes BEFORE the general auth middleware.
// The proxy uses its own project-scoped token authentication.
const aiProxy = aiProxyRoutes()
app.route('/api', aiProxy)
app.route('/api', aiLiveRoutes())

// Public OpenAI-compatible API. External developers call this with a Shogo API
// key (`shogo_sk_*`); auth is handled in-route (no session cookies / runtime
// tokens) and a dedicated IP rate limiter is attached here.
//
// It is served on TWO mounts that share one router:
//   - `/api/v1/*`  — the deployable path TODAY. The shared ingress only routes
//     `/api/*` to this service (see k8s/base/ingress.yaml), so this is what
//     external callers actually reach. It rides the `/api/*` middleware chain
//     but is allow-listed out of session auth (the inline `publicPrefixes`
//     gate) and the global `/api/*` rate limiter — exactly like `/api/ai/*`.
//   - `/v1/*`      — the eventual clean public path. Works locally (single
//     process, no ingress) and once an ingress rule routes `/v1` → this
//     service. Kept so the public URL can move to `/v1` without an app change.
const publicApi = publicApiRoutes()
// Workspace actions for apps and API keys (members.list, chat.postMessage, …).
const appActions = appActionsRoutes()
app.use(
  '/v1/*',
  rateLimiter('public-api', {
    max: Number(process.env.RATE_LIMIT_PUBLIC_API_MAX) || 600,
    windowMs: Number(process.env.RATE_LIMIT_PUBLIC_API_WINDOW_MS) || 60_000,
    skipPrefixes: ['/v1/health'],
  }),
)
app.route('/v1', appActions)
app.route('/v1', publicApi)
app.use(
  '/api/v1/*',
  rateLimiter('public-api', {
    max: Number(process.env.RATE_LIMIT_PUBLIC_API_MAX) || 600,
    windowMs: Number(process.env.RATE_LIMIT_PUBLIC_API_WINDOW_MS) || 60_000,
    skipPrefixes: ['/api/v1/health'],
  }),
)
app.route('/api/v1', appActions)
app.route('/api/v1', publicApi)

// Tools passthrough proxy (Composio, Serper, OpenAI embeddings).
// Uses the same JWT auth as the AI proxy — no raw API keys in agent pods.
const toolsProxy = toolsProxyRoutes()
app.route('/api', toolsProxy)
// Social management (Zernio). People talk to the workspace-scoped routes; a
// desktop forwards its provider calls to the relay, which is the only place
// the master Zernio key is used.
app.route('/api', socialRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', socialRelayRoutes())
// Zernio's webhooks (comments, DMs, account health). Cloud only: the desktop
// half of the relay applies local-scope events in its own DB.
app.route('/api', socialWebhookRoutes())
// Native release (App Store / Google Play). The runner holds no Expo token, so
// every EAS call is made here; the webhook is how a build's outcome reaches us.
app.route('/api', nativeReleaseRoutes({ resolveUserId: getAuthUserId }))
app.route('/api', nativeReleaseRelayRoutes())
app.route('/api', nativeWebhookRoutes())

// EZ Mode / voice translator routes (session-auth'd via authMiddleware
// above). Keeps ELEVENLABS_API_KEY on the server and serves the shared
// translator persona for both voice (signed URL) and text (streaming chat).
app.route('/api', voiceRoutes())

// Hosted voice media (`/api/voice/tts`, `/api/voice/music`). Mounted
// unconditionally — unlike `voiceRoutes()` this module has no cloud-only
// imports, so desktop (`SHOGO_LOCAL_MODE`) serves the same endpoints and the
// SDK's runtime-token proxy works there too. Without ELEVENLABS_API_KEY the
// handlers answer 503 with a specific message.
app.route('/api', voiceMediaRoutes())

// Public streaming chat route — text-only sibling of the voice signed-
// URL endpoint. Lets external SDK consumers (`useShogoChat`) drive the
// project's persona over a plain HTTPS POST without opening an
// ElevenLabs Convai websocket. Stateless in V1; auth via bearer
// (`shogo_sk_*`) or session cookie. Runtime-token callers are
// rejected — see runtime-token.md §7 for the rationale.
app.route('/api', chatRoutes())

// =============================================================================
// Domain API routes - For APIPersistence layer
// =============================================================================

// Note: Domain routes are now served via generated Prisma CRUD routes at /api

// =============================================================================
// Super Admin Routes (self-contained auth middleware)
// =============================================================================

// Guard: block admin user deletion when the user owns a workspace with an active subscription
app.delete('/api/admin/users/:id', authMiddleware, requireAuth, requireSuperAdmin, async (c) => {
  const id = c.req.param('id')
  const workspacesWithSubs = await prisma.workspace.findMany({
    where: {
      members: { some: { userId: id, role: 'owner', projectId: null } },
      subscriptions: { some: { status: { in: ['active', 'past_due', 'trialing'] } } },
    },
    select: { name: true, subscriptions: { where: { status: { in: ['active', 'past_due', 'trialing'] } }, select: { planId: true } } },
  })
  if (workspacesWithSubs.length > 0) {
    const ws = workspacesWithSubs[0]
    return c.json({
      error: {
        code: 'active_subscription',
        message: `Cannot delete user while workspace "${ws.name}" has an active subscription (${ws.subscriptions[0]?.planId}). Cancel the subscription first.`,
      },
    }, 400)
  }
  const userToDelete = await prisma.user.findUnique({ where: { id }, select: { email: true, name: true } })
  await prisma.user.delete({ where: { id } })

  if (userToDelete?.email) {
    await sendAccountDeletedEmail({ to: userToDelete.email, name: userToDelete.name || undefined })
  }

  return c.json({ ok: true })
})

// Apply a workspace credit grant to its wallet immediately (without
// waiting for the next monthly cycle / Stripe invoice). Useful right
// after a super-admin creates or edits a grant.
app.post(
  '/api/admin/workspace-grants/:id/apply',
  authMiddleware,
  requireAuth,
  requireSuperAdmin,
  async (c) => {
    const id = c.req.param('id')
    const grant = await prisma.workspaceGrant.findUnique({ where: { id } })
    if (!grant) {
      return c.json({ error: { code: 'not_found', message: 'Grant not found' } }, 404)
    }
    const workspaceId = grant.workspaceId

    const paidSub = await prisma.subscription.findFirst({
      where: { workspaceId, status: { in: ['active', 'trialing'] } },
      select: { planId: true, seats: true },
    })

    if (paidSub) {
      // Paid path: re-allocate using current plan + paid seat count;
      // grant USD/seats are stacked inside `allocateMonthlyIncluded`.
      // The grant's own `planId` is ignored here because the Stripe
      // subscription is the authoritative billed plan.
      await billingService.allocateMonthlyIncluded(workspaceId, paidSub.planId, paidSub.seats)
      // Push the new effective Stripe seat quantity (members - freeSeats).
      const sync = await billingService.syncSeatsFromMembership(workspaceId)
      return c.json({
        ok: true,
        path: 'paid',
        planId: paidSub.planId,
        seats: paidSub.seats,
        sync,
      })
    }

    // Grant-only path: `applyGrantMonthlyAllocation` honors the grant's
    // `planId` (if set) so workspaces upgraded purely via a credit grant
    // get the right per-seat USD + trust-first overage.
    const wallet = await billingService.applyGrantMonthlyAllocation(workspaceId)
    return c.json({
      ok: true,
      path: grant.planId ? 'grant_plan' : 'free',
      grantPlanId: grant.planId ?? null,
      monthlyIncludedUsd: wallet.monthlyIncludedUsd,
    })
  },
)

// Release a paused overage hold without treating the block as paid (SHO-694).
// A voided invoice can never be paid, so this is the only way overage resumes
// for it; a defaulted (uncollectible) block clears itself if it is paid later.
// Super-admin only, and deliberately not an agent tool.
app.post(
  '/api/admin/workspaces/:id/overage/release',
  authMiddleware,
  requireAuth,
  requireSuperAdmin,
  async (c) => {
    const requestedWorkspaceId = c.req.param('id')
    const body = (await c.req.json().catch(() => ({}))) as { invoiceId?: string }
    const billingWorkspaceId = await billingService.resolveBillingWorkspaceId(requestedWorkspaceId)
    const wallet = await prisma.usageWallet.findUnique({
      where: { workspaceId: billingWorkspaceId },
      select: { overageOutstandingInvoiceId: true, overageOutstandingUsd: true },
    })
    if (!wallet) {
      return c.json({ error: { code: 'not_found', message: 'No usage wallet for this workspace' } }, 404)
    }
    const invoiceId = typeof body?.invoiceId === 'string' && body.invoiceId
      ? body.invoiceId
      : wallet.overageOutstandingInvoiceId
    if (!invoiceId) {
      return c.json({ error: { code: 'no_hold', message: 'This workspace has no overage hold to release.' } }, 404)
    }
    if (wallet.overageOutstandingInvoiceId && wallet.overageOutstandingInvoiceId !== invoiceId) {
      return c.json(
        {
          error: {
            code: 'invoice_mismatch',
            message: `The hold is on invoice ${wallet.overageOutstandingInvoiceId}.`,
          },
        },
        409,
      )
    }
    const released = await billingService.releaseOverageInvoice(billingWorkspaceId, invoiceId)
    const auth = c.get('auth') as any
    console.warn('[admin] overage hold released:', {
      workspaceId: billingWorkspaceId,
      invoiceId,
      released,
      actor: auth?.user?.id ?? auth?.userId ?? null,
    })
    return c.json({ ok: true, released, invoiceId, overageOutstandingUsd: wallet.overageOutstandingUsd })
  },
)

// Ops workspace delete: the same teardown as the user delete (SHO-690). The
// generated router below runs no model hooks, so its bare `prisma.workspace.delete`
// skipped the child guard, the Stripe cancel and the bucket purge. Mounted
// FIRST — Hono's first match wins — so a regenerate cannot take it back.
// Desktop keeps no admin surface: `adminWorkspaceDeleteRoutes` is an empty
// router in local mode (its delete is `local-workspaces.ts`, which cancels first).
app.route('/api/admin', adminWorkspaceDeleteRoutes())

// Generated admin CRUD routes - full model CRUD with pagination/search/sorting.
// Protected by auth + super_admin. NOTE: createAdminRoutes applies these as
// `use("*", …)`, and Hono folds that wildcard into the parent chain for the
// shared /api/admin prefix — so this gate ALSO runs for the scope-delegated
// analytics/creators routes served by the adminRoutes() router mounted just
// below. requireSuperAdminUnlessScoped defers those exact paths so partial
// admins reach the custom router's requireAdminScope gate; everything else
// stays super_admin-only. (See isScopeGatedAdminPath in middleware/admin-access.)
app.route('/api/admin', createAdminRoutes({
  prisma,
  middleware: [authMiddleware, requireAuth, requireSuperAdminUnlessScoped],
}))

// Hand-written admin routes for custom analytics endpoints
app.route('/api/admin', adminRoutes())

app.route('/api/admin/marketplace', adminMarketplaceRoutes())

// License key mint/list/revoke (super admin) + workspace redeem (member).
app.route('/api/admin', licenseKeyAdminRoutes())
app.route('/api', licenseKeyRoutes())

// User attribution endpoint (authenticated users, not admin-only)
app.route('/api', userAttributionRoute())

// Native MLM affiliate program routes (enroll, dashboard summary,
// commissions/payouts, downline, internal click tracking, public lookup).
// Each handler short-circuits on the SHOGO_AFFILIATES_NATIVE flag.
app.route('/api', affiliateRoutes())

// Scoped analytics routes handle their own auth (workspace/project membership checks)
app.route('/api', scopedAnalyticsRoutes())

// Agent cost optimizer and analytics routes
app.route('/api', costAnalyticsRoutes())

// Composio integration routes for managed OAuth (connect/disconnect/status)
app.route('/api', integrationRoutes())

// A hosted workspace's runtime (SHO-285): loopback-only, per-process secret.
// `resolveWorkspaceRuntimeUrl` hands this URL out for a workspace a paired
// desktop hosts, and requests to it ride the instance tunnel to that desktop.
if (!LOCAL_MODE) {
  app.all('/api/internal/host-tunnel/*', async (c) => {
    const { handleHostTunnel } = await import('./lib/host-tunnel')
    return handleHostTunnel(c)
  })
}

// Internal routes for cluster-internal pod communication (not exposed externally)
app.route('/api/internal', internalRoutes)

// E2E bootstrap routes — gated by NODE_ENV + shared secret. See
// apps/api/src/routes/internal-e2e.ts for the guardrails. Mounted under
// /api/internal/e2e so it inherits the existing auth-skip for
// /api/internal/* (handlers enforce their own secret-based auth).
app.route('/api/internal/e2e', internalE2eRoutes)
app.route('/api/internal/e2e', metalE2eRoutes())

// Metal substrate routes — bare-metal Firecracker node-agents heartbeat here
// over the WireGuard mesh (register/status). Mounted under /api/internal/metal
// so it inherits the /api/internal/* auth-skip; the handlers enforce their own
// bearer-token auth (METAL_REGISTER_TOKEN / SHOGO_INTERNAL_SECRET). See
// apps/api/src/routes/metal.ts and lib/metal-warm-pool-controller.ts.
app.route('/api/internal/metal', metalRoutes())

// Orphaned published-site reconcile sweep (SHO-138). Mounted under
// /api/internal/published-sites so it inherits the /api/internal/* auth-skip;
// every handler requires the PUBLISHED_SITE_SWEEP_SECRET shared secret and is a
// dry run unless it is explicitly asked to apply. See
// apps/api/src/routes/internal-published-sites.ts.
app.route('/api/internal/published-sites', publishedSiteSweepRoutes())

// User/profile routes are shared by the local and cloud composers.
app.route('/api', userProfileRoutes())

// =============================================================================
// Generated API Routes - Auto-generated from Prisma schema with hooks
// =============================================================================

// =============================================================================
// Leave Workspace - Removes the current user's membership from a workspace
// =============================================================================

app.post('/api/workspaces/:id/leave', async (c) => {
  const auth = c.get('auth') as any
  const userId = auth?.userId
  if (!userId) return c.json({ error: 'Unauthorized' }, 401)

  const workspaceId = c.req.param('id')

  const memberships = await prisma.member.findMany({
    where: { userId, workspaceId },
  })

  if (memberships.length === 0) {
    return c.json({ error: { code: 'not_found', message: 'You are not a member of this workspace.' } }, 404)
  }

  const wsMembership = memberships.find((m: any) => !m.projectId) || memberships[0]

  if (wsMembership.role === 'owner') {
    const allWsOwners = await prisma.member.findMany({
      where: { workspaceId, role: 'owner' },
      select: { id: true, userId: true, projectId: true },
    })
    const otherOwners = allWsOwners.filter((m: any) => m.userId !== userId && !m.projectId)
    if (otherOwners.length === 0) {
      return c.json({ error: { code: 'last_owner', message: 'You are the only owner. Transfer ownership to another member before leaving.' } }, 400)
    }
  }

  await prisma.member.deleteMany({ where: { userId, workspaceId } })
  // Leaving drops the member's own access policy and their cached access
  // (SHO-417, plan §1 cascade + AC2).
  await prisma.accessPolicy
    .deleteMany({ where: { workspaceId, subjectType: 'member', subjectId: userId } })
    .catch(() => {})
  invalidateAccess(workspaceId)

  // Active-seat billing: leaving a workspace removes a paid seat.
  billingService.syncSeatsFromMembership(workspaceId).catch((err: any) =>
    console.error('[Billing] /leave seat sync failed:', err.message ?? err),
  )

  const [leavingUser, workspace] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } }),
  ])
  if (leavingUser?.email) {
    await sendMemberRemovedEmail({
      to: leavingUser.email,
      workspaceName: workspace?.name || 'the workspace',
    })
  }

  return c.json({ ok: true })
})

// =============================================================================
// Create Personal Workspace - Free, one-per-user "companion" workspace
// =============================================================================
// Bespoke route (bypasses `workspaceHooks.beforeCreate`'s one-free-workspace
// limit entirely), same pattern as `/api/billing/workspace-checkout`'s
// `createPaidWorkspace` call below. Exists because the personal-workspace-
// foundation migration only backfilled `kind: 'personal'` onto pre-existing
// signup workspaces that had zero projects — everyone else's original
// workspace stayed `kind: 'team'`, leaving them with no personal workspace
// at all and no way to get one through the generic (count-gated) create
// flow. This lets those users create a fresh, free personal workspace,
// gated only on "do you already have one" rather than total workspace count.
app.post('/api/workspaces/personal', async (c) => {
  try {
    const auth = c.get('auth') as any
    const userId = auth?.userId
    if (!userId) {
      return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
    }

    if (await workspaceService.hasPersonalWorkspace(userId)) {
      return c.json({
        error: { code: 'personal_workspace_exists', message: 'You already have a personal workspace.' },
      }, 409)
    }

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } })
    const result = await workspaceService.createPersonalWorkspace(userId, user?.name || 'User')

    return c.json({ ok: true, workspace: result.workspace, member: result.member })
  } catch (error: any) {
    console.error('[Workspace] Failed to create personal workspace:', error)
    return c.json({ error: { code: 'create_personal_workspace_failed', message: error.message } }, 500)
  }
})

// Read-only "family" dashboard for a parent workspace: list the child
// workspaces that pool this workspace's Business/Enterprise plan, with each
// child's member count and month-to-date usage. Gated to owners/admins/billing
// admins of the parent (and super admins). Usage is attributed per child even
// though the wallet is pooled on the parent.
app.get('/api/workspaces/:id/children', async (c) => {
  const auth = c.get('auth') as any
  const userId = auth?.userId
  if (!userId) return c.json({ error: 'Unauthorized' }, 401)

  const workspaceId = c.req.param('id')

  const [user, parent] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
    prisma.workspace.findUnique({ where: { id: workspaceId }, select: { id: true, name: true, slug: true } }),
  ])
  if (!parent) {
    return c.json({ error: { code: 'not_found', message: 'Workspace not found' } }, 404)
  }

  const isSuperAdmin = user?.role === 'super_admin'
  if (!isSuperAdmin) {
    const member = await prisma.member.findFirst({
      where: { workspaceId, userId, projectId: null },
      select: { role: true, isBillingAdmin: true },
    })
    const allowed = !!member && (member.role === 'owner' || member.role === 'admin' || member.isBillingAdmin)
    if (!allowed) {
      return c.json({ error: { code: 'forbidden', message: 'Workspace admin access required' } }, 403)
    }
  }

  const children = await prisma.workspace.findMany({
    where: { parentWorkspaceId: workspaceId },
    select: { id: true, name: true, slug: true, description: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  })

  // Month-to-date usage per child, attributed via UsageEvent.workspaceId.
  const monthStart = new Date()
  monthStart.setUTCDate(1)
  monthStart.setUTCHours(0, 0, 0, 0)

  const [plan, parentWindows, childDetails] = await Promise.all([
    billingService.getEffectivePlanId(workspaceId),
    billingService.getUsageWindows(workspaceId),
    Promise.all(
      children.map(async (child: any) => {
        const [members, usageAgg] = await Promise.all([
          prisma.member.findMany({
            where: { workspaceId: child.id, projectId: null },
            select: { userId: true },
          }),
          prisma.usageEvent.aggregate({
            where: { workspaceId: child.id, createdAt: { gte: monthStart } },
            _sum: { billedUsd: true },
          }),
        ])
        const uniqueMembers = new Set(members.map((m: any) => m.userId))
        return {
          id: child.id,
          name: child.name,
          slug: child.slug,
          description: child.description,
          createdAt: child.createdAt,
          memberCount: uniqueMembers.size,
          usageThisMonthUsd: usageAgg._sum.billedUsd ?? 0,
        }
      }),
    ),
  ])

  return c.json({
    ok: true,
    parent: { id: parent.id, name: parent.name, slug: parent.slug, plan },
    // Pooled rolling-window budget shared across the whole family.
    pooledWindows: parentWindows,
    children: childDetails,
  })
})

// =============================================================================
// Invite Link Routes (custom, not auto-generated)
// =============================================================================

app.route('/api', rbacRoutes())

app.route('/api', inviteLinkRoutes({
  afterCreate: async ({ link, userId, workspaceId, projectId, email }) => {
    if (!email) return
    const acceptUrl = `${getFrontendUrl()}/invite/${link.token}`
    const [inviter, workspace] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
      prisma.workspace.findUnique({ where: { id: workspaceId }, select: { name: true } }),
    ])
    const inviterName = inviter?.name || 'A teammate'
    const workspaceName = workspace?.name || 'your workspace'

    if (projectId) {
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } })
      await sendProjectInviteEmail({
        to: email,
        inviterName,
        projectName: project?.name || 'a project',
        workspaceName,
        role: link.role,
        acceptUrl,
      })
    } else {
      await sendInvitationEmail({ to: email, inviterName, workspaceName, role: link.role, acceptUrl })
    }
  },
}))

// Resend a pending invitation's email and extend its expiry (SHO-454).
app.route('/api', invitationResendRoutes())

// Accept invite link (public-ish - requires auth but not membership)
app.route('/api', inviteLinkAcceptRoutes({
  resolveUserId: (c) => (c.get('auth') as any)?.userId ?? null,
  afterAccept: createInviteLinkAfterAccept({
    syncSeats: (workspaceId) => billingService.syncSeatsFromMembership(workspaceId),
  }),
}))

// Get invite link info (for accept page - minimal auth)
app.get('/api/invite-links/:token/info', async (c) => {
  const token = c.req.param('token')
  const link = await prisma.inviteLink.findUnique({
    where: { token },
    include: {
      project: { select: { id: true, name: true } },
      workspace: { select: { id: true, name: true } },
    },
  })

  if (!link || !link.enabled) {
    return c.json({ error: 'Invite link not found or disabled' }, 404)
  }

  return c.json({
    ok: true,
    data: {
      role: link.role,
      projectName: link.project?.name,
      workspaceName: link.workspace?.name,
      expired: link.expiresAt ? new Date(link.expiresAt) < new Date() : false,
    },
  })
})

// Get invitation info for the emailed accept link (`/invitations/<id>/accept`).
// Public on purpose — the page renders before the invitee signs in — and the
// payload carries no email address. Mounted BEFORE the generated routers so
// `/:id/info` can't fall through to the generated `GET /:id` (which requires
// an authenticated session and the invitation to belong to the caller).
app.route('/api/invitations', invitationInfoRoutes())
app.route('/api/learn', learnRoutes(learnDeps))

// Custom chat-message extension endpoints (truncate-from, etc.).
// MUST be mounted BEFORE the generated routes so Hono matches the
// more specific `/:id/truncate-from` here instead of falling through
// to the generated `/:id` PATCH/DELETE handlers in chat-message.routes.ts.
app.route('/api/chat-messages', createChatMessageEditRoutes())
app.route('/api/chat-queued-messages', chatQueuedMessageActionsRoutes())
// The queue of team-chat wakes waiting behind a live reply: send one now, or
// take it off the queue (SHO-167). No generated router claims `/agent-wakes`.
app.route('/api', agentWakeRoutes({ resolveUserId: getAuthUserId }))

// Turn feedback (thumbs up/down) — PUT/DELETE /:id/feedback on a message,
// GET /:id/feedback on a session (the caller's own reactions, keyed by
// messageId). Both MUST be mounted BEFORE their respective generated
// routers for the same `/:id/...` matching reason as chat-message-edits above.
app.route('/api/chat-messages', createChatMessageFeedbackRoutes())
app.route('/api/chat-sessions', createChatSessionFeedbackRoutes())

// Conversation forking — POST /api/chat-sessions/:id/fork { messageId }
// clones a session's messages up to and including `messageId` into a new
// session. MUST be mounted BEFORE the generated chat-session router for
// the same `/:id/...` matching reason as above.
app.route('/api/chat-sessions', createChatSessionForkRoutes())

// Unread notification count for the in-app inbox bell/badge. MUST be mounted
// BEFORE the generated routes so Hono matches `/notifications/unread-count`
// here instead of the generated `/notifications/:id` GET handler.
app.get('/api/notifications/unread-count', async (c) => {
  const userId = await getAuthUserId(c)
  if (!userId) {
    return c.json({ error: { code: 'unauthorized', message: 'Authentication required' } }, 401)
  }
  const count = await getUnreadNotificationCount(userId, {
    excludeMobileTaskNotifications: c.req.query('excludeMobileTaskNotifications') === 'true',
  })
  return c.json({ ok: true, count }, 200)
})

// The projects list returns `thumbnailUrl` verbatim from the DB column, and for
// deployments where the artifact bucket is unreachable that column holds a
// base64 data URI (routes/thumbnail.ts falls back to one by design). At ~37 KB a
// row those few projects were half the weight of the entire list response. Swap
// them for a short token-gated URL that serves the same bytes; rows already
// holding a presigned S3 link pass through untouched.
//
// This lives here rather than in the list route's `beforeList` hook because the
// generated route only lets a hook shape `where`/`include`/`orderBy`, and
// project.routes.ts is generated code that must not be edited.
function publicApiOrigin(c: any): string {
  // Prefer configured origin: for a cross-region proxied request the Host header
  // is deliberately spoofed to a shared peer hostname, so the request URL is not
  // a reliable public origin.
  const configured = process.env.SHOGO_PUBLIC_API_URL || process.env.BETTER_AUTH_URL
  if (configured) return configured.replace(/\/+$/, '')
  return new URL(c.req.url).origin
}

app.use('/api/projects', async (c, next) => {
  await next()
  if (c.req.method !== 'GET') return

  const res = c.res
  if (!res.ok) return
  if (!res.headers.get('content-type')?.includes('application/json')) return

  const text = await res.text()
  const headers = new Headers(res.headers)
  // Length changes with the rewrite, and the original value would now be a lie.
  headers.delete('content-length')

  // Cheap bail-out so the common (no inlined image) case skips parse + stringify.
  if (!text.includes('"thumbnailUrl":"data:')) {
    c.res = new Response(text, { status: res.status, headers })
    return
  }

  let payload: any
  try {
    payload = JSON.parse(text)
  } catch {
    c.res = new Response(text, { status: res.status, headers })
    return
  }

  rewriteInlineThumbnails(payload, publicApiOrigin(c))

  c.res = new Response(JSON.stringify(payload), { status: res.status, headers })
})

// Mount generated routes at /api
const generatedRoutes = createGeneratedRoutes({
  prisma,
  hooks: routeHooks,
})
app.route('/api', generatedRoutes)

// =============================================================================
// Graceful shutdown handling
// =============================================================================

const DRAIN_TIMEOUT_MS = 600_000
const DRAIN_POLL_MS = 1_000

async function gracefulShutdown(signal: string) {
  if (isShuttingDown) return
  isShuttingDown = true
  stopAgentTaskWorker()
  stopAgentScheduleWorker()
  stopEventDeliveryWorker()
  stopChatQueueWorker()
  stopChatSweepWorker()
  stopTurnFrameSweepWorker()
  stopChannelWorkers()
  stopConversationRelay()
  console.log(`[Server] Received ${signal}, starting graceful shutdown...`)

  // Tell desktops to move their tunnel to another pod before this one goes
  // away (SHO-565). Each one opens a replacement first and only then closes the
  // socket here, so a turn being streamed over it is never cut — and, because
  // the tunnel no longer arrives through queue-proxy, it is not a request this
  // pod has to wait out either.
  try {
    drainInstanceTunnels()
  } catch (err: any) {
    console.error('[Server] Tunnel drain failed:', err?.message ?? err)
  }

  // Hand chat turns this pod is following to another replica's reattach job
  // before the trackers die with the process.
  if (process.env.SHOGO_LOCAL_MODE !== 'true') {
    try {
      const { stopChatTurnReattachJob } = await import('./jobs/chat-turn-reattach')
      await stopChatTurnReattachJob()
      const { releaseTurnsForHandoff } = await import('./services/chat-turn-state.service')
      const handedOff = await releaseTurnsForHandoff()
      if (handedOff > 0) console.log(`[Server] Handed off ${handedOff} active chat turn(s)`)
    } catch (err: any) {
      console.error('[Server] Chat turn handoff failed:', err?.message ?? err)
    }
  }

  // Stop warm pool reconciliation so GC doesn't delete services during drain
  if (isKubernetes()) {
    try {
      const { getWarmPoolController } = await import('./lib/warm-pool-controller')
      const controller = getWarmPoolController()
      await controller.stop()
      console.log('[Server] Warm pool controller stopped')
    } catch (_) { /* may not be initialized */ }
  }

  // In local dev mode, stop child-process runtimes.
  // In K8s mode the project runtimes are independent Knative services and must NOT be killed.
  if (!isKubernetes()) {
    if (runtimeManager) {
      console.log('[Server] Stopping local project runtimes...')
      try {
        await runtimeManager.stopAll()
        console.log('[Server] All local runtimes stopped')
      } catch (err: any) {
        console.error('[Server] Error stopping runtimes:', err.message)
      }
    }

  }

  // Drain active proxy connections (SSE streams, chat)
  if (activeProxyConnections > 0) {
    console.log(`[Server] Draining ${activeProxyConnections} active proxy connection(s)...`)
    const deadline = Date.now() + DRAIN_TIMEOUT_MS
    while (activeProxyConnections > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, DRAIN_POLL_MS))
    }
    if (activeProxyConnections > 0) {
      console.log(`[Server] Drain timeout reached with ${activeProxyConnections} connection(s) remaining`)
    } else {
      console.log('[Server] All proxy connections drained')
    }
  }

  try {
    const { flushAndStopArchive, stopProxyCaptureRetention } = await import('./lib/proxy-capture')
    stopProxyCaptureRetention()
    await flushAndStopArchive()
  } catch (error) {
    console.error('[ProxyCapture] Failed to flush capture archive during shutdown:', error)
  }

  stopAllPrismaStudios()

  try {
    const { shutdownTracing } = await import('./instrumentation')
    await shutdownTracing()
  } catch (_) { /* instrumentation may not be loaded */ }

  console.log('[Server] Shutdown complete')
  process.exit(0)
}

// Register shutdown handlers
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))

// Start server
console.log(`🚀 API server running on http://localhost:${API_PORT}`)
console.log(`   Chat endpoint: POST http://localhost:${API_PORT}/api/chat`)
console.log(`   Runtime endpoints: POST/GET http://localhost:${API_PORT}/api/projects/:id/runtime/*`)
console.log(`   AI Proxy: POST http://localhost:${API_PORT}/api/ai/v1/chat/completions`)
console.log(`   AI Proxy: POST http://localhost:${API_PORT}/api/ai/v1/responses`)
console.log(`   AI Models: GET  http://localhost:${API_PORT}/api/ai/v1/models`)
console.log(`   AI Proxy Health: GET  http://localhost:${API_PORT}/api/ai/proxy/health`)
console.log(`   Public API: POST http://localhost:${API_PORT}/api/v1/chat/completions (also /v1/*; shogo_sk_ keys)`)
console.log(`   Public Models: GET  http://localhost:${API_PORT}/api/v1/models`)
console.log(`   CORS origin: http://localhost:${VITE_PORT}`)
console.log(`   AI Providers: Anthropic=${!!process.env.ANTHROPIC_API_KEY}, OpenAI=${!!process.env.OPENAI_API_KEY}, Google=${!!process.env.GOOGLE_API_KEY}`)

// Local mode: restore saved API keys and auto-seed default user BEFORE accepting requests
// (must complete before export default so /api/config and /api/local/auto-sign-in work on first load)
if (process.env.SHOGO_LOCAL_MODE === 'true') {
  await (async () => {
    try {
      // SHOGO_CLOUD_URL is intentionally never restored from local config —
      // the cloud endpoint is sourced ONLY from the process environment so
      // staging/self-hosted overrides cannot be silently shadowed by stale
      // localConfig rows from a prior install. Best-effort delete of any
      // legacy row keeps the local DB tidy.
      const RESTORE_DENY_LIST = new Set(['SHOGO_CLOUD_URL'])
      const savedConfig = await (prisma as any).localConfig.findMany({})
      for (const row of savedConfig) {
        if (RESTORE_DENY_LIST.has(row.key)) {
          try {
            await (prisma as any).localConfig.deleteMany({ where: { key: row.key } })
            console.log(`[LocalMode] Discarded legacy localConfig row ${row.key} (managed via env)`)
          } catch {}
          continue
        }
        if (
          row.key === 'SHOGO_API_KEY' &&
          process.env.SHOGO_API_KEY &&
          process.env.SHOGO_API_KEY !== row.value
        ) {
          const validate = async (key: string): Promise<boolean> => {
            try {
              const response = await fetch(`${getShogoCloudUrl()}/api/api-keys/validate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key }),
                signal: AbortSignal.timeout(5_000),
              })
              const body = await response.json().catch(() => ({} as any))
              return response.ok && body?.valid === true
            } catch {
              return false
            }
          }
          const [envValid, storedValid] = await Promise.all([
            validate(process.env.SHOGO_API_KEY),
            validate(row.value),
          ])
          const winner = envValid || !storedValid ? process.env.SHOGO_API_KEY : row.value
          process.env.SHOGO_API_KEY = winner
          if (winner !== row.value) {
            await (prisma as any).localConfig.update({
              where: { key: 'SHOGO_API_KEY' },
              data: { value: winner },
            }).catch(() => {})
          }
          console.log(
            `[LocalMode] Resolved conflicting SHOGO_API_KEY sources (envValid=${envValid}, storedValid=${storedValid}, source=${winner === row.value ? 'localConfig' : 'environment'})`,
          )
        } else if (!process.env[row.key]) {
          process.env[row.key] = row.value
          console.log(`[LocalMode] Restored ${row.key} from local config`)
        }
      }
    } catch (err: any) {
      console.log('[LocalMode] Could not restore API keys (table may not exist yet):', err.message)
    }

    try {
      const userCount = await prisma.user.count()
      if (userCount === 0) {
        const crypto = require('crypto') as typeof import('crypto')
        const password = crypto.randomBytes(24).toString('base64')

        // Allow overriding the seeded local user via env so a developer can
        // sign in as their real cloud email locally (so cloud-side artifacts
        // like ProjectAgent rows match by email when they later sync). Falls
        // back to local@shogo.local for fresh installs that don't set it.
        const seedEmail = process.env.SHOGO_LOCAL_USER_EMAIL || 'local@shogo.local'
        const seedName = process.env.SHOGO_LOCAL_USER_NAME || 'Local User'

        const signUpRes = await auth.api.signUpEmail({
          body: {
            name: seedName,
            email: seedEmail,
            password,
          },
        })

        if (signUpRes?.user) {
          await (prisma as any).localConfig.upsert({
            where: { key: 'local_user_password' },
            update: { value: password },
            create: { key: 'local_user_password', value: password },
          })
          console.log(`[LocalMode] Auto-seeded default user ${seedEmail}`)
        }
      }
    } catch (err: any) {
      console.error('[LocalMode] Failed to auto-seed user:', err.message)
    }
  })()

  // Instance tunnel is not time-critical — start in background
  if (process.env.SHOGO_API_KEY) {
    setTimeout(async () => {
      try {
        const { startInstanceTunnel } = await import('./lib/instance-tunnel')
        startInstanceTunnel()
      } catch (err: any) {
        console.error('[LocalMode] Failed to start instance tunnel (non-fatal):', err.message)
      }
    }, 1000)
  }
}

// Load admin-configured agent model overrides from platform_settings into memory.
// This allows resolveModelId('basic'/'advanced') to return admin-chosen models.
await (async () => {
  try {
    const { setAgentModeOverrides, setAutoTierOverrides } = await import('@shogo/model-catalog')
    const rows = await prisma.platformSetting.findMany({
      where: {
        key: {
          in: [
            'agent-model.basic',
            'agent-model.advanced',
            'agent-model.default-mode',
            'agent-model.auto-economy',
            'agent-model.auto-standard',
            'agent-model.auto-premium',
          ],
        },
      },
    })
    if (rows.length > 0) {
      const overrides: Record<string, string> = {}
      const autoTiers: Partial<Record<'economy' | 'standard' | 'premium', string>> = {}
      for (const row of rows) {
        if (row.key === 'agent-model.basic') overrides.basic = row.value
        if (row.key === 'agent-model.advanced') overrides.advanced = row.value
        if (row.key === 'agent-model.auto-economy') autoTiers.economy = row.value
        if (row.key === 'agent-model.auto-standard') autoTiers.standard = row.value
        if (row.key === 'agent-model.auto-premium') autoTiers.premium = row.value
      }
      setAgentModeOverrides(overrides)
      setAutoTierOverrides(autoTiers)
      const defaultMode = rows.find(r => r.key === 'agent-model.default-mode')?.value
      console.log('[AgentModels] Loaded admin model overrides:', overrides, Object.keys(autoTiers).length ? `autoTiers=${JSON.stringify(autoTiers)}` : '', defaultMode ? `defaultMode=${defaultMode}` : '')
    }
  } catch (err: any) {
    console.log('[AgentModels] No model overrides loaded (non-fatal):', err.message)
  }
})()

// Load the super-admin sandbox-exec override (see apps/api/src/lib/sandbox-exec-setting.ts).
await loadSandboxExecOverride()
// Load the Docker-capable project class gate (see apps/api/src/lib/runtime-class-setting.ts).
await loadDockerClassOverride()
await loadWorkspaceBudgetOverride()

// Self-provision in-process AI proxy credentials so the API server can reach
// its own AI proxy for server-initiated LLM surfaces (title generation, in-app
// assistant, voice translator). Without this `resolveLanguageModel` returns
// null for the default custom title model (`hoshi-1.0`) and every
// `/api/generate-project-name` call falls back to a heuristic name. Respects
// any externally-configured AI_PROXY_URL/AI_PROXY_TOKEN. Must run before the
// title-model loader (and before serving requests).
await (async () => {
  try {
    const { ensureInternalProxyConfig } = await import('./lib/internal-proxy-config')
    await ensureInternalProxyConfig()
    // The internal proxy token attributes server-initiated LLM usage (analytics
    // digest, title generation) to the `system` sentinel workspace. Ensure that
    // workspace row exists so internal usage recording — and the balance
    // preflight, if the internal tag is ever missed — never hits the workspace
    // FK (`credit_ledgers_workspaceId_fkey`).
    const { ensureSystemWorkspace } = await import('./services/billing.service')
    await ensureSystemWorkspace()
  } catch (err: any) {
    console.log('[InternalProxy] Could not self-provision proxy creds (non-fatal):', err?.message ?? err)
  }
})()

// Load the admin-configured title-generation and personal-companion models
// into memory so their request paths resolve them without a DB round-trip.
await loadPlatformModelSetting(titleModelSetting, 'TitleModel')
await loadPlatformModelSetting(personalCompanionModelSetting, 'PersonalCompanionModel')

// Prime the DB-defined model registry (custom providers + DB models) so the
// AI proxy and visible-models endpoint resolve them on the first request
// instead of waiting for the lazy background refresh. Non-fatal: the static
// catalog still works if this fails.
await (async () => {
  try {
    const { primeModelRegistry } = await import('./services/model-registry.service')
    const { primeProviderCredentials } = await import('./services/provider-credentials.service')
    const { primePublicModels } = await import('./services/public-models.service')
    await Promise.all([primeModelRegistry(), primeProviderCredentials(), primePublicModels()])
    console.log('[ModelRegistry] Primed DB-defined model catalog + provider credentials + public models')
  } catch (err: any) {
    console.log('[ModelRegistry] Could not prime registry (non-fatal):', err.message)
  }
})()

// First-party templates are no longer re-seeded at boot. The
// historical chain (`migrate-templates-to-marketplace.ts` →
// `backfill-marketplace-snapshots-to-s3.ts`) was removed because it
// hardcoded a synthetic `shogo-official@shogo.ai` owner that fought
// the manual transfer to `admin@shogo.ai`. Marketplace listings now
// originate exclusively through the creator UI / API; the snapshot
// S3 backfill remains available as a manual `bun` script for any
// future one-shot migration needs.

// Match a path like `/api/projects/<projectId>/terminal/sessions/<id>/ws`.
const PTY_WS_PATH_RE = /^\/api\/projects\/([^/]+)\/terminal\/sessions\/([^/]+)\/ws$/

// PTY WS bridge: studio gateway ↔ per-project agent-runtime (local child or
// K8s pod). Lazily-imported so the dispatcher branch only depends on it when
// a bridged socket is open. See lib/pty-pod-bridge.ts for the pipe internals.
import {
  buildPtyPodBridgeData,
  createPtyPodBridgeHandlers,
  isPtyPodBridgeData,
  type PtyPodBridgeData,
} from './lib/pty-pod-bridge'
import { countTerminalSession } from './lib/terminal-session-pin'
const ptyPodBridge = createPtyPodBridgeHandlers()

// Match a path like `/api/projects/<projectId>/ports/<port>/tunnel`.
// Port capture group mirrors `parsePortParam()` in
// `packages/agent-runtime/src/port-bridge.ts` (no leading zeros, e.g. `"0443"`
// or `"00"`, which `Number()` would otherwise silently normalize) — kept in
// sync by hand rather than a cross-package import since apps/api doesn't
// otherwise depend on agent-runtime.
const PORT_TUNNEL_WS_PATH_RE = /^\/api\/projects\/([^/]+)\/ports\/([1-9][0-9]{0,4})\/tunnel$/
const PREVIEW_PORT_WS_PATH_RE = /^\/api\/preview\/([^/]+)\/ports\/([1-9][0-9]{0,4})\/render(\/.*)?$/

// Client-side TCP port tunnel (Phase 3, Tier 2 plan): desktop/CLI ↔ this API
// ↔ the project's runtime's raw TCP port bridge. See lib/port-tunnel-bridge.ts.
import {
  buildPortTunnelBridgeData,
  buildRuntimePortWsUrl,
  createPortTunnelBridgeHandlers,
  isPortTunnelBridgeData,
  type PortTunnelBridgeData,
} from './lib/port-tunnel-bridge'
const portTunnelBridge = createPortTunnelBridgeHandlers()

/**
 * Authenticate a port-tunnel WS upgrade request against `project.workspaceId`.
 * Unlike the PTY WS route (browser-only, reached via same-origin cookies that
 * the WS handshake carries automatically), the port tunnel's primary caller
 * is the desktop app / CLI dialing cross-origin with the `ws` library —
 * which, unlike a browser `WebSocket`, CAN set arbitrary headers on the
 * upgrade request. So this accepts the same two credential shapes
 * `authMiddleware` does for a normal HTTP call: a `shogo_sk_*` API key
 * (workspace-scoped) or a Better Auth session cookie (membership-scoped) —
 * just resolved directly here since a WS upgrade never reaches Hono.
 */
async function authenticatePortTunnelWs(
  req: Request,
  projectId: string,
  workspaceId: string,
): Promise<boolean> {
  const authHeader = req.headers.get('authorization') ?? ''
  if (authHeader.startsWith('Bearer shogo_sk_')) {
    const result = await resolveApiKey(authHeader.slice(7)).catch(() => null)
    return !!result && result.workspaceId === workspaceId
  }

  try {
    const session = await auth.api.getSession({ headers: req.headers })
    if (session?.user?.id) {
      const grantedWorkspaceId = await verifyProjectAccess(session.user.id, projectId)
      return grantedWorkspaceId === workspaceId
    }
  } catch (err: any) {
    console.warn('[PortTunnelWs] session auth failed:', err?.message ?? err)
  }
  return false
}

export default {
  port: API_PORT,
  hostname: "0.0.0.0",
  maxRequestBodySize: API_MAX_REQUEST_BODY_BYTES,
  fetch: async (req: Request, server: any) => {
    const url = new URL(req.url)
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      // Live meeting transcript: a recorder streams PCM audio; auth is a signed ticket in the URL.
      if (url.pathname === STREAM_WS_PATH) {
        const data = meetingStreamSocketData(url)
        if (!data) return new Response('Unauthorized', { status: 401 })
        if (server.upgrade(req, { data })) return undefined
        return new Response('WebSocket upgrade failed', { status: 500 })
      }
      // Shared with the desktop composer (`local-server.ts`): the same socket is
      // handed to a local browser and is never relayed to cloud (SHO-676).
      const liveUpgrade = await upgradeLiveRelaySocket(req, server)
      if (liveUpgrade !== NOT_LIVE_RELAY) return liveUpgrade
    }
    if (url.pathname === '/api/instances/ws' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const authResult = await authenticateInstanceWs(req)
      if (!authResult) {
        return new Response('Unauthorized', { status: 401 })
      }
      const upgraded = server.upgrade(req, { data: authResult })
      if (upgraded) return undefined
      return new Response('WebSocket upgrade failed', { status: 500 })
    }
    // PTY terminal session WebSocket: bridged to the per-project runtime
    // (localhost in dev, pod in K8s). The runtime owns the real PTY.
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const ptyMatch = PTY_WS_PATH_RE.exec(url.pathname)
      if (ptyMatch) {
        const [, projectId, sessionId] = ptyMatch
        const since = Number(url.searchParams.get('since')) || 0
        if (!isSafeProjectId(projectId) || !/^[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.length > 128) {
          return new Response('Invalid id', { status: 400 })
        }
        try {
          const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
          const podUrl = await resolveRuntimeBaseUrl(projectId)
          const data: PtyPodBridgeData = buildPtyPodBridgeData({
            podUrl,
            projectId,
            sessionId,
            since,
            runtimeToken: await deriveProjectRuntimeToken(projectId),
          })
          const upgraded = server.upgrade(req, { data })
          if (upgraded) return undefined
          return new Response('PTY WebSocket upgrade failed', { status: 500 })
        } catch (err: any) {
          // A workspace homed in another region is a typed refusal, not an
          // outage: answer 409 {homeRegion} so the client reconnects there
          // instead of retrying this region forever.
          if (isNotInHomeRegion(err)) {
            console.warn(`[TerminalProxy] WS refused: workspace is homed in ${err.homeRegion}, not ${err.region}`)
            return runtimeNotInHomeRegionUpgradeResponse(err)
          }
          // A banned owner is a refusal, not an outage (SHO-713): 403
          // `account_banned`, so the client shows the suspension and stops.
          const holdResponse = signupTrustHoldResponse(err)
          if (holdResponse) {
            console.warn(`[TerminalProxy] WS refused: ${err?.message ?? err}`)
            return holdResponse
          }
          console.error('[TerminalProxy] WS runtime-resolve failed:', err?.message ?? err)
          return new Response('Runtime unavailable', { status: 503 })
        }
      }
      // Client-side TCP port tunnel: bridged to the per-project runtime's
      // guest-local port bridge (see lib/port-tunnel-bridge.ts). Any port the
      // project's tech stack declares can be tunneled — visibility only
      // gates the SEPARATE public preview surface, not this authenticated path.
      const portTunnelMatch = PORT_TUNNEL_WS_PATH_RE.exec(url.pathname)
      if (portTunnelMatch) {
        const [, projectId, portStr] = portTunnelMatch
        const port = Number(portStr)
        if (!isSafeProjectId(projectId) || !Number.isInteger(port) || port < 1 || port > 65535) {
          return new Response('Invalid id', { status: 400 })
        }
        try {
          const project = await prisma.project.findUnique({
            where: { id: projectId },
            select: { workspaceId: true, settings: true },
          })
          if (!project) return new Response('Project not found', { status: 404 })

          const authed = await authenticatePortTunnelWs(req, projectId, project.workspaceId)
          if (!authed) return new Response('Unauthorized', { status: 401 })

          const settings = parseProjectSettings(project.settings)
          const techStackId = settings?.techStackId as string | undefined
          if (!isExposedPort(techStackId, settings, port)) {
            return new Response('Port is not exposed by this project', { status: 404 })
          }

          const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
          const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
          const resolved = await resolveProjectPodUrl(projectId, { logTag: 'PortTunnel' })
          const data: PortTunnelBridgeData = buildPortTunnelBridgeData({
            podUrl: resolved.url,
            port,
            runtimeToken: await deriveProjectRuntimeToken(projectId, { workspaceId: project.workspaceId }),
          })
          const upgraded = server.upgrade(req, { data })
          if (upgraded) return undefined
          return new Response('Port tunnel WebSocket upgrade failed', { status: 500 })
        } catch (err: any) {
          if (isNotInHomeRegion(err)) {
            console.warn(`[PortTunnel] WS refused: workspace is homed in ${err.homeRegion}, not ${err.region}`)
            return runtimeNotInHomeRegionUpgradeResponse(err)
          }
          const holdResponse = signupTrustHoldResponse(err)
          if (holdResponse) {
            console.warn(`[PortTunnel] WS refused: ${err?.message ?? err}`)
            return holdResponse
          }
          console.error('[PortTunnel] WS runtime-resolve failed:', err?.message ?? err)
          return new Response('Runtime unavailable', { status: 503 })
        }
      }
      // Public preview WebSocket (Vite HMR). Same visibility gate as the HTTP
      // port-render handler: only an http port marked preview is reachable,
      // and the frames are relayed to the runtime's HTTP websocket bridge.
      const previewPortWsMatch = PREVIEW_PORT_WS_PATH_RE.exec(url.pathname)
      if (previewPortWsMatch) {
        const [, projectId, portStr, rest] = previewPortWsMatch
        const port = Number(portStr)
        if (!isSafeProjectId(projectId) || !Number.isInteger(port) || port < 1 || port > 65535) {
          return new Response('Invalid id', { status: 400 })
        }
        try {
          const project = await prisma.project.findUnique({
            where: { id: projectId },
            select: { workspaceId: true, settings: true },
          })
          if (!project) return new Response('Project not found', { status: 404 })
          const settings = parseProjectSettings(project.settings)
          const techStackId = settings?.techStackId as string | undefined
          const exposed = resolveExposedPorts(techStackId, settings).find((p) => p.port === port)
          if (!exposed || exposed.protocol !== 'http' || exposed.visibility !== 'preview') {
            return new Response('Port is not publicly previewable', { status: 404 })
          }
          const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
          const { deriveProjectRuntimeToken } = await import('./lib/project-runtime-token')
          const resolved = await resolveProjectPodUrl(projectId, { logTag: 'preview/port-ws' })
          const httpPath = `${rest || '/'}${url.search}`
          const data: PortTunnelBridgeData = buildPortTunnelBridgeData({
            podUrl: resolved.url,
            port,
            runtimeToken: await deriveProjectRuntimeToken(projectId, { workspaceId: project.workspaceId }),
            targetUrl: buildRuntimePortWsUrl(resolved.url, port, httpPath),
          })
          const upgraded = server.upgrade(req, { data })
          if (upgraded) return undefined
          return new Response('Preview WebSocket upgrade failed', { status: 500 })
        } catch (err: any) {
          if (isNotInHomeRegion(err)) {
            console.warn(`[preview/port-ws] WS refused: workspace is homed in ${err.homeRegion}, not ${err.region}`)
            return runtimeNotInHomeRegionUpgradeResponse(err)
          }
          const holdResponse = signupTrustHoldResponse(err)
          if (holdResponse) {
            console.warn(`[preview/port-ws] WS refused: ${err?.message ?? err}`)
            return holdResponse
          }
          console.error('[preview/port-ws] runtime-resolve failed:', err?.message ?? err)
          return new Response('Runtime unavailable', { status: 503 })
        }
      }
    }
    return app.fetch(req, server)
  },
  websocket: {
    open(ws: any) {
      if (isConversationSocketData(ws.data)) conversationSocketHandlers.open(ws)
      else if (isLiveRelayData(ws.data)) liveRelayOpen(ws)
      else if (isMeetingStreamSocketData(ws.data)) meetingStreamOpen(ws)
      else if (isPtyPodBridgeData(ws.data)) {
        countTerminalSession(getRuntimeManager(), ws.data, 1)
        ptyPodBridge.open(ws)
      } else if (isPortTunnelBridgeData(ws.data)) portTunnelBridge.open(ws)
      else handleInstanceWsOpen(ws)
    },
    message(ws: any, msg: any) {
      if (isConversationSocketData(ws.data)) void conversationSocketHandlers.message(ws, msg)
      else if (isLiveRelayData(ws.data)) liveRelayMessage(ws, msg)
      else if (isMeetingStreamSocketData(ws.data)) meetingStreamMessage(ws, msg)
      else if (isPtyPodBridgeData(ws.data)) ptyPodBridge.message(ws, msg)
      else if (isPortTunnelBridgeData(ws.data)) portTunnelBridge.message(ws, msg)
      else handleInstanceWsMessage(ws, msg)
    },
    close(ws: any, code?: number, reason?: string) {
      if (isConversationSocketData(ws.data)) conversationSocketHandlers.close(ws)
      else if (isLiveRelayData(ws.data)) liveRelayClose(ws)
      else if (isMeetingStreamSocketData(ws.data)) meetingStreamClose(ws)
      else if (isPtyPodBridgeData(ws.data)) {
        countTerminalSession(getRuntimeManager(), ws.data, -1)
        ptyPodBridge.close(ws, code, reason)
      } else if (isPortTunnelBridgeData(ws.data)) portTunnelBridge.close(ws, code, reason)
      else handleInstanceWsClose(ws, code, reason)
    },
  },
  idleTimeout: 255,
}

// Start warm pool controller (Kubernetes only).
// Maintains pre-warmed pods to eliminate cold start latency for users.
// Delay reduced from 5s to 2s to ensure warm pool is available sooner
// after API pod scale-up events (avoids cold starts during burst traffic).
if (isKubernetes()) {
  setTimeout(async () => {
    try {
      const { startWarmPool } = await import('./lib/warm-pool-controller')
      await startWarmPool()
      console.log('[WarmPool] Warm pool controller started')
    } catch (err: any) {
      console.error('[WarmPool] Failed to start warm pool controller (non-fatal):', err.message)
    }

    // Keep the last-N most-recently-opened workspace runtimes warm by pinging
    // their /health (refreshes Knative scale-to-zero retention). The resolver
    // populates the MRU; this just starts the periodic sweep.
    try {
      const { getWorkspaceKeepWarm } = await import('./lib/workspace-keep-warm')
      getWorkspaceKeepWarm().start()
      console.log('[WorkspaceKeepWarm] Keep-warm controller started')
    } catch (err: any) {
      console.error('[WorkspaceKeepWarm] Failed to start keep-warm (non-fatal):', err.message)
    }

    try {
      const { startInfraMetricsCollector } = await import('./lib/infra-metrics-collector')
      startInfraMetricsCollector(prisma)
    } catch (err: any) {
      console.error('[InfraCollector] Failed to start (non-fatal):', err.message)
    }

    try {
      const { startHeartbeatScheduler } = await import('./lib/heartbeat-scheduler')
      await startHeartbeatScheduler()
      console.log('[HeartbeatScheduler] Heartbeat scheduler started')
    } catch (err: any) {
      console.error('[HeartbeatScheduler] Failed to start heartbeat scheduler (non-fatal):', err.message)
    }

    try {
      const { startAnalyticsDigestCollector } = await import('./lib/analytics-digest-collector')
      startAnalyticsDigestCollector(prisma)
    } catch (err: any) {
      console.error('[AnalyticsDigest] Failed to start (non-fatal):', err.message)
    }

    try {
      const { startAbuseCheckJob } = await import('./lib/abuse-check-job')
      startAbuseCheckJob(prisma)
    } catch (err: any) {
      console.error('[abuse-check] Failed to start (non-fatal):', err.message)
    }

    try {
      const { startProxyCaptureRetention } = await import('./lib/proxy-capture')
      startProxyCaptureRetention(prisma)
    } catch (err: any) {
      console.error('[ProxyCapture] Failed to start retention cleanup (non-fatal):', err.message)
    }

    // Metal fleet reconciler — keeps the live bare-metal fleet in line with the
    // desired state (config/metal-fleet.ts): surfaces baseline drift and, when
    // actuation is enabled, adds/removes hourly burst hosts on load. No-op unless
    // METAL_FLEET_RECONCILER_ENABLED=true; observe-only until METAL_FLEET_ACTUATE=true.
    try {
      const { startMetalFleetReconciler } = await import('./lib/metal-fleet-reconciler')
      startMetalFleetReconciler()
    } catch (err: any) {
      console.error('[metal-fleet] Failed to start reconciler (non-fatal):', err.message)
    }

    // Rollout re-warm: once every live metal host in a region reports a new
    // rootfs, boot and re-suspend the runtimes active in the last 48h so their
    // next open resumes a fresh snapshot instead of cold-booting.
    // METAL_REWARM_AUTO=false turns the automatic trigger off.
    try {
      const { isMetalEnabled } = await import('./lib/metal-eligibility')
      if (isMetalEnabled()) {
        const { startMetalRewarmWatcher } = await import('./lib/metal-rewarm')
        startMetalRewarmWatcher()
      }
    } catch (err: any) {
      console.error('[MetalRewarm] Failed to start watcher (non-fatal):', err.message)
    }
  }, 2000)
}

// Start local heartbeat scheduler (local dev only)
if (process.env.SHOGO_LOCAL_MODE === 'true' && !isKubernetes()) {
  setTimeout(async () => {
    try {
      const { startLocalHeartbeatScheduler } = await import('./lib/local-heartbeat-scheduler')
      await startLocalHeartbeatScheduler(getRuntimeManager())
      console.log('[LocalHeartbeat] Local heartbeat scheduler started')
    } catch (err: any) {
      console.error('[LocalHeartbeat] Failed to start (non-fatal):', err.message)
    }
  }, 3000)
}

// Prewarm desktop workspace runtimes on startup. Without this,
// the merged-root runtime for a workspace only cold-boots (bun install +
// Vite build + agent-runtime boot, ~25-30s) the first time it's needed —
// i.e. on the user's first chat message of the session. Firing that same
// boot here instead means it happens in the background while the app is
// still loading, so by the time the user sends a message it's already warm.
// Prewarms the most recently active workspace sessions and project anchors.
// This is deliberately unconditional for desktop/local mode: users prefer a
// ready companion and project over paying the cold-start latency later.
if (process.env.SHOGO_LOCAL_MODE === 'true' && !isKubernetes()) {
  setTimeout(async () => {
    try {
      const { resolveWorkspaceRuntimeUrl } = await import('./lib/resolve-workspace-runtime-url')
      const { resolveWorkspacePreviewMax } = await import('./lib/runtime/manager')
      // The SAME cap the manager evicts down to. Reading
      // `WORKSPACE_PREVIEW_MAX || '3'` here instead warmed more workspaces than
      // the manager keeps on a `low`-tier host (cap 1), so boot guaranteed an
      // eviction right after boot — and the eviction could land on the runtime
      // hosting the user's terminal (SHO-107).
      const previewMax = resolveWorkspacePreviewMax()
      const take = previewMax
      const workspaces = await prisma.workspace.findMany({
        // A machine workspace's runtime is on the desktop (SHO-185): warming it
        // here would spawn a runtime for a workspace this process cannot serve.
        where: { hostInstanceId: null },
        orderBy: { updatedAt: 'desc' },
        take,
        select: { id: true },
      })
      for (const ws of workspaces) {
        resolveWorkspaceRuntimeUrl(ws.id, {
          attachedProjectIds: [],
          logTag: 'StartupPrewarm',
          runtimeManager: getRuntimeManager(),
        })
          .then(() => console.log(`[StartupPrewarm] Workspace ${ws.id} runtime warmed`))
          .catch((err: any) =>
            console.warn(`[StartupPrewarm] Failed to warm workspace ${ws.id} (non-fatal):`, err?.message ?? err),
          )
      }

      const projectCount = Math.min(
        Math.max(0, parseInt(process.env.DESKTOP_STARTUP_PREWARM_PROJECTS || '1', 10)),
        previewMax,
      )
      if (projectCount > 0) {
        const projects = await prisma.project.findMany({
          orderBy: { updatedAt: 'desc' },
          take: projectCount,
          select: { id: true },
        })
        const { resolveProjectPodUrl } = await import('./lib/resolve-pod-url')
        for (const project of projects) {
          void resolveProjectPodUrl(project.id, {
            logTag: 'DesktopStartupPrewarm',
            runtimeManager: getRuntimeManager(),
          })
            .then(() => console.log(`[DesktopStartupPrewarm] Project ${project.id} runtime warmed`))
            .catch((err: any) =>
              console.warn(`[DesktopStartupPrewarm] Failed to warm project ${project.id}:`, err?.message ?? err),
            )
        }
      }
    } catch (err: any) {
      console.error('[StartupPrewarm] Failed to start workspace prewarm (non-fatal):', err?.message ?? err)
    }
  }, 4000)
}

// Storage usage recalculation (Kubernetes only, every 6 hours)
if (isKubernetes()) {
  const STORAGE_RECALC_INTERVAL = 6 * 60 * 60 * 1000
  setTimeout(() => {
    storageService.recalculateAllStorageUsage().catch((err: any) =>
      console.error('[Storage] Initial recalculation failed:', err.message)
    )
    setInterval(() => {
      storageService.recalculateAllStorageUsage().catch((err: any) =>
        console.error('[Storage] Periodic recalculation failed:', err.message)
      )
    }, STORAGE_RECALC_INTERVAL)
    console.log('[Storage] Storage recalculation cron started (every 6h)')
  }, 10_000)
}

// Reattach chat turns whose tracking API pod died or drained mid-stream.
// Desktop runs one process whose runtimes stop with it, so there is nothing to reattach.
if (process.env.SHOGO_LOCAL_MODE !== 'true') {
  setTimeout(async () => {
    try {
      const { startChatTurnReattachJob } = await import('./jobs/chat-turn-reattach')
      startChatTurnReattachJob()
    } catch (err: any) {
      console.error('[ChatTurnReattach] Failed to start (non-fatal):', err?.message ?? err)
    }
  }, 10_000)
}

// Close meeting recording drafts whose recorder went away (closed tab, crash).
setTimeout(async () => {
  try {
    const { startRecordingDraftSweeper } = await import('./services/meeting.service')
    startRecordingDraftSweeper()
  } catch (err: any) {
    console.error('[Meetings] Failed to start draft sweeper (non-fatal):', err?.message ?? err)
  }
}, 15_000)

// Move every existing agent DM into a project chat, once (SHO-412). Each
// workspace migrates only in its homeRegion; the worker defers itself.
import('./services/agent-chat.service')
  .then(({ startAgentDmMigration }) => startAgentDmMigration())
  .catch((err: any) => console.error('[AgentDmMigration] Failed to start (non-fatal):', err?.message ?? err))

// The hidden LiveKit fallback for huddle notes. It runs in this process (rtc-node
// works under Bun, in the API and in the desktop's API), and is a no-op when
// LiveKit is not configured, so cloud and desktop take the same path.
setTimeout(async () => {
  try {
    const { startNotesWorker } = await import('./workers/huddle-notes-agent')
    await startNotesWorker()
  } catch (err: any) {
    console.error('[huddle-notes] Failed to start the fallback worker (non-fatal):', err?.message ?? err)
  }
}, 20_000)

// Voice telephony monthly rebill (runs everywhere; the debit itself
// is a no-op if no VoiceProjectConfig rows exist).
{
  ;(async () => {
    try {
      const { startVoiceMonthlyRebillCron } = await import(
        './jobs/voice-monthly-rebill'
      )
      startVoiceMonthlyRebillCron()
    } catch (err: any) {
      console.error(
        '[VoiceRebill] failed to schedule monthly rebill (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

// Social account monthly meter — `social_account_monthly`. Daily on purpose:
// the per-account watermark makes an extra tick a no-op, and a monthly-only job
// misses the 1st after any deploy window. Wrapped in
// `withGlobalJobLock('social-account-monthly')` so one region charges.
{
  ;(async () => {
    try {
      const { startSocialAccountMonthlyCron } = await import(
        './jobs/social-account-monthly'
      )
      startSocialAccountMonthlyCron()
    } catch (err: any) {
      console.error(
        '[SocialAccountMonthly] failed to schedule the account meter (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

// Disk add-on daily meter — `disk_addon` (SHO-401). Charges workspace drive
// above the tier's included GiB once per UTC day, home-region partitioned, with
// a per-workspace watermark so a rerun is a no-op. Local mode is a no-op.
{
  ;(async () => {
    try {
      const { startDiskAddonDailyCron } = await import('./jobs/disk-addon-daily')
      startDiskAddonDailyCron()
    } catch (err: any) {
      console.error('[DiskAddon] failed to schedule the disk add-on meter (non-fatal):', err?.message ?? err)
    }
  })()
}

// Storage bill — `storage` (SHO-423). Turns each completed day of
// `StorageUsageDaily` into a GB-month charge above the tier allowance, once per
// UTC day, home-region partitioned, idempotent through `billedAt`. Shadow mode
// (the default) records the charge without debiting. Local mode is a no-op.
{
  ;(async () => {
    try {
      const { startStorageUsageBillCron } = await import('./jobs/storage-usage-bill')
      startStorageUsageBillCron()
    } catch (err: any) {
      console.error('[StorageBill] failed to schedule the storage meter (non-fatal):', err?.message ?? err)
    }
  })()
}

// Super-admin grant monthly refill — refills `monthlyIncludedUsd` on
// free-tier workspaces with active `WorkspaceGrant` rows. Paid plans
// are refilled by the Stripe `invoice.payment_succeeded` webhook.
{
  ;(async () => {
    try {
      const { startGrantMonthlyRefillCron } = await import(
        './jobs/grant-monthly-refill'
      )
      startGrantMonthlyRefillCron()
    } catch (err: any) {
      console.error(
        '[GrantRefill] failed to schedule grant refill (non-fatal):',
        err?.message ?? err,
      )
    }
    try {
      const { startExpireSignupCreditsCron } = await import('./jobs/expire-signup-credits')
      startExpireSignupCreditsCron()
    } catch (err: any) {
      console.error('[SignupCredit] failed to schedule expiry cron (non-fatal):', err?.message ?? err)
    }
    // "Your agent is back": the cap notice promises a reset time, this is what
    // tells the person when it arrives (SHO-258 §4).
    try {
      const { startCreditsResetNotifyCron } = await import('./jobs/credits-reset-notify')
      startCreditsResetNotifyCron()
    } catch (err: any) {
      console.error('[CreditsReset] failed to schedule reset-notify cron (non-fatal):', err?.message ?? err)
    }
    // "Your idea is still waiting": once-only nudge for a signup with no project
    // 24h after signup (SHO-615). Returns immediately when email is not
    // configured, so local mode schedules it and it never runs a query.
    try {
      const { startLifecycleNurtureCron } = await import('./jobs/lifecycle-nurture')
      startLifecycleNurtureCron()
    } catch (err: any) {
      console.error('[LifecycleNurture] failed to schedule cron (non-fatal):', err?.message ?? err)
    }
  })()
}

// Affiliate / MLM program crons — all three are no-ops when
// SHOGO_AFFILIATES_NATIVE is unset, so this block is safe to schedule
// unconditionally even in stacks that don't run the affiliate rollout.
// Each cron wraps its body in withGlobalJobLock so only one region
// processes per tick — same multiregion safety contract as the other
// globally-aggregating crons above.
{
  ;(async () => {
    try {
      const { startApproveEligibleCommissionsCron } = await import(
        './jobs/approve-eligible-commissions'
      )
      const { startAffiliateInvoiceReconciliationCron } = await import(
        './jobs/affiliate-invoice-reconciliation'
      )
      const { startPollAffiliateContentCron } = await import(
        './jobs/poll-affiliate-content'
      )
      startApproveEligibleCommissionsCron()
      // NOTE: affiliate/creator payouts are intentionally NOT scheduled.
      // Payments are never automatic — a super admin manually triggers each
      // payout from the admin UI (per-creator "Approve & pay" or the payout
      // queue), which calls `payoutAffiliate`. The `runAffiliatePayouts`
      // batch helper and `run-affiliate-payouts` cron module remain in the
      // codebase as a reusable/testable primitive but are not wired here.
      startAffiliateInvoiceReconciliationCron()
      startPollAffiliateContentCron()
    } catch (err: any) {
      console.error(
        '[Affiliate] failed to schedule cron jobs (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

// Cards that know their PR — sweeps stale PR links (a dropped webhook, a repo
// connected with a personal token rather than the App) so a card never sits on
// yesterday's checks. Wrapped in withGlobalJobLock: one region per tick.
{
  ;(async () => {
    try {
      const { startSyncPrLinksCron } = await import('./jobs/sync-pr-links')
      startSyncPrLinksCron()
    } catch (err: any) {
      console.error(
        '[SyncPrLinks] failed to schedule sweep (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

// Published-app metering + billing (SHO-308 §9): samples each published
// environment's pods once a minute and turns the completed rows into one
// `consumeUsage` charge per environment per hour. Both steps are wrapped in
// withGlobalJobLock, so one region meters and bills per tick.
{
  ;(async () => {
    try {
      const { startPublishedUsageCron } = await import('./jobs/published-usage')
      startPublishedUsageCron()
    } catch (err: any) {
      console.error(
        '[PublishedUsage] failed to schedule meter/biller (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

// Workspace compute billing (SHO-424): prices every closed hour of metal VM
// running time (size × time, agent/app time only — the idle tail is free) into
// one `consumeUsage` per workspace-hour. Shadow mode by default: it fills
// `VmUsageHour.chargedUsd` and logs the total without charging until
// VM_BILLING_MODE=enforce.
{
  ;(async () => {
    try {
      const { startVmUsageBillCron } = await import('./jobs/vm-usage-bill')
      startVmUsageBillCron()
    } catch (err: any) {
      console.error('[VmUsageBill] failed to schedule biller (non-fatal):', err?.message ?? err)
    }
  })()
}

// Custom-domain reconciler — polls Cloudflare for SaaS custom hostnames that
// haven't gone live yet and writes the Worker KV route once active, so a
// bring-your-own domain activates on its own (no manual "Check status").
// No-op when custom domains aren't configured for this deployment, and
// wrapped in withGlobalJobLock so only one region reconciles per tick.
{
  ;(async () => {
    try {
      const { startPollCustomDomainsCron } = await import(
        './jobs/poll-custom-domains'
      )
      startPollCustomDomainsCron()
    } catch (err: any) {
      console.error(
        '[PollCustomDomains] failed to schedule reconciler (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

// Native release — the poller is the only way a test stage's result and a
// BYOK build ever reach us (EAS webhooks carry BUILD and SUBMIT only), and its
// meter sweep is what closes a charge the webhook dropped. Both native crons
// no-op outside `cloud` mode and take withGlobalJobLock internally.
{
  ;(async () => {
    try {
      const { startNativeReleasePollCron } = await import(
        './jobs/native-release-poll'
      )
      startNativeReleasePollCron()
    } catch (err: any) {
      console.error(
        '[NativeReleasePoll] failed to schedule poller (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}

{
  ;(async () => {
    try {
      const { startNativeUpdateMonthlyCron } = await import(
        './jobs/native-update-monthly'
      )
      startNativeUpdateMonthlyCron()
    } catch (err: any) {
      console.error(
        '[NativeUpdateMonthly] failed to schedule meter (non-fatal):',
        err?.message ?? err,
      )
    }
  })()
}
