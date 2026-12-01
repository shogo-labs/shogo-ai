// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Semantic search and "ask the workspace" over team chat.
 *
 * A background indexer embeds recent messages (text plus attachment names
 * and extracted file text) and stores the vectors in
 * `conversation_message_embeddings`. On Postgres they are pgvector columns
 * ranked in SQL (with an HNSW index for 1536-dimension models); on desktop
 * SQLite they are JSON arrays ranked in process over the most recent
 * `MAX_SCAN` vectors.
 *
 * Embeddings come from the local LLM server when `LOCAL_LLM_BASE_URL` and
 * `LOCAL_EMBEDDING_MODEL` are set, otherwise OpenAI when `OPENAI_API_KEY`
 * is set. Without either, semantic search is unavailable and "ask" falls
 * back to keyword search for its sources.
 */

import { prisma } from '../lib/prisma'
import { homeRegionWorkspaceWhere } from '../lib/region'
import { notHostedWorkspaceWhere } from '../lib/hosted-workspace'
import { MESSAGE_INCLUDE, serializeMessage, ConversationError } from './conversation.service'
import { searchMessages, type SearchResult } from './conversation-search'
import { loadMentionNames, runWorkspaceAgentPrompt } from './conversation-agent-dispatcher'
import { renderMentionsAsText, type MentionNames } from './conversation-mentions'
import type { FileHit } from './conversation-file-index'

const db = prisma as any
const isLocalMode = () => process.env.SHOGO_LOCAL_MODE === 'true'

const INDEX_BATCH = 64
/** The full look-back, used by the hourly backstop pass. */
export const INDEX_WINDOW_MS = 90 * 24 * 60 * 60_000
/**
 * The window the every-tick pass reads (SHO-347). Anything older is picked up
 * by the hourly full pass: a message whose embedding was deleted by an edit or
 * a re-extracted file, and an agent reply that finished long after it started
 * (`createdAt` is when the run began, not when its text landed).
 */
export const INDEX_FAST_WINDOW_MS = 30 * 60_000
/**
 * How long a message whose embedding insert failed is left alone. Without
 * this, a row that always fails stays "pending" forever: every tick re-fetches
 * it and pays the provider to re-embed it (SHO-347).
 */
const EMBED_FAILURE_RETRY_MS = 60 * 60_000
const MAX_EMBED_CHARS = 6000
const MAX_SCAN = 5000
const ASK_SOURCES = 12

export interface EmbeddingProvider {
  model: string
  embed(texts: string[]): Promise<number[][]>
}

/**
 * The provider answered, but not with vectors. Carrying the status lets a
 * caller tell "slow down" (429) from "this credential is dead" (401/403);
 * both used to arrive as an indistinguishable `Error`.
 */
export class EmbeddingHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`Embedding request failed (${status})`)
    this.name = 'EmbeddingHttpError'
    this.status = status
  }
}

let providerOverride: EmbeddingProvider | null | undefined

export function _setEmbeddingProviderForTests(provider: EmbeddingProvider | null | undefined): void {
  providerOverride = provider
}

/** messageId -> earliest time (epoch ms) it may be embedded again. */
const embedRetryAfter = new Map<string, number>()

export function _resetEmbeddingFailuresForTests(): void {
  embedRetryAfter.clear()
}

/**
 * Provider-level backoff. A 429 is the provider asking for less traffic, but
 * every tick asked again on its own 60 s cadence — 2,880 guaranteed-to-fail
 * calls a day across two regions — and because the throw aborted the pass,
 * nothing else in it ran either. Failures now pause embedding for 1, 2, 4 …
 * minutes up to 30. A 401/403 goes straight to the cap: a rejected key does not
 * fix itself, so ramping to it would only spend 30 more calls getting there.
 */
const EMBED_BACKOFF_BASE_MS = 60_000
const EMBED_BACKOFF_MAX_MS = 30 * 60_000
/** The streak whose 2^n ramp is clamped to the cap (60 s · 2^5 = 32 min > 30). */
const EMBED_STREAK_AT_CAP = Math.ceil(Math.log2(EMBED_BACKOFF_MAX_MS / EMBED_BACKOFF_BASE_MS)) + 1

let embedStreak = 0
let embedPausedUntil = 0

/** True while a provider failure says not to call it again yet. */
export function embeddingPaused(now: Date | number = Date.now()): boolean {
  return (typeof now === 'number' ? now : now.getTime()) < embedPausedUntil
}

export function _resetEmbeddingBackoffForTests(): void {
  embedStreak = 0
  embedPausedUntil = 0
}

function noteEmbeddingFailure(err: unknown, now: Date): void {
  const status = err instanceof EmbeddingHttpError ? err.status : undefined
  const permanent = status === 401 || status === 403
  embedStreak = permanent ? EMBED_STREAK_AT_CAP : embedStreak + 1
  const pauseMs = Math.min(EMBED_BACKOFF_BASE_MS * 2 ** (embedStreak - 1), EMBED_BACKOFF_MAX_MS)
  embedPausedUntil = now.getTime() + pauseMs
  console.warn(
    `[Semantic] embedding provider unavailable (${status ?? 'network'}); pausing embeddings for ` +
      `${Math.round(pauseMs / 60_000)} min${permanent ? ', credential rejected' : ''} (streak ${embedStreak})`,
  )
}

/**
 * Ask the provider for vectors, recording a backoff when it refuses. The error
 * is rethrown on purpose: the tick must still fail, or the alert that says the
 * indexer is not working would be silenced by the very backoff meant to make it
 * quieter. A success clears the streak, so a pause only lasts until the
 * provider answers again.
 */
async function embedForIndex(provider: EmbeddingProvider, texts: string[], now: Date): Promise<number[][]> {
  try {
    const vectors = await provider.embed(texts)
    embedStreak = 0
    embedPausedUntil = 0
    return vectors
  } catch (err) {
    noteEmbeddingFailure(err, now)
    throw err
  }
}

async function postEmbeddings(
  url: string,
  headers: Record<string, string>,
  body: { model: string; dimensions?: number },
  input: string[],
): Promise<number[][]> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ ...body, input }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new EmbeddingHttpError(res.status)
  const json: any = await res.json()
  const data: any[] = Array.isArray(json?.data) ? json.data : []
  return data
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((d) => (Array.isArray(d.embedding) ? d.embedding.map(Number) : []))
}

export function embeddingProvider(): EmbeddingProvider | null {
  if (providerOverride !== undefined) return providerOverride
  const localBase = process.env.LOCAL_LLM_BASE_URL
  const localModel = process.env.LOCAL_EMBEDDING_MODEL
  if (localBase && localModel) {
    const url = `${localBase.replace(/\/$/, '')}/v1/embeddings`
    const dims = process.env.LOCAL_EMBEDDING_DIMENSIONS ? parseInt(process.env.LOCAL_EMBEDDING_DIMENSIONS, 10) : undefined
    return { model: localModel, embed: (texts) => postEmbeddings(url, {}, { model: localModel, dimensions: dims }, texts) }
  }
  const key = process.env.OPENAI_API_KEY
  if (key) {
    const model = process.env.CHANNELS_EMBEDDING_MODEL || 'text-embedding-3-small'
    return {
      model,
      embed: (texts) => postEmbeddings('https://api.openai.com/v1/embeddings', { authorization: `Bearer ${key}` }, { model }, texts),
    }
  }
  return null
}

/** The text a message is embedded and cited by: body, then attachment names and file text. */
function documentFor(row: any, names: MentionNames): string {
  const parts = [renderMentionsAsText(String(row.text ?? ''), names)]
  for (const a of row.attachments ?? []) {
    parts.push(`[file: ${a.name}]`)
    if (a.extractedText) parts.push(String(a.extractedText).slice(0, 2000))
  }
  return parts.join('\n').replace(/\s+\n/g, '\n').trim().slice(0, MAX_EMBED_CHARS)
}

/**
 * Embed a batch of messages that don't have a vector yet. Returns how many
 * were stored (not how many were fetched: a row whose insert failed is not
 * retried for an hour). Messages with no text are stored with an empty vector
 * so they aren't picked up again.
 *
 * `windowMs` is the look-back on `createdAt`; the every-tick pass passes
 * `INDEX_FAST_WINDOW_MS` and the hourly repair pass the full window.
 */
export async function indexPendingMessages(
  now = new Date(),
  batch = INDEX_BATCH,
  windowMs = INDEX_WINDOW_MS,
): Promise<number> {
  const provider = embeddingProvider()
  if (!provider) return 0
  // The provider just refused (or the key is dead): every batch here would be
  // another pointless call, so leave the backlog for the next tick after the
  // backoff expires.
  if (embeddingPaused(now)) return 0

  // Embeddings are written in the message's home region only (the embeddings
  // table replicates; a peer region indexing the same message would conflict).
  const home = homeRegionWorkspaceWhere()
  const rows = await db.conversationMessage.findMany({
    where: {
      ...(home ? { conversation: { workspace: home } } : {}),
      // A machine workspace's messages are indexed on the desktop that holds them.
      ...(await notHostedWorkspaceWhere()),
      deletedAt: null,
      authorType: { not: 'system' },
      embedding: { is: null },
      createdAt: { gte: new Date(now.getTime() - windowMs) },
      OR: [{ agentStatus: null }, { agentStatus: { not: 'running' } }],
    },
    orderBy: { createdAt: 'desc' },
    take: batch,
    select: {
      id: true, workspaceId: true, text: true,
      attachments: { select: { name: true, extractedText: true } },
    },
  })
  if (!rows.length) return 0
  // Skip rows that just failed to store. They are re-fetched every tick
  // otherwise, and each attempt costs an embedding call.
  const pending = (rows as any[]).filter((r) => (embedRetryAfter.get(r.id) ?? 0) <= now.getTime())
  if (!pending.length) return 0

  const byWorkspace = new Map<string, any[]>()
  for (const r of pending) byWorkspace.set(r.workspaceId, [...(byWorkspace.get(r.workspaceId) ?? []), r])
  const docs: { row: any; text: string }[] = []
  for (const [workspaceId, list] of byWorkspace) {
    const names = await loadMentionNames(workspaceId, list.map((r) => String(r.text ?? '')))
    for (const row of list) docs.push({ row, text: documentFor(row, names) })
  }

  const withText = docs.filter((d) => d.text)
  const vectors = withText.length ? await embedForIndex(provider, withText.map((d) => d.text), now) : []
  const vectorFor = new Map(withText.map((d, i) => [d.row.id, vectors[i] ?? []]))
  let stored = 0
  for (const { row } of docs) {
    try {
      await storeEmbedding(row, provider.model, vectorFor.get(row.id) ?? [])
      stored++
    } catch (err: any) {
      embedRetryAfter.set(row.id, now.getTime() + EMBED_FAILURE_RETRY_MS)
      console.warn(
        `[Semantic] could not store the embedding for message ${row.id} (retrying in ${EMBED_FAILURE_RETRY_MS / 60_000} min):`,
        err?.message ?? err,
      )
    }
  }
  return stored
}

const MAX_PG_DIMS = 16_000

/** pgvector text form, or null when the vector can't be ranked (empty, all zeros, or not finite). */
function vectorLiteral(v: number[]): string | null {
  if (!v.length || v.length > MAX_PG_DIMS || !v.every(Number.isFinite) || v.every((x) => x === 0)) return null
  return `[${v.join(',')}]`
}

async function storeEmbedding(row: { id: string; workspaceId: string }, model: string, vector: number[]): Promise<void> {
  if (isLocalMode()) {
    await db.conversationMessageEmbedding.create({
      data: { messageId: row.id, workspaceId: row.workspaceId, model, embedding: vector },
    })
    return
  }
  await db.$executeRawUnsafe(
    `INSERT INTO conversation_message_embeddings (id, "messageId", "workspaceId", model, embedding)
     VALUES ($1, $2, $3, $4, $5::vector)
     ON CONFLICT ("messageId") DO NOTHING`,
    crypto.randomUUID(), row.id, row.workspaceId, model, vectorLiteral(vector),
  )
}

type Scored = { id: string; score: number }

async function nearestSqlite(workspaceId: string, model: string, conversationIds: string[], query: number[]): Promise<Scored[]> {
  const vectors = await db.conversationMessageEmbedding.findMany({
    where: { workspaceId, model, message: { conversationId: { in: conversationIds }, deletedAt: null } },
    orderBy: { createdAt: 'desc' },
    take: MAX_SCAN,
    select: { messageId: true, embedding: true },
  })
  return vectors.map((v: any) => ({ id: v.messageId, score: cosine(query, v.embedding ?? []) }))
}

/**
 * Nearest neighbours in SQL. The `vector(n)` cast and `vector_dims` filter
 * match the partial HNSW index for 1536 dimensions; other sizes scan the
 * workspace's rows exactly. Iterative scan keeps filling results when the
 * index's first candidates are in conversations the viewer can't read.
 */
async function nearestPostgres(workspaceId: string, model: string, conversationIds: string[], query: number[], limit: number): Promise<Scored[]> {
  const literal = vectorLiteral(query)
  if (!literal) return []
  const dims = query.length
  const distance = `e.embedding::vector(${dims}) <=> $1::vector(${dims})`
  const rows = await db.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe(`SET LOCAL hnsw.iterative_scan = relaxed_order`)
    return tx.$queryRawUnsafe(
      `SELECT e."messageId" AS id, 1 - (${distance}) AS score
       FROM conversation_message_embeddings e
       JOIN conversation_messages m ON m.id = e."messageId"
       WHERE e."workspaceId" = $2 AND e.model = $3 AND vector_dims(e.embedding) = ${dims}
         AND m."conversationId" = ANY($4::text[]) AND m."deletedAt" IS NULL
       ORDER BY ${distance}
       LIMIT $5`,
      literal, workspaceId, model, conversationIds, limit,
    )
  })
  return rows.map((r: any) => ({ id: r.id, score: Number(r.score) }))
}

export function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

async function readableConversationIds(workspaceId: string, viewerId: string): Promise<string[]> {
  const rows = await db.conversation.findMany({
    where: { workspaceId, OR: [{ kind: { in: ['public', 'activity'] } }, { members: { some: { userId: viewerId } } }] },
    select: { id: true },
  })
  return rows.map((r: any) => r.id)
}

export interface SemanticResult extends SearchResult {
  score: number
  /** Set when the match was a passage in a file attached to the message. */
  fileMatch?: { fileId: string; name: string; snippet: string | null }
}

export async function semanticSearch(
  workspaceId: string,
  viewerId: string,
  query: string,
  opts: { limit?: number; minScore?: number } = {},
): Promise<{ results: SemanticResult[]; available: boolean }> {
  const provider = embeddingProvider()
  const text = query.trim()
  if (!provider) return { results: [], available: false }
  if (!text) return { results: [], available: true }
  const [queryVector] = await provider.embed([text.slice(0, MAX_EMBED_CHARS)])
  if (!queryVector?.length) return { results: [], available: true }

  const conversationIds = await readableConversationIds(workspaceId, viewerId)
  if (!conversationIds.length) return { results: [], available: true }
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50)
  const minScore = opts.minScore ?? 0.2
  const candidates = isLocalMode()
    ? await nearestSqlite(workspaceId, provider.model, conversationIds, queryVector)
    : await nearestPostgres(workspaceId, provider.model, conversationIds, queryVector, limit)
  // A passage deep inside a shared file counts for the message the file was sent with.
  const { searchFiles } = await import('./conversation-file-index')
  const files = await searchFiles({ kind: 'user', userId: viewerId }, workspaceId, text, {
    limit, minScore, semanticOnly: true, queryVector,
  }).catch(() => ({ results: [] as FileHit[] }))
  const best = new Map<string, { score: number; file?: FileHit }>()
  for (const s of candidates) if (s.score >= minScore) best.set(s.id, { score: s.score })
  for (const f of files.results) {
    const current = best.get(f.messageId)
    if (!current || f.score > current.score) best.set(f.messageId, { score: f.score, file: f })
  }
  const scored = [...best.entries()]
    .map(([id, s]) => ({ id, ...s }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
  if (!scored.length) return { results: [], available: true }

  const rows = await db.conversationMessage.findMany({
    where: { id: { in: scored.map((s: any) => s.id) }, deletedAt: null },
    include: { ...MESSAGE_INCLUDE, conversation: { select: { id: true, kind: true, name: true, slug: true } } },
  })
  const byId = new Map(rows.map((r: any) => [r.id, r]))
  const results: SemanticResult[] = []
  for (const s of scored) {
    const row: any = byId.get(s.id)
    if (!row) continue
    results.push({
      message: serializeMessage(row),
      conversation: row.conversation,
      score: s.score,
      ...(s.file ? { fileMatch: { fileId: s.file.fileId, name: s.file.name, snippet: s.file.snippet } } : {}),
    })
  }
  return { results, available: true }
}

// ─── Ask the workspace ──────────────────────────────────────────────────────

export interface AskCitation extends SearchResult {
  n: number
  cited: boolean
}

export interface AskResult {
  answer: string
  citations: AskCitation[]
  semantic: boolean
}

type AskRunner = (args: { workspaceId: string; userId: string; prompt: string; label: string }) => Promise<{ text: string; failed: boolean; error?: string }>
let askRunner: AskRunner = runWorkspaceAgentPrompt

export function _setAskRunnerForTests(runner: AskRunner | null): void {
  askRunner = runner ?? runWorkspaceAgentPrompt
}

function where(c: SearchResult['conversation']): string {
  if (c.kind === 'dm' || c.kind === 'group_dm') return 'a direct message'
  return `#${c.name ?? c.slug ?? 'channel'}`
}

/**
 * Answer a question from the viewer's readable messages. Sources come from
 * semantic search when available plus keyword search; the agent is told to
 * answer only from those sources and cite them as [n].
 */
export async function askWorkspace(workspaceId: string, viewerId: string, question: string): Promise<AskResult> {
  const q = question.trim()
  if (!q) throw new ConversationError(400, 'invalid_question', 'Ask a question')
  if (q.length > 1000) throw new ConversationError(400, 'invalid_question', 'Questions are limited to 1,000 characters')

  const semantic = await semanticSearch(workspaceId, viewerId, q, { limit: ASK_SOURCES }).catch(() => ({ results: [], available: false }))
  const words = [...new Set(q.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter((w) => w.length > 3))]
  const keyword = words.length
    ? await searchMessages(workspaceId, viewerId, words.join(' or '), { limit: 8, matchAny: true })
      .catch(() => ({ results: [] as SearchResult[] }))
    : { results: [] as SearchResult[] }
  const seen = new Set<string>()
  const sources: SearchResult[] = []
  const passages = new Map<string, NonNullable<SemanticResult['fileMatch']>>()
  for (const r of [...semantic.results, ...keyword.results] as SemanticResult[]) {
    if (seen.has(r.message.id) || sources.length >= ASK_SOURCES) continue
    seen.add(r.message.id)
    sources.push({ message: r.message, conversation: r.conversation })
    if (r.fileMatch?.snippet) passages.set(r.message.id, r.fileMatch)
  }
  if (!sources.length) {
    return { answer: "I couldn't find anything in your conversations about that.", citations: [], semantic: semantic.available }
  }

  const names = await loadMentionNames(workspaceId, sources.map((s) => s.message.text))
  const lines = sources.map((s, i) => {
    const m = s.message
    const author = m.author?.name ?? (m.authorType === 'agent' ? `${(m.authorAgent as any)?.name ?? 'Agent'} (agent)` : 'Someone')
    const when = new Date(s.message.createdAt).toISOString().slice(0, 16).replace('T', ' ')
    const files = m.attachments.map((a: { name: string }) => ` [file: ${a.name}]`).join('')
    const passage = passages.get(m.id)
    const quoted = passage ? ` [from ${passage.name}: "${passage.snippet}"]` : ''
    return `[${i + 1}] ${author} in ${where(s.conversation)} at ${when} UTC: ${renderMentionsAsText(s.message.text, names).slice(0, 1500)}${files}${quoted}`
  })
  const prompt = [
    'Answer my question using only the team chat messages below. Do not use tools.',
    'Cite the messages you rely on inline as [1], [2], etc. If the messages do not answer the question, say so briefly.',
    'Keep it short and use Markdown.',
    '',
    `Question: ${q}`,
    '',
    'Messages:',
    ...lines,
  ].join('\n')

  const result = await askRunner({ workspaceId, userId: viewerId, prompt, label: `Ask: ${q.slice(0, 60)}` })
  if (result.failed) throw new ConversationError(502, 'agent_failed', result.error ?? 'The agent could not answer that')
  const cited = new Set([...result.text.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])))
  return {
    answer: result.text,
    citations: sources.map((s, i) => ({ ...s, n: i + 1, cited: cited.has(i + 1) })),
    semantic: semantic.available,
  }
}
