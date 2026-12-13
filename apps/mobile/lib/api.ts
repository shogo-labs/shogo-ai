// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import { Platform } from 'react-native'
import { HttpClient } from '@shogo-ai/sdk'
import type { Permission, ProjectRole, WorkspaceRole } from '@shogo/authz'
import { API_URL } from './api-url'
import { authClient } from './auth-client'
import { errorMessage } from './error-message'
import { assertImportSize, importErrorMessage } from './project-import-error'
import { defaultLocalAccess, type LocalAccessPrefs } from './local-access'
import { routeUrl } from './workspace-route'
import type { BuddyPresetId } from '@shogo/shared-app/buddy-look'
import { usageLogCsvUrl } from './usage-log-csv'
import { billingApiBase } from '@shogo/shared-app/hooks'
import type { SignupIntent } from '@shogo/shared-app/signup-intent'

export { API_URL } from './api-url'

function getNativeAuthCookie(): string | null {
  const getCookie = (authClient as { getCookie?: () => string | null }).getCookie
  return typeof getCookie === 'function' ? getCookie() || null : null
}

/**
 * How long a GET may go without an answer on mobile.
 *
 * A phone on a dying connection can leave a request open indefinitely: the
 * socket is still up, the answer never comes, and the screen sits on a spinner
 * that looks like the app has frozen (SHO-580). 20 s is well past a slow 3G
 * round trip and short enough that a person sees an error and a retry instead of
 * waiting. It measures silence, not slowness: the SDK clock only runs while the
 * JS thread can watch the request, and it stops the moment the answer arrives,
 * so a busy or cold-starting phone is never cut off (SHO-582). Non-GET requests,
 * streams and uploads keep no deadline.
 */
export const MOBILE_REQUEST_TIMEOUT_MS = 20_000

/**
 * Create a standalone HttpClient for contexts where the SDK domain
 * provider is not mounted (e.g. onboarding). Prefer `useDomainHttp()`
 * when inside the app shell.
 */
export function createHttpClient(baseUrl?: string): HttpClient {
  return new HttpClient({
    baseUrl: baseUrl ?? API_URL!,
    credentials: Platform.OS === 'web' ? 'include' : 'omit',
    getAuthCookie: Platform.OS === 'web' ? undefined : getNativeAuthCookie,
    requestTimeoutMs: MOBILE_REQUEST_TIMEOUT_MS,
  })
}

export function isInvitationExpired(invitation: { status?: string; expiresAt?: string | number | Date | null }): boolean {
  if (invitation.status === 'expired') return true
  if (!invitation.expiresAt) return false
  const expiresAt = new Date(invitation.expiresAt).getTime()
  return Number.isFinite(expiresAt) && expiresAt <= Date.now()
}

// ─── Backend API helpers ────────────────────────────────────
// For domain CRUD (projects, chat sessions, etc.) use `useDomainActions()`.
// This `api` object is for non-domain endpoints (billing, analytics, etc.)
// that aren't covered by the domain stores. They use the SDK HttpClient
// available via `useDomainHttp()`.

export type ProjectVisibility = 'workspace' | 'restricted'

export interface WorkspaceDeletionBillingSubscription {
  /** Which row it came from: the plan, a capacity add-on, a course, a pack. */
  kind: 'plan' | 'instance' | 'course' | 'marketplace'
  /** Human label, e.g. "Business plan" or "Instance add-on (large)". */
  label: string
  planId: string | null
  seats: number | null
  billingInterval: 'monthly' | 'annual' | null
  status: string
  /** ISO timestamp of the next renewal, when the row knows it. */
  currentPeriodEnd: string | null
  cancelAtPeriodEnd: boolean
  stripeSubscriptionId: string
}

/**
 * The paid plans a delete cancels (SHO-688). A workspace on a paid plan must be
 * told, before it confirms, that deleting cancels the plan now and refunds
 * nothing automatically.
 */
export interface WorkspaceDeletionBillingPreview {
  subscriptions: WorkspaceDeletionBillingSubscription[]
  /** False on a desktop with no Stripe key: the delete is refused (409). */
  stripeConfigured: boolean
}

/**
 * `GET /api/workspaces/:id/deletion-preview` payload — exactly what a delete
 * removes, so the confirm dialog can list the directories instead of warning
 * vaguely that "all data" goes away.
 */
export interface WorkspaceDeletionPreview {
  workspaceId: string
  workspaceName: string
  projects: Array<{
    id: string
    name: string
    /** App-owned directory, or null for a folder-linked project. */
    path: string | null
    sizeBytes: number | null
    folderLinked: boolean
    /** The user's own folder; never deleted. */
    folderPath: string | null
  }>
  removedDirs: string[]
  channelCount: number
  boardCount: number
  chatCount: number
  /** `totalBytes` includes this: media in the workspace's project buckets. */
  bucketBytes: number
  totalBytes: number | null
  /** Live Stripe subscriptions a delete cancels. Empty on the free tier. */
  billing: WorkspaceDeletionBillingPreview
}

/** `GET /api/workspaces/:id/permissions` payload. */
export interface WorkspacePermissionsData {
  workspaceId: string
  role: WorkspaceRole | null
  isSuperAdmin: boolean
  permissions: Permission[]
  /** Who may invite (SHO-454): `members` (any Editor) or `admins`. */
  invitePolicy?: 'members' | 'admins'
  /** The one boolean every invite entry point gates on. */
  canInvite?: boolean
}

/** A workspace join link (`/api/invite-links`), as the invite dialog reads it. */
export interface WorkspaceInviteLink {
  id: string
  token: string
  role: 'owner' | 'admin' | 'member' | 'viewer'
  workspaceId: string | null
  projectId: string | null
  enabled: boolean
  expiresAt: string | null
  useCount: number
  createdBy: string
  createdAt: string
}

/** `GET /api/projects/:id/permissions` payload. */
export interface ProjectPermissionsData {
  projectId: string
  workspaceId: string
  visibility: ProjectVisibility
  workspaceRole: WorkspaceRole | null
  projectRole: ProjectRole | null
  isGuest: boolean
  isSuperAdmin: boolean
  permissions: Permission[]
}

export interface ProjectAccessUser {
  id: string
  name: string | null
  email: string | null
  image: string | null
}

export interface ProjectMemberEntry {
  id: string
  userId: string
  role: ProjectRole
  isGuest: boolean
  user: ProjectAccessUser
}

export interface ProjectWorkspaceAccessEntry {
  userId: string
  workspaceRole: WorkspaceRole
  effectiveRole: ProjectRole | null
  user: ProjectAccessUser
}

export interface ProjectInvitationEntry {
  id: string
  email: string
  role: ProjectRole
  expiresAt: string
  createdAt: string
}

/** `GET /api/projects/:id/members` payload. */
export interface ProjectMembersData {
  visibility: ProjectVisibility
  members: ProjectMemberEntry[]
  workspaceMembers: ProjectWorkspaceAccessEntry[]
  invitations: ProjectInvitationEntry[]
}

/** Where a new cloud user chose to start (mirror of `ONBOARDING_INTENTS` in apps/api/src/routes/local-user.ts). */
export type OnboardingIntent = 'personal' | 'team'

/** `GET /api/me/getting-started` — drives the in-app Get started checklist. */
export interface GettingStartedProgress {
  sentFirstMessage: boolean
  createdProject: boolean
  installedAgent: boolean
  connectedIntegration: boolean
  invitedTeammate: boolean
}

/** An assignable admin permission scope (mirror of apps/api/src/lib/admin-scopes.ts). */
export interface AdminScopeDef {
  id: string
  label: string
  description: string
}

export interface MemberModelInsight {
  model: string
  provider: string
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  spendUsd: number
}

export interface MemberDailyInsight {
  date: string
  requests: number
  totalTokens: number
  spendUsd: number
  linesAdded: number
  linesRemoved: number
}

export interface MemberInsight {
  userId: string
  userName: string | null
  userEmail: string
  userImage: string | null
  plansCreated: number
  filesEdited: number
  linesAdded: number
  linesRemoved: number
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  spendUsd: number
  lastActiveAt: string | null
  models: MemberModelInsight[]
  daily: MemberDailyInsight[]
}

export interface MemberInsightsData {
  rows: MemberInsight[]
  total: number
}

// Aliased (not retyped) from `@shogo/shared-app`, the single definition of
// the universal workspace-agent primitives shared with any other client
// (web, desktop) that grows a companion surface. See that package's
// `workspace-agent/types.ts` for the field-level docs. Kept under their
// original `Personal*` names here so the many existing mobile call sites
// (`PersonalGoalsScreen`, `PersonalHomeScreen`, `PersonalActivityScreen`, …)
// don't need to change.
import type {
  GoalStatus as SharedGoalStatus,
  GoalEventKind as SharedGoalEventKind,
  WorkspaceAgentProfile as SharedWorkspaceAgentProfile,
  Goal as SharedGoal,
  WorkspaceActivityItem as SharedWorkspaceActivityItem,
  WorkspaceActiveChat as SharedWorkspaceActiveChat,
  GoalEventRecord as SharedGoalEventRecord,
  GoalPlanStep as SharedGoalPlanStep,
  GoalDeliverable as SharedGoalDeliverable,
  AgentTaskSummary as SharedAgentTaskSummary,
  WorkspaceActiveChatPeek as SharedActiveChatPeek,
} from '@shogo/shared-app'

export type PersonalGoalStatus = SharedGoalStatus
export type PersonalGoalEventKind = SharedGoalEventKind
export type PersonalAgentProfile = SharedWorkspaceAgentProfile
export type PersonalGoal = SharedGoal
export type PersonalWorkspaceActivity = SharedWorkspaceActivityItem
export type ActiveChatTurn = SharedWorkspaceActiveChat
export type PersonalGoalEvent = SharedGoalEventRecord
export type PersonalGoalPlanStep = SharedGoalPlanStep
export type PersonalGoalDeliverable = SharedGoalDeliverable
export type PersonalAgentTaskSummary = SharedAgentTaskSummary
export type ActiveChatPeek = SharedActiveChatPeek

/** A marketplace creator's admin stats: marketplace metrics + platform spend. */
export interface AdminCreatorStat {
  userId: string
  displayName: string
  name: string | null
  email: string
  creatorTier: string
  reputationScore: number
  verified: boolean
  totalAgentsPublished: number
  totalInstalls: number
  averageAgentRating: number
  totalVersionsShipped: number
  followerCount: number
  totalEarningsUsd: number
  pendingPayoutUsd: number
  totalPaidOutUsd: number
  spendUsd: number
}

/** A creator's published marketplace listing, summarized for the profile view. */
export interface AdminCreatorListing {
  id: string
  title: string
  slug: string
  status: string
  pricingModel: string
  installCount: number
  averageRating: number
  reviewCount: number
  currentVersion: string
  publishedAt: string | null
}

/** Affiliate-program 360 for a creator who also enrolled as an affiliate. */
export type ContentProgramStatus = 'none' | 'pending' | 'approved' | 'rejected'

export interface AdminCreatorAffiliate {
  /** Affiliate row id — needed for admin content-approval + payout actions. */
  id: string
  code: string
  status: string
  commissionRateBps: number | null
  contentCpmCents: number | null
  /** Per-creator per-video lifetime earnings cap in cents (null = no/platform cap). */
  contentPerVideoCapCents: number | null
  totalEarningsUsd: number
  pendingPayoutUsd: number
  totalPaidOutUsd: number
  /** Approved, unpaid commissions an admin can release right now, in USD. */
  payableUsd: number
  /** Stripe Connect payout state: not_setup | pending_verification | verified. */
  payoutStatus: string
  /** Video-creator (content CPM) program application gate. */
  contentProgramStatus: ContentProgramStatus
  contentAppliedAt: string | null
  contentReviewedAt: string | null
  contentReviewedBy: string | null
  contentRejectionReason: string | null
  referralCount: number
  downlineCount: number
  referralEarningsUsd: number
  contentEarningsUsd: number
  /** Connected Instagram / TikTok handles for the content-CPM program. */
  socialAccounts: AdminCreatorSocialAccount[]
}

/** A connected social handle on a creator's affiliate (content-CPM). */
export interface AdminCreatorSocialAccount {
  id: string
  platform: string
  handle: string
  verificationStatus: string
  verifiedAt: string | null
  lastPolledAt: string | null
  lastError: string | null
  createdAt: string
}

/** A creator/affiliate owed an approved-but-unpaid balance (admin queue). */
export interface AdminAffiliateOwed {
  affiliateId: string
  userId: string
  code: string
  email: string | null
  name: string | null
  payoutStatus: string
  /** True when Stripe Connect is set up + verified (payout can execute now). */
  payoutReady: boolean
  owedCents: number
}

/** Full per-creator profile returned by GET /api/admin/creators/:userId. */
export interface AdminCreatorDetail extends AdminCreatorStat {
  bio: string | null
  avatarUrl: string | null
  websiteUrl: string | null
  createdAt: string
  badges: { badgeType: string; earnedAt: string }[]
  listings: AdminCreatorListing[]
  affiliate: AdminCreatorAffiliate | null
}

/**
 * What every checkout route answers with (SHO-709). `sessionId` is the Stripe
 * Checkout session — the id the server's Conversions API `InitiateCheckout` and
 * the browser's pixel event share, and the anchor for the later
 * `TrialStart`/`Purchase`. A route that returns no `url` created no session, and
 * the client fires no `InitiateCheckout`.
 */
export interface CheckoutSessionResponse {
  url?: string
  sessionId?: string
  /** The offer the session was created for (`basic_intro`, `india_intro`). */
  offer?: string
  /** ISO currency the session charges in (`INR` for the India offer). */
  currency?: string
  /** The first period's price, in `currency`'s own unit (₹99). */
  amount?: number
}

export interface CheckoutParams {
  workspaceId: string
  planId: string
  /** Seat count. Basic = 1, Pro/Business >= 1. Defaults to 1 when omitted. */
  seats?: number
  billingInterval: 'monthly' | 'annual'
  userEmail?: string
  referralId?: string
  successUrl?: string
  cancelUrl?: string
  /**
   * Three-state (SHO-692): omit it and the server starts the 7-day trial when
   * the buyer is eligible and the seats fit the trial cap, otherwise a paid
   * checkout. `true` is an explicit request (above the cap that is a 400), and
   * `false` is the explicit "or pay now".
   */
  trial?: boolean
  /**
   * An intro offer, which replaces the trial with a real, cheap first period:
   * `basic_intro` ($3/mo for 3 months) or `india_intro` (₹99 first month, then
   * ₹699/mo, sold in India only). The server checks eligibility, forces
   * monthly/one seat and owns the price and currency.
   */
  offer?: 'basic_intro' | 'india_intro'
  /**
   * Which CTA opened this checkout (SHO-727), so the session records it and the
   * offer report can split opens and payments by entry point. Whitelisted
   * server-side; an unknown value is dropped rather than rejected.
   */
  entry?: 'billing_basic' | 'billing_deeplink' | 'chat_usage_notice' | 'trial_offer_card' | 'sidebar'
}

/**
 * `POST /api/billing/checkout` body for the $99 Solo Founder offer (SHO-428).
 * Same route as a plan checkout, but the server owns plan, seats, interval,
 * the course line and the first-year discount, so none of them are sent.
 */
export interface SoloFounderCheckoutParams {
  workspaceId: string
  offer: 'solo_founder'
  /** Buyer's own Stripe promotion code, instead of the default $78 coupon. */
  promoCode?: string
  userEmail?: string
  referralId?: string
  successUrl?: string
  cancelUrl?: string
}

/** `GET /api/billing/solo-founder` — what the Billing panel shows for the offer. */
export interface SoloFounderState {
  ok: boolean
  offer: 'solo_founder'
  pricing: {
    businessAnnualUsd: number
    courseUsd: number
    firstYearDiscountUsd: number
    firstYearUsd: number
    renewalUsd: number
    overageCapUsd: number
  }
  enrolled: boolean
  /** Enrollment status: 'active' once paid, 'rejected_prepaid' when refused. */
  status: string | null
  /** Pack install: 'pending' | 'installing' | 'installed' | 'failed'. */
  installStatus: string | null
  installError: string | null
  courseBoardId: string | null
  courseChannelId: string | null
  totalLessons: number
  completedLessons: string[]
  completedAt: string | null
  eligibility:
    | { eligible: true }
    | { eligible: false; code: 'offer_not_eligible' | 'already_enrolled' | 'risk_review'; reason: string }
}

export interface WorkspaceCheckoutParams {
  workspaceName: string
  planId: string
  seats?: number
  billingInterval: 'monthly' | 'annual'
  userId: string
  userEmail?: string
  referralId?: string
  successUrl?: string
  cancelUrl?: string
  /**
   * Three-state (SHO-692): omit it and the new workspace starts on the 7-day
   * trial when the buyer is eligible and the seats fit the trial cap. `true` is
   * an explicit request, `false` the "or pay now".
   */
  trial?: boolean
}

export interface ChildWorkspaceSummary {
  id: string
  name: string
  slug: string
  description?: string | null
  createdAt: string
  memberCount: number
  usageThisMonthUsd: number
}

export interface WorkspaceChildrenResponse {
  ok: boolean
  parent: { id: string; name: string; slug: string; plan: string }
  pooledWindows?: unknown
  children: ChildWorkspaceSummary[]
}

export type TrainingDataMode = 'default' | 'enabled' | 'disabled'

export interface WorkspaceSettingsUpdate {
  name?: string
  description?: string
  trainingDataMode?: TrainingDataMode
}

export type AgentTaskStatus = 'draft' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export interface AgentTask {
  id: string
  userId: string
  workspaceId: string
  projectId: string | null
  projectName: string | null
  chatSessionId: string | null
  title: string
  notes: string | null
  dueAt: string | null
  status: AgentTaskStatus
  currentStep: string | null
  resultSummary: string | null
  errorMessage: string | null
  queuedAt: string | null
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

export interface RegionalCurrencyInfo {
  code: string
  symbol: string
  name: string
  symbolPosition: 'prefix' | 'suffix'
  decimalPlaces: number
}

export interface RegionalPricingResponse {
  country: string
  currency: RegionalCurrencyInfo
  rate: number
  plans: Record<string, { monthly: number; annual: number }>
  /**
   * Country-driven copy to show before Checkout (SHO-709). Absent from an API
   * that predates it, so read it defensively.
   */
  notices?: {
    /** India's recurring-card warning, or null where there is none. */
    recurringCardWarning: string | null
  }
  /**
   * The paid intro offers this country may buy, priced in its own currency
   * (SHO-709 follow-up). Empty for a country with none — the app renders an
   * offer page from this, never from a hardcoded price.
   */
  offers?: RegionalIntroOffer[]
}

/** One country-scoped intro offer, as `GET /api/billing/regional-pricing` sends it. */
export interface RegionalIntroOffer {
  /** `metadata.offer` the checkout must send back. */
  key: 'basic_intro' | 'india_intro'
  plan: string
  /** ISO currency of `amount`/`renewalAmount` (`INR`). */
  currency: string
  /** First-period price, in `currency`'s own unit. */
  amount: number
  /** Price after the intro period. */
  renewalAmount: number
  /** Months the intro price covers. */
  months: number
  /** Every intro offer charges today; none starts a trial. */
  noTrial: boolean
  /** The disclosure Checkout prints under the pay button. */
  disclosure: string
}

/** A sanitized Stripe invoice row returned by `GET /api/billing/invoices`. */
export interface BillingInvoice {
  id: string
  number: string | null
  status: string | null
  /** Decimal dollars (Stripe cents / 100). */
  total: number
  amountPaid: number
  amountDue: number
  currency: string
  /** Epoch milliseconds, or null. */
  created: number | null
  periodStart: number | null
  periodEnd: number | null
  hostedInvoiceUrl: string | null
  invoicePdf: string | null
  description: string | null
  /** Tax included in `total`, when Stripe reports it. */
  tax?: number | null
  /** `total` before tax, when Stripe reports it. */
  totalExcludingTax?: number | null
  lines: { description: string | null; amount: number }[]
}

/**
 * `POST /api/billing/change-plan/preview` — what a plan change costs before the
 * customer confirms it (SHO-451).
 */
export interface PlanChangePreview {
  planId: string
  billingInterval: 'monthly' | 'annual'
  seats: number
  /** Recurring amount the workspace pays today. */
  currentPriceUsd: number
  /** Recurring amount after the change. */
  newPriceUsd: number
  /** Charged today for the proration. */
  prorationUsd: number
  /** ISO timestamp the change takes effect. */
  effectiveAt: string
  /** What the next renewal will be. */
  nextInvoiceUsd: number
  /** Unix seconds the preview was computed at; sent back on apply. */
  prorationDate: number
}

/** `POST /api/billing/change-plan` result. */
export interface PlanChangeResult {
  ok: true
  planId: string
  billingInterval: 'monthly' | 'annual'
  seats: number
  status: string
  currentPeriodEnd: string | null
}

/** One DNS record a user must add to point a custom domain at their app. */
export interface CustomDomainInstruction {
  type: 'CNAME' | 'TXT'
  name: string
  value: string
  purpose: 'routing' | 'ssl-validation' | 'ownership-verification'
}

/** Coarse, user-facing provisioning stage (mirrors the API's `CustomDomainStage`). */
export type CustomDomainStage =
  | 'awaiting_dns'
  | 'validating'
  | 'issuing'
  | 'active'
  | 'failed'
  | 'stalled'

/** Per-record SSL DV validation status for the panel's ✓/… ticks. */
export interface CustomDomainValidationRecord {
  name: string
  value: string
  /** `pending` | `processing` | `active` | ... */
  status: string
}

/** Server-side DNS verdict for the customer's routing + DCV records. */
export interface CustomDomainDnsCheck {
  cname: 'ok' | 'wrong' | 'missing'
  txt: 'ok' | 'partial' | 'missing'
  ok: boolean
  cnameTarget?: string
  txtFound: number
  txtExpected: number
  checkedAt: number
}

export interface CustomDomain {
  id: string
  hostname: string
  status: 'pending' | 'verifying' | 'active' | 'failed'
  sslStatus?: string
  error?: string
  verifiedAt?: number
  /** DNS records still required (returned on add + verify). */
  instructions?: CustomDomainInstruction[]
  /** Links an apex domain to its `www` companion (undefined for standalone). */
  groupId?: string
  /** True when this is the canonical hostname of its group; the other
   *  variant 308-redirects to it. Standalone domains are always primary. */
  primary?: boolean
  /** Hostname visitors are redirected to (the group's primary). Equals
   *  `hostname` for a standalone/primary domain. */
  canonicalHostname?: string
  /** Coarse lifecycle stage for the status timeline. */
  stage?: CustomDomainStage
  /** Human-readable explanation of what's happening right now. */
  message?: string
  /** Per-record SSL DV validation state (drives green/amber ticks). */
  validation?: CustomDomainValidationRecord[]
  /** Latest server-side DNS check (CNAME + `_acme-challenge` TXT). */
  dns?: CustomDomainDnsCheck
  /** Issuing CA slug (`google` | `lets_encrypt` | `ssl_com`). */
  certAuthority?: string
  /** Friendly CA name for display (e.g. "SSL.com"). */
  certAuthorityLabel?: string
  /** When the domain was first added (epoch ms). */
  createdAt?: number
  /** When status was last reconciled with Cloudflare (epoch ms). */
  lastCheckedAt?: number
  /** When issuance was last re-triggered (epoch ms). */
  lastRetriggerAt?: number
  /** How many times issuance has been re-triggered. */
  retriggerCount?: number
  /** Server-computed: is the manual "Retrigger" button currently allowed? */
  canRetrigger?: boolean
  /** ms the user must wait before a (re)trigger is allowed (cooldown / age). */
  retriggerCooldownMs?: number
}

export interface CustomDomainsResponse {
  /** Whether Cloudflare for SaaS is configured on this deployment. */
  enabled: boolean
  /** False when the project has no live publish — domains can't serve yet. */
  published?: boolean
  /** CNAME target the user points their domain at (when enabled). */
  fallbackOrigin?: string
  domains: CustomDomain[]
}

/** ─── Native release (App Store / Google Play) ─────────────
 *  Mirrors `apps/api/src/services/native-release/`. The `mode` decides what the
 *  settings page asks for: `cloud` needs nothing from the user, `byok` needs an
 *  Expo token, `relay` runs the build from their own machine. */

export type NativeReleaseMode = 'cloud' | 'byok' | 'relay'

/** The project's store app mapping (`NativeApp`). */
export interface NativeApp {
  id: string
  projectId: string
  bundleIdentifier: string | null
  androidPackage: string | null
  ascAppId: string | null
  easAppId: string | null
  /** Set once we have sent the ids to Expo; after that they cannot be renamed. */
  idsLockedAt: string | null
}

export type NativeCredentialKind =
  | 'asc_api_key'
  | 'play_service_account'
  | 'android_keystore'
  | 'expo_token'

/** A stored credential — never the secret, only a mask of what identifies it. */
export interface NativeCredential {
  kind: NativeCredentialKind
  maskedHint: string
  validatedAt: string | null
}

export interface NativeBuildRow {
  id: string
  platform: string
  purpose: string
  status: string
  resourceClass: string | null
  submissionStatus: string | null
  meterStatus: string | null
  error: string | null
}

export interface NativeReleaseRow {
  id: string
  kind: 'build' | 'update'
  track: string
  status: string
  step: string | null
  mode: string
  platforms: string[]
  testOutcome: string | null
  error: string | null
  createdAt: string
  builds: NativeBuildRow[]
}

/** Content-sync state for a cloud-linked project (header pill). Mirrors
 *  `CloudSyncStatus` in `apps/api/src/lib/runtime/cloud-content-sync.ts`. */
export type CloudSyncState =
  | 'idle'
  | 'pulling'
  | 'watching'
  | 'pushing'
  | 'error'
  | 'offline'

export interface CloudSyncStatusDTO {
  projectId: string
  state: CloudSyncState
  mode?: 'git' | 'files'
  lastError?: string
  lastPushAt?: number
  lastPushCommit?: string
  conflictWarning?: string
  updatedAt: number
}

/** Safe desktop Remote-SSH host metadata. Private key material is never returned. */
export interface RemoteHost {
  id?: string
  label: string
  sshTarget: string
  port?: number
  identityFile?: string
  platform?: string
  lastConnectedAt?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  source?: 'saved' | 'ssh-config'
  alias?: string
  hostName?: string
  user?: string
}

export interface RemoteHostStatus {
  host: RemoteHost
  connected: boolean
  state: 'connected' | 'connecting' | 'disconnected' | string
  platform: string | null
  runtime: Array<{
    projectId: string
    name?: string
    status: string
    agentPort?: number
  }>
}

export interface RemoteDirectoryEntry {
  name: string
  path: string
}

export interface RemoteAskpassPrompt {
  pending: boolean
  prompt?: string
  createdAt?: number
}

export interface WorkspaceTrigger {
  id: string
  name: string
  enabled: boolean
  eventType: string
  source: 'shogo' | 'composio' | string
  target: 'agent' | 'project' | 'webhook' | string
  targetProjectId?: string | null
  targetMode?: string | null
  webhookUrl?: string | null
  ownerUserId?: string | null
  ownerKind: 'user' | 'app' | string
  installId?: string | null
  /** Whose accounts a project agent may use when this fires. */
  actsAs?: 'subscriber' | 'actor' | 'nobody' | string
  actorIdPath?: string | null
  actorEmailPath?: string | null
  trustActorEmail?: boolean
  consecutiveFailures: number
  lastDeliveredAt?: string | null
  lastError?: string | null
  createdAt: string
}

export interface TriggerDelivery {
  id: string
  status: 'pending' | 'running' | 'ok' | 'failed' | 'dead' | 'skipped' | string
  attempts: number
  responseStatus?: number | null
  error?: string | null
  summary?: string | null
  createdAt: string
  updatedAt: string
  event?: { id: string; type: string; occurredAt: string; source: string }
}

export interface WorkspaceAppGrant {
  id: string
  installId: string
  status: 'active' | 'revoked' | string
  version: string
  grantedScopes: string[]
  grantedToolkits: string[]
  pendingScopes: string[]
  pendingVersion?: string | null
  hasToken: boolean
  createdAt: string
  revokedAt?: string | null
  app: { slug: string; title: string; iconUrl: string | null } | null
  projectId: string | null
  installStatus: string | null
  grantedBy: { id: string; name: string } | null
}

export interface AppConsentRequest {
  version: string
  scopes: Array<{ scope: string; description: string }>
  optionalScopes: Array<{ scope: string; description: string }>
  requiredToolkits: string[]
  events: Array<{ type: string; target: string; name?: string }>
}

function throwIfBetterAuthErrorPayload(data: unknown): void {
  if (!data || typeof data !== 'object') return
  const err = (data as { error?: { message?: unknown } | null }).error
  if (err && typeof err === 'object' && err !== null && 'message' in err && err.message) {
    throw new Error(String(err.message))
  }
}

// ─── Published environments (SHO-308) ─────────────────────────

/**
 * The answer to POST /publish and /republish: the publish was accepted and is
 * running server-side (SHO-542). `status` is the publish status it starts at —
 * follow `getPublishState` for the outcome rather than the response.
 */
export interface PublishAccepted {
  accepted: boolean
  status: string
  subdomain?: string
  url?: string
  environment?: 'production' | 'staging'
}

export type PublishedSize = 's' | 'm' | 'l'

export interface PublishedScaleSettings {
  minReplicas: number
  maxReplicas: number
  size: PublishedSize
}

export interface PublishedPlanCaps {
  plan: string
  /** null = unlimited */
  maxReplicas: number | null
  sizes: PublishedSize[]
  staging: boolean
}

export interface PublishedEnvironmentStatus {
  environment: {
    id: string
    name: string
    subdomain: string
    url: string
    scale: PublishedScaleSettings
    dbProvider: string | null
    dbName: string | null
  }
  replicas: { ready: number; total: number; desired: number | null }
  revision: string | null
  pods: Array<{
    name: string
    phase: string
    ready: boolean
    restarts: number
    startedAt: string | null
    revision: string | null
  }>
  currentDeployment: {
    id: string
    commitSha: string
    imageRef: string
    imageDigest: string | null
    createdAt: string
  } | null
}

export interface PublishedEnvironmentMetrics {
  environment: string
  since: string
  requests: number
  errors5xx: number
  p95Ms: number | null
  podSeconds: number
  billedUsd: number
  unbilledUsd: number
  monthToDateUsd: number
  projectionUsd: number
}

/** `GET/PUT /api/projects/:id/disk` and `/api/workspaces/:id/disk` (SHO-349, SHO-401). */
export interface ProjectDiskState {
  /** What the project asked for; null = never set (fleet default). */
  requestedGiB: number | null
  /** The size in force, clamped to the ceiling. */
  effectiveGiB: number
  defaultGiB: number
  /** GiB this tier includes before the paid add-on. */
  includedGiB: number
  /** Largest size this workspace may ask for (200 when it can buy the add-on). */
  maxGiB: number
  /** GiB above the tier's included amount — the part that is billed. */
  addonGiB: number
  /** USD per GiB-month for the add-on. */
  pricePerGiBMonthUsd: number
  /** Monthly price of the current add-on GiB. */
  addonMonthlyUsd: number
  canIncrease: boolean
  reason?: 'plan_ceiling' | 'plan_required'
  /** True when this workspace may buy disk above what its tier includes. */
  canBuyAddon: boolean
  /** Why not, when `canBuyAddon` is false. */
  buyBlockedReason?: 'plan_required' | 'usage_limit_reached'
  /** Live usage from the guest; null while the project isn't running. */
  usage: { usedBytes: number; totalBytes: number; measuredAt: string } | null
  substrate: 'metal' | 'knative' | 'local'
  /** Auto-grow a drive at 90% full (SHO-697), set per workspace. */
  autoGrow: boolean
  /** Optional cap on auto-grow, in GiB; null = the tier ceiling. */
  autoGrowMaxGiB: number | null
  /** When auto-grow last raised this drive; null when it never has. */
  lastGrewAt: string | null
  /** The workspace whose wallet pays, when it is not the drive's owner. */
  billedTo: { workspaceId: string; name: string | null } | null
  /** The workspace that owns this drive. */
  workspaceId: string | null
}

/**
 * A disk-size PUT's answer.
 *
 * `growError` is a live grow that FAILED — the guest did not grow, or the
 * drive file was missing — and `pending: 'next_open'` means nothing was live to
 * grow, so the saved size applies the next time it opens. Neither is a plain
 * success, and Settings must say which one happened (SHO-701).
 */
export interface DiskGrowResponse extends ProjectDiskState {
  growError?: string
  pending?: 'next_open'
}

/** `GET/PUT /api/projects/:id/machine` (Settings → Machine). */
export type MachineSizeId = 'standard' | 'medium' | 'large' | 'xlarge'
export interface ProjectMachineState {
  current: { id: MachineSizeId | 'custom'; label: string; vcpus: number; memMiB: number }
  options: Array<{
    id: MachineSizeId
    label: string
    vcpus: number
    memMiB: number
    /** USD for one active hour of this size, from the platform's VM pricing. */
    hourlyUsd: number
  }>
  instanceSize: string
  substrate: 'metal' | 'knative' | 'local'
  running: boolean
  canChange: boolean
  canRestart: boolean
}

export interface RecentAgentChat {
  chatSessionId: string
  title: string
  projectId: string | null
  agentKey: string
  agentName: string | null
  lastActiveAt: string
  preview: string | null
  /** The person pinned this chat, so it leads the list. */
  isPinned: boolean
  /** A turn is running in it right now. */
  running: boolean
}

export const api = {
  /** POST /api/users/me/attribution (after signup; session cookie / token via HttpClient). */
  async postSignupAttribution(http: HttpClient, body: Record<string, unknown>) {
    await http.post('/api/users/me/attribution', body)
  },

  /** POST /api/users/me/funnel-claim — credit a signed-in account to the funnel run it claimed. */
  async postFunnelClaim(http: HttpClient, body: { funnel: string; runId: string; phDid?: string }) {
    await http.post('/api/users/me/funnel-claim', body)
  },

  /** Better Auth: POST .../api/auth/request-password-reset */
  async authRequestPasswordReset(http: HttpClient, params: { email: string; redirectTo: string }) {
    const res = await http.authRequest<unknown>('/request-password-reset', {
      method: 'POST',
      body: params,
    })
    throwIfBetterAuthErrorPayload(res.data)
  },

  /** Better Auth: POST .../api/auth/reset-password */
  async authResetPassword(http: HttpClient, params: { newPassword: string; token: string }) {
    const res = await http.authRequest<unknown>('/reset-password', {
      method: 'POST',
      body: params,
    })
    throwIfBetterAuthErrorPayload(res.data)
  },

  async createCheckoutSession(http: HttpClient, params: CheckoutParams) {
    const res = await http.post<CheckoutSessionResponse>('/api/billing/checkout', params)
    return res.data
  },

  /** Start the $99 Solo Founder checkout. Server answers with a Checkout URL. */
  async createSoloFounderCheckout(http: HttpClient, params: SoloFounderCheckoutParams) {
    const res = await http.post<CheckoutSessionResponse>('/api/billing/checkout', params)
    return res.data
  },

  /** The Solo Founder offer's state for this workspace (also retries a lost install). */
  async getSoloFounderState(http: HttpClient, workspaceId: string) {
    const res = await http.get<SoloFounderState>(
      `/api/billing/solo-founder?workspaceId=${encodeURIComponent(workspaceId)}`
    )
    return res.data
  },

  async createWorkspaceCheckout(http: HttpClient, params: WorkspaceCheckoutParams) {
    const res = await http.post<CheckoutSessionResponse>('/api/billing/workspace-checkout', params)
    return res.data
  },

  async getWorkspacePlans(http: HttpClient, workspaceIds: string[]) {
    const res = await http.get<{ ok?: boolean; plans?: Record<string, { planId: string; status: string | null; source?: 'subscription' | 'grant' | 'free'; canManageChildren?: boolean }> }>(
      `/api/billing/workspace-plan?workspaceIds=${workspaceIds.join(',')}`
    )
    return res.data?.plans ?? {}
  },

  /**
   * List the child workspaces pooling a parent (Business/Enterprise) workspace,
   * with per-child member count and month-to-date usage. Read-only; gated to
   * owners/admins/billing-admins of the parent server-side.
   */
  async getWorkspaceChildren(http: HttpClient, workspaceId: string) {
    const res = await http.get<WorkspaceChildrenResponse>(`/api/workspaces/${workspaceId}/children`)
    return res.data
  },

  /**
   * Create a free child workspace under a Business/Enterprise parent. The
   * server validates plan + admin eligibility, persists the parent link, and
   * creates the owner membership. Returns the created workspace.
   */
  async createChildWorkspace(
    http: HttpClient,
    params: { name: string; description?: string; parentWorkspaceId: string; ownerId: string },
  ) {
    type CreateChildWorkspaceResponse = {
      ok?: boolean
      data?: { id: string; name: string; slug: string }
      error?: { code?: string; message?: string }
    }
    let res: { data?: CreateChildWorkspaceResponse }
    try {
      res = await http.post<CreateChildWorkspaceResponse>('/api/workspaces', params)
    } catch (cause: any) {
      const apiError = cause?.details?.error
      if (apiError?.code) {
        const error = new Error(apiError.message ?? errorMessage(cause)) as Error & { code?: string }
        error.code = apiError.code
        throw error
      }
      throw cause
    }
    if (!res.data?.ok || !res.data.data) {
      const error = new Error(
        res.data?.error?.message ?? 'createChildWorkspace: workspace not created',
      ) as Error & { code?: string }
      error.code = res.data?.error?.code
      throw error
    }
    return res.data.data
  },

  async verifyCheckout(http: HttpClient, sessionId: string) {
    const res = await http.post<{ ok?: boolean; workspaceId?: string; planId?: string; seats?: number; billingInterval?: 'monthly' | 'annual'; amountPaid?: number; currency?: string; trialing?: boolean; offer?: string | null }>('/api/billing/verify-checkout', { sessionId })
    return res.data
  },

  async verifyAppleReceipt(http: HttpClient, params: {
    workspaceId: string
    productId: string
    transactionId: string
    transactionReceipt: string
    appAccountToken?: string
  }) {
    const res = await http.post<{ ok?: boolean; planId?: string; expiresAt?: string }>('/api/billing/ios/verify-receipt', params)
    return res.data
  },

  async createPortalSession(http: HttpClient, workspaceId: string, returnUrl?: string) {
    const res = await http.post<{ url?: string }>(
      `/api/billing/portal?workspaceId=${encodeURIComponent(workspaceId)}`,
      returnUrl ? { returnUrl } : {},
    )
    return res.data
  },

  /**
   * POST /api/billing/end-trial — end a free trial and pay now (SHO-422).
   * Owners and billing admins only. `status` is Stripe's subscription status
   * after the change; `latestInvoiceStatus` says whether the charge went
   * through (`paid`) or is still open (`open`/`draft`).
   */
  async endTrial(http: HttpClient, workspaceId: string) {
    const res = await http.post<{ ok?: boolean; status?: string; latestInvoiceStatus?: string | null }>(
      `/api/billing/end-trial?workspaceId=${encodeURIComponent(workspaceId)}`,
      {},
    )
    return res.data
  },

  /** GET /api/billing/invoices — recent Stripe invoices for the workspace. */
  async listInvoices(http: HttpClient, workspaceId: string, limit = 12) {
    const res = await http.get<{ ok?: boolean; invoices?: BillingInvoice[] }>(
      `/api/billing/invoices?workspaceId=${encodeURIComponent(workspaceId)}&limit=${limit}`,
    )
    return res.data?.invoices ?? []
  },

  /**
   * POST /api/billing/change-plan/preview — what a plan change costs before the
   * customer confirms it. Never opens a second Checkout.
   */
  async previewPlanChange(
    http: HttpClient,
    params: {
      workspaceId: string
      planId: string
      billingInterval: 'monthly' | 'annual'
      seats?: number
      localMode?: boolean
    },
  ) {
    const { localMode, ...body } = params
    const res = await http.post<PlanChangePreview & { ok?: boolean }>(
      `${billingApiBase(Boolean(localMode))}/change-plan/preview`,
      body,
    )
    return res.data
  },

  /**
   * POST /api/billing/change-plan — apply the change to the existing Stripe
   * subscription. `prorationDate` comes from the preview so the charge matches
   * what the customer was shown.
   */
  async changePlan(
    http: HttpClient,
    params: {
      workspaceId: string
      planId: string
      billingInterval: 'monthly' | 'annual'
      seats?: number
      prorationDate?: number
      localMode?: boolean
    },
  ) {
    const { localMode, ...body } = params
    const res = await http.post<PlanChangeResult>(
      `${billingApiBase(Boolean(localMode))}/change-plan`,
      body,
    )
    return res.data
  },

  /** POST /api/billing/cancel — cancel at period end; access runs to the end. */
  async cancelSubscription(http: HttpClient, workspaceId: string, localMode = false) {
    const res = await http.post<{ ok?: boolean; cancelAtPeriodEnd?: boolean; accessEndsAt?: string | null }>(
      `${billingApiBase(localMode)}/cancel`,
      { workspaceId },
    )
    return res.data
  },

  /** POST /api/billing/resume — undo a scheduled cancellation. */
  async resumeSubscription(http: HttpClient, workspaceId: string, localMode = false) {
    const res = await http.post<{ ok?: boolean; cancelAtPeriodEnd?: boolean; accessEndsAt?: string | null }>(
      `${billingApiBase(localMode)}/resume`,
      { workspaceId },
    )
    return res.data
  },

  /** GET /api/notifications/unread-count — unread inbox count for the bell badge. */
  async getUnreadNotificationCount(
    http: HttpClient,
    options: { excludeMobileTaskNotifications?: boolean } = {},
  ) {
    const query = options.excludeMobileTaskNotifications
      ? '?excludeMobileTaskNotifications=true'
      : ''
    const res = await http.get<{ ok?: boolean; count?: number }>(`/api/notifications/unread-count${query}`)
    return res.data?.count ?? 0
  },

  async registerMobilePushSubscription(http: HttpClient, body: { pushToken: string; platform: 'ios' | 'android'; agentTurns?: boolean }) {
    const res = await http.post<{ ok?: boolean; id?: string }>('/api/mobile-push-subscriptions', body)
    return res.data
  },

  /** Tells the server this iPhone's Live Activity tokens (see live-activity-tokens.ts). */
  async putLiveActivityTokens(
    http: HttpClient,
    body: { pushToken: string; activityToken?: string | null; pushToStartToken?: string | null },
  ) {
    const res = await http.patch<{ ok?: boolean }>('/api/mobile-push-subscriptions/live-activity', body)
    return res.data
  },

  /** Tells the server this iPhone's PushKit token; null routes huddle calls through ordinary alerts. */
  async putVoipToken(http: HttpClient, body: { pushToken: string; voipToken: string | null }) {
    const res = await http.put<{ ok?: boolean }>('/api/mobile-push-subscriptions/voip', body)
    return res.data
  },

  async unregisterMobilePushSubscription(http: HttpClient, pushToken: string) {
    const res = await http.delete<{ ok?: boolean }>('/api/mobile-push-subscriptions', { pushToken })
    return res.data
  },

  async sendAppInstallHeartbeat(http: HttpClient, body: {
    deviceId: string
    platform: 'ios' | 'android'
    appVersion?: string | null
    osVersion?: string | null
    deviceModel?: string | null
  }) {
    const res = await http.post<{ ok?: boolean; id?: string }>('/api/app-installs/heartbeat', body)
    return res.data
  },

  async listAgentTasksPage(
    http: HttpClient,
    params: { status?: string; projectId?: string; workspaceId?: string; limit?: number; before?: string; beforeId?: string } = {},
  ) {
    const query = new URLSearchParams()
    if (params.status) query.set('status', params.status)
    if (params.projectId) query.set('projectId', params.projectId)
    if (params.workspaceId) query.set('workspaceId', params.workspaceId)
    if (params.limit) query.set('limit', String(params.limit))
    if (params.before) query.set('before', params.before)
    if (params.beforeId) query.set('beforeId', params.beforeId)
    const suffix = query.toString() ? `?${query.toString()}` : ''
    const res = await http.get<{ ok?: boolean; items?: AgentTask[]; hasMore?: boolean }>(`/api/agent-tasks${suffix}`)
    return { items: res.data?.items ?? [], hasMore: res.data?.hasMore === true }
  },

  async listAgentTasks(http: HttpClient, params: { status?: string; projectId?: string; workspaceId?: string } = {}) {
    const { items } = await this.listAgentTasksPage(http, params)
    return items
  },

  async createAgentTask(
    http: HttpClient,
    body: { workspaceId: string; projectId?: string | null; title: string; notes?: string; dueAt?: string | null },
  ) {
    const res = await http.post<{ ok?: boolean; data?: AgentTask }>('/api/agent-tasks', body)
    if (!res.data?.data) throw new Error('Failed to create task')
    return res.data.data
  },

  async startAgentTask(http: HttpClient, taskId: string) {
    const res = await http.post<{ ok?: boolean; data?: AgentTask }>(`/api/agent-tasks/${encodeURIComponent(taskId)}/start`, {})
    if (!res.data?.data) throw new Error('Failed to start task')
    return res.data.data
  },

  async cancelAgentTask(http: HttpClient, taskId: string) {
    const res = await http.post<{ ok?: boolean; data?: AgentTask }>(`/api/agent-tasks/${encodeURIComponent(taskId)}/cancel`, {})
    if (!res.data?.data) throw new Error('Failed to cancel task')
    return res.data.data
  },

  async deleteAgentTask(http: HttpClient, taskId: string) {
    await http.delete<{ ok?: boolean }>(`/api/agent-tasks/${encodeURIComponent(taskId)}`)
  },

  async setUsageBasedPricing(
    http: HttpClient,
    workspaceId: string,
    params: { enabled: boolean; hardLimitUsd: number | null },
  ) {
    const res = await http.post<{
      ok: boolean
      overageEnabled?: boolean
      overageHardLimitUsd?: number | null
    }>(`/api/billing/usage-based-pricing`, {
      workspaceId,
      overageEnabled: params.enabled,
      overageHardLimitUsd: params.hardLimitUsd,
    })
    return res.data
  },

  async getRegionalPricing(http: HttpClient) {
    const res = await http.get<RegionalPricingResponse>('/api/billing/regional-pricing')
    return res.data
  },

  async createInstancePortal(http: HttpClient, workspaceId: string, returnUrl?: string) {
    const res = await http.post<{ url?: string }>(
      `/api/billing/instance-portal?workspaceId=${encodeURIComponent(workspaceId)}`,
      returnUrl ? { returnUrl } : {},
    )
    return res.data
  },

  async getWorkspaceInstance(http: HttpClient, workspaceId: string) {
    const res = await http.get<any>(`/api/workspaces/${workspaceId}/instance`)
    return res.data
  },

  /**
   * This period's metered VM compute (SHO-424). The server decides how much to
   * return: owners/admins get the per-project, per-size and per-state split, a
   * member gets the period total only. Instance sizes are no longer sold, so
   * this replaces the old size-purchase cards.
   */
  async getWorkspaceComputeUsage(http: HttpClient, workspaceId: string) {
    const res = await http.get<any>(`/api/workspaces/${workspaceId}/compute-usage`)
    return res.data
  },

  async getWorkspaceStorage(http: HttpClient, workspaceId: string) {
    const res = await http.get<any>(`/api/workspaces/${workspaceId}/storage`)
    return res.data
  },

  // ─── Workspace export / import ─────────────────────────────────
  /**
   * Absolute download URL for the whole-workspace archive (native streams this
   * with `downloadAsync`). Routed so a cloud workspace's archive goes through
   * the desktop relay, and kept query-free so the password never lands in a URL:
   * every option rides in `getWorkspaceExportHeaders`.
   */
  getWorkspaceExportUrl(workspaceId: string): string {
    const url = `${API_URL}/api/workspaces/${workspaceId}/export`
    return API_URL ? routeUrl(url, API_URL) : url
  },

  /**
   * Headers for a native archive download. `downloadAsync` cannot send a body,
   * so the export options and the auth cookie ride in headers instead.
   */
  getWorkspaceExportHeaders(
    options: { includeAllDms?: boolean; includeAttachments?: boolean; password?: string } = {},
  ): Record<string, string> {
    const headers: Record<string, string> = {}
    if (options.includeAllDms) headers['x-workspace-export-all-dms'] = 'true'
    if (options.includeAttachments === false) headers['x-workspace-export-attachments'] = 'false'
    if (options.password) headers['x-workspace-export-password'] = options.password
    const cookie = getNativeAuthCookie()
    if (cookie) headers.Cookie = cookie
    return headers
  },

  // ─── Desktop <-> cloud workspace move (SHO-246) ───────────────────

  /** Channels and projects the move picker offers. No file walk, so it is cheap. */
  async getWorkspaceMoveOptions(
    http: HttpClient,
    workspaceId: string,
    direction: 'desktop_to_cloud' | 'cloud_to_desktop' = 'desktop_to_cloud',
  ) {
    const res = await http.get<{
      conversations: Array<{ id: string; name: string; kind: string }>
      projects: Array<{ id: string; name: string }>
      /** The caller's own linked desktop (Settings → My Machines), if any. */
      desktop: { linked: boolean; name: string | null; lastSeenAt: string | null }
      /** Workspaces this move could land in — the ones the caller owns/admins (SHO-631). */
      targets: Array<{
        workspaceId: string
        name: string
        region: string | null
        usedBytes: number
        limitBytes: number | null
        kind: string
      }>
      /**
       * Why `targets` is empty, when it is empty because the lookup failed —
       * a desktop that is not signed in to Shogo Cloud, or a cloud that refused
       * the list. Null when the lookup ran and simply found nothing (SHO-682).
       */
      targetsError: { code: string; message: string } | null
    }>(
      `/api/workspace-moves/options?workspaceId=${encodeURIComponent(workspaceId)}&direction=${direction}`,
    )
    return res.data
  },

  /** What a move would carry. Walks project files, so it is not polled. */
  async planWorkspaceMove(
    http: HttpClient,
    input: {
      workspaceId: string
      direction: 'desktop_to_cloud' | 'cloud_to_desktop'
      selection: { mode: 'all' } | { mode: 'selected'; conversationIds: string[]; projectIds: string[] }
      targetKind?: 'cloud' | 'desktop'
      targetName?: string
      /** Land in a workspace the caller already has instead of a new one (SHO-631). */
      targetWorkspaceId?: string
    },
  ) {
    const res = await http.post<{ plan: any }>('/api/workspace-moves/plan', input)
    return res.data.plan
  },

  async createWorkspaceMove(
    http: HttpClient,
    input: {
      workspaceId: string
      direction: 'desktop_to_cloud' | 'cloud_to_desktop'
      selection: { mode: 'all' } | { mode: 'selected'; conversationIds: string[]; projectIds: string[] }
      targetKind?: 'cloud' | 'desktop'
      targetName?: string
      targetWorkspaceId?: string
    },
  ) {
    const res = await http.post<{ move: any; plan: any }>('/api/workspace-moves', input)
    return res.data
  },

  async getWorkspaceMove(http: HttpClient, moveId: string) {
    const res = await http.get<{ move: any }>(`/api/workspace-moves/${encodeURIComponent(moveId)}`)
    return res.data.move
  },

  async listWorkspaceMoves(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ moves: any[] }>(
      `/api/workspace-moves?workspaceId=${encodeURIComponent(workspaceId)}`,
    )
    return res.data.moves
  },

  async controlWorkspaceMove(http: HttpClient, moveId: string, action: 'pause' | 'resume' | 'cancel' | 'switch-over' | 'switch-back') {
    const res = await http.post<{ ok: boolean }>(
      `/api/workspace-moves/${encodeURIComponent(moveId)}/${action}`,
      {},
    )
    return res.data
  },

  /** Counts + bytes for the settings screen; never builds the archive. */
  async getWorkspaceExportEstimate(http: HttpClient, workspaceId: string) {
    const res = await http.get<{
      workspace: { id: string; name: string; kind: string }
      models: Array<{ model: string; rows: number }>
      projects: Array<{ id: string; name: string; files: number; bytes: number }>
      totals: { rows: number; files: number; bytes: number }
      warnings: string[]
      limits: { bytes: number }
    }>(`/api/workspaces/${workspaceId}/export/estimate`)
    return res.data
  },

  /**
   * Import a workspace archive (web). Native posts the same multipart body
   * through `fetch` in the settings section — this helper stays platform-neutral
   * by taking a `File`/`Blob` the caller already has.
   */
  async importWorkspaceArchive(
    file: Blob & { name?: string },
    options: { name?: string; password?: string; dryRun?: boolean } = {},
  ) {
    const form = new FormData()
    form.append('file', file, file.name || 'workspace.zip')
    if (options.name) form.append('name', options.name)
    if (options.password) form.append('password', options.password)
    if (options.dryRun) form.append('dryRun', 'true')

    const headers: Record<string, string> = {}
    const cookie = getNativeAuthCookie()
    if (cookie) headers.Cookie = cookie
    const res = await fetch(`${API_URL}/api/workspaces/import`, {
      method: 'POST',
      body: form,
      headers,
      credentials: Platform.OS === 'web' ? 'include' : 'omit',
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const error = (body as any)?.error
      throw new Error(
        typeof error === 'string'
          ? error
          : error?.message || `Import failed (${res.status})`,
      )
    }
    return body
  },

  async getWorkspaceMetrics(http: HttpClient, workspaceId: string, period = '24h') {
    const res = await http.get<any>(`/api/workspaces/${workspaceId}/metrics`, { period })
    return res.data
  },

  async getProjectAnalytics<T>(
    http: HttpClient,
    projectId: string,
    endpoint: string,
    period: string,
  ): Promise<T> {
    const res = await http.get<{ data: T }>(
      `/api/projects/${projectId}/analytics/${endpoint}`,
      { period },
    )
    return (res.data as any).data ?? res.data
  },

  async getWorkspaceAnalytics<T>(
    http: HttpClient,
    workspaceId: string,
    endpoint: string,
    params?: Record<string, string>,
  ): Promise<T> {
    const res = await http.get<{ data: T }>(
      `/api/workspaces/${workspaceId}/analytics/${endpoint}`,
      params,
    )
    return (res.data as any).data ?? res.data
  },

  /**
   * Build the absolute CSV download URL for a workspace's usage event log.
   * Filters mirror `analytics/usage-log` (period, userId, model). The route
   * sets `content-disposition: attachment` so the browser downloads it.
   *
   * Prefer `useUsageLogCsvUrl()` in components (`lib/usage-log-csv`).
   */
  getUsageLogCsvUrl(
    workspaceId: string,
    params: { period?: string; userId?: string; model?: string; limit?: number } = {},
  ): string {
    return usageLogCsvUrl({ workspaceId, params })
  },

  async getMyAnalytics<T>(
    http: HttpClient,
    endpoint: string,
    params?: Record<string, string>,
  ): Promise<T> {
    const res = await http.get<{ data: T }>(
      `/api/me/analytics/${endpoint}`,
      params,
    )
    return (res.data as any).data ?? res.data
  },

  // ─── Cost Analytics ───────────────────────────────────────

  async getWorkspaceCostAnalytics<T>(
    http: HttpClient,
    workspaceId: string,
    endpoint: string,
    params?: Record<string, string>,
  ): Promise<T> {
    const res = await http.get<{ data: T }>(
      `/api/workspaces/${workspaceId}/cost-analytics/${endpoint}`,
      params,
    )
    return (res.data as any).data ?? res.data
  },

  async postWorkspaceCostAnalytics<T>(
    http: HttpClient,
    workspaceId: string,
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const res = await http.post<{ data: T }>(
      `/api/workspaces/${workspaceId}/cost-analytics/${endpoint}`,
      body,
    )
    return (res.data as any).data ?? res.data
  },

  // ─── Sub-Agent Model Overrides (Phase 1: boss concern #2) ────
  // Lets the user override which model a built-in sub-agent uses, so the
  // optimizer's recommendations are actually applicable in one click.

  async listSubagentOverrides(
    http: HttpClient,
    workspaceId: string,
  ) {
    return await this.getWorkspaceCostAnalytics<Array<{
      id: string
      workspaceId: string
      projectId: string | null
      agentType: string
      model: string
      provider: string | null
      updatedBy: string | null
      createdAt: string
      updatedAt: string
    }>>(http, workspaceId, 'subagent-overrides')
  },

  async upsertSubagentOverride(
    http: HttpClient,
    workspaceId: string,
    body: {
      agentType: string
      model: string
      provider?: string | null
      projectId?: string | null
    },
  ) {
    const res = await http.post<{ data: any }>(
      `/api/workspaces/${workspaceId}/cost-analytics/subagent-overrides`,
      body,
    )
    return (res.data as any).data ?? res.data
  },

  async deleteSubagentOverride(
    http: HttpClient,
    workspaceId: string,
    agentType: string,
    projectId?: string | null,
  ) {
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
    await http.delete(
      `/api/workspaces/${workspaceId}/cost-analytics/subagent-overrides/${encodeURIComponent(agentType)}${qs}`,
    )
  },

  // ─── Agent Eval Sets (Phase 2: custom sub-agent recommendations) ────
  // Workspace-authored examples that let custom agent types get eval-backed
  // cost recommendations instead of relying on built-in eval suites only.

  async listAgentEvalSets(
    http: HttpClient,
    workspaceId: string,
    params?: { agentType?: string; projectId?: string | null; enabled?: boolean },
  ) {
    const query: Record<string, string> = {}
    if (params?.agentType) query.agentType = params.agentType
    if (params?.projectId !== undefined && params.projectId !== null) query.projectId = params.projectId
    if (params?.enabled !== undefined) query.enabled = String(params.enabled)
    return await this.getWorkspaceCostAnalytics<Array<{
      id: string
      workspaceId: string
      projectId: string | null
      agentType: string
      name: string
      description: string | null
      examples: unknown
      enabled: boolean
      createdBy: string | null
      createdAt: string
      updatedAt: string
    }>>(http, workspaceId, 'agent-eval-sets', query)
  },

  async upsertAgentEvalSet(
    http: HttpClient,
    workspaceId: string,
    body: {
      id?: string
      agentType: string
      name: string
      description?: string | null
      examples: unknown[]
      enabled?: boolean
      projectId?: string | null
    },
  ) {
    const res = await http.post<{ data: any }>(
      `/api/workspaces/${workspaceId}/cost-analytics/agent-eval-sets`,
      body,
    )
    return (res.data as any).data ?? res.data
  },

  async deleteAgentEvalSet(
    http: HttpClient,
    workspaceId: string,
    id: string,
  ) {
    await http.delete(
      `/api/workspaces/${workspaceId}/cost-analytics/agent-eval-sets/${encodeURIComponent(id)}`,
    )
  },

  // ─── Optimizer in Action (Phase 3.3) ─────────────────────────
  // Single-shot dataset for the report surface: which overrides have been
  // applied, what the before/after cost & quality looked like, eval pass-rates
  // per (agent, model), and any active shadow A/Bs. The "show this to the
  // boss" view leans on this endpoint.

  async getOptimizerInActionReport(
    http: HttpClient,
    workspaceId: string,
  ) {
    return await this.getWorkspaceCostAnalytics<{
      workspaceId: string
      generatedAt: string
      overrides: Array<{
        id: string
        agentType: string
        projectId: string | null
        fromModel: string | null
        toModel: string
        appliedAt: string
        updatedBy: string | null
        avgCostBefore: number | null
        avgCostAfter: number | null
        qualitySuccessBefore: number | null
        qualitySuccessAfter: number | null
        runsBefore: number
        runsAfter: number
      }>
      evalScores: Array<{
        agentType: string
        model: string
        suite: string
        passRate: number
        totalCases: number
        capturedAt: string
      }>
      experiments: Array<{
        id: string
        name: string
        agentType: string
        modelA: string
        modelB: string
        status: string
        expectedEndAt: string | null
        runsA: number
        runsB: number
        verdict: 'inconclusive' | 'A' | 'B' | 'tie'
        reasons: string[]
      }>
      monthlySavingsUSD: number
    }>(http, workspaceId, 'optimizer-in-action')
  },

  // ─── Publish ─────────────────────────────────────────────

  /** Workspace-drive size + live usage for a project (SHO-349, Settings → Disk). */
  async getProjectDisk(http: HttpClient, projectId: string) {
    const res = await http.get<ProjectDiskState>(`/api/projects/${projectId}/disk`)
    return res.data
  },

  /**
   * Ask for a bigger workspace drive. Saves immediately and grows a running VM;
   * errors carry the server's `error.message` (e.g. the plan ceiling).
   */
  async updateProjectDisk(http: HttpClient, projectId: string, sizeGiB: number) {
    const res = await http.put<DiskGrowResponse>(
      `/api/projects/${projectId}/disk`,
      { sizeGiB },
    )
    return res.data
  },

  /** Workspace-runtime drive size + live usage (SHO-401, Settings → Workspace → Disk). */
  async getWorkspaceDisk(http: HttpClient, workspaceId: string) {
    const res = await http.get<ProjectDiskState>(`/api/workspaces/${workspaceId}/disk`)
    return res.data
  },

  /** Ask for a bigger workspace-runtime drive. Errors carry the server's message. */
  async updateWorkspaceDisk(http: HttpClient, workspaceId: string, sizeGiB: number) {
    const res = await http.put<DiskGrowResponse>(
      `/api/workspaces/${workspaceId}/disk`,
      { sizeGiB },
    )
    return res.data
  },

  /**
   * Auto-grow settings for every drive in a workspace (SHO-697). Separate from
   * the size PUT so switching it never resends a size.
   */
  async updateWorkspaceDiskSettings(
    http: HttpClient,
    workspaceId: string,
    settings: { autoGrow?: boolean; autoGrowMaxGiB?: number | null },
  ) {
    const res = await http.put<DiskGrowResponse>(
      `/api/workspaces/${workspaceId}/disk`,
      settings,
    )
    return res.data
  },

  /** Machine size (vCPU + memory) for a project, Settings → Machine. */
  async getProjectMachine(http: HttpClient, projectId: string) {
    const res = await http.get<ProjectMachineState>(`/api/projects/${projectId}/machine`)
    return res.data
  },

  /**
   * Pick a machine size. `restartRequired` is true when the project is running
   * at the old size; errors carry the route's message (e.g. the plan needed).
   */
  async updateProjectMachine(http: HttpClient, projectId: string, size: MachineSizeId) {
    const res = await http.put<ProjectMachineState & { restartRequired?: boolean }>(
      `/api/projects/${projectId}/machine`,
      { size },
    )
    return res.data
  },

  /** Restart the project's machine from a clean boot (files are saved first). */
  async restartProjectMachine(http: HttpClient, projectId: string) {
    const res = await http.post<{ ok: boolean; restarted: boolean; message: string }>(
      `/api/projects/${projectId}/machine/restart`,
      {},
    )
    return res.data
  },

  async getPublishState(http: HttpClient, projectId: string) {
    const res = await http.get<{
      subdomain?: string
      publishedAt?: number
      accessLevel?: string
      /** Whether a site password is configured (the password itself is never returned). */
      hasPassword?: boolean
      publishedCommitSha?: string
      publishedTag?: string
      publishStatus?: string
      /**
       * The code the last publish failed with. `publish_interrupted` means the
       * pipeline died with its server (a publish runs in the background now,
       * SHO-542) — publish again rather than waiting for it.
       */
      publishError?: string
      /** One line of user-facing text for `publishError`. */
      publishErrorMessage?: string
      /** Whether the published app keeps a warm pod (min-scale=1). */
      alwaysOn?: boolean
      /** Pooled always-on slots for the workspace; null = unlimited. */
      alwaysOnAllowance?: number | null
      /** Always-on slots currently consumed across the workspace. */
      alwaysOnUsed?: number
      /** Whether the app has a backend (DB/API routes) vs. a static export. */
      serverBacked?: boolean
      /** Whether the workspace plan (Pro+) may publish to a new subdomain. */
      canPublish?: boolean
      /**
       * The apex this environment mints `{subdomain}.<domain>` URLs under —
       * `staging.shogo.one` on staging, `shogo.one` in production. Render this
       * instead of hardcoding the apex.
       */
      publishDomain?: string
    }>(
      `/api/projects/${projectId}/publish`,
    )
    return res.data
  },

  // ─── Published environments / Deployment tab (SHO-308) ────

  /**
   * Every published environment for a project, with live status (replicas,
   * revision, current deployment) plus the workspace plan's caps. This is the
   * data behind Settings → Deployment.
   */
  async getPublishedEnvironments(http: HttpClient, projectId: string) {
    const res = await http.get<{
      environments: PublishedEnvironmentStatus[]
      caps: PublishedPlanCaps
    }>(`/api/projects/${projectId}/published/environments`)
    return res.data
  },

  async getPublishedEnvironmentMetrics(
    http: HttpClient,
    projectId: string,
    environment: 'production' | 'staging',
    sinceMs?: number,
  ) {
    const query = sinceMs ? `?since=${sinceMs}` : ''
    const res = await http.get<PublishedEnvironmentMetrics>(
      `/api/projects/${projectId}/published/environments/${environment}/metrics${query}`,
    )
    return res.data
  },

  async getPublishedEnvironmentLogs(
    http: HttpClient,
    projectId: string,
    environment: 'production' | 'staging',
    pod?: string,
  ) {
    const query = pod ? `?pod=${encodeURIComponent(pod)}` : ''
    const res = await http.get<{ logs: string }>(
      `/api/projects/${projectId}/published/environments/${environment}/logs${query}`,
    )
    return res.data
  },

  async scalePublishedEnvironment(
    http: HttpClient,
    projectId: string,
    environment: 'production' | 'staging',
    settings: { minReplicas?: number; maxReplicas?: number; size?: 's' | 'm' | 'l' },
  ) {
    const res = await http.post<{ environment: unknown; settings: unknown }>(
      `/api/projects/${projectId}/published/environments/${environment}/scale`,
      settings,
    )
    return res.data
  },

  async rollbackPublishedEnvironment(
    http: HttpClient,
    projectId: string,
    environment: 'production' | 'staging',
    deploymentId?: string,
  ) {
    const res = await http.post<{ deploymentId: string; imageRef: string }>(
      `/api/projects/${projectId}/published/environments/${environment}/rollback`,
      deploymentId ? { deploymentId } : {},
    )
    return res.data
  },

  async redeployPublishedEnvironment(
    http: HttpClient,
    projectId: string,
    environment: 'production' | 'staging',
  ) {
    const res = await http.post<{ deploymentId: string; imageRef: string }>(
      `/api/projects/${projectId}/published/environments/${environment}/redeploy`,
      {},
    )
    return res.data
  },

  async createPublishedEnvironment(http: HttpClient, projectId: string, name: 'staging') {
    const res = await http.post<{ environment: unknown }>(
      `/api/projects/${projectId}/published/environments`,
      { name },
    )
    return res.data
  },

  async deletePublishedEnvironment(
    http: HttpClient,
    projectId: string,
    name: 'production' | 'staging',
  ) {
    await http.request(`/api/projects/${projectId}/published/environments/${name}`, {
      method: 'DELETE',
    })
  },

  async promotePublishedEnvironment(http: HttpClient, projectId: string) {
    const res = await http.post<{ deploymentId: string; imageRef: string }>(
      `/api/projects/${projectId}/published/promote`,
      {},
    )
    return res.data
  },

  // A subdomain availability check should be near-instant (a single DB
  // uniqueness lookup). Bound it with a client-side timeout so a hung
  // request (e.g. during a backend hiccup) can't leave the availability
  // spinner — and therefore the Publish button — stuck forever with no
  // error. See PublishDropdown's `checking` state, which gates `canPublish`.
  async checkSubdomain(http: HttpClient, subdomain: string) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const res = await http.request<{ available: boolean; reason?: string }>(
        `/api/subdomains/${encodeURIComponent(subdomain)}/check`,
        { method: 'GET', signal: controller.signal },
      )
      return res.data
    } finally {
      clearTimeout(timer)
    }
  },

  // `password` is only sent (and required) when accessLevel === 'password' and
  // the site doesn't already have a password salted by this subdomain. The
  // server hashes it; the raw value is never persisted.
  //
  // This returns as soon as the publish is ACCEPTED (202): the build → upload →
  // configure pipeline runs server-side, past Cloudflare's ~100 s edge limit
  // (SHO-542). Callers follow `getPublishState` until `live`/`failed`; there is
  // no request to abort because there is no long request any more.
  async publishProject(
    http: HttpClient,
    projectId: string,
    subdomain: string,
    accessLevel: string,
    password?: string,
  ) {
    const res = await http.request<PublishAccepted>(
      `/api/projects/${projectId}/publish`,
      { method: 'POST', body: { subdomain, accessLevel, ...(password ? { password } : {}) } },
    )
    return res.data
  },

  async unpublishProject(http: HttpClient, projectId: string) {
    await http.post(`/api/projects/${projectId}/unpublish`)
  },

  // Update mutable publish settings on an already-published project. Today
  // covers access level, site title/description, and the always-on toggle.
  // Enabling always-on is entitlement-gated server-side: a 402 surfaces a
  // `slot_exhausted` / `plan_not_allowed` error the UI uses to prompt upgrade.
  async updatePublishSettings(
    http: HttpClient,
    projectId: string,
    settings: {
      accessLevel?: string
      /** Shared site password; only used when accessLevel === 'password'. */
      password?: string
      siteTitle?: string
      siteDescription?: string
      alwaysOn?: boolean
    },
  ) {
    const res = await http.patch<{
      url: string
      subdomain: string
      publishedAt?: number
      accessLevel?: string
      hasPassword?: boolean
      siteTitle?: string
      siteDescription?: string
      alwaysOn?: boolean
    }>(`/api/projects/${projectId}/publish`, settings)
    return res.data
  },

  // Rebuild + re-upload the current commit to the same subdomain (and re-tag
  // HEAD as the new live commit). Used by the "Publish latest changes" action.
  // Accepted (202) like `publishProject` — follow `getPublishState` after it.
  async republishProject(http: HttpClient, projectId: string) {
    const res = await http.post<PublishAccepted>(`/api/projects/${projectId}/republish`)
    return res.data
  },

  // Push the current dev database up to the live server-backed published app
  // (full snapshot replace). The previous live data is backed up first, so the
  // returned `backupKey` makes the replace reversible. A 409 `schema_mismatch`
  // means dev's schema drifted from the published app — retry with
  // `force: true` after warning the user (or tell them to republish first).
  async pushDevData(http: HttpClient, projectId: string, opts?: { force?: boolean }) {
    const res = await http.post<{
      success: boolean
      bytes?: number
      backupKey?: string | null
      schemaMismatch?: boolean
    }>(`/api/projects/${projectId}/publish/push-data`, { force: opts?.force === true })
    return res.data
  },

  // ─── Custom domains (Cloudflare for SaaS) ────────────────

  async getCustomDomains(http: HttpClient, projectId: string) {
    const res = await http.get<CustomDomainsResponse>(`/api/projects/${projectId}/domains`)
    return res.data
  },

  /** Add a domain. Returns the whole group: the typed hostname plus its
   *  auto-created apex/www companion when applicable. */
  async addCustomDomain(http: HttpClient, projectId: string, hostname: string) {
    const res = await http.post<{ domains: CustomDomain[] }>(`/api/projects/${projectId}/domains`, { hostname })
    return res.data.domains
  },

  /** Re-check the whole apex/www group's DNS + SSL status. */
  async verifyCustomDomain(http: HttpClient, projectId: string, domainId: string) {
    const res = await http.post<{ domains: CustomDomain[] }>(`/api/projects/${projectId}/domains/${domainId}/verify`)
    return res.data.domains
  },

  /** Manually re-trigger DV validation / cert issuance for a stalled domain
   *  (DNS correct, past ~30m). Gated server-side; throws on 409/429/502 with
   *  a friendly message. Returns the updated group. */
  async retriggerCustomDomain(http: HttpClient, projectId: string, domainId: string) {
    const res = await http.post<{ domains: CustomDomain[] }>(`/api/projects/${projectId}/domains/${domainId}/retrigger`)
    return res.data.domains
  },

  /** Make this hostname the canonical (primary) one for its group; the
   *  other variant redirects to it. Returns the updated group. */
  async setPrimaryDomain(http: HttpClient, projectId: string, domainId: string) {
    const res = await http.patch<{ domains: CustomDomain[] }>(`/api/projects/${projectId}/domains/${domainId}/primary`)
    return res.data.domains
  },

  /** Remove a domain (and its apex/www companion). Returns removed ids. */
  async removeCustomDomain(http: HttpClient, projectId: string, domainId: string) {
    const res = await http.delete<{ success: boolean; removedIds: string[] }>(`/api/projects/${projectId}/domains/${domainId}`)
    return res.data?.removedIds ?? []
  },

  // ─── Native release (App Store / Google Play) ────────────

  /** The project's store app mapping, plus what the deployment supports. */
  async getNativeApp(http: HttpClient, projectId: string) {
    const res = await http.get<{ mode: NativeReleaseMode; app: NativeApp | null }>(
      `/api/projects/${projectId}/native/app`,
    )
    return res.data
  },

  /**
   * Set the bundle id / Android package (and an optional App Store Connect app
   * id). Rejected with `ids_locked` once a build has been sent to Expo, because
   * renaming an id then would ship a different app.
   */
  async saveNativeApp(
    http: HttpClient,
    projectId: string,
    ids: { bundleIdentifier?: string; androidPackage?: string; ascAppId?: string },
  ) {
    const res = await http.put<{ app: NativeApp }>(`/api/projects/${projectId}/native/app`, ids)
    return res.data.app
  },

  /** Store credentials for the workspace. Returns masks only. */
  async getNativeCredentials(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ mode: NativeReleaseMode; credentials: NativeCredential[] }>(
      `/api/workspaces/${workspaceId}/native/credentials`,
    )
    return res.data
  },

  /**
   * Save one credential. The API validates it against Apple / Google before
   * storing it, so a rejected key throws with the provider's own reason.
   */
  async saveNativeCredential(
    http: HttpClient,
    workspaceId: string,
    kind: NativeCredentialKind,
    payload: Record<string, unknown>,
  ) {
    const res = await http.put<{ credential: NativeCredential }>(
      `/api/workspaces/${workspaceId}/native/credentials/${kind}`,
      payload,
    )
    return res.data.credential
  },

  async deleteNativeCredential(http: HttpClient, workspaceId: string, kind: NativeCredentialKind) {
    await http.delete(`/api/workspaces/${workspaceId}/native/credentials/${kind}`)
  },

  /**
   * The Android upload keystore in the clear, for the owner's own copy.
   *
   * POST rather than GET so the keystore's passwords are returned in a body that
   * no proxy or access log keeps. This is the only read of a credential that
   * returns plaintext, and it is the user's own signing material — EAS holds the
   * generated one, but this is the copy that survives a lost project.
   */
  async exportAndroidKeystore(http: HttpClient, workspaceId: string) {
    const res = await http.post<{
      filename: string
      keystoreBase64: string
      keystorePassword: string
      keyAlias: string
      keyPassword: string
    }>(`/api/workspaces/${workspaceId}/native/credentials/android_keystore/export`, {})
    return res.data
  },

  async listNativeReleases(http: HttpClient, projectId: string) {
    const res = await http.get<{ releases: NativeReleaseRow[] }>(`/api/projects/${projectId}/native/releases`)
    return res.data?.releases ?? []
  },

  async getNativeRelease(http: HttpClient, projectId: string, releaseId: string) {
    const res = await http.get<{ release: NativeReleaseRow }>(
      `/api/projects/${projectId}/native/releases/${releaseId}`,
    )
    return res.data.release
  },

  // ─── Integrations ────────────────────────────────────────

  async getIntegrationConnections(http: HttpClient, projectId: string) {
    const res = await http.get<{ data: Array<{ id: string; toolkit?: string; status: string; statusReason?: string | null; createdAt?: string; accountIdentifier?: string | null }> }>(
      '/api/integrations/connections',
      { projectId },
    )
    const data = res.data?.data
    return Array.isArray(data) ? data : []
  },

  /**
   * Workspace-scope variant — only valid when the workspace's
   * `composioScope === 'workspace'` (returns 400 otherwise). Used by
   * the Settings → Integrations panel where there's no specific
   * project context.
   */
  async getWorkspaceIntegrationConnections(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ data: Array<{ id: string; toolkit?: string; status: string; statusReason?: string | null; createdAt?: string; accountIdentifier?: string | null }> }>(
      '/api/integrations/connections',
      { workspaceId },
    )
    const data = res.data?.data
    return Array.isArray(data) ? data : []
  },

  async connectIntegration(http: HttpClient, toolkit: string, projectId: string, callbackUrl: string) {
    const res = await http.post<{ data?: { redirectUrl?: string } }>(
      '/api/integrations/connect',
      { toolkit, projectId, callbackUrl },
    )
    return res.data
  },

  /** Workspace-scope variant of `connectIntegration`. */
  async connectWorkspaceIntegration(http: HttpClient, toolkit: string, workspaceId: string, callbackUrl: string) {
    const res = await http.post<{ data?: { redirectUrl?: string } }>(
      '/api/integrations/connect',
      { toolkit, workspaceId, callbackUrl },
    )
    return res.data
  },

  /**
   * List every Composio toolkit available to this account. Powers the
   * "browse all" picker on the Integrations settings tab. `socialProviders`
   * carries the Instagram/TikTok rows that connect through Zernio (the Social
   * page) instead of Composio.
   */
  async getIntegrationProviders(http: HttpClient) {
    const res = await http.get<{
      data: Array<{ toolkit: string; name: string; whiteLabeled?: boolean; available?: boolean }>
      enabled?: boolean
      socialProviders?: Array<{ toolkit: string; name: string; provider: string; href: string }>
    }>('/api/integrations/providers')
    const data = res.data?.data
    return {
      providers: Array.isArray(data) ? data : [],
      enabled: res.data?.enabled !== false,
      socialProviders: Array.isArray(res.data?.socialProviders) ? res.data.socialProviders : [],
    }
  },

  async getIntegrationStatus(http: HttpClient, toolkit: string, projectId: string) {
    const res = await http.get<{ data?: { connectionId?: string } }>(
      `/api/integrations/status/${toolkit}`,
      { projectId },
    )
    return res.data
  },

  /**
   * Disconnect a Composio connected account. Pass whichever scope
   * (`projectId` or `workspaceId`) the caller has on hand — the server
   * uses it to resolve every lookup-candidate user ID for the toolkit
   * (workspace-scoped, project-scoped, legacy) and prune all of them, not
   * just the single connectionId. Without a scope, only the exact id is
   * removed, which can leave an expired sibling account "ACTIVE" forever.
   */
  async disconnectIntegration(
    http: HttpClient,
    connectionId: string,
    scope?: { projectId?: string; workspaceId?: string },
  ) {
    await http.delete(
      `/api/integrations/connections/${connectionId}`,
      scope?.projectId
        ? { projectId: scope.projectId }
        : scope?.workspaceId
          ? { workspaceId: scope.workspaceId }
          : undefined,
    )
  },

  async listWorkspaceTriggers(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ triggers: WorkspaceTrigger[] }>(`/api/workspaces/${workspaceId}/triggers`)
    return res.data?.triggers ?? []
  },

  async setWorkspaceTriggerEnabled(http: HttpClient, workspaceId: string, triggerId: string, enabled: boolean) {
    const res = await http.patch<{ trigger: WorkspaceTrigger }>(`/api/workspaces/${workspaceId}/triggers/${triggerId}`, { enabled })
    return res.data.trigger
  },

  async updateWorkspaceTrigger(
    http: HttpClient,
    workspaceId: string,
    triggerId: string,
    patch: Partial<Pick<WorkspaceTrigger, 'actsAs' | 'actorIdPath' | 'actorEmailPath' | 'trustActorEmail'>>,
  ) {
    const res = await http.patch<{ trigger: WorkspaceTrigger }>(`/api/workspaces/${workspaceId}/triggers/${triggerId}`, patch)
    return res.data.trigger
  },

  /** Suggested "who did it" payload fields for a Composio trigger, from its payload schema. */
  async getTriggerActorFields(http: HttpClient, workspaceId: string, eventType: string) {
    const toolkit = eventType.split('.')[1] ?? ''
    const res = await http.get<{ composio?: { types?: Array<{ type: string; actorFields?: { idPaths: string[]; emailPaths: string[] } }> } }>(
      `/api/workspaces/${workspaceId}/trigger-types`,
      { toolkit },
    )
    const match = res.data?.composio?.types?.find((t) => t.type === eventType)
    return match?.actorFields ?? { idPaths: [], emailPaths: [] }
  },

  async listTriggerDeliveries(http: HttpClient, workspaceId: string, triggerId: string, limit = 10) {
    const res = await http.get<{ deliveries: TriggerDelivery[] }>(
      `/api/workspaces/${workspaceId}/triggers/${triggerId}/deliveries`,
      { limit: String(limit) },
    )
    return res.data?.deliveries ?? []
  },

  async redeliverTriggerDelivery(http: HttpClient, workspaceId: string, triggerId: string, deliveryId: string) {
    const res = await http.post<{ delivery: TriggerDelivery }>(
      `/api/workspaces/${workspaceId}/triggers/${triggerId}/deliveries/${deliveryId}/redeliver`,
      {},
    )
    return res.data.delivery
  },

  async listWorkspaceAppGrants(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ grants: WorkspaceAppGrant[] }>(`/api/workspaces/${workspaceId}/app-grants`)
    return res.data?.grants ?? []
  },

  async revokeAppInstall(http: HttpClient, installId: string) {
    await http.post(`/api/marketplace/installs/${installId}/revoke`, {})
  },

  async getMarketplaceConsent(http: HttpClient, slug: string) {
    const res = await http.get<{ consent: AppConsentRequest | null }>(`/api/marketplace/${encodeURIComponent(slug)}/consent`)
    return res.data?.consent ?? null
  },

  /**
   * Shogo Agent for Slack — a single workspace-level Slack app install
   * (Slack's native Agents platform) that routes DMs/mentions to any
   * Slack-enabled project. Distinct from the generic Composio "Slack"
   * OAuth toolkit above, which just lets an *agent* call the Slack Web
   * API — the two are unrelated and can both be connected independently.
   */
  async getSlackAgentConfig(http: HttpClient, workspaceId: string) {
    const res = await http.get<{
      installed: boolean
      installation?: { slackTeamId: string; slackTeamName?: string | null } | null
      projects: Array<{
        id: string
        name: string
        description?: string | null
        slackEnabled: boolean
        createdBy?: string | null
      }>
    }>(`/api/integrations/slack/workspaces/${encodeURIComponent(workspaceId)}`)
    return res.data
  },

  async setSlackAgentProjectEnabled(http: HttpClient, workspaceId: string, projectId: string, enabled: boolean) {
    await http.patch(
      `/api/integrations/slack/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}`,
      { slackEnabled: enabled },
    )
  },

  /** Bulk variant — powers "Enable all" / "Disable all" in the Manage
   * Projects modal without one request per project. */
  async setSlackAgentProjectsEnabled(
    http: HttpClient,
    workspaceId: string,
    projectIds: string[],
    enabled: boolean,
  ) {
    const res = await http.patch<{ ok: boolean; updated: number }>(
      `/api/integrations/slack/workspaces/${encodeURIComponent(workspaceId)}/projects`,
      { projectIds, slackEnabled: enabled },
    )
    return res.data
  },

  async getIntegrationStatuses(
    http: HttpClient,
    toolkits: string[],
    projectId: string,
  ): Promise<Record<string, { connected: boolean; connectionId?: string }>> {
    const results = await Promise.allSettled(
      toolkits.map((tk) => this.getIntegrationStatus(http, tk, projectId)),
    )
    return Object.fromEntries(
      toolkits.map((tk, i) => {
        const r = results[i]
        if (r.status === 'fulfilled') {
          const data = (r.value as any)?.data
          const connected =
            data?.connected === true ||
            data?.status === 'ACTIVE'
          return [tk, { connected, connectionId: data?.connectionId }]
        }
        return [tk, { connected: false }]
      }),
    )
  },

  // ─── Thumbnails ──────────────────────────────────────────

  // Uses fetch directly because the SDK HttpClient JSON-serializes all bodies;
  // binary blob uploads require raw fetch.
  async uploadThumbnail(blob: Blob, projectId: string) {
    const res = await fetch(`${API_URL}/api/projects/${projectId}/thumbnail`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      credentials: 'include',
      body: blob,
    })
    return res.json() as Promise<{ ok: boolean; thumbnailUrl?: string }>
  },

  async captureThumbnail(http: HttpClient, projectId: string, url?: string) {
    const res = await http.post<{ ok: boolean; thumbnailUrl?: string }>(
      `/api/projects/${projectId}/thumbnail/capture`,
      url ? { url } : undefined,
    )
    return res.data
  },

  async getThumbnail(http: HttpClient, projectId: string) {
    const res = await http.get<{ ok: boolean; thumbnailUrl?: string }>(
      `/api/projects/${projectId}/thumbnail`,
    )
    return res.data
  },

  // ─── Workspace ─────────────────────────────────────────

  async leaveWorkspace(http: HttpClient, workspaceId: string) {
    const res = await http.post<{ ok: boolean }>(`/api/workspaces/${workspaceId}/leave`)
    return res.data
  },

  /**
   * Create a free, one-per-user personal ("companion") workspace for the
   * current user. Only succeeds when the user doesn't already have one
   * (409 `personal_workspace_exists` otherwise) — see the server's
   * `POST /api/workspaces/personal` for why this is a separate endpoint
   * from the generic (count-gated) workspace create flow.
   */
  async createPersonalWorkspace(http: HttpClient) {
    const res = await http.post<{ ok: boolean; workspace: { id: string; name: string; slug: string } }>(
      '/api/workspaces/personal',
    )
    if (!res.data?.workspace) throw new Error('createPersonalWorkspace: no workspace returned')
    return res.data.workspace
  },

  /**
   * What deleting this workspace would destroy: its project directories (and
   * their sizes), the merged runtime root, and how many channels, boards and
   * chats go with it. Read-only; drives the type-to-confirm dialog.
   */
  async getWorkspaceDeletionPreview(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ ok: boolean; preview?: WorkspaceDeletionPreview }>(
      `/api/workspaces/${workspaceId}/deletion-preview`,
    )
    if (!res.data?.preview) throw new Error('getWorkspaceDeletionPreview: no preview returned')
    return res.data.preview
  },

  /** Local-only: a true wipe (rows, runtimes, project dirs, attachments). */
  async deleteWorkspace(http: HttpClient, workspaceId: string) {
    const res = await http.delete<{ ok: boolean; removedDirs?: string[]; warnings?: string[] }>(
      `/api/workspaces/${workspaceId}`,
    )
    return {
      removedDirs: res.data?.removedDirs ?? [],
      warnings: res.data?.warnings ?? [],
    }
  },

  /** Which local workspaces have a runtime up and work in flight. */
  async getWorkspaceActivity(http: HttpClient) {
    const res = await http.get<{
      items?: Array<{ workspaceId: string; running?: boolean; inFlight?: boolean }>
    }>('/api/workspaces/activity')
    return res.data?.items ?? []
  },

  // ─── Members ──────────────────────────────────────────

  async getWorkspaceMembers(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ ok: boolean; items?: Array<{ user?: { id: string; name?: string; email?: string } }> }>(
      `/api/members?workspaceId=${workspaceId}`,
    )
    const items = res.data?.items
    return Array.isArray(items) ? items : []
  },

  /**
   * Per-member USD usage for the People settings table.
   *
   * Returns the current-month spend split into the three buckets the new
   * Members UI shows (Included / Free / On-Demand) plus the legacy
   * `monthly` (sum of all three) and `total` (all-time) figures.
   */
  async getMemberUsageStats(
    http: HttpClient,
    workspaceId: string,
    params: { period?: string } = {},
  ): Promise<{
    monthly: Record<string, number>
    total: Record<string, number>
    included: Record<string, number>
    free: Record<string, number>
    onDemand: Record<string, number>
  }> {
    const qs = params.period ? `?period=${encodeURIComponent(params.period)}` : ''
    const res = await http.get<{
      ok: boolean
      data?: {
        monthly: Record<string, number>
        total: Record<string, number>
        included?: Record<string, number>
        free?: Record<string, number>
        onDemand?: Record<string, number>
      }
    }>(`/api/workspaces/${workspaceId}/analytics/member-usage${qs}`)
    const data = res.data?.data
    return {
      monthly: data?.monthly ?? {},
      total: data?.total ?? {},
      included: data?.included ?? {},
      free: data?.free ?? {},
      onDemand: data?.onDemand ?? {},
    }
  },

  async getMemberInsights(
    http: HttpClient,
    workspaceId: string,
    params: { period?: string; userId?: string } = {},
  ): Promise<MemberInsightsData> {
    const res = await http.get<{ ok: boolean; data?: MemberInsightsData }>(
      `/api/workspaces/${workspaceId}/analytics/member-insights`,
      params,
    )
    return res.data?.data ?? { rows: [], total: 0 }
  },

  // ─── Invitations ──────────────────────────────────────

  async getReceivedInvitations(http: HttpClient, email: string) {
    const res = await http.get<{ ok: boolean; items?: any[] }>(
      `/api/invitations?email=${encodeURIComponent(email)}`,
    )
    const items = res.data?.items
    return (Array.isArray(items) ? items : []).filter((i: any) => i.status === 'pending' || i.status === 'expired')
  },

  // ─── Account ──────────────────────────────────────────

  async deleteAccount(http: HttpClient, userId: string) {
    const res = await http.delete<{ ok: boolean }>(`/api/users/${userId}`)
    return res.data
  },

  async getMyActivity(http: HttpClient) {
    const res = await http.get<{
      ok: boolean
      data: {
        totalMessages: number
        dailyAverage: number
        daysActive: number
        daysInPeriod: number
        currentStreak: number
        dailyCounts: Record<string, number>
      }
    }>('/api/me/activity')
    return res.data?.data ?? { totalMessages: 0, dailyAverage: 0, daysActive: 0, daysInPeriod: 365, currentStreak: 0, dailyCounts: {} }
  },

  // ─── Project Naming ────────────────────────────────────────

  async generateProjectName(
    http: HttpClient,
    prompt: string,
    workspaceId?: string,
    projectId?: string,
  ) {
    type TitleResponse = {
      name: string
      description: string
      source?: 'ai' | 'heuristic'
    }
    const body = { prompt, workspaceId, projectId }
    const request = () => {
      return http.request<TitleResponse>('/api/generate-project-name', {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(15_000),
      })
    }
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await request()
        return res.data ?? { name: '', description: '', source: 'heuristic' as const }
      } catch (error) {
        lastError = error
        if (attempt === 0) continue
      }
    }
    throw lastError
  },

  // ─── Runtime Prewarm ────────────────────────────────────────

  /**
   * Best-effort: ask the API to start warming a runtime pod for this
   * project. The server returns 202 immediately and resolves the warm
   * pool / cold start in the background. Safe to call repeatedly —
   * concurrent calls are deduped server-side via `pendingPodRequests`.
   */
  async prewarmProjectRuntime(http: HttpClient, projectId: string): Promise<void> {
    try {
      await http.post(`/api/projects/${encodeURIComponent(projectId)}/runtime/prewarm`, {})
    } catch (err) {
      // Prewarm is purely an optimization — never surface failures to
      // the UI. The next `getProjectPodUrl()` call from the project
      // page will still resolve a pod (cold-start path).
      console.warn('[api.prewarmProjectRuntime] best-effort prewarm failed:', err)
    }
  },

  // ─── Workspace-scoped chat sessions ─────────────────────────
  // The workspace-aware sibling of per-project chat: a workspace session
  // (contextType='workspace') with a set of attached projects, chatting
  // against the merged-root runtime. See routes/workspace-chat.ts.

  /**
   * Create a workspace-scoped chat session, optionally pre-attaching
   * projects. Returns the session id + the resolved attachments.
   */
  async createWorkspaceSession(
    http: HttpClient,
    workspaceId: string,
    opts: {
      name?: string
      inferredName?: string
      attachProjectIds?: string[]
      attachMode?: 'readwrite' | 'readonly'
      /** Pin the session to this project so chat runs on the runtime serving its preview. */
      anchorProjectId?: string
    } = {},
  ): Promise<{
    id: string
    workspaceId: string
    name?: string | null
    inferredName?: string | null
    createdAt?: string | null
    lastActiveAt?: string | null
    attached: Array<{ id: string; projectId: string; attachMode: string }>
  }> {
    const res = await http.post<{
      session: {
        id: string
        workspaceId: string
        name?: string | null
        inferredName?: string | null
        createdAt?: string | null
        lastActiveAt?: string | null
        attached: Array<{ id: string; projectId: string; attachMode: string }>
      }
    }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      opts,
    )
    if (!res.data?.session) throw new Error('createWorkspaceSession: no session returned')
    return res.data.session
  },

  /**
   * Return the caller's most recent personal workspace chat, creating one
   * when they have none. The endpoint path is still `/sessions/primary`.
   */
  async getPrimaryWorkspaceSession(
    http: HttpClient,
    workspaceId: string,
  ): Promise<{ id: string; workspaceId: string; isPrimary?: boolean }> {
    const res = await http.post<{
      session?: { id: string; workspaceId: string; isPrimary?: boolean }
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/primary`, {})
    if (!res.data?.session) throw new Error('getPrimaryWorkspaceSession: no primary session returned')
    return res.data.session
  },

  /**
   * List the signed-in user's personal workspace-agent chats, newest first.
   * `messageCount` lets a caller tell an empty chat from a used one.
   */
  async listWorkspaceSessions(
    http: HttpClient,
    workspaceId: string,
  ): Promise<Array<{ id: string; workspaceId: string; isPrimary?: boolean; isPinned?: boolean; isArchived?: boolean; name?: string | null; inferredName?: string | null; createdAt?: string; lastActiveAt?: string; messageCount?: number }>> {
    const res = await http.get<{
      sessions?: Array<{
        id: string
        workspaceId: string
        isPrimary?: boolean
        isPinned?: boolean
        isArchived?: boolean
        name?: string | null
        inferredName?: string | null
        createdAt?: string
        lastActiveAt?: string
        messageCount?: number
      }>
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`)
    return res.data?.sessions ?? []
  },

  async getAgentProfile(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ profile?: PersonalAgentProfile }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-profile`,
    )
    if (!res.data?.profile) throw new Error('getAgentProfile: no profile returned')
    return res.data.profile
  },

  /** Update the companion's own profile fields (name/avatar/tagline/personality/statusText). */
  async updateAgentProfile(
    http: HttpClient,
    workspaceId: string,
    changes: Partial<Pick<PersonalAgentProfile, 'name' | 'avatarUrl' | 'tagline' | 'personality' | 'statusText'>>,
  ) {
    const res = await http.patch<{ profile?: PersonalAgentProfile }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-profile`,
      changes,
    )
    if (!res.data?.profile) throw new Error('updateAgentProfile: no profile returned')
    return res.data.profile
  },

  /** Model the workspace agent uses when tagged in team chat (`null` = Auto). */
  async getAgentDefaultModel(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ defaultModel: string | null; canManage: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-default-model`,
    )
    return { defaultModel: res.data?.defaultModel ?? null, canManage: !!res.data?.canManage }
  },

  /** Workspace owners/admins only; pass `null` to go back to Auto. */
  async setAgentDefaultModel(http: HttpClient, workspaceId: string, defaultModel: string | null) {
    const res = await http.request<{ defaultModel: string | null; canManage: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-default-model`,
      { method: 'PUT', body: { defaultModel } },
    )
    return res.data?.defaultModel ?? null
  },

  async listWorkspaceGoals(
    http: HttpClient,
    workspaceId: string,
    status?: PersonalGoalStatus,
  ) {
    const query = status ? `?status=${encodeURIComponent(status)}` : ''
    const res = await http.get<{ goals?: PersonalGoal[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/goals${query}`,
    )
    return res.data?.goals ?? []
  },

  /** A single goal with its recent-first event timeline and linked agent tasks. */
  async getGoal(
    http: HttpClient,
    workspaceId: string,
    goalId: string,
  ): Promise<(PersonalGoal & { events: PersonalGoalEvent[]; agentTasks: PersonalAgentTaskSummary[] }) | null> {
    const res = await http.get<{
      goal?: PersonalGoal & { events: PersonalGoalEvent[]; agentTasks: PersonalAgentTaskSummary[] }
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/goals/${encodeURIComponent(goalId)}`)
    return res.data?.goal ?? null
  },

  /** Record the user's decision on a pending "Needs your OK" approval event. */
  async resolveGoalApproval(
    http: HttpClient,
    workspaceId: string,
    goalId: string,
    eventId: string,
    decision: 'approved' | 'declined',
  ) {
    const res = await http.post<{ event?: PersonalGoalEvent }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/goals/${encodeURIComponent(goalId)}/events/${encodeURIComponent(eventId)}/resolve`,
      { decision },
    )
    if (!res.data?.event) throw new Error('resolveGoalApproval: no event returned')
    return res.data.event
  },

  async listWorkspaceActivity(http: HttpClient, workspaceId: string, limit = 100) {
    const res = await http.get<{ activity?: PersonalWorkspaceActivity[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/activity?limit=${Math.min(Math.max(limit, 1), 200)}`,
    )
    return res.data?.activity ?? []
  },

  async listWorkspaceActiveChats(http: HttpClient, workspaceId: string): Promise<ActiveChatTurn[]> {
    const res = await http.get<{ chats?: ActiveChatTurn[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/active-chats`,
    )
    return res.data?.chats ?? []
  },

  async getActiveChatPeek(
    http: HttpClient,
    workspaceId: string,
    chatSessionId: string,
  ): Promise<ActiveChatPeek | null> {
    try {
      const res = await http.get<ActiveChatPeek | { error: string }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/active-chats/${encodeURIComponent(chatSessionId)}/peek`,
      )
      // `HttpClient` answers `{ data, status, headers }` and has no `ok` flag —
      // testing one here made every peek resolve to null, so `useRunPeek` read
      // every live run as ended and the hover card closed as it opened (SHO-501).
      if (res.data && 'error' in res.data) return null
      return (res.data ?? null) as ActiveChatPeek | null
    } catch (err) {
      // A turn that ended between the poll and the hover is a 404 from this
      // route, which means "nothing to peek at", not a failed request.
      if ((err as { status?: number } | null)?.status === 404) return null
      throw err
    }
  },


  async listRecentAgentChats(
    http: HttpClient,
    workspaceId: string,
    opts: { limit?: number; perAgent?: boolean; includePinned?: boolean } = {},
  ): Promise<RecentAgentChat[]> {
    const params = new URLSearchParams()
    if (opts.limit !== undefined) params.set('limit', String(opts.limit))
    if (opts.perAgent) params.set('perAgent', '1')
    if (opts.includePinned) params.set('includePinned', '1')
    const query = params.toString() ? `?${params}` : ''
    const res = await http.get<{ chats?: RecentAgentChat[] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-chats/recent${query}`,
    )
    return res.data?.chats ?? []
  },

  
  /** Attach a project to an existing workspace session. */
  async attachProject(
    http: HttpClient,
    workspaceId: string,
    sessionId: string,
    projectId: string,
    attachMode: 'readwrite' | 'readonly' = 'readwrite',
  ): Promise<{ id: string; projectId: string; attachMode: string }> {
    const res = await http.post<{ attached: { id: string; projectId: string; attachMode: string } }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/projects`,
      { projectId, attachMode },
    )
    if (!res.data?.attached) throw new Error('attachProject: no attachment returned')
    return res.data.attached
  },

  /**
   * Attach a project read-write and ask the server to pin the session to it.
   * Resolves `pinned: false` when pinning would move other work off its
   * runtime (primary chat, already pinned elsewhere, or other attachments).
   */
  async attachProjectAsAnchor(
    http: HttpClient,
    workspaceId: string,
    sessionId: string,
    projectId: string,
  ): Promise<{ pinned: boolean }> {
    const res = await http.post<{ attached?: unknown; pinned?: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/projects`,
      { projectId, attachMode: 'readwrite', pinAsAnchor: true },
    )
    if (!res.data?.attached) throw new Error('attachProjectAsAnchor: no attachment returned')
    return { pinned: res.data.pinned === true }
  },

  /** List the projects mounted in a workspace chat, including their write mode. */
  async getWorkspaceSessionProjects(
    http: HttpClient,
    workspaceId: string,
    sessionId: string,
  ): Promise<Array<{ id: string; projectId: string; attachMode: 'readwrite' | 'readonly' }>> {
    const res = await http.get<{
      attached?: Array<{ id: string; projectId: string; attachMode: 'readwrite' | 'readonly' }>
    }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/projects`,
    )
    return res.data?.attached ?? []
  },

  /** Detach a project from a workspace chat. Repeating the operation is safe. */
  async detachWorkspaceSessionProject(
    http: HttpClient,
    workspaceId: string,
    sessionId: string,
    projectId: string,
  ): Promise<boolean> {
    const res = await http.delete<{ removed?: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/projects/${encodeURIComponent(projectId)}`,
    )
    return res.data?.removed === true
  },

  /**
   * Best-effort: warm the merged-root workspace runtime. Mirrors
   * prewarmProjectRuntime. Pass the workspace session id (and/or explicit
   * attach project ids) so the runtime mounts the right subfolders.
   * `source` labels the warm in the server's `runtime.prewarm_ms` metric.
   */
  async prewarmWorkspaceRuntime(
    http: HttpClient,
    workspaceId: string,
    opts: { sessionId?: string; attachProjectIds?: string[]; source?: 'onboarding' | 'home_draft' } = {},
  ): Promise<void> {
    try {
      await http.post(`/api/workspaces/${encodeURIComponent(workspaceId)}/runtime/prewarm`, opts)
    } catch (err) {
      // Prewarm is an optimization only; the first chat turn still resolves
      // (or cold-starts) the runtime.
      console.warn('[api.prewarmWorkspaceRuntime] best-effort prewarm failed:', err)
    }
  },

  // ─── Local "external folder" projects (Shogo Desktop only) ─────────────

  /** List saved Remote-SSH hosts plus explicit ~/.ssh/config aliases. */
  async listRemoteHosts(http: HttpClient): Promise<RemoteHost[]> {
    const res = await http.get<{ hosts?: RemoteHost[] }>('/api/local/remote-hosts')
    return Array.isArray(res.data?.hosts) ? res.data.hosts : []
  },

  /** Save a Remote-SSH host without ever sending private key material. */
  async createRemoteHost(
    http: HttpClient,
    body: {
      label: string
      sshTarget: string
      port?: number
      identityFile?: string
    },
  ): Promise<RemoteHost> {
    const res = await http.post<{ host?: RemoteHost }>('/api/local/remote-hosts', body)
    if (!res.data?.host) throw new Error('createRemoteHost: no host returned')
    return res.data.host
  },

  /** Establish the host connection and detect its remote platform. */
  async connectRemoteHost(
    http: HttpClient,
    hostId: string,
  ): Promise<{ host: RemoteHost; connected: boolean; state: string; platform: string | null }> {
    const res = await http.post<{
      host: RemoteHost
      connected: boolean
      state: string
      platform: string | null
    }>(`/api/local/remote-hosts/${encodeURIComponent(hostId)}/connect`, {})
    return res.data
  },

  /** Return transport-safe connection/runtime status for a saved host. */
  async getRemoteHostStatus(
    http: HttpClient,
    hostId: string,
  ): Promise<RemoteHostStatus> {
    const res = await http.get<RemoteHostStatus>(
      `/api/local/remote-hosts/${encodeURIComponent(hostId)}/status`,
    )
    return res.data
  },

  /** Poll for an SSH passphrase or host-key confirmation prompt. */
  async getRemoteAskpassPrompt(
    http: HttpClient,
    hostId: string,
  ): Promise<RemoteAskpassPrompt> {
    const res = await http.get<RemoteAskpassPrompt>(
      `/api/local/remote-hosts/${encodeURIComponent(hostId)}/askpass`,
    )
    return res.data
  },

  /** Answer the current SSH askpass prompt in the desktop API. */
  async respondRemoteAskpass(
    http: HttpClient,
    hostId: string,
    answer: string,
  ): Promise<void> {
    await http.post(
      `/api/local/remote-hosts/${encodeURIComponent(hostId)}/askpass`,
      { answer },
    )
  },

  /** List remote directories. Omitting path starts at the remote home. */
  async browseRemoteHost(
    http: HttpClient,
    hostId: string,
    path?: string,
  ): Promise<{ path: string; entries: RemoteDirectoryEntry[] }> {
    const query = path === undefined
      ? ''
      : `?path=${encodeURIComponent(path)}`
    const res = await http.get<{ path: string; entries?: RemoteDirectoryEntry[] }>(
      `/api/local/remote-hosts/${encodeURIComponent(hostId)}/browse${query}`,
    )
    return { path: res.data.path, entries: Array.isArray(res.data.entries) ? res.data.entries : [] }
  },

  /** Create and prewarm an external project rooted at a remote directory. */
  async createRemoteFolderProject(
    http: HttpClient,
    body: {
      workspaceId?: string
      remoteHostId: string
      path: string
      name?: string
    },
  ): Promise<{ project: any; rebound?: boolean; redirectedFromWorkspaceId?: string }> {
    const res = await http.post<{
      project: any
      rebound?: boolean
      redirectedFromWorkspaceId?: string
    }>('/api/local/projects/from-remote-folder', body)
    if (!res.data?.project) throw new Error('createRemoteFolderProject: no project returned')
    return res.data
  },

  /** Edit a saved host. `null` clears the optional port / identity file. */
  async updateRemoteHost(
    http: HttpClient,
    hostId: string,
    body: {
      label?: string
      sshTarget?: string
      port?: number | null
      identityFile?: string | null
    },
  ): Promise<RemoteHost> {
    const res = await http.patch<{ host?: RemoteHost }>(
      `/api/local/remote-hosts/${encodeURIComponent(hostId)}`,
      body,
    )
    if (!res.data?.host) throw new Error('updateRemoteHost: no host returned')
    return res.data.host
  },

  /** Remove a saved host. The API refuses (409) while projects still use it. */
  async deleteRemoteHost(http: HttpClient, hostId: string): Promise<void> {
    await http.delete(`/api/local/remote-hosts/${encodeURIComponent(hostId)}`)
  },

  /**
   * Create an external (VS Code-style) project from a set of host
   * folders. Returns either the new project, an existing project that
   * was rebound (if the primary already had `.shogo/project.json`), or
   * a `needsGitRootChoice` response when the picked folder is inside a
   * git repo whose root the user hasn't confirmed yet.
   *
   * Callers should pass `acceptedGitRoot: true` to re-call with the
   * repo root once the user picks "Use repo root", or
   * `acceptedGitRoot: false` to keep the original subfolder.
   */
  async createLocalFolderProject(
    http: HttpClient,
    body: {
      paths: string[]
      name?: string
      workspaceId?: string
      acceptedGitRoot?: boolean
    },
  ): Promise<
    | { project: unknown; rebound?: boolean; warning?: string; message?: string }
    | { needsGitRootChoice: true; gitRoot: string; picked: string }
    | { error: string; code?: string; message?: string }
  > {
    const res = await http.post<any>('/api/local/projects/from-folders', body)
    // HttpClient surfaces JSON for 2xx and the body for 4xx via res.error?
    // To keep the contract simple we return the raw body — callers
    // distinguish on shape (needsGitRootChoice / project / error).
    return (res.data ?? res.error ?? {}) as any
  },

  /**
   * List recent external projects (folder-linked) for the "Open
   * Recent…" picker on the home screen.
   */
  async listRecentLocalFolderProjects(http: HttpClient): Promise<
    { id: string; name: string; projectFolders: { path: string; isPrimary: boolean }[] }[]
  > {
    try {
      const res = await http.get<{ projects: any[] }>('/api/local/projects/recent')
      return Array.isArray(res.data?.projects) ? res.data!.projects : []
    } catch {
      return []
    }
  },

  /**
   * Server-side directory listing for the in-app folder picker. Only
   * mounted in `SHOGO_LOCAL_MODE=true`; same validation gauntlet as
   * `createLocalFolderProject` (must be under `$HOME`, not a system
   * root, must exist, etc.) so anything the picker shows can also be
   * passed straight into `paths` on create.
   *
   * Returns the raw API body on success and `{ error }` on failure so
   * the modal can render a tasteful empty state without try/catch
   * noise at the call site.
   */
  async browseLocalFolder(
    http: HttpClient,
    opts: { path?: string; includeFiles?: boolean } = {},
  ): Promise<
    | {
        path: string
        parent: string | null
        home: string
        entries: Array<{ name: string; isDirectory: boolean; isSymlink: boolean; hidden: boolean }>
        truncated?: boolean
      }
    | { error: string; code?: string }
  > {
    const params = new URLSearchParams()
    if (opts.path) params.set('path', opts.path)
    if (opts.includeFiles) params.set('includeFiles', 'true')
    const qs = params.toString()
    try {
      const res = await http.get<any>(`/api/local/projects/fs/browse${qs ? `?${qs}` : ''}`)
      if (res.data && typeof res.data.path === 'string') return res.data
      const errBody = (res.error ?? res.data ?? {}) as { error?: string; code?: string }
      return {
        error: typeof errBody.error === 'string' ? errBody.error : 'Browse failed',
        code: typeof errBody.code === 'string' ? errBody.code : undefined,
      }
    } catch (err: any) {
      return { error: err?.message ?? 'Browse failed' }
    }
  },

  /**
   * List the cloud projects the connected `SHOGO_API_KEY` can see, each
   * tagged with whether it's already linked locally. Desktop-only (the
   * `/api/local/cloud-projects` route is mounted only in
   * `SHOGO_LOCAL_MODE`). Returns a signed-out empty shape on any failure
   * so the picker degrades cleanly (mirrors
   * `listRecentLocalFolderProjects`).
   */
  async listCloudProjects(http: HttpClient): Promise<{
    signedIn: boolean
    projects: Array<{
      id: string
      name?: string
      cloudLinked?: boolean
      updatedAt?: string | null
      thumbnailUrl?: string | null
    }>
    linked: string[]
  }> {
    try {
      const res = await http.get<{
        signedIn?: boolean
        projects?: Array<{ id: string; name?: string; cloudLinked?: boolean; updatedAt?: string | null; thumbnailUrl?: string | null }>
        linked?: string[]
      }>('/api/local/cloud-projects')
      const d = res.data ?? {}
      return {
        signedIn: !!d.signedIn,
        projects: Array.isArray(d.projects) ? d.projects : [],
        linked: Array.isArray(d.linked) ? d.linked : [],
      }
    } catch {
      return { signedIn: false, projects: [], linked: [] }
    }
  },

  /**
   * Link + open a cloud project locally — creates/flags a local `Project`
   * keyed by the cloud project id. The runtime adapter then auto-pulls the
   * workspace files and starts the push-back watcher on the next start.
   * Throws on failure so the caller can surface it.
   */
  async openCloudProject(
    http: HttpClient,
    cloudProjectId: string,
    name?: string,
  ): Promise<{
    project: { id: string; name?: string }
    cloudLinked: boolean
    created: boolean
  }> {
    const res = await http.post<any>(
      `/api/local/cloud-projects/${encodeURIComponent(cloudProjectId)}/open`,
      name ? { name } : {},
    )
    return (res.data ?? {}) as any
  },

  /**
   * Current content-sync status for a cloud-linked project (drives the
   * header sync pill). Returns `null` on any failure so the pill can
   * silently hide. `cloudLinked: false` means the project isn't synced.
   */
  async getCloudSyncStatus(
    http: HttpClient,
    projectId: string,
  ): Promise<{ cloudLinked: boolean; status: CloudSyncStatusDTO } | null> {
    try {
      const res = await http.get<{ cloudLinked?: boolean; status?: CloudSyncStatusDTO }>(
        `/api/local/cloud-projects/${encodeURIComponent(projectId)}/sync-status`,
      )
      const d = res.data ?? {}
      if (!d.status) return null
      return { cloudLinked: !!d.cloudLinked, status: d.status }
    } catch {
      return null
    }
  },

  /**
   * Fetch a local project with its folders. Desktop only (`/api/local/*`);
   * resolves to `{ project: null }` elsewhere, which the Folders panel reads as
   * "no linked folders on this surface".
   */
  async getLocalProjectWithAttachments(
    http: HttpClient,
    projectId: string,
  ): Promise<{
    project: any | null
    attachments: Array<{
      id: string
      attachedProjectId: string
      attachedProjectName: string | null
      attachMode: 'readwrite' | 'readonly'
    }>
  }> {
    try {
      const res = await http.get<any>(`/api/local/projects/${encodeURIComponent(projectId)}`)
      return {
        project: res.data?.project ?? null,
        attachments: Array.isArray(res.data?.attachments) ? res.data!.attachments : [],
      }
    } catch {
      return { project: null, attachments: [] }
    }
  },

  /**
   * List the projects attached to this anchor. Available on every surface
   * (cloud, web, desktop) — only the attachments the caller can read come back.
   */
  async listProjectAttachments(
    http: HttpClient,
    projectId: string,
  ): Promise<{
    attachments: Array<{
      id: string
      attachedProjectId: string
      attachedProjectName: string | null
      attachMode: 'readwrite' | 'readonly'
    }>
    error?: string
  }> {
    try {
      const res = await http.get<any>(
        `/api/projects/${encodeURIComponent(projectId)}/attachments`,
      )
      return { attachments: Array.isArray(res.data?.attachments) ? res.data!.attachments : [] }
    } catch (err: any) {
      return { attachments: [], error: err?.message ?? 'Failed to load attached projects' }
    }
  },

  /**
   * Attach another Shogo project (same workspace) to this anchor project so
   * its files mount into the anchor merged-root runtime. `attachMode`
   * defaults to `readwrite`; `readonly` mounts it write-protected.
   */
  async attachProjectToProject(
    http: HttpClient,
    projectId: string,
    attachedProjectId: string,
    attachMode: 'readwrite' | 'readonly' = 'readwrite',
  ): Promise<{ attachment?: any; error?: string }> {
    try {
      const res = await http.post<any>(
        `/api/projects/${encodeURIComponent(projectId)}/attachments`,
        { attachedProjectId, attachMode },
      )
      if (res.data?.attachment) return { attachment: res.data.attachment }
      const errBody = (res.error ?? res.data ?? {}) as { error?: string; message?: string }
      return { error: errBody.message ?? errBody.error ?? 'Failed to attach project' }
    } catch (err: any) {
      return { error: err?.message ?? 'Failed to attach project' }
    }
  },

  /** Detach a previously-attached project. No-op if it wasn't attached. */
  async detachProjectFromProject(
    http: HttpClient,
    projectId: string,
    attachedProjectId: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await http.delete(
        `/api/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachedProjectId)}`,
      )
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'Failed to detach project' }
    }
  },

  /** Add a linked local folder to a project (managed or external). */
  async addProjectFolder(
    http: HttpClient,
    projectId: string,
    path: string,
  ): Promise<{ folder?: any; error?: string }> {
    try {
      const res = await http.post<any>(
        `/api/local/projects/${encodeURIComponent(projectId)}/folders`,
        { path },
      )
      if (res.data?.folder) return { folder: res.data.folder }
      const errBody = (res.error ?? res.data ?? {}) as { error?: string }
      return { error: errBody.error ?? 'Failed to add folder' }
    } catch (err: any) {
      return { error: err?.message ?? 'Failed to add folder' }
    }
  },

  /** Remove a linked local folder. */
  async removeProjectFolder(
    http: HttpClient,
    projectId: string,
    folderId: string,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await http.delete(
        `/api/local/projects/${encodeURIComponent(projectId)}/folders/${encodeURIComponent(folderId)}`,
      )
      return { ok: true }
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'Failed to remove folder' }
    }
  },

  /**
   * Get (or create) the project-pinned workspace chat session. Routing the
   * project's chat through this session boots the anchor merged-root runtime.
   */
  /**
   * Mint an ADDITIONAL workspace chat session for a project — used by
   * "+ new chat" under the workspace-runtime model so a project can hold many
   * chats, each one a workspace session on the project's merged-root runtime.
   */
  async createProjectWorkspaceSession(
    http: HttpClient,
    projectId: string,
    opts: { name?: string; inferredName?: string } = {},
  ): Promise<{ session?: { id: string; workspaceId: string }; error?: string }> {
    try {
      const res = await http.post<any>(
        `/api/local/projects/${encodeURIComponent(projectId)}/workspace-sessions`,
        opts,
      )
      if (res.data?.session) return { session: res.data.session }
      const errBody = (res.error ?? res.data ?? {}) as { error?: string; message?: string }
      return { error: errBody.message ?? errBody.error ?? 'Failed to create workspace session' }
    } catch (err: any) {
      return { error: err?.message ?? 'Failed to create workspace session' }
    }
  },

  async getProjectWorkspaceSession(
    http: HttpClient,
    projectId: string,
  ): Promise<{ session?: { id: string; workspaceId: string }; attachments?: any[]; error?: string }> {
    try {
      const res = await http.post<any>(
        `/api/local/projects/${encodeURIComponent(projectId)}/workspace-session`,
        {},
      )
      if (res.data?.session) return { session: res.data.session, attachments: res.data.attachments ?? [] }
      const errBody = (res.error ?? res.data ?? {}) as { error?: string; message?: string }
      return { error: errBody.message ?? errBody.error ?? 'Failed to open workspace session' }
    } catch (err: any) {
      return { error: err?.message ?? 'Failed to open workspace session' }
    }
  },

  /**
   * Poll the readiness of a project's anchor merged-root runtime. `generation`
   * bumps on every fresh boot (e.g. a read-only attach that needs a
   * READONLY_ROOTS restart), and `ready` means the runtime answered a health
   * probe. Used to clear the Folders panel's "Restarting context…" indicator
   * on real readiness rather than a fixed timer.
   */
  async getWorkspaceRuntimeStatus(
    http: HttpClient,
    projectId: string,
  ): Promise<{ running: boolean; ready: boolean; generation: number }> {
    try {
      const res = await http.get<{ running?: boolean; ready?: boolean; generation?: number }>(
        `/api/local/projects/${encodeURIComponent(projectId)}/workspace-runtime-status`,
      )
      const d = res.data ?? {}
      return {
        running: !!d.running,
        ready: !!d.ready,
        generation: typeof d.generation === 'number' ? d.generation : 0,
      }
    } catch {
      return { running: false, ready: false, generation: 0 }
    }
  },

  /**
   * Toggle a project's `trustLevel`. Wired to the TrustPrompt modal.
   * Returns the updated project on success.
   */
  async setLocalFolderProjectTrust(
    http: HttpClient,
    projectId: string,
    trusted: boolean,
  ): Promise<{ project?: any; error?: string }> {
    try {
      const res = await http.post<{ project: any }>(
        `/api/local/projects/${encodeURIComponent(projectId)}/trust`,
        { trusted },
      )
      return { project: res.data?.project }
    } catch (err: any) {
      return { error: err?.message ?? 'Failed to update trust' }
    }
  },

  // ─── Tech stacks / app templates ──────────────────────────

  async getTechStacks(http: HttpClient) {
    const res = await http.get<{ stacks: TechStackSummary[] }>('/api/tech-stacks')
    const stacks = res.data?.stacks
    return Array.isArray(stacks) ? stacks : []
  },

  async getAppTemplates(http: HttpClient) {
    const res = await http.get<{ templates: AppTemplateSummary[] }>('/api/templates')
    const templates = res.data?.templates
    return Array.isArray(templates) ? templates : []
  },

  // ─── Eval Outputs ─────────────────────────────────────────

  async getEvalOutputs(http: HttpClient) {
    const res = await http.get<{ runs: EvalOutputRun[] }>('/api/eval-outputs')
    const runs = res.data?.runs
    return Array.isArray(runs) ? runs : []
  },

  async importEvalAsProject(
    http: HttpClient,
    params: { evalOutputPath: string; workspaceId: string; userId: string; name?: string },
  ) {
    const res = await http.post<{ project: { id: string; name: string; description: string } }>(
      '/api/eval-outputs/import',
      params,
    )
    return res.data?.project ?? null
  },

  // ─── Admin ───────────────────────────────────────────────

  async getMe(http: HttpClient) {
    const res = await http.get<{ ok: boolean; data?: { role?: string; adminScopes?: string[]; onboardingCompleted?: boolean; onboardingIntent?: OnboardingIntent | null; buddyLook?: unknown } }>('/api/me')
    return res.data
  },

  /** Saves the Shogo buddy preset; the server rejects an unknown id. */
  async setBuddyLook(http: HttpClient, preset: BuddyPresetId) {
    const res = await http.request<{ ok: boolean; data?: unknown }>('/api/me/buddy', { method: 'PUT', body: { preset } })
    return res.data
  },

  // ─── Admin: scoped access ─────────────────────────────────

  /** The catalog of assignable admin scopes (super_admin only). */
  async getAdminScopeCatalog(http: HttpClient) {
    const res = await http.get<{ ok: boolean; data?: AdminScopeDef[] }>('/api/admin/admin-scopes')
    return res.data?.data ?? []
  },

  /** Set a user's granular admin scopes (super_admin only). */
  async setUserAdminAccess(http: HttpClient, userId: string, scopes: string[]) {
    const res = await http.patch<{
      ok: boolean
      data?: { id: string; role: string; adminScopes: string[] }
    }>(`/api/admin/users/${encodeURIComponent(userId)}/admin-access`, { scopes })
    return res.data?.data ?? null
  },

  /** Marketplace creators with marketplace metrics + per-creator platform spend. */
  async getAdminCreators(http: HttpClient) {
    const res = await http.get<{ ok: boolean; data?: AdminCreatorStat[] }>('/api/admin/creators')
    return res.data?.data ?? []
  },

  /** Full per-creator profile: stats + published listings + affiliate 360. */
  async getAdminCreatorDetail(http: HttpClient, userId: string) {
    const res = await http.get<{ ok: boolean; data?: AdminCreatorDetail }>(
      `/api/admin/creators/${encodeURIComponent(userId)}`,
    )
    return res.data?.data ?? null
  },

  /**
   * Approve or reject a creator's video-creator (content CPM) program
   * application. Approval is the gate for both earning and payout of content
   * commissions. On approve, pass `contentCpmCents` to set the per-creator CPM
   * (cents per 1,000 views) and/or `contentPerVideoCapCents` to set the
   * per-creator per-video lifetime earnings cap (cents); null clears either
   * override (platform default). Requires super-admin or the creators:write scope.
   */
  async reviewContentApplication(
    http: HttpClient,
    affiliateId: string,
    action: 'approve' | 'reject',
    reason?: string,
    contentCpmCents?: number | null,
    contentPerVideoCapCents?: number | null,
  ) {
    const res = await http.post<{ ok: boolean; affiliate?: any; error?: any }>(
      `/api/admin/affiliates/${encodeURIComponent(affiliateId)}/content-application`,
      {
        action,
        reason,
        ...(contentCpmCents !== undefined ? { contentCpmCents } : {}),
        ...(contentPerVideoCapCents !== undefined ? { contentPerVideoCapCents } : {}),
      },
    )
    return res.data
  },

  /**
   * Affiliates/creators with approved, unpaid commissions an admin can
   * release. Powers the admin payout queue. Super-admin only.
   */
  async getAffiliatePayoutsOwed(http: HttpClient) {
    const res = await http.get<{ items?: AdminAffiliateOwed[] }>(
      '/api/admin/affiliates/payouts/owed',
    )
    return res.data?.items ?? []
  },

  /**
   * Manually release a single affiliate's approved, unpaid commissions via
   * Stripe Connect. Payouts are never automatic — this is the only trigger.
   * Super-admin only. Throws a `ShogoError` on failure so callers can map
   * `.status`/`.code` to a friendly message.
   */
  async payoutAffiliate(http: HttpClient, affiliateId: string) {
    const res = await http.post<{ ok: boolean; paidCents?: number; payoutId?: string }>(
      `/api/admin/affiliates/${encodeURIComponent(affiliateId)}/payout`,
      {},
    )
    return res.data
  },

  async completeOnboarding(
    http: HttpClient,
    body?: { intent?: OnboardingIntent; keepPlanOffer?: boolean },
  ) {
    const res = await http.post<{ ok: boolean }>('/api/onboarding/complete', body)
    return res.data
  },

  /**
   * Forget the kept plan offer (SHO-662) once the trial offer card was acted on
   * or dismissed, so it does not come back on another device.
   */
  async clearOnboardingIntent(http: HttpClient) {
    const res = await http.delete<{ ok: boolean }>('/api/onboarding/intent')
    return res.data
  },

  /**
   * The sign-up intent the server stored at sign-up (SHO-614). The app's own
   * copy lives in localStorage; this covers verifying the email on a device
   * that never opened the marketing link.
   */
  async getOnboardingIntent(http: HttpClient): Promise<SignupIntent | null> {
    const res = await http.get<{ ok: boolean; data?: { intent?: SignupIntent | null } }>(
      '/api/onboarding/intent',
    )
    return res.data?.data?.intent ?? null
  },

  async getGettingStarted(http: HttpClient): Promise<GettingStartedProgress | null> {
    const res = await http.get<{ ok: boolean; data?: GettingStartedProgress }>('/api/me/getting-started')
    return res.data?.data ?? null
  },

  async markAnnouncementSeen(http: HttpClient, version: string) {
    const res = await http.post<{ ok: boolean; version: string }>(
      '/api/me/announcements/seen',
      { version },
    )
    return res.data
  },

  // ─── License keys ─────────────────────────────────────────

  /**
   * Redeem a single-use license key against a workspace. The current
   * user must be a member of the workspace. Throws a `ShogoError` on
   * failure (404 invalid, 410 expired, 409 already redeemed, 403 not a
   * member) so callers can map `.status` to a friendly message.
   */
  async redeemLicenseKey(http: HttpClient, workspaceId: string, code: string) {
    const res = await http.post<{
      ok: boolean
      data?: { planId: string; grantId: string; expiresAt: string | null }
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/redeem-license`, { code })
    return res.data?.data ?? null
  },

  // ─── Local Security Preferences ───────────────────────────

  async getSecurityPrefs(http: HttpClient) {
    const res = await http.get<SecurityPrefs>('/api/local/security-prefs')
    return res.data ?? { mode: 'full_autonomy' as const, approvalTimeoutSeconds: 60 }
  },

  async saveSecurityPrefs(http: HttpClient, prefs: SecurityPrefs) {
    const res = await http.post<{ ok: boolean }>('/api/local/security-prefs', prefs)
    return res.data
  },

  // ─── Desktop local access (apps, computer use, dictation shortcuts) ───

  async getLocalAccessPrefs(http: HttpClient): Promise<{ configured: boolean; prefs: LocalAccessPrefs }> {
    const res = await http.get<{ configured: boolean; prefs: LocalAccessPrefs }>('/api/local/access-prefs')
    return res.data ?? { configured: false, prefs: defaultLocalAccess() }
  },

  async saveLocalAccessPrefs(http: HttpClient, prefs: Partial<LocalAccessPrefs>) {
    const res = await http.request<{ ok: boolean; prefs: LocalAccessPrefs }>('/api/local/access-prefs', {
      method: 'PUT',
      body: prefs,
    })
    return res.data
  },

  async sendPermissionResponse(
    http: HttpClient,
    projectId: string,
    response: { id: string; decision: 'allow_once' | 'always_allow' | 'deny'; pattern?: string },
  ) {
    const res = await http.post<{ ok: boolean }>(
      `/api/projects/${projectId}/permission-response`,
      response,
    )
    return res.data
  },

  // ─── Project Export/Import ──────────────────────────────────

  getProjectExportUrl(projectId: string): string {
    return `${API_URL}/api/projects/${projectId}/export`
  },

  async exportProjectBlob(
    projectId: string,
    opts?: {
      includeChats?: boolean
      /** When set, the archive is ZipCrypto-encrypted with this password. */
      password?: string
      authCookie?: string | null
      /**
       * When true, returns a plain source-code `.zip` (just the workspace
       * files, no `.shogo` metadata/manifest/chat-history) — what users mean
       * by "Download project (ZIP)". Ignores `password`/`includeChats`.
       */
      sourceOnly?: boolean
    },
  ): Promise<{ blob: Blob; filename: string }> {
    const url = api.getProjectExportUrl(projectId)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (opts?.authCookie) headers['Cookie'] = opts.authCookie

    // POST (not GET) so the password rides in the request body, never the URL.
    const res = await fetch(url, {
      method: 'POST',
      credentials: Platform.OS === 'web' ? 'include' : 'omit',
      headers,
      body: JSON.stringify(
        opts?.sourceOnly
          ? { sourceOnly: true }
          : {
              includeChats: opts?.includeChats !== false,
              ...(opts?.password ? { password: opts.password } : {}),
            },
      ),
    })
    if (!res.ok) {
      const text = await res.text()
      let message = text
      try {
        const body = JSON.parse(text)
        message = body?.error?.message ?? (typeof body?.error === 'string' ? body.error : text)
      } catch {
        // Non-JSON body; surface it verbatim.
      }
      throw new Error(message || `Export failed with status ${res.status}`)
    }

    const disposition = res.headers.get('content-disposition') || ''
    const match = disposition.match(/filename="?([^"]+)"?/)
    const filename = match?.[1] || (opts?.sourceOnly ? 'project.zip' : 'project.shogo')

    const blob = await res.blob()
    return { blob, filename }
  },

  async importProject(
    params: { file: Blob; workspaceId: string; filename?: string; includeChats?: boolean },
    authCookie?: string | null,
  ): Promise<{ id: string; name: string; description?: string | null } | null> {
    assertImportSize(params.file.size)

    const formData = new FormData()
    formData.append('file', params.file, params.filename || 'project.shogo')
    formData.append('workspaceId', params.workspaceId)
    formData.append('includeChats', params.includeChats === false ? 'false' : 'true')

    const headers: Record<string, string> = {}
    if (authCookie) headers['Cookie'] = authCookie

    const res = await fetch(`${API_URL}/api/projects/import`, {
      method: 'POST',
      body: formData,
      credentials: Platform.OS === 'web' ? 'include' : 'omit',
      headers,
    })
    if (!res.ok) {
      const text = await res.text()
      throw new Error(importErrorMessage(res.status, text, params.file.size))
    }

    const data = (await res.json()) as { project: { id: string; name: string; description?: string | null } }
    return data.project ?? null
  },

  /**
   * Streaming import with per-phase progress. Uses SSE (`Accept: text/event-stream`)
   * so the UI can render upload -> parse -> createProject -> writeFiles -> importChats
   * -> done, plus a live list of non-fatal per-file / per-chat errors.
   *
   * Upload progress (phase `upload`) is emitted only on web via XHR since
   * `fetch` does not expose upload progress. On native, upload is treated as
   * an indeterminate phase (no `upload` events are fired), then the SSE body
   * carries the server-side phases.
   */
  async importProjectStream(
    params: {
      file: Blob
      workspaceId: string
      filename?: string
      includeChats: boolean
      /** Unlocks a ZipCrypto password-protected archive. */
      password?: string
      /** Defaults to true; set false to skip bun install / generate / etc. */
      runBootstrap?: boolean
    },
    onProgress: (ev: ProjectImportProgress) => void,
  ): Promise<ImportDoneResult> {
    const filename = params.filename || 'project.shogo'
    assertImportSize(params.file.size)
    const opts = {
      file: params.file,
      workspaceId: params.workspaceId,
      includeChats: params.includeChats,
      password: params.password || '',
      runBootstrap: params.runBootstrap !== false,
      filename,
    }

    if (Platform.OS === 'web' && typeof XMLHttpRequest !== 'undefined') {
      return await importViaXhr(opts, onProgress)
    }
    return await importViaFetchSSE(opts, onProgress)
  },

  /** GET /api/workspaces/:id/permissions — the caller's effective workspace access. */
  async getWorkspacePermissions(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ ok?: boolean; data?: WorkspacePermissionsData }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/permissions`,
    )
    return res.data?.data ?? null
  },

  /**
   * GET /api/invite-links?workspaceId= — the workspace's shareable join links.
   * The workspaceId rides in the query so a desktop cloud workspace routes the
   * call through `/api/cloud/<id>` (SHO-454).
   */
  async getWorkspaceInviteLinks(http: HttpClient, workspaceId: string) {
    const res = await http.get<{ ok?: boolean; items?: WorkspaceInviteLink[] }>(
      `/api/invite-links?workspaceId=${encodeURIComponent(workspaceId)}`,
    )
    return res.data?.items ?? []
  },

  /** POST /api/invite-links — create a workspace join link with a role and expiry. */
  async createWorkspaceInviteLink(
    http: HttpClient,
    params: { workspaceId: string; role: 'admin' | 'member' | 'viewer'; expiresInDays?: 7 | 30 | null },
  ) {
    const res = await http.post<{ ok?: boolean; data?: WorkspaceInviteLink }>(
      `/api/invite-links?workspaceId=${encodeURIComponent(params.workspaceId)}`,
      {
        workspaceId: params.workspaceId,
        role: params.role,
        expiresInDays: params.expiresInDays === undefined ? 7 : params.expiresInDays,
      },
    )
    return res.data?.data ?? null
  },

  /** PATCH /api/invite-links/:id — enable or disable a link (managers only). */
  async setWorkspaceInviteLinkEnabled(http: HttpClient, workspaceId: string, linkId: string, enabled: boolean) {
    await http.patch(
      `/api/invite-links/${encodeURIComponent(linkId)}?workspaceId=${encodeURIComponent(workspaceId)}`,
      { enabled },
    )
  },

  /** DELETE /api/invite-links/:id — revoke a link (managers only). */
  async deleteWorkspaceInviteLink(http: HttpClient, workspaceId: string, linkId: string) {
    await http.delete(
      `/api/invite-links/${encodeURIComponent(linkId)}?workspaceId=${encodeURIComponent(workspaceId)}`,
    )
  },

  /**
   * PATCH /api/workspaces/:id/invite-policy — who may invite (SHO-454).
   * Owners and admins only (`workspace.settings:manage`).
   */
  async setWorkspaceInvitePolicy(
    http: HttpClient,
    workspaceId: string,
    invitePolicy: 'members' | 'admins',
  ) {
    await http.patch(`/api/workspaces/${encodeURIComponent(workspaceId)}/invite-policy`, { invitePolicy })
  },

  /**
   * POST /api/invitations — invite one address to a workspace by email.
   *
   * The `workspaceId` goes in the query as well as the body on purpose: on the
   * desktop, `routePath` only rewrites a call to `/api/cloud/<id>/…` when the
   * path or the query names the workspace, so a body-only workspaceId would
   * send a cloud workspace's invitation to the local server (SHO-454).
   */
  async sendInvitation(
    http: HttpClient,
    params: { workspaceId: string; email: string; role: 'admin' | 'member' | 'viewer' },
  ) {
    const res = await http.post<{ ok?: boolean; data?: unknown }>(
      `/api/invitations?workspaceId=${encodeURIComponent(params.workspaceId)}`,
      { email: params.email, role: params.role, workspaceId: params.workspaceId, status: 'pending' },
    )
    return res.data?.data ?? null
  },

  /**
   * POST /api/invitations/:id/resend — send a pending invitation's email again
   * and push its expiry out another 7 days (SHO-454).
   */
  async resendInvitation(http: HttpClient, workspaceId: string, invitationId: string) {
    const res = await http.post<{ ok?: boolean; data?: unknown }>(
      `/api/invitations/${encodeURIComponent(invitationId)}/resend?workspaceId=${encodeURIComponent(workspaceId)}`,
      {},
    )
    return res.data?.data ?? null
  },

  /** GET /api/projects/:id/permissions — the caller's effective project access. */
  async getProjectPermissions(http: HttpClient, projectId: string) {
    const res = await http.get<{ ok?: boolean; data?: ProjectPermissionsData }>(
      `/api/projects/${encodeURIComponent(projectId)}/permissions`,
    )
    return res.data?.data ?? null
  },

  /** PATCH /api/projects/:id/visibility (requires project.members:manage). */
  async setProjectVisibility(http: HttpClient, projectId: string, visibility: ProjectVisibility) {
    await http.patch(`/api/projects/${encodeURIComponent(projectId)}/visibility`, { visibility })
  },

  /** GET /api/projects/:id/members (requires project.members:manage). */
  async getProjectMembers(http: HttpClient, projectId: string) {
    const res = await http.get<{ ok?: boolean; data?: ProjectMembersData }>(
      `/api/projects/${encodeURIComponent(projectId)}/members`,
    )
    return res.data?.data ?? null
  },

  /**
   * POST /api/projects/:id/members — grants an explicit project role to an
   * existing user (outside users become guests) or, for unknown emails,
   * creates a pending project invitation.
   */
  async addProjectMember(
    http: HttpClient,
    projectId: string,
    body: { userId?: string; email?: string; role: ProjectRole },
  ) {
    const res = await http.post<{ ok?: boolean; data?: { member?: ProjectMemberEntry; invitation?: ProjectInvitationEntry } }>(
      `/api/projects/${encodeURIComponent(projectId)}/members`,
      body,
    )
    return res.data?.data ?? {}
  },

  async updateProjectMember(http: HttpClient, projectId: string, memberId: string, role: ProjectRole) {
    await http.patch(
      `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(memberId)}`,
      { role },
    )
  },

  async removeProjectMember(http: HttpClient, projectId: string, memberId: string) {
    await http.delete(
      `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(memberId)}`,
    )
  },

  /** DELETE /api/invitations/:id — revokes a workspace or project invitation. */
  async revokeInvitation(http: HttpClient, invitationId: string) {
    await http.delete(`/api/invitations/${encodeURIComponent(invitationId)}`)
  },
}

// ─── Project import — streaming helpers ────────────────────────

export interface RequiredCredential {
  channel: string
  field: string
  label: string
}

export interface ImportDoneResult {
  id: string
  name: string
  description?: string | null
  stats?: {
    filesWritten: number
    filesSkipped: number
    chatsImported: number
    chatsSkipped: number
  }
  requiredCredentials?: RequiredCredential[]
  warnings?: string[]
  secretsAutoFilled?: boolean
}

export type ProjectImportProgress =
  | { phase: 'upload'; loaded: number; total: number }
  | { phase: 'parse' }
  | { phase: 'createProject' }
  | { phase: 'writeFiles'; done: number; total: number }
  | { phase: 'importChats'; done: number; total: number }
  | {
      phase: 'syncToS3'
      status: 'running' | 'ok' | 'failed' | 'skipped'
      bytes?: number
      durationMs?: number
      message?: string
    }
  | {
      phase: 'done'
      project: { id: string; name: string; description?: string | null }
      stats: {
        filesWritten: number
        filesSkipped: number
        chatsImported: number
        chatsSkipped: number
      }
      requiredCredentials?: RequiredCredential[]
      warnings?: string[]
      secretsAutoFilled?: boolean
    }
  | { phase: 'error'; message: string; fatal: boolean }

/**
 * Parse an SSE text stream into discrete events. Handles multi-chunk events
 * where a single SSE frame spans multiple `read()` results.
 */
function createSSEParser(onEvent: (event: string, data: string) => void) {
  let buffer = ''
  return (chunk: string) => {
    buffer += chunk
    // SSE frames are separated by a blank line (`\n\n`).
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      let event = 'message'
      const dataLines: string[] = []
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      }
      if (dataLines.length > 0) onEvent(event, dataLines.join('\n'))
    }
  }
}

function handleSSEEvent(
  event: string,
  data: string,
  onProgress: (ev: ProjectImportProgress) => void,
  state: {
    done?: ImportDoneResult
    fatal?: string
  },
) {
  try {
    const parsed = JSON.parse(data)
    if (event === 'progress') {
      onProgress(parsed as ProjectImportProgress)
    } else if (event === 'error') {
      onProgress({
        phase: 'error',
        message: parsed.message || 'Unknown error',
        fatal: false,
      })
    } else if (event === 'done') {
      state.done = {
        id: parsed.project.id,
        name: parsed.project.name,
        description: parsed.project.description,
        stats: parsed.stats,
        requiredCredentials: parsed.requiredCredentials || [],
        warnings: parsed.warnings || [],
        secretsAutoFilled: !!parsed.secretsAutoFilled,
      }
      onProgress({
        phase: 'done',
        project: parsed.project,
        stats: parsed.stats,
        requiredCredentials: parsed.requiredCredentials || [],
        warnings: parsed.warnings || [],
        secretsAutoFilled: !!parsed.secretsAutoFilled,
      })
    } else if (event === 'fatal') {
      state.fatal = parsed.message || 'Import failed'
      onProgress({
        phase: 'error',
        message: state.fatal!,
        fatal: true,
      })
    }
  } catch {
    // Drop malformed frames — keep the stream alive.
  }
}

interface ImportHelperOpts {
  file: Blob
  workspaceId: string
  includeChats: boolean
  password: string
  runBootstrap: boolean
  filename: string
}

function buildImportFormData(opts: ImportHelperOpts): FormData {
  const fd = new FormData()
  fd.append('file', opts.file, opts.filename)
  fd.append('workspaceId', opts.workspaceId)
  fd.append('includeChats', opts.includeChats ? 'true' : 'false')
  if (opts.password) fd.append('password', opts.password)
  if (!opts.runBootstrap) fd.append('runBootstrap', 'false')
  return fd
}

async function importViaFetchSSE(
  opts: ImportHelperOpts,
  onProgress: (ev: ProjectImportProgress) => void,
): Promise<ImportDoneResult> {
  const res = await fetch(`${API_URL}/api/projects/import`, {
    method: 'POST',
    body: buildImportFormData(opts),
    credentials: Platform.OS === 'web' ? 'include' : 'omit',
    headers: { Accept: 'text/event-stream' },
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(importErrorMessage(res.status, text, opts.file.size))
  }

  const state: { done?: ImportDoneResult; fatal?: string } = {}
  const parser = createSSEParser((event, data) =>
    handleSSEEvent(event, data, onProgress, state),
  )

  const reader = res.body?.getReader()
  if (!reader) {
    // Server didn't stream — fall back to reading the whole body as text.
    const text = await res.text()
    parser(text)
  } else {
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) parser(decoder.decode(value, { stream: true }))
    }
  }

  if (state.fatal) throw new Error(state.fatal)
  if (!state.done) throw new Error('Import finished without a `done` event')
  return state.done
}

async function importViaXhr(
  opts: ImportHelperOpts,
  onProgress: (ev: ProjectImportProgress) => void,
): Promise<ImportDoneResult> {
  return await new Promise((resolve, reject) => {
    const formData = buildImportFormData(opts)

    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_URL}/api/projects/import`, true)
    xhr.setRequestHeader('Accept', 'text/event-stream')
    xhr.withCredentials = true
    xhr.responseType = 'text'

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        onProgress({ phase: 'upload', loaded: ev.loaded, total: ev.total })
      }
    }
    xhr.upload.onload = () => {
      onProgress({ phase: 'upload', loaded: opts.file.size, total: opts.file.size })
    }

    const state: { done?: ImportDoneResult; fatal?: string } = {}
    const parser = createSSEParser((event, data) =>
      handleSSEEvent(event, data, onProgress, state),
    )

    let processed = 0
    xhr.onprogress = () => {
      // responseText grows as SSE frames arrive.
      const text = xhr.responseText
      if (text.length > processed) {
        parser(text.slice(processed))
        processed = text.length
      }
    }

    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(importErrorMessage(xhr.status, xhr.responseText, opts.file.size)))
        return
      }
      const text = xhr.responseText
      if (text.length > processed) {
        parser(text.slice(processed))
        processed = text.length
      }
      if (state.fatal) reject(new Error(state.fatal))
      else if (!state.done) reject(new Error('Import finished without a `done` event'))
      else resolve(state.done)
    }
    xhr.onerror = () => reject(new Error('Network error during import'))
    xhr.ontimeout = () => reject(new Error('Import timed out'))

    xhr.send(formData)
  })
}

export interface SecurityPrefs {
  mode: 'strict' | 'balanced' | 'full_autonomy'
  overrides?: {
    shellCommands?: { allow?: string[]; deny?: string[] }
    fileAccess?: { allow?: string[]; deny?: string[] }
    network?: { allowedDomains?: string[] }
    mcpTools?: { autoApprove?: string[] }
    /** Per-tool: allow, ask a person first, or block. */
    actions?: Record<string, 'allow' | 'ask' | 'block'>
  }
  approvalTimeoutSeconds?: number
}

/**
 * Per-listing onboarding messages keyed by listing slug. Slugs match the
 * legacy template ids 1:1 after the templates → marketplace migration,
 * so existing entries continue to fire for users installing the same
 * agents from the marketplace.
 */
const LISTING_ONBOARDING_MESSAGES: Record<string, string> = {
  'equity-research-terminal':
    'The "Equity Research Terminal" agent has been installed. Start by asking me for the stock, sector, or watchlist I want analyzed, plus my time horizon and risk tolerance. Explain that you can run stock screening, DCF valuation, competitive landscape, and earnings-note workflows, and that you will only use sourced or user-provided market data.',
  'portfolio-risk-desk':
    'The "Portfolio Risk Desk" agent has been installed. Start portfolio discovery: ask me for my holdings with approximate weights, total portfolio value, time horizon, risk tolerance, account type, and my biggest concern. Explain that you can assess concentration, stress tests, correlations, liquidity, and rebalance ideas, but will not give trade instructions without confirmation.',
  'technical-quant-lab':
    'The "Technical Quant Lab" agent has been installed. Ask me for the ticker, current position if any, timeframe, and whether I want a technical setup, quant pattern scan, options-signal review, or trade-plan draft. Make clear that signals are hypotheses and must be backed by current/user-provided data.',
  'dividend-income-builder':
    'The "Dividend Income Builder" agent has been installed. Ask me for my investment amount, monthly income goal, account type, tax bracket if relevant, risk tolerance, and preferred sectors. Explain that you can build dividend candidate lists, safety checks, income projections, and DRIP scenarios from sourced or user-provided data.',
  'macro-market-briefing':
    'The "Macro Market Briefing" agent has been installed. Ask me for my current holdings or sectors, geographic focus, time horizon, and biggest macro concern. Explain that you can brief rates, inflation, Fed policy, GDP, USD, employment, global risks, sector rotation, and portfolio impact using cited sources.',
}

export function getOnboardingMessage(listingTitle: string, listingSlug?: string): string {
  if (listingSlug && LISTING_ONBOARDING_MESSAGES[listingSlug]) {
    return LISTING_ONBOARDING_MESSAGES[listingSlug]
  }
  return `The "${listingTitle}" agent has been installed. Give me a short summary of what's ready and how to customize it or connect tools. Be concise — a few bullet points max, no walls of text.`
}

export interface TechStackSummary {
  id: string
  name: string
  description: string
  tags: string[]
  runtime?: {
    devServer?: string
    buildCommand?: string
    templateApiPort?: number
  }
  capabilities?: {
    webEnabled?: boolean
    browserEnabled?: boolean
    shellEnabled?: boolean
    heartbeatToolsEnabled?: boolean
    imageGenEnabled?: boolean
    videoGenEnabled?: boolean
    musicGenEnabled?: boolean
    threeDGenEnabled?: boolean
    memoryEnabled?: boolean
    quickActionsEnabled?: boolean
    sdkGuideEnabled?: boolean
    integrationsEnabled?: boolean
    channelsEnabled?: boolean
  }
}

export interface AppTemplateSummary {
  name: string
  description: string
  complexity: 'beginner' | 'intermediate' | 'advanced'
  features: string[]
  models: string[]
  tags: string[]
  useCases: string[]
  techStack: {
    database: string
    orm?: string
    frontend: string
    router?: string
    sdk?: string
    backend?: string
    [key: string]: string | undefined
  }
}

export interface EvalOutputEntry {
  id: string
  name: string
  description: string
  icon: string
  passed: boolean
  score: { earned: number; max: number; percentage: number }
  tags: string[]
  path: string
}

export interface EvalOutputRun {
  track: string
  timestamp: string
  dirName: string
  entries: EvalOutputEntry[]
}
