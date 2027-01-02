// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Which models are synced between a desktop and the cloud, and which never are.
 *
 * A hosted workspace's rows live in both databases and sync both ways
 * (SHO-185, SHO-285). That copy is only acceptable
 * because of this file: every model is classified here, `mirror` or `never`,
 * and `machine-sync.test.ts` fails when the schema grows a model nobody
 * classified. A new model therefore cannot silently leak to the cloud, and
 * cannot silently go missing from a panel either.
 *
 * Three more rules the same test enforces:
 *   • every foreign key out of a `mirror` model points at a `mirror` model, or
 *     is nullable (the copy writes `null`);
 *   • every single-field unique on a `mirror` model is either an id-like value
 *     the desktop already keeps globally unique, or has a rewrite below;
 *   • the two schemas (`schema.prisma`, `schema.local.prisma`) agree on the
 *     model list, so the desktop and the cloud cannot drift apart in secret.
 */

/**
 * Models synced both ways for a hosted workspace.
 *
 * Declared parents first: this list *is* the order a snapshot is sent in. A
 * packaged desktop has no `schema.prisma` to work an order out from, and a child
 * sent before its parent fails the cloud's foreign key and restarts the whole
 * snapshot (PERF-14). `machine-sync-models.test.ts` fails when it is out of order.
 */
export const MIRROR_MODELS: readonly string[] = [
  // ── Identity and tenancy ──
  // The desktop's local `User` is copied so messages have an author; its email
  // is rewritten (`REWRITES`) so it can never sign in.
  'User',
  'Workspace',
  'Folder',

  // ── Projects and their agent configuration ──
  'Project',
  'Member',
  'StarredProject',
  'ProjectFolder',
  'ProjectAttachment',
  'ProjectCheckpoint',
  'ProjectBucketObject',
  'AgentConfig',
  'ProjectAgent',
  'WorkspaceAgentProfile',
  // Workspace RBAC (SHO-417): who may use which models and abilities. The
  // desktop enforces the same policy, so the rows travel both ways. The audit
  // trail does not — it is a per-machine record of what happened here.
  'AccessPolicy',

  // ── Chat ──
  'ChatSession',
  'ChatSessionProject',
  'ChatMessage',
  'ChatQueuedMessage',
  'MessageFeedback',
  'ToolCallLog',
  'BackgroundTask',
  'Plan',

  // ── Goals and schedules (the desktop runs them; either side edits them) ──
  'Goal',
  'GoalEvent',
  'AgentSchedule',
  // Triggers are workspace agent config like a schedule: the cloud's event bus
  // dispatches them (WorkspaceEvent/EventDelivery stay cloud-only), so it can
  // only fire what its own database holds (SHO-285).
  'EventSubscription',
  'AgentTask',

  // ── Cost analytics (SHO-590) ──
  // The desktop writes one row per finished agent run, which is what the Cost
  // Optimizer and the Heartbeats cost column read. It is analytics, not money:
  // no billing path touches it, and the wallet is metered by the cloud's own
  // per-call ledger. Without the mirror a hosted workspace's Cost Optimizer is
  // empty on both surfaces (SHO-590 §B). `UsageEvent` stays `never` — that one
  // IS the billing ledger, and a second copy would double-count the money.
  'AgentCostMetric',

  // ── Team chat ──
  'Conversation',
  'Huddle',
  'HuddleParticipant',
  'ConversationMember',
  'ConversationMessage',
  'ConversationMention',
  'ConversationReaction',
  'ConversationVote',
  'ConversationAttachment',
  'ChatUserSettings',
  'ConversationPin',
  'ConversationDoc',
  'ConversationDocRevision',
  'ConversationDocArchive',
  'SavedMessage',
  'ThreadSidebarPin',
  'ConversationDraft',
  'ScheduledMessage',
  'ChatReminder',
  'ChatInboxItem',
  'CustomEmoji',
  'UserGroup',
  'UserGroupMember',

  // ── Boards ──
  'Board',
  'BoardColumn',
  'WorkItem',
  'WorkItemEvent',
  'WorkItemLink',
  'WorkItemSubscription',
  'ProblemOccurrence',

  // ── Meetings, voice project config ──
  'Meeting',
  'MeetingTemplate',
  'VoiceProjectConfig',

  // ── Feature sessions (the spec/plan documents a project agent works from) ──
  'FeatureSession',
  'Requirement',
  'DesignDecision',
  'ClassificationDecision',
  'AnalysisFinding',
  'IntegrationPoint',
  'TestCase',
  'ImplementationTask',
  'TaskDependency',
  'TestSpecification',
  'ImplementationRun',
  'TaskExecution',
] as const

/**
 * Models that never leave the machine, grouped by the reason they don't.
 *
 * Keep a model out of here only if a Studio panel reads it while that machine is
 * selected; otherwise it belongs in one of these lists with its reason.
 */
const NEVER_CREDENTIALS = [
  'Session', // sign-in session
  'Account', // OAuth provider link
  'Verification', // one-time codes
  'ApiKey', // could sign in as the workspace
  // SHO-384: the sealed workspace-root .env* blob. Decrypted only by the cloud
  // API's key, for one cloud pod's runtime key — a desktop's own disk is its
  // source of truth, so copying the row would hand it ciphertext it cannot read.
  'WorkspaceRootSecret',
  'UserIdentityLink', // maps a cloud identity to a local one
  'UserIntegrationConnection', // OAuth tokens
  'UserIntegrationGrant',
  'UserIntegrationWorkspaceGrant',
  'IntegrationCredentialPolicy',
  'IntegrationCredentialApproval',
  'IntegrationCredentialAudit',
  'GitHubConnection', // installation token
  'SlackWorkspaceInstallation',
  'SlackUserLink',
  'SlackChannelSettings',
  'SlackProjectRoutingRule',
  'ChatInstallation',
  'ChatIdentityLink',
  'WhatsAppNumberBinding', // Meta business token; cloud owns the platform webhook
  'Invitation',
  'InviteLink',
  'WorkspaceGrant',
  'LicenseKey',
  'AppInstall',
  'AppInstallGrant',
  'PushSubscription',
  'MobilePushSubscription',
  'Notification', // the desktop's own inbox
  'DeviceActiveDay',
  'DeviceVersionEvent',
  'SignupAttribution',
] as const

const NEVER_BILLING = [
  'BillingAccount',
  'Subscription',
  'UsageWallet',
  // Shogo credit (SHO-572): the balance is server money, granted and spent on
  // the workspace's home region; a desktop's copy would be a second ledger.
  'ShogoCreditGrant',
  // Learn rewards (SHO-573): minted by the LinkedIn callback, which also grants
  // the credit. A desktop must never push a payout row.
  'LearnReward',
  'UsageEvent',
  'InstanceSubscription',
  'StorageUsage',
  // Money/metering, never synced: each region measures and bills only the
  // workspaces it homes, so a peer's copy would just overwrite the day's peak.
  'StorageUsageDaily',
  'VoiceCallMeter',
  'LiveSessionMeter',
  'BudgetAlert',
  'ProxyTurn', // token accounting for billing
  'Affiliate',
  'AffiliateClick',
  'AffiliateAttribution',
  'AffiliateCommission',
  'AffiliatePayout',
  'AffiliateCommissionTier',
  'AffiliateSocialAccount',
  'AffiliatePost',
  'AffiliatePostSnapshot',
  'MarketplaceListing',
  'MarketplaceListingVersion',
  'MarketplaceInstall',
  'MarketplaceReview',
  'MarketplaceTransaction',
  'TrialRedemption', // card-backed trial, keyed by Stripe ids
  // SHO-428: the $99 Solo Founder purchase — the checkout session, the
  // subscription it became, `status` (active / rejected_prepaid / refunded)
  // and the refund. Same shape as TrialRedemption: created by the Stripe
  // webhook on the cloud and never something a desktop may claim. The pack it
  // installs (channels, boards, agents) syncs as ordinary content; `progress`
  // is written where the row lives, so the Course board and its gate work on a
  // desktop but lesson progress is read from the cloud panel.
  'CourseEnrollment',
  // learn.shogo.ai progress and badges: per person (no workspace), written only
  // by the cloud /api/learn routes, so a desktop reads them from the cloud.
  'LearnLessonCompletion',
  'LearnBadge',
  // SHO-308: the metered minutes behind `published_hosting` — the input to
  // consumeUsage, so the cloud's own accounting, never a synced row.
  'PublishedUsageMinute',
  // SHO-323: the monthly Updates charge, same shape (consumeUsage's input).
  'NativeUsageMonth',
  'NativeBuild', // per-build EAS state and the charge attached to it
  // SHO-424: compute metering. `VmUsageHour` counts a metal VM's seconds per
  // workspace/project/cause and is the input to consumeUsage, so like the two
  // groups above it is the cloud's own accounting. `VmMeterCursor` is the
  // read-modify-write guard in front of it — the (agentMs, appMs, idleMs) triple
  // is compared and swapped so two pods of the ingesting region cannot charge
  // the same seconds twice; a synced copy would hand that guard to a second
  // writer. Both are produced by metal heartbeats against a host a desktop does
  // not run, so its copies of these tables correctly stay empty.
  'VmUsageHour',
  'VmMeterCursor',
] as const

const NEVER_CLOUD_PLATFORM = [
  'Instance', // the cloud's machine registry
  'AbuseFlag', // the cloud's trust-and-safety ban record
  'SignupRiskAssessment', // the cloud's signup anti-abuse record
  'AccountNetworkSighting', // the cloud's record of every network an account used
  'RemoteAction', // the cloud's audit trail
  'EventDelivery',
  'WorkspaceEvent',
  'CustomDomain', // DNS is issued by the cloud
  // SHO-308: the published hosting itself — the ksvc's scale/size, the DB the
  // environment was provisioned, and the image revisions that are running.
  // Those are cloud facts about a running service; a desktop neither runs them
  // nor may claim them, so its copy of these tables stays empty.
  'PublishedEnvironment',
  'PublishedDeployment',
  // SHO-323: native release — the EAS app mapping, the releases and the builds
  // are cloud facts created by our Expo account. A desktop neither starts them
  // nor may claim them, and its signing material never travels.
  'NativeApp',
  'NativeRelease',
  'NativeAppCredential',
  'NativeSigningCredential',
  'ProjectAuthConfig', // published-site auth, cloud-served
  // SHO-417: the RBAC audit trail is a per-machine record of denials and
  // policy changes. Syncing it would merge two machines' histories into one
  // and make "who was denied here" unanswerable.
  'AccessAuditEvent',
  'ProjectAuthSignIn',
  'PlatformSetting',
  'ModelProvider',
  'ModelDefinition',
  'WorkspaceModelVisibility',
  'SubagentModelOverride',
  'InfraSnapshot',
  'AnalyticsDigest',
  'EvalRun',
  'EvalRunResult',
  'EvalRun',
  'AgentEvalSet',
  'AgentEvalResult',
  'ModelExperiment',
  'CreatorProfile',
  'CreatorBadge',
  'CreatorFollow',
  'SocialProfile', // provider tokens
  'SocialAccount',
  'SocialPost',
  'SocialPostTarget',
  'SocialRelayedEvent',
  'SocialConversation',
  'SocialMessage',
  'SocialComment',
  'SocialAutomation',
  'SocialAutomationRun',
  'Registry', // component registry — cloud platform data
  'ComponentDefinition',
  'RendererBinding',
  'LayoutTemplate',
  'Composition',
  'ComponentSpec',
  'AgentCall',
  'AgentCallSessionLink',
] as const

const NEVER_MACHINE_LOCAL = [
  'AgentWake', // a queued run on this machine
  'ChatTurnFrame', // live SSE frames for a turn in flight; a crash on this machine, not a syncable row
  'ConversationMessageEmbedding', // a local vector index, rebuilt on demand
  'ConversationAttachmentChunk', // file text for retrieval, local only
  'MachineSyncState',
  'MachineMirrorRow',
  'MachineSyncChange',
  'HostSyncChange', // the cloud's change feed for hosted workspaces (SHO-285)
  // A move is a job on the machine that started it: its cursors and id map
  // describe bytes in flight between two instances, and mean nothing elsewhere.
  'WorkspaceMove',
  // An approval is minted and spent by the instance that runs the write, and a
  // relayed call carries only its id (SHO-389). Copying the row would let one
  // machine spend another's approval.
  'CrossWorkspaceApproval',
  'CrossWorkspaceAudit',
] as const

const NEVER_LIVE_CALL = [
  'HuddleInvite', // ringing state for the call in progress
  'HuddleJoinRequest', // the waiting room in front of a call in progress
  'HuddleWake', // which transcript line already woke the agent, for the call in progress
] as const

// Shogo Mail: mail is received (provider webhook / IMAP poll) and sent by the
// instance that holds the domain at its provider, and an IMAP account's password
// must never travel. The mailbox's conversation and its messages still mirror.
const NEVER_MAIL = [
  'MailDomain',
  'Mailbox',
  'MailThread',
  'MailMessage',
  'MailSender',
  'MailRule',
  'MailSuppression',
  'MailAccount',
] as const

// Lifecycle email is sent by the cloud to a person: the ledger is what keeps a
// nudge or an abandoned-checkout mail from going out twice, so it is the cloud's
// own delivery record, keyed on a user id and carrying no workspace content. A
// desktop sends none of this mail and has nothing to replay from the rows.
const NEVER_LIFECYCLE_EMAIL = ['LifecycleEmailSend'] as const

const NEVER_REASONS: Array<[readonly string[], string]> = [
  [NEVER_CREDENTIALS, 'credentials, sign-in or identity linkage'],
  [NEVER_BILLING, 'billing, metering or marketplace money'],
  [NEVER_CLOUD_PLATFORM, 'cloud platform data (registry, events, social, evals)'],
  [NEVER_MACHINE_LOCAL, 'machine-local run state or derived index'],
  [NEVER_LIVE_CALL, 'live call signalling state'],
  [NEVER_MAIL, 'mail is served by the instance that holds the domain at its provider'],
  [NEVER_LIFECYCLE_EMAIL, 'the cloud\'s lifecycle-email delivery ledger'],
]

/** `Model → why it never leaves the machine`. */
export const NEVER_MODELS: Readonly<Record<string, string>> = (() => {
  const map: Record<string, string> = {}
  for (const [models, reason] of NEVER_REASONS) {
    for (const model of models) map[model] = reason
  }
  return map
})()

const MIRROR_SET: ReadonlySet<string> = new Set(MIRROR_MODELS)

export type ModelClassification =
  | { kind: 'mirror' }
  | { kind: 'never'; reason: string }

export function classifyModel(model: string): ModelClassification | null {
  if (MIRROR_SET.has(model)) return { kind: 'mirror' }
  const reason = NEVER_MODELS[model]
  return reason ? { kind: 'never', reason } : null
}

export function isMirroredModel(model: string): boolean {
  return MIRROR_SET.has(model)
}

/**
 * Single-field uniques on a model the cloud also holds, whose values the desktop
 * already keeps globally unique — a cuid, a uuid, a random share token. Two
 * desktops cannot collide on these, so no rewrite is needed.
 *
 * Listed one by one so a *new* unique field fails the test until somebody says
 * which it is. `Model.field` for a single-field unique, `Model` for the id.
 */
export const UNIQUE_SAFE: ReadonlySet<string> = new Set([
  // ids: cuid()/uuid() generated by the desktop, never user-chosen
  'AgentConfig.projectId',
  'WorkspaceAgentProfile.workspaceId',
  'VoiceProjectConfig.projectId',
  'ConversationPin.messageId',
  'ConversationDoc.conversationId',
  'Meeting.shareToken',
  'Huddle.activeKey',
  'Huddle.roomName',
  // The account whose Personal this is (SHO-285 Update 2): one user id, the same
  // on both sides, so two devices cannot collide on it.
  'Workspace.personalOwnerId',
  // A subagent run id (`a-<label>-<hex>`), minted per run by the machine that
  // ran it, so two desktops cannot collide (SHO-590).
  'AgentCostMetric.agentRunId',
])

/**
 * The columns a device may supply for a model whose other columns belong to the
 * cloud. `id` is always carried — it is the join key — and `email` comes from
 * the `User.email` rewrite below. Everything else on a synced `User` row
 * (`role`, `adminScopes`, `emailVerified`, the ban fields, `homeRegion`, the
 * canonical and funnel columns) is the cloud's to set, so a device cannot mint
 * a privileged account and a new privileged column is safe by default.
 */
export const DEVICE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  User: ['name', 'image', 'createdAt', 'updatedAt'],
}

/** `row` cut down to the columns a device is allowed to supply for `model`. */
export function deviceRow(model: string, row: Record<string, unknown>): Record<string, unknown> {
  const allow = DEVICE_FIELDS[model]
  if (!allow) return { ...row }
  const out: Record<string, unknown> = {}
  if (row.id !== undefined) out.id = row.id
  for (const field of allow) {
    if (row[field] !== undefined) out[field] = row[field]
  }
  return out
}

/**
 * Columns the cloud owns on a model a device also writes (SHO-756): disk sizes
 * and metering cursors, the publish pipeline's state and the paid always-on
 * flag. Ingest keeps the cloud's value when the row already exists and drops
 * the column on create, so the row's default applies. One line per new column.
 */
export const CLOUD_OWNED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Workspace: [
    'diskAddonBilledThrough',
    'instanceSize',
    'runtimeDiskGiB',
    'diskAutoGrow',
    'diskAutoGrowMaxGiB',
    'runtimeDiskAutoGrewAt',
  ],
  Project: [
    'workspaceDiskGiB',
    'diskAutoGrewAt',
    'publishedAlwaysOn',
    'publishedAt',
    'publishStatus',
    'publishError',
    'publishStatusAt',
    'publishedCommitSha',
    'publishedTag',
    'knativeServiceName',
  ],
}

/**
 * The domain the cloud gives a `User` row it creates from a device's local
 * user: the account can never sign in, and this suffix is how the cloud tells
 * a device account row from a real person (SHO-756).
 */
export const MACHINE_USER_EMAIL_SUFFIX = '@machines.shogo.invalid'

/** Values the cloud must rewrite on the way in: the globally unique ones, and
 * the ones a device may never choose. */
export interface RewriteContext {
  instanceId: string
  /** `Workspace.homeRegion` for the machine. */
  homeRegion: string
}

/**
 * `Model.field → value`. The two human-chosen globals; everything else a desktop
 * sends is either an id or scoped by one.
 */
export const REWRITES: Readonly<
  Record<string, (row: Record<string, unknown>, ctx: RewriteContext) => unknown>
> = {
  /**
   * Every desktop calls its workspace the same thing (`local@shogo.local`'s
   * personal workspace), so the slug collides. The suffix also makes the copy
   * obvious in a database dump.
   *
   * The account's Personal is the exception (SHO-285 Update 2): it is one row
   * with one id on every surface, so it keeps the cloud's slug and never grows
   * a `-m-` suffix.
   */
  'Workspace.slug': (row, ctx) => {
    if (row.personalOwnerId) return row.slug
    const slug = typeof row.slug === 'string' && row.slug ? row.slug : 'workspace'
    const suffix = `-m-${ctx.instanceId.slice(0, 8)}`
    // Rows round-trip now (SHO-285): a slug that came down already suffixed
    // keeps one suffix.
    return slug.endsWith(suffix) ? slug : `${slug}${suffix}`
  },
  /**
   * The host (SHO-285): its compute is this desktop, and cloud workers skip it.
   * The Personal is never hosted — it runs where the person is (cloud or the
   * desktop they are sitting at), so it stays null.
   */
  'Workspace.hostInstanceId': (row, ctx) => (row.personalOwnerId ? null : ctx.instanceId),
  /** The retired read-only copy marker. */
  'Workspace.machineInstanceId': () => null,
  /** The copy lives in the region that received it, not the desktop's idea of one. */
  'Workspace.homeRegion': (_row, ctx) => ctx.homeRegion,
  /** A local user must never be able to sign in with a cloud session. */
  'User.email': (row) => `${String(row.id)}${MACHINE_USER_EMAIL_SUFFIX}`,
  /**
   * A synced account is an ordinary account (SHO-756). `DEVICE_FIELDS` already
   * drops these columns on the create path; these constant rewrites are the
   * second guard, and they also keep the columns out of the change feed, which
   * leaves every rewritten field behind.
   */
  'User.role': () => 'user',
  'User.adminScopes': () => [],
  'User.emailVerified': () => false,
  'User.bannedAt': () => null,
  'User.banReason': () => null,
  'User.bannedByUserId': () => null,
  /** Machine projects are not published by the cloud; keep the unique column empty. */
  'Project.publishedSubdomain': () => null,
  /**
   * A Composio trigger is registered against the cloud's Composio account, so
   * only the cloud may hold its id — a desktop copy would collide with it.
   */
  'EventSubscription.composioTriggerId': () => null,
  /**
   * The huddle's guest join secret. The call runs on the machine that started
   * it, so a copy on the cloud could only ever admit somebody to a call that is
   * not there — and a join secret is not something the copy should hold. The
   * machine keeps minting the real link.
   */
  'Huddle.linkToken': () => null,
}

/**
 * Fields the cloud rewrote on the way in. The change feed back down to the
 * desktop leaves them out, so the desktop keeps its own values (SHO-285).
 */
export function rewrittenFields(model: string): string[] {
  return Object.keys(REWRITES)
    .filter((key) => key.split('.')[0] === model)
    .map((key) => key.split('.')[1])
}

/** Apply the rewrites for one model to one row. */
export function applyRewrites(
  model: string,
  row: Record<string, unknown>,
  ctx: RewriteContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row }
  for (const [key, rewrite] of Object.entries(REWRITES)) {
    const [rewriteModel, field] = key.split('.')
    if (rewriteModel !== model) continue
    out[field] = rewrite(out, ctx)
  }
  return out
}

/** Prisma Client property for a model name (`MachineSyncState` → `machineSyncState`). */
export function delegateName(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1)
}
