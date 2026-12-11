// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Resolver-coverage CI guard.
 *
 * Every Prisma model that carries a `workspaceId` or `projectId` scalar is a
 * workspace-owned (tenant) table, so a mutation to it MUST resolve to a single
 * home region — otherwise it becomes a multi-writer row and reintroduces the
 * exact replication-conflict class region write-ownership exists to kill.
 *
 * This test parses prisma/schema.prisma and fails if such a model is neither
 *   - resolvable by the home-region router (present in `WORKSPACE_RESOLVED_MODELS`
 *     or `USER_RESOLVED_MODELS`), nor
 *   - explicitly listed in `EXEMPT` below with a documented reason.
 *
 * When this fails on a NEW model, do ONE of:
 *   1. Add a lookup in resolve-workspace-id.ts / resolve-user-id.ts (preferred
 *      for anything mutated via its own `/api/<resource>/:id` route), or
 *   2. Add it to `EXEMPT` with a reason (for models routed by URL path params,
 *      pinned to primary by prefix, or not mutated via REST).
 *
 *   bun test apps/api/src/lib/__tests__/resolver-coverage.test.ts
 */

import { describe, test, expect, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Importing the resolvers pulls in `./prisma`; stub it so this test needs no DB.
mock.module('../prisma', () => ({ prisma: {} }))

const { WORKSPACE_RESOLVED_MODELS } = await import('../resolve-workspace-id')
const { USER_RESOLVED_MODELS } = await import('../resolve-user-id')

/** PascalCase model name → Prisma client accessor (lowercase first char). */
function accessor(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1)
}

/**
 * Models that legitimately carry `workspaceId`/`projectId` but are NOT in the
 * resolver lookup maps, with the reason each is still single-writer-safe.
 * Keyed by Prisma client accessor. See docs/runbooks/region-write-ownership.md.
 */
const EXEMPT: Record<string, string> = {
  // --- Mutated only via workspace/project-scoped routes -------------------
  // These have no standalone `/api/<resource>/:id` mutation; their HTTP routes
  // always carry workspaceId/projectId in the path or query, which the router
  // resolves (steps 2-5) BEFORE the lookup table — so they're already pinned to
  // the workspace's home region.
  agentCall: 'Mutated only via /api/internal/projects/:id/agent-call/... (internal runtime routes) — resolved by path projectId; no standalone REST row mutation.',
  agentCallSessionLink: 'Written and deleted alongside its agentCall (same request, onDelete: Cascade) — resolved by the projectId in that internal agent-call path.',
  agentConfig: 'Mutated via /api/projects/:projectId/... — resolved by path projectId.',
  agentCostMetric: 'Written via project/workspace-scoped agent routes — resolved by path params.',
  agentEvalResult: 'Mutated via workspace/project-scoped eval routes — resolved by path params.',
  agentEvalSet: 'Mutated via workspace/project-scoped eval routes — resolved by path params.',
  agentSchedule: 'Mutated via /api/workspaces/:workspaceId/schedules — resolved by path workspaceId (routes/workspace-agent.ts, mounted publicly and internally with the same handler).',
  agentWake: 'Written only by the conversation-agent dispatcher and drained by the chat-queue sweep inside the workspace\'s own process — there is no /api/<resource>/:id mutation. A row is derived from a conversation message that is itself home-region pinned.',
  appInstallGrant: 'Written with its marketplaceInstall (install, update, uninstall) and via /api/marketplace/installs/:installId/{consent,revoke} — same routing as marketplaceInstall.',
  eventDelivery: 'Created by the event emitter alongside its workspaceEvent and advanced only by the delivery worker (a job, not REST); redeliver is /api/workspaces/:workspaceId/triggers/... — resolved by path workspaceId.',
  eventSubscription: 'Mutated via /api/workspaces/:workspaceId/triggers (routes/workspace-agent.ts, mounted publicly and internally) — resolved by path workspaceId; app-owned rows are written with their appInstallGrant.',
  workItemEvent: 'Append-only history written as a side effect of the work item mutation that raised it (same request, same region); read via /api/work-items/:itemId/history — never mutated via REST.',
  hostSyncChange: 'Written only by the host change-log prisma extension (lib/machine-sync/host-change-log.ts) as a side effect of the cloud write it records — same request, same region; read and acked by the paired desktop through the instance tunnel. Never mutated via REST.',
  workItemLink: 'Created via /api/work-items/:itemId/links (and by the work item service); cascades with its work item (onDelete: Cascade) — resolved by the work item lookup.',
  problemOccurrence: 'Written by problem intake (/api/internal/workspaces/:workspaceId/agent-boards/:board/problems) as a side effect of the work item it attaches to; read via /api/work-items/:itemId/occurrences.',
  workspaceEvent: 'Append-only outbox written as a side effect of the workspace mutation that raised it (same request, same region) or by the signed Composio webhook; never mutated via REST.',
  huddle: 'Mutated via /api/conversations/:conversationId/huddle/{join,leave} — resolved by the conversation lookup; LiveKit webhooks forward to the home region parsed from the room name (services/huddle.service.ts).',
  budgetAlert: 'Mutated via /api/workspaces/:id/... budget routes — resolved by path workspaceId.',
  mailDomain: 'Shogo Mail: mutated only via /api/workspaces/:workspaceId/mail/domains/... — resolved by path workspaceId; the DNS recheck worker is partitioned by home region (KNOWN_JOB_IDS).',
  mailbox: 'Shogo Mail: mutated only via /api/workspaces/:workspaceId/mail/mailboxes/... — resolved by path workspaceId.',
  mailThread: 'Shogo Mail: mutated via /api/workspaces/:workspaceId/mail/threads/... and /api/internal/workspaces/:workspaceId/agent-mail/... (path workspaceId); inbound mail is written in the home region (provider webhooks forward to /api/internal/mail/apply there).',
  mailMessage: 'Shogo Mail: written via the workspace-scoped mail routes (path workspaceId) and by inbound ingest, which provider webhooks forward to the workspace home region; the send/snooze workers are partitioned by home region.',
  mailSuppression: 'Shogo Mail: written only by delivery events (bounce/complaint), which the webhook forwards to the workspace home region; never mutated via REST.',
  mailAccount: 'Shogo Mail: mutated via /api/workspaces/:workspaceId/mail/... account routes (path workspaceId); the IMAP sync worker only syncs home-region workspaces (homeRegionWorkspaceWhere).',
  chatInboxItem: 'Mutated via workspace-scoped chat inbox routes — resolved by path workspaceId.',
  socialProfile: 'Created and renamed only via /api/workspaces/:workspaceId/social/... (create-on-first-connect, ensureProfile) — resolved by path workspaceId.',
  socialAccount: 'Mutated only via /api/workspaces/:workspaceId/social/{accounts,connect} routes — resolved by path workspaceId.',
  socialPost: 'Mutated only via /api/workspaces/:workspaceId/social/{posts,calendar} routes — resolved by path workspaceId.',
  socialConversation: 'Written by the webhook ingress and the backfill sweep (both keyed on the provider conversation id), mutated only via /api/workspaces/:workspaceId/social/inbox/... — resolved by path workspaceId.',
  socialMessage: 'Written by the webhook ingress and the backfill sweep under its conversation, and by the reply route /api/workspaces/:workspaceId/social/inbox/conversations/:id/messages — resolved by path workspaceId.',
  socialComment: 'Written by the webhook ingress and the backfill sweep (keyed on the provider comment id), replied to only via /api/workspaces/:workspaceId/social/comments/:id/reply — resolved by path workspaceId.',
  socialRelayedEvent: 'No REST row route: written only by the verified Zernio webhook ingress, keyed on the globally unique `zernio:<provider event id>` (see the external_global_id rule in check-multiregion-cron-locks.ts), and read/acked only via /api/social-relay/events*, which is scoped by the caller\'s workspace key (auth.workspaceId).',
  socialAutomation: 'Mutated only via /api/workspaces/:workspaceId/social/automations* (create, pause/resume, delete) — resolved by path workspaceId; the relay records a desktop-created row and verifies ownership of it by zernioResourceId.',
  socialAutomationRun: 'Append-only execution rows written as a side effect of the provider run webhook (keyed on the globally unique execution id) — never mutated via REST.',
  chatInstallation: 'Mutated via /api/workspaces/:workspaceId/chat-installations routes (path workspaceId, admin-gated), the Slack OAuth callback (workspaceId from signed OAuth state), and the `connect <code>` chat command (workspaceId from a signed connect code).',
  whatsAppNumberBinding: 'Written only by /api/channels/whatsapp/connect/complete (workspaceId/projectId from the signed connect state), updated by the signed Meta platform webhook (which forwards each change to the binding\'s home region via chat-region-pin) and deleted via /api/internal/projects/:projectId/channels/whatsapp/bindings/... — never mutated via a standalone /api/<resource>/:id route.',
  chatReminder: 'Mutated via workspace-scoped chat reminder routes — resolved by path workspaceId.',
  chatUserSettings: 'Mutated via workspace-scoped chat settings routes — resolved by path workspaceId.',
  conversationMember: 'Mutated only via /api/conversations/:id/... (members, join, leave, agents) — resolved by the conversations lookup.',
  threadSidebarPin: 'Mutated only via /api/conversation-messages/:messageId/thread-pin (the message lookup resolves its conversation and workspace) and listed via /api/workspaces/:workspaceId/thread-pins — there is no standalone /api/<resource>/:id route.',
  conversationMention: 'Written only as part of posting a message via /api/conversations/:id/messages — resolved by the conversations lookup.',
  conversationMessageEmbedding: 'Written as a side effect of indexing a conversation message — the parent conversation route resolves its workspace.',
  conversationAttachmentChunk: 'Written as a side effect of indexing extracted attachment text — the parent attachment conversation is home-region scoped.',
  conversationDoc: 'Mutated only via /api/conversations/:id/doc routes — the conversation lookup resolves its workspace.',
  conversationDocArchive: 'Mutated only via /api/conversations/:id/doc/archives routes — the conversation lookup resolves its workspace (same as conversationDoc).',
  customDomain: 'Mutated via /api/projects/:projectId/domains — resolved by path projectId.',
  nativeApp: 'SHO-323: created and updated only via /api/projects/:projectId/native/app (path projectId) or by the release path that already holds that project.',
  nativeAppCredential: 'SHO-323: workspace-scoped store credentials, written only via /api/workspaces/:workspaceId/native/credentials/:kind — resolved by path workspaceId.',
  nativeRelease: 'SHO-323: created and advanced only via /api/projects/:projectId/native/releases* (path projectId) and the signed EAS webhook, which looks its rows up by the globally unique EAS build id.',
  publishedEnvironment: 'SHO-308: written and scaled only via /api/projects/:projectId/published/environments (and the agent\'s /api/internal/projects/:id/publish[/ops]) — resolved by path projectId; its child rows (publishedDeployment, publishedUsageMinute) key on that environment.',
  customEmoji: 'Mutated via workspace-scoped custom emoji routes — resolved by path workspaceId.',
  gitHubConnection: 'Mutated via /api/projects/:projectId/github — resolved by path projectId.',
  goal: 'Mutated via /api/workspaces/:workspaceId/goals — resolved by path workspaceId (routes/workspace-agent.ts, mounted publicly and internally with the same handler).',
  instanceSubscription: 'Mutated via /api/workspaces/:id/... — resolved by path workspaceId.',
  integrationCredentialPolicy: 'Mutated via /api/projects/:projectId/integrations/policies — resolved by path projectId.',
  integrationCredentialApproval: 'Created and consumed by the internal credential-approval flow for a project; never exposed through a standalone row mutation route.',
  integrationCredentialAudit: 'Written by the internal credential-resolution flow and read only through the project-scoped admin audit route.',
  inviteLink: 'Mutated via /api/workspaces/:id/invite-links — resolved by path workspaceId.',
  liveSessionMeter: 'Counter table written from the signed live-session token workspaceId — not URL-resolvable, same shape as voiceCallMeter.',
  meetingTemplate: 'Mutated only through /api/workspaces/:workspaceId/meetings/templates — resolved by the workspace path.',
  marketplaceInstall: 'Mutated via /api/workspaces/:id/... — resolved by path workspaceId.',
  marketplaceListing: 'Mutated via /api/projects/:projectId/... — resolved by path projectId.',
  meetingTemplate: 'Mutated via workspace-scoped meeting template routes — resolved by path workspaceId.',
  modelExperiment: 'Mutated via workspace/project-scoped routes — resolved by path params.',
  plan: 'Mutated via flat POST/DELETE /api/internal/plans (upsert-by-filename, not path-scoped) — the caller (agent-runtime postPlanMirror) sends workspaceId/projectId as QUERY params, resolved by router steps 2/5b before the body is read.',
  projectAgent: 'Mutated via /api/projects/:projectId/agents — resolved by path projectId.',
  projectAttachment: 'Mutated via /api/projects/:projectId/attachments — resolved by path projectId.',
  projectAuthConfig: 'Mutated via /api/projects/:projectId/auth — resolved by path projectId.',
  projectAuthSignIn: 'Mutated via /api/projects/:projectId/auth — resolved by path projectId.',
  projectBucketObject: 'SHO-491: the row is an index of the project bucket bytes, created and deleted only by /api/projects/:projectId/bucket/objects/... (and the desktop upload target) — resolved by path projectId; there is no standalone /api/<resource>/:id mutation.',
  projectCheckpoint: 'Mutated via /api/projects/:projectId/checkpoints — resolved by path projectId.',
  proxyTurn: 'Written as a side effect of the AI proxy request; the turn key is workspace-scoped and deduplicates retries without a standalone REST mutation route.',
  slackProjectRoutingRule: 'Mutated via /api/integrations/slack/workspaces/:workspaceId/routing-rules — resolved by path workspaceId (admin-gated).',
  slackWorkspaceInstallation: 'Mutated via /api/integrations/slack/workspaces/:workspaceId routes (path workspaceId) and the OAuth callback (workspaceId from signed OAuth state).',
  scheduledMessage: 'Mutated via workspace-scoped scheduled-message routes — resolved by path workspaceId.',
  // SHO-572, corrected by SHO-639
  shogoCreditGrant:
    'SHO-639: every writer goes to the workspace\'s home region, which is the only region that may write its grants and its `usage_wallets` row. (a) Signup, email verification, admin approve/revoke and ban call `grantPromoCredit` / `approveSignupCredit` / `revokeSignupCredit`, which run the write through `routeToHomeRegion` → `POST /api/internal/shogo-credit`; `grantShogoCredit` and `revokeShogoCredit` themselves throw `ShogoCreditNotInHomeRegionError` outside the home region. (b) Debits happen in `consumeUsageLocal`, which runs in the home region because Hoshi calls come from the workspace\'s runtime (held there by `runtime-home-region-guard`) and, with `USAGE_WALLET_HOME_WRITER=enforce`, are routed via `/api/internal/billing/consume`. (c) The hourly expiry job is home-region partitioned (see check-multiregion-cron-locks.ts). (d) The one-off backfill script runs against the primary and now skips workspaces homed elsewhere. There is no standalone /api/<resource>/:id mutation.',
  // SHO-573, corrected by SHO-639
  learnReward:
    'SHO-639: written only in the wallet workspace\'s home region, by `grantLearnRewardLocal` (the reward row and its credit land in one transaction). The LinkedIn callback runs it directly when the region that served the GET is that home region and otherwise forwards it through `runInCreditHomeRegion` → `POST /api/internal/shogo-credit`, and `grantShogoCredit` refuses to write outside the home region, so the row cannot appear anywhere else. The learner-facing /reward/start mints a signed state and posts nothing; there is no standalone /api/<resource>/:id mutation.',
  storageUsage: 'Counter table written via workspace-scoped usage routes — resolved by path workspaceId.',
  storageUsageDaily: 'SHO-423: written only by the 6h measurement pass and the daily bill job (both home-region locked — see check-multiregion-cron-locks.ts) and read via /api/workspaces/:id/storage or the super-admin views; there is no standalone row mutation route.',
  subagentModelOverride: 'Mutated via workspace/project-scoped routes — resolved by path params.',
  trialRedemption: 'Written only by the signed Stripe webhook (/api/webhooks/stripe, skipped by the router) alongside the subscription and usage wallet rows the same event updates (services/trial.service.ts); never mutated via REST.',
  courseEnrollment:
    'SHO-428: written by the signed Stripe webhook (/api/webhooks/stripe, skipped by the router) and by the buyer\'s return trip /api/billing/verify-checkout (path workspaceId), read by /api/billing/solo-founder (workspaceId in the query), and its `progress` is a side effect of the work-item move that already resolved its board\'s workspace. Never mutated via a standalone /api/<resource>/:id route.',
  userGroup: 'Mutated via workspace-scoped user-group routes — resolved by path workspaceId.',
  userIntegrationGrant: 'Mutated via /api/projects/:projectId/integrations/:provider/connect (path projectId), /api/me/integrations (the user\'s own rows), /api/workspaces/:workspaceId/integrations/:provider/my-access/agents/:projectId (path workspaceId), and the GitHub OAuth callback (projectId from signed state).',
  userIntegrationWorkspaceGrant: 'Mutated via /api/workspaces/:workspaceId/integrations/:provider/my-access (path workspaceId), /api/projects/:projectId/integrations/:provider/connect (path projectId; the grant is for that project\'s workspace), and DELETE /api/me/integrations/:provider (revokes the user\'s own rows).',
  vmUsageHour: 'Written only by the metal meter ingest (lib/vm-metering/ingest.ts) from agent heartbeats, on the region that owns the reporting host — it has no /api/<resource>/:id mutation, so there is no row to route a request by. Reads go through /api/compute/* and /api/admin/compute, both read-only and scoped by the caller.',
  voiceCallMeter: 'Counter table written via project-scoped voice routes — resolved by path projectId.',
  voiceProjectConfig: 'Mutated via /api/projects/:projectId/voice — resolved by path projectId.',
  workspaceAgentProfile: 'Mutated via /api/workspaces/:workspaceId/agent-profile — resolved by path workspaceId (routes/workspace-agent.ts, mounted publicly and internally with the same handler); single-tenant upsert (see check-multiregion-cron-locks.ts).',
  workspaceModelVisibility: 'Mutated via /api/workspaces/:id/... — resolved by path workspaceId.',
  accessPolicy: 'Mutated only via /api/workspaces/:workspaceId/access/policies (routes/access-policies.ts) and the access-request decision — resolved by path workspaceId; single-tenant upsert (see check-multiregion-cron-locks.ts).',
  accessAuditEvent: 'Append-only audit trail written as a side effect of the access write or denial it records (same request, same region) and read via /api/workspaces/:workspaceId/access/audit — never mutated via REST.',
  workspaceRootSecret: 'SHO-384: written and read only via /api/internal/workspaces/:workspaceId/root-secrets (the pod↔API transport for a cloud runtime) — resolved by path workspaceId; there is no standalone /api/<resource>/:id row mutation.',
}

function parseModelsWithTenantKey(schema: string): string[] {
  const out: string[] = []
  const modelRe = /model\s+(\w+)\s*\{([\s\S]*?)\n\}/g
  let m: RegExpExecArray | null
  while ((m = modelRe.exec(schema)) !== null) {
    const [, name, body] = m
    // A scalar FK field literally named workspaceId / projectId (not a relation
    // field like `workspace Workspace @relation(...)`).
    const hasTenantKey = /\n\s*(workspaceId|projectId)\s+String/.test(body)
    if (hasTenantKey) out.push(name)
  }
  return out
}

describe('resolver coverage', () => {
  const schema = readFileSync(
    join(import.meta.dir, '../../../../../prisma/schema.prisma'),
    'utf8',
  )
  const tenantModels = parseModelsWithTenantKey(schema)

  test('schema has tenant-scoped models to check', () => {
    expect(tenantModels.length).toBeGreaterThan(0)
  })

  test('every workspaceId/projectId model is resolvable or explicitly exempt', () => {
    const covered = new Set<string>([
      ...WORKSPACE_RESOLVED_MODELS,
      ...USER_RESOLVED_MODELS,
      ...Object.keys(EXEMPT),
    ])

    const uncovered = tenantModels
      .map(accessor)
      .filter((a) => !covered.has(a))

    expect(
      uncovered,
      `These models have a workspaceId/projectId but are not resolvable by the ` +
        `home-region router and are not in EXEMPT. Add a resolver lookup or an ` +
        `EXEMPT entry (with reason): ${uncovered.join(', ')}`,
    ).toEqual([])
  })

  test('EXEMPT has no stale entries', () => {
    const tenantAccessors = new Set(tenantModels.map(accessor))
    const stale = Object.keys(EXEMPT).filter((a) => !tenantAccessors.has(a))
    expect(
      stale,
      `EXEMPT lists models with no workspaceId/projectId field (remove them): ${stale.join(', ')}`,
    ).toEqual([])
  })

  test('EXEMPT does not duplicate resolvable models', () => {
    const resolvable = new Set<string>([...WORKSPACE_RESOLVED_MODELS, ...USER_RESOLVED_MODELS])
    const dup = Object.keys(EXEMPT).filter((a) => resolvable.has(a))
    expect(
      dup,
      `These EXEMPT entries are already resolvable; drop them from EXEMPT: ${dup.join(', ')}`,
    ).toEqual([])
  })
})
