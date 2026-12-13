// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Meetings live in the user's personal workspace. This service owns the
 * pipeline every capture path shares (desktop recorder, mobile upload,
 * browser upload): transcribe, then merge the user's rough notes with the
 * transcript into enhanced notes using a template.
 */

import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { randomBytes } from 'crypto'
import { generateText } from 'ai'
import { prisma, type Meeting, type MeetingTemplate, type Prisma } from '../lib/prisma'
import { publishMeetingLive } from '../lib/meeting-live-bus'
import { touchBrowserRecording } from '../lib/browser-recording-state'
import { transcribe, isLocalTranscriptionAvailable, type CloudTranscriptionAuth } from './transcription.service'
import {
  isDiarizationAvailable,
  diarize,
  mergeTranscriptWithSpeakers,
  splitTextBySpeakers,
} from './diarization.service'
import {
  BUILTIN_MEETING_TEMPLATES,
  DEFAULT_TEMPLATE_ID,
  findBuiltinTemplate,
  isBuiltinTemplateId,
  type MeetingTemplateView,
} from './meeting-templates'
import { resolveLanguageModel, DEFAULT_ASSISTANT_MODEL } from '../lib/resolve-language-model'
import { generateProxyToken } from '../lib/ai-proxy-token'
import { resolveApiBaseUrl } from '../lib/internal-proxy-config'

const db = prisma
// LocalConfig exists only in the desktop (SQLite) schema.
const localDb = prisma as any

const isLocalMode = () => process.env.SHOGO_LOCAL_MODE === 'true'

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

/**
 * The personal workspace meetings are recorded into. Desktop callers without
 * a session (the Electron recording bridge) resolve to the install's own
 * personal workspace; desktop is single-user.
 */
export async function resolvePersonalWorkspaceId(userId: string | null): Promise<string | null> {
  if (userId) {
    const member = await db.member.findFirst({
      where: { userId, projectId: null, workspace: { kind: 'personal' } },
      select: { workspaceId: true },
      orderBy: { createdAt: 'asc' },
    })
    if (member?.workspaceId) return member.workspaceId
  }
  if (!isLocalMode()) return null
  const personal = await db.workspace.findFirst({
    where: { kind: 'personal' },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  })
  if (personal) return personal.id
  const any = await db.workspace.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } })
  return any?.id ?? null
}

export async function resolveLocalOwnerUserId(workspaceId: string): Promise<string | null> {
  const owner = await db.member.findFirst({
    where: { workspaceId, projectId: null, role: 'owner' },
    select: { userId: true },
    orderBy: { createdAt: 'asc' },
  })
  return owner?.userId ?? null
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export interface TranscriptSegment {
  start: number
  end: number
  text: string
  /** Display name of whoever said it. */
  speaker?: string
  /** Their user id (or `guest_…`): what a handover compares, so two people with one name never merge. */
  speakerId?: string
  /** The dedupe key this line was stored under (`c:…` from a client, `lk:…` from the fallback). */
  itemId?: string
}

export interface ParsedTranscript {
  text: string
  segments: TranscriptSegment[]
  language?: string
  numSpeakers?: number
  error?: string
}

export interface MeetingActionItem {
  text: string
  owner?: string
  done?: boolean
}

/** Everything the `transcript` column holds: the transcript plus live-capture bookkeeping. */
export interface StoredTranscript extends ParsedTranscript {
  /** Written by live chunks while recording; the final transcript drops it. */
  live?: boolean
  /** Live chunk numbers already appended, so a retried upload isn't added twice. */
  liveSeqs?: number[]
  /** The sweeper closed this draft after its recorder went away. */
  interrupted?: boolean
  /** Why the live transcript is or isn't updating, so the UI can say so instead of waiting silently. */
  liveStatus?: LiveStatus
  /** Streamed final segments already stored (provider item ids), so a replay isn't appended twice. */
  liveItems?: string[]
}

export interface LiveStatus {
  state: 'ok' | 'error'
  message?: string
  at: string
}

/** The only reader of the `transcript` column. Legacy plain-text values become `text`. */
export function readTranscript(raw: unknown): StoredTranscript | null {
  if (!raw) return null
  let parsed: any
  if (typeof raw === 'object') {
    // The SQLite client parses Json columns on read (see lib/prisma.ts), so desktop hands us the object itself.
    parsed = raw
  } else {
    try {
      parsed = JSON.parse(String(raw))
    } catch {
      return { text: String(raw), segments: [] }
    }
    if (!parsed || typeof parsed !== 'object') return { text: String(raw), segments: [] }
  }
  return {
    text: typeof parsed.text === 'string' ? parsed.text : '',
    segments: Array.isArray(parsed.segments) ? parsed.segments : [],
    language: typeof parsed.language === 'string' ? parsed.language : undefined,
    numSpeakers: typeof parsed.numSpeakers === 'number' ? parsed.numSpeakers : undefined,
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    live: parsed.live === true ? true : undefined,
    liveSeqs: Array.isArray(parsed.liveSeqs) ? parsed.liveSeqs.filter(Number.isInteger) : undefined,
    interrupted: parsed.interrupted === true ? true : undefined,
    liveStatus: readLiveStatus(parsed.liveStatus),
    liveItems: Array.isArray(parsed.liveItems) ? parsed.liveItems.filter((id: unknown) => typeof id === 'string') : undefined,
  }
}

function readLiveStatus(value: any): LiveStatus | undefined {
  if (!value || typeof value !== 'object' || (value.state !== 'ok' && value.state !== 'error')) return undefined
  return {
    state: value.state,
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
    at: typeof value.at === 'string' ? value.at : new Date(0).toISOString(),
  }
}

/** The only writer of the `transcript` column. */
export function writeTranscript(transcript: StoredTranscript): string {
  return JSON.stringify(transcript)
}

export function parseActionItems(raw: string | null | undefined): MeetingActionItem[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item.text === 'string')
      : []
  } catch {
    return []
  }
}

export const MEETING_LIST_SELECT = {
  id: true,
  title: true,
  duration: true,
  status: true,
  enhanceStatus: true,
  source: true,
  app: true,
  projectId: true,
  shareToken: true,
  createdAt: true,
  updatedAt: true,
} as const

export function serializeMeeting(meeting: Meeting) {
  const { actionItems, audioPath: _audioPath, ...rest } = meeting
  return {
    ...rest,
    actionItems: parseActionItems(actionItems),
    hasAudio: !!meeting.audioPath && existsSync(meeting.audioPath),
  }
}

function formatTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
  return `${m}:${s.toString().padStart(2, '0')}`
}

/** Plain-text transcript for prompts and exports, with speakers and timestamps. */
export function transcriptToText(transcript: ParsedTranscript | null, maxChars = Infinity): string {
  if (!transcript) return ''
  let text: string
  if (transcript.segments.length > 0) {
    const lines: string[] = []
    let lastSpeaker: string | undefined
    for (const seg of transcript.segments) {
      const body = (seg.text || '').trim()
      if (!body) continue
      if (seg.speaker && seg.speaker === lastSpeaker) {
        lines[lines.length - 1] += ` ${body}`
        continue
      }
      lastSpeaker = seg.speaker
      lines.push(`[${formatTimestamp(seg.start || 0)}]${seg.speaker ? ` ${seg.speaker}:` : ''} ${body}`)
    }
    text = lines.join('\n')
  } else {
    text = transcript.text.trim()
  }
  if (text.length <= maxChars) return text
  // Keep the start and end: openings set context, endings hold decisions.
  const half = Math.floor(maxChars / 2)
  return `${text.slice(0, half)}\n\n[... transcript truncated ...]\n\n${text.slice(-half)}`
}

function meetingDate(value: unknown): Date {
  const date = value instanceof Date ? value : new Date(value as string)
  return Number.isNaN(date.getTime()) ? new Date() : date
}

export function meetingToMarkdown(
  meeting: Pick<Meeting, 'title' | 'createdAt' | 'duration' | 'app' | 'enhancedNotes' | 'notes' | 'transcript'>,
  options: { includeTranscript?: boolean } = {},
): string {
  const date = meetingDate(meeting.createdAt)
  let md = `# ${meeting.title || 'Meeting'}\n\n`
  md += `**Date:** ${date.toISOString()}\n`
  if (meeting.duration) md += `**Duration:** ${Math.floor(meeting.duration / 60)}m ${meeting.duration % 60}s\n`
  if (meeting.app) md += `**App:** ${meeting.app}\n`
  md += '\n'
  if (meeting.enhancedNotes) md += `${meeting.enhancedNotes.trim()}\n\n`
  if (meeting.notes?.trim()) md += `## My notes\n\n${meeting.notes.trim()}\n\n`
  if (options.includeTranscript) {
    const transcript = transcriptToText(readTranscript(meeting.transcript))
    if (transcript) md += `## Transcript\n\n${transcript}\n`
  }
  return md
}

export function defaultMeetingTitle(date: Date, app?: string | null): string {
  const label = date.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
  return app ? `${app} call - ${label}` : `Meeting - ${label}`
}

function isDefaultTitle(title: string | null | undefined): boolean {
  return !title || /^(Meeting|.+ call) - /.test(title)
}

// ---------------------------------------------------------------------------
// Transcription
// ---------------------------------------------------------------------------

const WAV_HEADER_SIZE = 44
const MIN_AUDIO_DURATION_SECONDS = 0.1

function getWavDuration(audioPath: string): number {
  try {
    const stat = statSync(audioPath)
    if (stat.size <= WAV_HEADER_SIZE) return 0
    const header = readFileSync(audioPath).subarray(0, WAV_HEADER_SIZE)
    if (header.toString('ascii', 0, 4) !== 'RIFF') return -1
    if (header.toString('ascii', 8, 12) !== 'WAVE') return -1
    const channels = header.readUInt16LE(22)
    const sampleRate = header.readUInt32LE(24)
    const bitsPerSample = header.readUInt16LE(34)
    const dataSize = header.readUInt32LE(40)
    const bytesPerSample = (bitsPerSample / 8) * channels
    if (bytesPerSample === 0 || sampleRate === 0) return 0
    return dataSize / (sampleRate * bytesPerSample)
  } catch {
    return -1
  }
}

export async function getLocalMeetingConfig(): Promise<{ enabled: boolean; diarizationEnabled: boolean; whisperModel: string }> {
  try {
    const rows = await localDb.localConfig.findMany({
      where: { key: { in: ['MEETING_ENABLED', 'MEETING_DIARIZATION_ENABLED', 'MEETING_WHISPER_MODEL'] } },
    })
    const map: Record<string, string> = {}
    for (const r of rows) map[r.key] = r.value
    return {
      enabled: (map.MEETING_ENABLED ?? 'true') === 'true',
      diarizationEnabled: (map.MEETING_DIARIZATION_ENABLED ?? 'true') === 'true',
      whisperModel: map.MEETING_WHISPER_MODEL ?? 'base.en',
    }
  } catch {
    return { enabled: true, diarizationEnabled: true, whisperModel: 'base.en' }
  }
}

/** Proxy credentials that bill model and Whisper usage to the meeting's workspace. */
async function workspaceProxyAuth(workspaceId: string, userId: string | null): Promise<CloudTranscriptionAuth | null> {
  try {
    const token = await generateProxyToken('workspace', workspaceId, userId ?? undefined, 30 * 60 * 1000)
    return { proxyUrl: `${resolveApiBaseUrl()}/api/ai/v1`, proxyToken: token }
  } catch (err: any) {
    console.warn('[Meetings] Could not mint a workspace proxy token:', err?.message ?? err)
    return null
  }
}

/**
 * A sentence the meetings UI can show as-is. Provider errors carry status
 * codes, model ids and API paths that mean nothing to the person recording.
 */
export function friendlyMeetingError(kind: 'notes' | 'transcript', err: unknown): string {
  const raw = String((err as any)?.message ?? err ?? '')
  const noun = kind === 'notes' ? 'notes' : 'transcription'
  if (/No OpenAI API key or proxy configured|No model is configured/i.test(raw)) {
    return kind === 'notes'
      ? 'Writing notes needs Shogo Cloud or an AI provider key. Sign in or add a key in Settings, then try again.'
      : 'Transcription needs on-device transcription or Shogo Cloud. Set one up in Settings, then try again.'
  }
  if (/not supported|model.{0,40}not found|unknown model|does not exist/i.test(raw)) {
    return `The AI model for ${noun} isn't available on this machine. Sign in to Shogo Cloud or pick another model in Settings.`
  }
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|invalid.{0,20}(token|key)/i.test(raw)) {
    return `Shogo couldn't authorize the ${noun} request. Sign in again, then retry.`
  }
  if (/\b(402|429)\b|rate.?limit|quota|insufficient|credits?/i.test(raw)) {
    return `You've hit your AI usage limit for now. Try again later or check your plan.`
  }
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|timed? ?out|network|socket/i.test(raw)) {
    return `Couldn't reach the AI service for ${noun}. Check your connection and try again.`
  }
  if (/empty or too short|Audio file not found/i.test(raw)) return raw
  if (/returned empty notes/i.test(raw)) return 'The AI returned empty notes. Try again.'
  return kind === 'notes' ? 'Something went wrong writing notes. Try again.' : 'Something went wrong transcribing this recording. Try again.'
}

/**
 * Record a failed transcription. A live transcript captured while recording
 * is kept (with the error attached) so the meeting stays usable.
 */
async function markTranscriptError(meetingId: string, error: string): Promise<boolean> {
  const existing = await db.meeting.findUnique({ where: { id: meetingId }, select: { transcript: true } }).catch(() => null)
  const { data, keepLive } = transcriptErrorUpdate(existing?.transcript, error)
  await db.meeting.update({ where: { id: meetingId }, data }).catch(() => {})
  return keepLive
}

function transcriptErrorUpdate(raw: string | null | undefined, error: string) {
  const live = readTranscript(raw)
  const keepLive = !!live && (live.segments.length > 0 || !!live.text.trim())
  const data = keepLive
    ? {
        status: 'ready',
        transcript: writeTranscript({ text: live!.text, segments: live!.segments, language: live!.language ?? 'en', error }),
      }
    : {
        status: 'error',
        transcript: writeTranscript({ text: '', segments: [], language: 'en', error }),
      }
  return { data, keepLive }
}

/** More distinct speakers than this in one meeting means diarization over-split. */
export const MAX_PLAUSIBLE_SPEAKERS = 12
const MIN_LIVE_WORDS_TO_KEEP = 20

function wordCount(text: string): number {
  const t = text.trim()
  return t ? t.split(/\s+/).length : 0
}

/**
 * Whether the live transcript captured while recording should survive the
 * final full-file pass: it must be substantial, and the final text less than
 * half its length.
 */
export function shouldKeepLiveTranscript(live: StoredTranscript | null, finalText: string): boolean {
  if (!live?.live) return false
  const liveWords = wordCount(live.text)
  return liveWords >= MIN_LIVE_WORDS_TO_KEEP && wordCount(finalText) < liveWords / 2
}

export interface TranscribeMeetingOptions {
  model?: string
  preferLocal?: boolean
  /** Delete the audio once transcribed. Cloud never keeps recordings. */
  deleteAudioAfter?: boolean
  /** Run enhancement once the transcript is ready. Defaults to true. */
  enhance?: boolean
  /**
   * Set by clients whose live transcript covered the whole recording: the
   * number of chunks the server acknowledged. When the final pass would be
   * billed to cloud Whisper, the live transcript is kept instead.
   */
  liveChunks?: number
}

/** Upload field -> `liveChunks`, or undefined when absent or malformed. */
export function parseLiveChunks(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 && n < 100_000 ? n : undefined
}

async function finalPassUsesCloud(options: TranscribeMeetingOptions): Promise<boolean> {
  if (!isLocalMode()) return true
  if (options.preferLocal === false) return true
  const model = options.model || (await getLocalMeetingConfig()).whisperModel
  return !isLocalTranscriptionAvailable(model)
}

/** Promote a draft's live transcript to the final one, dropping the capture bookkeeping. */
async function promoteLiveTranscript(
  meetingId: string,
  live: StoredTranscript,
  extra: { duration?: number | null } = {},
) {
  const speakers = new Set(live.segments.map((s) => s.speaker).filter(Boolean) as string[])
  const updated = await db.meeting.update({
    where: { id: meetingId },
    data: {
      status: 'ready',
      ...(extra.duration ? { duration: Math.round(extra.duration) } : {}),
      transcript: writeTranscript({
        text: live.text,
        segments: live.segments,
        language: live.language ?? 'en',
        numSpeakers: speakers.size,
      }),
    },
  })
  if (updated.projectId) writeTranscriptToProject(updated.projectId, updated)
  return updated
}

/** Promote the live transcript to the final one. False when it doesn't cover every acknowledged chunk. */
async function finishFromLiveTranscript(meetingId: string, liveChunks: number): Promise<boolean> {
  const row = await db.meeting.findUnique({ where: { id: meetingId }, select: { transcript: true } })
  const live = readTranscript(row?.transcript)
  if (!live?.live) return false
  if ((live.liveSeqs?.length ?? 0) < liveChunks) return false
  await promoteLiveTranscript(meetingId, live)
  return true
}

/**
 * Finish a draft whose live transcript already covers the whole call, with no
 * second transcription pass. Used by huddle notes, where every final came from
 * the participants' own streams.
 */
export async function finalizeLiveTranscript(meetingId: string, durationSeconds?: number): Promise<boolean> {
  const row = await db.meeting.findUnique({ where: { id: meetingId }, select: { status: true, transcript: true } })
  if (!row || row.status !== 'recording') return false
  const live = readTranscript(row.transcript)
  if (!live) return false
  await promoteLiveTranscript(meetingId, live, { duration: durationSeconds })
  return true
}

export async function transcribeMeeting(
  meetingId: string,
  audioPath: string,
  options: TranscribeMeetingOptions = {},
): Promise<void> {
  try {
    if (
      options.liveChunks !== undefined &&
      (await finalPassUsesCloud(options)) &&
      (await finishFromLiveTranscript(meetingId, options.liveChunks))
    ) {
      console.log(`[Meetings] Kept the live transcript for ${meetingId}; skipped a second cloud pass`)
      if (options.deleteAudioAfter) {
        removeAudioFiles(audioPath)
        await db.meeting.update({ where: { id: meetingId }, data: { audioPath: '' } }).catch(() => {})
      }
      if (options.enhance !== false) void enhanceMeeting(meetingId).catch(() => {})
      return
    }

    if (!existsSync(audioPath)) {
      await db.meeting
        .update({
          where: { id: meetingId },
          data: {
            status: 'ready',
            transcript: writeTranscript({ text: '', segments: [], language: 'en', error: 'Audio file not found' }),
          },
        })
        .catch(() => {})
      if (options.enhance !== false) void enhanceMeeting(meetingId).catch(() => {})
      return
    }

    const fileSize = statSync(audioPath).size
    const duration = getWavDuration(audioPath)
    // -1 means non-WAV (webm, m4a): let the transcriber decide.
    if (duration >= 0 && duration < MIN_AUDIO_DURATION_SECONDS && fileSize < 1024) {
      await db.meeting
        .update({
          where: { id: meetingId },
          data: {
            status: 'ready',
            transcript: writeTranscript({
              text: '',
              segments: [],
              language: 'en',
              error: 'Audio file is empty or too short to transcribe',
            }),
          },
        })
        .catch(() => {})
      if (options.enhance !== false) void enhanceMeeting(meetingId).catch(() => {})
      return
    }

    const meeting = await db.meeting.findUnique({
      where: { id: meetingId },
      select: { workspaceId: true, userId: true, transcript: true },
    })
    if (!meeting) return

    const local = isLocalMode()
    const config = local
      ? await getLocalMeetingConfig()
      : { enabled: true, diarizationEnabled: false, whisperModel: 'base.en' }
    if (local && !config.enabled) {
      await db.meeting.update({
        where: { id: meetingId },
        data: {
          status: 'ready',
          transcript: JSON.stringify({
            text: '',
            segments: [],
            language: 'en',
            error: 'Transcription is disabled in Meetings settings',
          }),
        },
      }).catch(() => {})
      return
    }
    const model = options.model || config.whisperModel
    const preferLocal = local && (options.preferLocal ?? true)
    const cloudAuth = local ? undefined : (await workspaceProxyAuth(meeting.workspaceId, meeting.userId)) ?? undefined
    const shouldDiarize = local && config.diarizationEnabled && isDiarizationAvailable()

    const [transcriptionResult, diarizationResult] = await Promise.all([
      transcribe(audioPath, { model, preferLocal, cloudAuth }),
      shouldDiarize
        ? diarize(audioPath).catch((err) => {
            console.warn(`[Meetings] Diarization failed (continuing without): ${err.message}`)
            return null
          })
        : Promise.resolve(null),
    ])

    // A final pass that came back far shorter than the live transcript is the
    // one that failed, so keep the live text rather than replace it.
    const live = readTranscript(meeting.transcript)
    const keepLive = shouldKeepLiveTranscript(live, transcriptionResult.text)
    if (keepLive) {
      console.warn(
        `[Meetings] Final transcript for ${meetingId} is much shorter than the live one; keeping the live transcript`,
      )
    }

    let segments = transcriptionResult.segments
    // Too many speakers means the clustering over-split; labels would only mislead.
    const speakerLabelsUsable =
      !!diarizationResult && diarizationResult.numSpeakers <= MAX_PLAUSIBLE_SPEAKERS
    if (!keepLive && speakerLabelsUsable && diarizationResult!.segments.length > 0) {
      const hasTimedSegments = segments.length > 1 || (segments.length === 1 && segments[0].end > 0)
      segments = hasTimedSegments
        ? mergeTranscriptWithSpeakers(segments, diarizationResult!.segments)
        : splitTextBySpeakers(transcriptionResult.text, diarizationResult!.segments)
    }

    const updated = await db.meeting.update({
      where: { id: meetingId },
      data: {
        transcript: keepLive
          ? writeTranscript({ text: live!.text, segments: live!.segments, language: live!.language ?? 'en', numSpeakers: 0 })
          : writeTranscript({
              text: transcriptionResult.text,
              segments,
              language: transcriptionResult.language,
              numSpeakers: speakerLabelsUsable ? diarizationResult?.numSpeakers || 0 : 0,
            }),
        duration: Math.round(transcriptionResult.duration) || undefined,
        status: 'ready',
        ...(options.deleteAudioAfter ? { audioPath: '' } : {}),
      },
    })
    if (options.deleteAudioAfter) removeAudioFiles(audioPath)
    if (updated.projectId) writeTranscriptToProject(updated.projectId, updated)

    console.log(
      `[Meetings] Transcription complete for ${meetingId}: ${segments.length} segments` +
        (diarizationResult
          ? speakerLabelsUsable
            ? `, ${diarizationResult.numSpeakers} speakers`
            : `, speaker labels dropped (${diarizationResult.numSpeakers} speakers is implausible)`
          : ''),
    )
    if (options.enhance !== false) {
      void enhanceMeeting(meetingId).catch((err) =>
        console.error(`[Meetings] Enhancement failed for ${meetingId}:`, err),
      )
    }
  } catch (err: any) {
    console.error(`[Meetings] Transcription error for ${meetingId}:`, err)
    const keptLive = await markTranscriptError(meetingId, friendlyMeetingError('transcript', err))
    if (options.deleteAudioAfter) removeAudioFiles(audioPath)
    if (keptLive && options.enhance !== false) void enhanceMeeting(meetingId).catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Live transcription: short chunks transcribed while the meeting records.
// The full-file pass after stop replaces this preview.
// ---------------------------------------------------------------------------

export const LIVE_CHUNK_MAX_BYTES = 4 * 1024 * 1024
const LIVE_MAX_START_SECONDS = 8 * 60 * 60

export interface LiveChunkInput {
  audio: Buffer
  /** Offset of the chunk from the start of the recording, in seconds. */
  start: number
  /** Monotonic chunk number, so a retried upload isn't appended twice. */
  seq: number
  /** Who is speaking. Set for huddle notes, where several people share one draft. */
  speaker?: string
  /** Their user id (or `guest_…`), stored on the segment so a handover can compare people. */
  speakerId?: string
  /**
   * Dedupe key that is unique across everyone streaming into this draft. Huddle
   * chunk uploads use `<speakerId>:chunk-<seq>`, because plain `seq` numbers
   * collide between people.
   */
  itemKey?: string
}

export type LiveChunkResult =
  | { ok: true; segment: TranscriptSegment | null; transcript: ParsedTranscript }
  | { ok: false; reason: 'not_recording' | 'invalid' | 'disabled' | 'busy' }

/**
 * Record why the live transcript isn't updating on the draft (or that it is
 * again). Best effort: a failure here must not hide the original error.
 */
export async function setLiveStatus(meetingId: string, status: { state: 'ok' | 'error'; message?: string }): Promise<void> {
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await db.meeting.findUnique({
        where: { id: meetingId },
        select: { status: true, transcript: true, updatedAt: true },
      })
      if (!row || row.status !== 'recording') return
      const current = readTranscript(row.transcript) ?? { text: '', segments: [] }
      if (current.liveStatus?.state === status.state && current.liveStatus.message === status.message) return
      const next: StoredTranscript = { ...current, live: true, liveStatus: { ...status, at: new Date().toISOString() } }
      const updated = await db.meeting.updateMany({
        where: { id: meetingId, status: 'recording', updatedAt: row.updatedAt },
        data: { transcript: writeTranscript(next) },
      })
      if (updated.count === 1) {
        publishMeetingLive(meetingId, { type: 'status', ...status })
        return
      }
    }
  } catch (err: any) {
    console.warn(`[Meetings] Could not record live status for ${meetingId}:`, err?.message ?? err)
  }
}

export async function appendLiveTranscript(meetingId: string, input: LiveChunkInput): Promise<LiveChunkResult> {
  if (
    input.audio.length <= WAV_HEADER_SIZE ||
    input.audio.length > LIVE_CHUNK_MAX_BYTES ||
    !Number.isFinite(input.start) ||
    input.start < 0 ||
    input.start > LIVE_MAX_START_SECONDS ||
    !Number.isInteger(input.seq) ||
    input.seq < 0
  ) {
    return { ok: false, reason: 'invalid' }
  }
  const meeting = await db.meeting.findUnique({
    where: { id: meetingId },
    select: { status: true, workspaceId: true, userId: true, recordingId: true },
  })
  if (!meeting || meeting.status !== 'recording') return { ok: false, reason: 'not_recording' }

  const local = isLocalMode()
  const config = local
    ? await getLocalMeetingConfig()
    : { enabled: true, diarizationEnabled: false, whisperModel: 'base.en' }
  if (local && !config.enabled) return { ok: false, reason: 'disabled' }
  const cloudAuth = local ? undefined : (await workspaceProxyAuth(meeting.workspaceId, meeting.userId)) ?? undefined
  const dir = join(tmpdir(), 'shogo-live-chunks')
  mkdirSync(dir, { recursive: true })
  const chunkPath = join(dir, `${meetingId}-${input.seq}-${randomBytes(4).toString('hex')}.wav`)
  writeFileSync(chunkPath, input.audio)
  let result: Awaited<ReturnType<typeof transcribe>>
  try {
    result = await transcribe(chunkPath, { model: config.whisperModel, preferLocal: local, cloudAuth })
  } finally {
    removeAudioFiles(chunkPath)
  }

  const text = result.text.trim()
  const chunkDuration = Math.max(0, getWavDurationFromBuffer(input.audio))
  const speaker = input.speaker?.trim().slice(0, 80) || undefined
  const speakerId = input.speakerId?.trim().slice(0, 80) || undefined
  const segment: TranscriptSegment | null = text
    ? {
        start: input.start,
        end: input.start + chunkDuration,
        text,
        ...(speaker ? { speaker } : {}),
        ...(speakerId ? { speakerId } : {}),
        ...(input.itemKey ? { itemId: input.itemKey } : {}),
      }
    : null

  // Chunks can land out of order (or on different API pods): merge with an
  // optimistic check on updatedAt instead of a blind overwrite.
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await db.meeting.findUnique({
      where: { id: meetingId },
      select: { status: true, transcript: true, updatedAt: true },
    })
    if (!row || row.status !== 'recording') return { ok: false, reason: 'not_recording' }
    const current = readTranscript(row.transcript) ?? { text: '', segments: [] }
    const seqs = current.liveSeqs ?? []
    const items = current.liveItems ?? []
    // A huddle's chunk numbers collide between people, so those carry an itemKey instead.
    if (input.itemKey ? items.includes(input.itemKey) : seqs.includes(input.seq)) {
      return { ok: true, segment: null, transcript: { text: current.text, segments: current.segments, language: current.language } }
    }
    const segments = segment
      ? [...current.segments, segment].sort((a, b) => a.start - b.start)
      : current.segments
    const next: StoredTranscript = {
      text: segments.map((s) => s.text).join(' '),
      segments,
      language: result.language || current.language || 'en',
      live: true,
      liveSeqs: input.itemKey ? seqs : [...seqs, input.seq],
      liveItems: input.itemKey ? [...items, input.itemKey] : current.liveItems,
      liveStatus: { state: 'ok', at: new Date().toISOString() },
    }
    const updated = await db.meeting.updateMany({
      where: { id: meetingId, status: 'recording', updatedAt: row.updatedAt },
      data: { transcript: writeTranscript(next) },
    })
    if (updated.count === 1) {
      if (segment) publishMeetingLive(meetingId, { type: 'final', itemId: input.itemKey ?? `chunk-${input.seq}`, segment })
      if (current.liveStatus?.state === 'error') publishMeetingLive(meetingId, { type: 'status', state: 'ok' })
      if (segment) notifyHuddleFinalStored({ meetingId, recordingId: meeting.recordingId, itemId: input.itemKey ?? `chunk-${input.seq}`, segment, speaker, speakerId })
      return { ok: true, segment, transcript: { text: next.text, segments, language: next.language } }
    }
    // Heartbeats and note saves touch the row too: back off briefly, then merge again.
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 60 * (attempt + 1)))
  }
  // Lost every race. The recording is still going, so the client should keep capturing.
  return { ok: false, reason: 'busy' }
}

/** Sequence numbers for streamed finals start here so they never collide with chunk numbers. */
const STREAM_SEQ_BASE = 1_000_000

export type StreamFinalResult = { ok: true; stored: boolean; finals: number } | { ok: false; reason: 'not_recording' | 'busy' }

/**
 * Store one finished segment from the streaming transcriber in the draft.
 * Idempotent per `itemId`, so a replayed or duplicated final isn't added twice.
 *
 * A huddle has several people streaming into one draft at once, so it asks
 * for more optimistic-merge retries: giving up on a final would lose speech.
 */
export async function appendStreamFinal(
  meetingId: string,
  input: { itemId: string; segment: TranscriptSegment; language?: string; speaker?: string; speakerId?: string },
  options: { attempts?: number } = {},
): Promise<StreamFinalResult> {
  const speaker = input.speaker?.trim().slice(0, 80) || undefined
  const speakerId = input.speakerId?.trim().slice(0, 80) || undefined
  // The item id travels with the line: a handover's de-duplication needs to
  // know which path wrote it, after the live bookkeeping is gone.
  const segment: TranscriptSegment = {
    ...input.segment,
    ...(speaker ? { speaker } : {}),
    ...(speakerId ? { speakerId } : {}),
    itemId: input.itemId,
  }
  const attempts = Math.max(1, options.attempts ?? 8)
  for (let attempt = 0; attempt < attempts; attempt++) {
    const row = await db.meeting.findUnique({
      where: { id: meetingId },
      select: { status: true, transcript: true, updatedAt: true, recordingId: true },
    })
    if (!row || row.status !== 'recording') return { ok: false, reason: 'not_recording' }
    const current = readTranscript(row.transcript) ?? { text: '', segments: [] }
    const items = current.liveItems ?? []
    if (items.includes(input.itemId)) return { ok: true, stored: false, finals: items.length }
    const segments = [...current.segments, segment].sort((a, b) => a.start - b.start)
    const next: StoredTranscript = {
      text: segments.map((s) => s.text).join(' '),
      segments,
      language: input.language || current.language || 'en',
      live: true,
      liveSeqs: [...(current.liveSeqs ?? []), STREAM_SEQ_BASE + items.length],
      liveItems: [...items, input.itemId],
      liveStatus: { state: 'ok', at: new Date().toISOString() },
    }
    const updated = await db.meeting.updateMany({
      where: { id: meetingId, status: 'recording', updatedAt: row.updatedAt },
      data: { transcript: writeTranscript(next) },
    })
    if (updated.count === 1) {
      notifyHuddleFinalStored({ meetingId, recordingId: row.recordingId, itemId: input.itemId, segment, speaker, speakerId })
      return { ok: true, stored: true, finals: next.liveItems!.length }
    }
    await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 60 * (attempt + 1)))
  }
  return { ok: false, reason: 'busy' }
}

/** Dictation clips are capped at a few minutes of 16 kHz mono 16-bit audio (~32 KB/s). */
export const DICTATION_MAX_BYTES = 8 * 1024 * 1024

export type DictationResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'invalid' }

/**
 * One-shot transcription of a short WAV clip (chat composer dictation).
 * Unlike live meeting chunks it isn't tied to a recording or meeting; it
 * just returns text. Local sherpa/Whisper first, cloud as the fallback.
 */
export async function transcribeDictation(audio: Buffer): Promise<DictationResult> {
  if (
    audio.length <= WAV_HEADER_SIZE ||
    audio.length > DICTATION_MAX_BYTES ||
    audio.toString('ascii', 0, 4) !== 'RIFF'
  ) {
    return { ok: false, reason: 'invalid' }
  }
  const local = isLocalMode()
  const config = local ? await getLocalMeetingConfig() : { whisperModel: 'base.en' }
  const dir = join(tmpdir(), 'shogo-dictation')
  mkdirSync(dir, { recursive: true })
  const clipPath = join(dir, `${Date.now()}-${randomBytes(6).toString('hex')}.wav`)
  writeFileSync(clipPath, audio)
  try {
    const result = await transcribe(clipPath, { model: config.whisperModel, preferLocal: local })
    return { ok: true, text: result.text.trim() }
  } finally {
    removeAudioFiles(clipPath)
  }
}

function getWavDurationFromBuffer(buffer: Buffer): number {
  if (buffer.length <= WAV_HEADER_SIZE || buffer.toString('ascii', 0, 4) !== 'RIFF') return 0
  const channels = buffer.readUInt16LE(22)
  const sampleRate = buffer.readUInt32LE(24)
  const bitsPerSample = buffer.readUInt16LE(34)
  const bytesPerFrame = (bitsPerSample / 8) * channels
  if (!bytesPerFrame || !sampleRate) return 0
  return (buffer.length - WAV_HEADER_SIZE) / (sampleRate * bytesPerFrame)
}

export function removeAudioFiles(audioPath: string | null | undefined): void {
  if (!audioPath) return
  const candidates = [
    audioPath,
    audioPath.replace(/\.wav$/, '-16k.wav'),
    audioPath.replace(/\.[^.]+$/, '.json'),
  ]
  for (const path of new Set(candidates)) {
    if (path && existsSync(path)) {
      try {
        unlinkSync(path)
      } catch (err) {
        console.warn(`[Meetings] Failed to delete ${path}`, err)
      }
    }
  }
}

export function writeTranscriptToProject(projectId: string, meeting: Meeting): void {
  const workspacesDir = process.env.WORKSPACES_DIR
  if (!workspacesDir) return
  const projectDir = join(workspacesDir, projectId)
  if (!existsSync(projectDir)) return
  const meetingsDir = join(projectDir, '.meetings')
  mkdirSync(meetingsDir, { recursive: true })
  const dateStr = meetingDate(meeting.createdAt).toISOString().split('T')[0]
  writeFileSync(
    join(meetingsDir, `${dateStr}-${meeting.id}.md`),
    meetingToMarkdown(meeting, { includeTranscript: true }),
    'utf-8',
  )
}

// ---------------------------------------------------------------------------
// Recording drafts
// ---------------------------------------------------------------------------

export const MAX_MEETING_NOTES_CHARS = 100_000

export function cleanMeetingNotes(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  return value.slice(0, MAX_MEETING_NOTES_CHARS)
}

/** The meeting a recording session writes into. Recording ids are only unique within a workspace. */
export function findRecordingDraft(workspaceId: string, recordingId: string) {
  return db.meeting.findUnique({ where: { workspaceId_recordingId: { workspaceId, recordingId } } })
}

/**
 * The meeting row for a desktop recording that is still in progress, created
 * on first write so notes typed in the island attach to it.
 */
export async function upsertRecordingDraft(
  owner: { workspaceId: string; userId: string | null },
  recordingId: string,
  input: { notes?: unknown; app?: unknown; title?: unknown },
) {
  // Every draft save is a heartbeat from the recorder, so it also keeps the
  // browser recording's server-side status alive (and lets it expire when the
  // tab goes away). See lib/browser-recording-state.ts.
  touchBrowserRecording(recordingId)
  const notes = cleanMeetingNotes(input.notes)
  const app = typeof input.app === 'string' && input.app.trim() ? input.app.trim().slice(0, 80) : undefined
  const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 200) : undefined
  const update = (existing: Meeting) => {
    const data: Record<string, unknown> = {}
    if (notes !== undefined) data.notes = notes
    if (app && !existing.app) {
      data.app = app
      if (isDefaultTitle(existing.title)) data.title = defaultMeetingTitle(meetingDate(existing.createdAt), app)
    }
    if (title) data.title = title
    // Recorders save the draft (even with no changes) as a heartbeat.
    if (existing.status === 'recording') data.updatedAt = new Date()
    return db.meeting.update({ where: { id: existing.id }, data })
  }

  const existing = await findRecordingDraft(owner.workspaceId, recordingId)
  if (existing) return update(existing)
  try {
    return await db.meeting.create({
      data: {
        recordingId,
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        status: 'recording',
        source: 'desktop',
        app: app ?? null,
        notes: notes ?? null,
        title: title ?? defaultMeetingTitle(new Date(), app),
      },
    })
  } catch (err: any) {
    // Notes, heartbeats and live chunks can all create the draft at once.
    if (err?.code !== 'P2002') throw err
    const created = await findRecordingDraft(owner.workspaceId, recordingId)
    if (!created) throw err
    return update(created)
  }
}

/** Recorders save their draft at least this often while recording. */
export const RECORDING_HEARTBEAT_MS = 60 * 1000
/** A draft that hasn't heard from its recorder for this long was abandoned. */
export const RECORDING_DRAFT_STALE_MS = 10 * 60 * 1000

/**
 * Huddle notes share one Meeting row per huddle, keyed by this recording id.
 * `(workspaceId, recordingId)` is already unique, so `Meeting` needs no column
 * of its own for it.
 */
export const HUDDLE_RECORDING_PREFIX = 'huddle:'
export function huddleRecordingId(huddleId: string): string {
  return `${HUDDLE_RECORDING_PREFIX}${huddleId}`
}
export function huddleIdFromRecordingId(recordingId: string | null | undefined): string | null {
  if (!recordingId?.startsWith(HUDDLE_RECORDING_PREFIX)) return null
  return recordingId.slice(HUDDLE_RECORDING_PREFIX.length) || null
}

/**
 * A final landed in a huddle's draft, so it is also a candidate for the spoken
 * "hey Shogo" wake. Only fires when the write **stored** a new line: the live
 * bookkeeping already rejects a replayed item, which is what makes "one wake per
 * line" hold without the wake service trusting a caller.
 *
 * Lazy import, because the wake service reads the transcript back through this
 * module. Fire-and-forget: a wake never fails the write that triggered it.
 */
function notifyHuddleFinalStored(input: {
  meetingId: string
  recordingId: string | null | undefined
  itemId: string
  segment: TranscriptSegment
  speaker?: string
  speakerId?: string
}): void {
  const huddleId = huddleIdFromRecordingId(input.recordingId)
  if (!huddleId) return
  void import('./huddle-wake.service')
    .then(({ onHuddleFinalStored }) =>
      onHuddleFinalStored({
        meetingId: input.meetingId,
        huddleId,
        itemId: input.itemId,
        segment: input.segment,
        speaker: input.speaker,
        speakerId: input.speakerId,
      }),
    )
    .catch((err: Error) => console.warn(`[HuddleWake] hook failed for ${huddleId}: ${err.message}`))
}

/**
 * The shared draft a huddle's participants stream into. Created on the first
 * write, whichever pod and whichever participant gets there first.
 *
 * The title deliberately looks like a recorder's default (`<x> call - <when>`),
 * so `enhanceMeeting` replaces it with the model's own title once the summary
 * is written; until then it names the call for anyone who opens it early.
 */
export async function upsertHuddleDraft(input: {
  huddleId: string
  workspaceId: string
  userId: string | null
  label?: string | null
}) {
  const recordingId = huddleRecordingId(input.huddleId)
  const existing = await findRecordingDraft(input.workspaceId, recordingId)
  if (existing) return existing
  const label = input.label?.trim().slice(0, 160)
  const title = label ? `Huddle call - ${label}` : defaultMeetingTitle(new Date(), 'Huddle')
  try {
    return await db.meeting.create({
      data: {
        recordingId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        status: 'recording',
        source: 'huddle',
        title,
      },
    })
  } catch (err: any) {
    if (err?.code !== 'P2002') throw err
    const created = await findRecordingDraft(input.workspaceId, recordingId)
    if (!created) throw err
    return created
  }
}

/**
 * The huddle draft for a live call, with the label its title and summary use.
 * Called by the stream session, so whoever opens the first stream creates it.
 */
export async function ensureHuddleNotesDraft(huddleId: string) {
  const huddle = await db.huddle.findUnique({
    where: { id: huddleId },
    include: {
      conversation: { select: { kind: true, name: true } },
      participants: { where: { leftAt: null }, select: { userId: true } },
    },
  })
  if (!huddle) throw new Error('The huddle for these notes no longer exists')
  return upsertHuddleDraft({
    huddleId,
    workspaceId: huddle.workspaceId,
    userId: huddle.startedById,
    label: await huddleDraftLabel(huddle),
  })
}

/** `#design` for a channel call, `with Ana and Ben` for a DM. */
async function huddleDraftLabel(huddle: any): Promise<string | null> {
  const kind: string | undefined = huddle.conversation?.kind
  if (kind && kind !== 'dm' && kind !== 'group_dm') {
    return huddle.conversation?.name ? `#${huddle.conversation.name}` : null
  }
  const ids: string[] = Array.from(
    new Set<string>((huddle.participants ?? []).map((p: any) => p.userId as string)),
  )
  const people = ids.filter((id) => !id.startsWith('guest_'))
  const users: Array<{ id: string; name: string | null; email: string | null }> = people.length
    ? await db.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true, email: true } })
    : []
  const names = users
    .map((u) => u.name || u.email)
    .filter((n): n is string => !!n)
    .slice(0, 4)
  if (!names.length) return null
  const and = (list: string[]): string => (list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`)
  return `with ${and(names)}`
}

/** A draft the sweeper closed. Its recorder may still upload, which finishes it normally. */
export function isInterruptedDraft(meeting: { recordingId?: string | null; transcript?: string | null } | null): boolean {
  return !!meeting?.recordingId && readTranscript(meeting.transcript)?.interrupted === true
}

/**
 * Close drafts whose recorder went away (tab closed, app crashed). Drafts
 * with a live transcript or notes become ready meetings; empty ones are
 * deleted.
 *
 * Huddle drafts are never closed here: their recorder is a room full of
 * people, and a long silent screen-share must not end the notes. They are
 * finished by `sweepOrphanedHuddleDrafts` once the huddle itself has ended.
 */
export async function sweepStaleRecordingDrafts(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RECORDING_DRAFT_STALE_MS)
  const stale = await db.meeting.findMany({
    where: {
      status: 'recording',
      updatedAt: { lt: cutoff },
      NOT: { recordingId: { startsWith: HUDDLE_RECORDING_PREFIX } },
    },
    select: { id: true, transcript: true, notes: true, updatedAt: true },
    take: 100,
  })
  let swept = 0
  for (const row of stale) {
    const live = readTranscript(row.transcript)
    const segments = live?.segments ?? []
    // Scoped to the row we read, so a recorder that just checked in wins.
    const where = { id: row.id, status: 'recording', updatedAt: row.updatedAt }
    if (segments.length === 0 && !row.notes?.trim()) {
      swept += (await db.meeting.deleteMany({ where })).count
      continue
    }
    const { count } = await db.meeting.updateMany({
      where,
      data: {
        status: 'ready',
        ...(segments.length ? { duration: Math.round(segments[segments.length - 1].end) || null } : {}),
        transcript: writeTranscript({
          text: live?.text ?? '',
          segments,
          language: live?.language ?? 'en',
          interrupted: true,
          error: segments.length
            ? 'The recording ended unexpectedly. This is the live transcript captured before it stopped.'
            : 'The recording ended unexpectedly before any audio was saved.',
        }),
      },
    })
    if (count) {
      swept++
      void enhanceMeeting(row.id).catch(() => {})
    }
  }
  if (swept) console.log(`[Meetings] Closed ${swept} abandoned recording draft(s)`)
  return swept
}

/**
 * Transcription and enhancement run in the process that accepted the request.
 * Past these ages that process went away (restart, deploy) and the row would
 * otherwise spin forever. A pass that was only slow still lands afterwards.
 */
export const STUCK_TRANSCRIBING_MS = 30 * 60 * 1000
export const STUCK_ENHANCING_MS = 10 * 60 * 1000

/** Fail meetings whose transcription or enhancement was interrupted, so the user can retry. */
export async function sweepStuckMeetings(now = new Date()): Promise<number> {
  let swept = 0
  const transcribing = await db.meeting.findMany({
    where: { status: 'transcribing', updatedAt: { lt: new Date(now.getTime() - STUCK_TRANSCRIBING_MS) } },
    select: { id: true, transcript: true, updatedAt: true },
    take: 100,
  })
  for (const row of transcribing) {
    const { data, keepLive } = transcriptErrorUpdate(
      row.transcript,
      'Transcription was interrupted. Retry it from the meeting.',
    )
    const { count } = await db.meeting.updateMany({
      where: { id: row.id, status: 'transcribing', updatedAt: row.updatedAt },
      data,
    })
    swept += count
    if (count && keepLive) void enhanceMeeting(row.id).catch(() => {})
  }

  const enhancing = await db.meeting.findMany({
    where: { enhanceStatus: 'running', updatedAt: { lt: new Date(now.getTime() - STUCK_ENHANCING_MS) } },
    select: { id: true, updatedAt: true },
    take: 100,
  })
  for (const row of enhancing) {
    const { count } = await db.meeting.updateMany({
      where: { id: row.id, enhanceStatus: 'running', updatedAt: row.updatedAt },
      data: { enhanceStatus: 'error', enhanceError: 'Writing notes was interrupted. Try again.' },
    })
    swept += count
  }
  if (swept) console.log(`[Meetings] Failed ${swept} interrupted transcription/notes run(s)`)
  return swept
}

let sweeper: ReturnType<typeof setInterval> | null = null

/**
 * How a huddle's notes get finished after the call ends. Registered by
 * `huddle.service` at load, so this module never has to import it (the huddle
 * service imports the meeting pipeline, not the other way round).
 */
export type HuddleDraftFinisher = (huddleId: string) => Promise<void>
let huddleDraftFinisher: HuddleDraftFinisher | null = null
export function registerHuddleDraftFinisher(finisher: HuddleDraftFinisher | null): void {
  huddleDraftFinisher = finisher
}

/** A huddle that ended longer ago than this should already have posted its notes. */
export const HUDDLE_DRAFT_ORPHAN_MS = 2 * 60 * 1000

/**
 * Finish huddle notes for calls that ended but whose draft is still
 * `recording`, e.g. because the pod that ended the huddle went away before it
 * could finalize. Safe to run anywhere: the finisher claims the summary before
 * posting, so two pods never post twice.
 */
export async function sweepOrphanedHuddleDrafts(now = new Date()): Promise<number> {
  const finish = huddleDraftFinisher
  if (!finish) return 0
  const cutoff = new Date(now.getTime() - HUDDLE_DRAFT_ORPHAN_MS)
  const drafts = await db.meeting.findMany({
    where: { status: 'recording', recordingId: { startsWith: HUDDLE_RECORDING_PREFIX } },
    select: { recordingId: true },
    take: 100,
  })
  let swept = 0
  for (const draft of drafts) {
    const huddleId = huddleIdFromRecordingId(draft.recordingId)
    if (!huddleId) continue
    const huddle = await db.huddle.findUnique({ where: { id: huddleId }, select: { endedAt: true } })
    if (!huddle?.endedAt || huddle.endedAt > cutoff) continue
    await finish(huddleId).catch((err) => {
      console.warn(`[Meetings] Finishing huddle notes for ${huddleId} failed:`, err?.message ?? err)
    })
    swept++
  }
  if (swept) console.log(`[Meetings] Finished ${swept} huddle draft(s) left open by a restart`)
  return swept
}

export function startRecordingDraftSweeper(): void {
  if (sweeper) return
  const run = () => {
    void sweepStaleRecordingDrafts().catch((err) => console.warn('[Meetings] Draft sweep failed:', err?.message ?? err))
    void sweepOrphanedHuddleDrafts().catch((err) => console.warn('[Meetings] Huddle draft sweep failed:', err?.message ?? err))
    void sweepStuckMeetings().catch((err) => console.warn('[Meetings] Stuck meeting sweep failed:', err?.message ?? err))
  }
  run()
  sweeper = setInterval(run, 5 * 60 * 1000)
  sweeper.unref?.()
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

function toTemplateView(row: MeetingTemplate): MeetingTemplateView {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    instructions: row.instructions,
    builtIn: false,
  }
}

export async function listMeetingTemplates(workspaceId: string): Promise<MeetingTemplateView[]> {
  const rows = await db.meetingTemplate.findMany({
    where: { workspaceId },
    orderBy: { createdAt: 'asc' },
  })
  return [...BUILTIN_MEETING_TEMPLATES, ...rows.map(toTemplateView)]
}

export async function getMeetingTemplate(
  workspaceId: string,
  templateId: string | null | undefined,
): Promise<MeetingTemplateView> {
  const builtin = findBuiltinTemplate(templateId)
  if (builtin) return builtin
  if (templateId && !isBuiltinTemplateId(templateId)) {
    const row = await db.meetingTemplate.findFirst({ where: { id: templateId, workspaceId } })
    if (row) return toTemplateView(row)
  }
  return findBuiltinTemplate(DEFAULT_TEMPLATE_ID)!
}

/** A template the workspace can use: a built-in, or one of its own. */
export async function isUsableTemplateId(workspaceId: string, templateId: string): Promise<boolean> {
  if (findBuiltinTemplate(templateId)) return true
  if (isBuiltinTemplateId(templateId)) return false
  const row = await db.meetingTemplate.findFirst({ where: { id: templateId, workspaceId }, select: { id: true } })
  return !!row
}

export interface MeetingTemplateInput {
  name?: string
  description?: string | null
  instructions?: string
}

type TemplateValidation<T> = { ok: true; data: T } | { ok: false; error: string }

export function validateTemplateInput(
  input: MeetingTemplateInput,
  partial: false,
): TemplateValidation<MeetingTemplateInput & { name: string; instructions: string }>
export function validateTemplateInput(input: MeetingTemplateInput, partial: true): TemplateValidation<MeetingTemplateInput>
export function validateTemplateInput(
  input: MeetingTemplateInput,
  partial: boolean,
): TemplateValidation<MeetingTemplateInput> {
  const data: MeetingTemplateInput = {}
  if (input.name !== undefined || !partial) {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name) return { ok: false, error: 'Template name is required' }
    if (name.length > 80) return { ok: false, error: 'Template name must be 80 characters or fewer' }
    data.name = name
  }
  if (input.instructions !== undefined || !partial) {
    const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : ''
    if (!instructions) return { ok: false, error: 'Template instructions are required' }
    if (instructions.length > 8000) return { ok: false, error: 'Template instructions must be 8000 characters or fewer' }
    data.instructions = instructions
  }
  if (input.description !== undefined) {
    const description = typeof input.description === 'string' ? input.description.trim() : ''
    data.description = description ? description.slice(0, 200) : null
  }
  return { ok: true, data }
}

// ---------------------------------------------------------------------------
// Enhancement
// ---------------------------------------------------------------------------

const TRANSCRIPT_PROMPT_CHARS = 120_000
const ENHANCE_MAX_OUTPUT_TOKENS = 24_000

const ENHANCE_SYSTEM_PROMPT = `You turn a meeting into clear, useful notes for the person who attended it.

You get the user's own rough notes (possibly empty) and an automatic transcript. The user's notes are the spine: keep every point they wrote, in their order of importance, and expand each with what the transcript says about it. Then add anything important from the transcript that the user didn't write down.

Rules:
- Start with a single line "# <title>": a short, specific title for the meeting (under 60 characters, no dates).
- Then follow the template's sections exactly, as markdown "##" headings.
- Use tight bullets. No filler, no preamble, no closing remarks.
- Attribute statements to speakers only when the transcript names them; otherwise say "someone" or leave it out. Never invent names.
- Only include facts supported by the notes or transcript. If the transcript is empty or garbled, work from the notes alone.
- Under "## Action items", write each as "- [ ] <task> — <owner>" (omit " — <owner>" when unknown). Write "- None" if there are none.`

function buildEnhancePrompt(meeting: Meeting, template: MeetingTemplateView): string {
  const notes = (meeting.notes || '').trim()
  const transcript = transcriptToText(readTranscript(meeting.transcript), TRANSCRIPT_PROMPT_CHARS)
  const when = meetingDate(meeting.createdAt).toISOString()
  return [
    `Template: ${template.name}`,
    template.instructions,
    '',
    `Meeting started: ${when}${meeting.app ? ` (${meeting.app})` : ''}`,
    '',
    '<user_notes>',
    notes || '(none)',
    '</user_notes>',
    '',
    '<transcript>',
    transcript || '(empty)',
    '</transcript>',
  ].join('\n')
}

/** Split the model's output into a title and body. */
export function splitEnhancedNotes(output: string): { title: string | null; body: string } {
  const text = output.trim().replace(/^```(?:markdown)?\n([\s\S]*?)\n```$/, '$1').trim()
  const match = text.match(/^#\s+(.+)\n?/)
  if (!match) return { title: null, body: text }
  return { title: match[1].trim().slice(0, 120) || null, body: text.slice(match[0].length).trim() }
}

/** Action items from the "## Action items" section of enhanced notes. */
export function extractActionItems(markdown: string): MeetingActionItem[] {
  const lines = markdown.split('\n')
  const items: MeetingActionItem[] = []
  let inSection = false
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = /^#{1,6}\s+action items\b/i.test(line)
      continue
    }
    if (!inSection) continue
    const match = line.match(/^\s*[-*]\s+(?:\[( |x|X)\]\s+)?(.+)$/)
    if (!match) continue
    const body = match[2].trim()
    if (!body || /^none\.?$/i.test(body)) continue
    const [text, owner] = body.split(/\s+—\s+/, 2)
    items.push({
      text: text.trim(),
      ...(owner?.trim() ? { owner: owner.trim() } : {}),
      done: match[1] === 'x' || match[1] === 'X',
    })
  }
  return items
}

export async function enhanceMeeting(
  meetingId: string,
  options: { templateId?: string | null } = {},
): Promise<void> {
  const meeting = await db.meeting.findUnique({ where: { id: meetingId } })
  if (!meeting) return
  const templateId = options.templateId ?? meeting.templateId ?? DEFAULT_TEMPLATE_ID
  const hasTranscript = !!transcriptToText(readTranscript(meeting.transcript))
  if (!hasTranscript && !meeting.notes?.trim()) {
    await db.meeting.update({
      where: { id: meetingId },
      data: { enhanceStatus: 'skipped', enhanceError: 'Nothing to enhance yet: no notes or transcript.', templateId },
    })
    return
  }

  await db.meeting.update({
    where: { id: meetingId },
    data: { enhanceStatus: 'running', enhanceError: null, templateId },
  })

  try {
    const template = await getMeetingTemplate(meeting.workspaceId, templateId)
    // Meter the notes to the meeting's workspace. There is no server-token
    // fallback: a meeting nobody is signed in for must not spend Shogo's own
    // budget on a model call (SHO-725).
    const auth = await workspaceProxyAuth(meeting.workspaceId, meeting.userId)
    if (!auth) throw new Error('No model is configured for meeting notes')
    const resolved = resolveLanguageModel(DEFAULT_ASSISTANT_MODEL, {
      proxy: { url: auth.proxyUrl, token: auth.proxyToken },
    })
    if (!resolved) throw new Error('No model is configured for meeting notes')

    const result = await generateText({
      model: resolved.model,
      system: ENHANCE_SYSTEM_PROMPT,
      prompt: buildEnhancePrompt(meeting, template),
      // Reasoning tokens count against this budget, and Hoshi 2.0 thinks at
      // high effort, so it must leave room for both the reasoning and the notes.
      maxOutputTokens: ENHANCE_MAX_OUTPUT_TOKENS,
    })
    const { title, body } = splitEnhancedNotes(result.text)
    if (!body) {
      const usage = result.usage as any
      console.warn(
        `[Meetings] Empty enhancement for ${meetingId}: finishReason=${result.finishReason} ` +
          `outputTokens=${usage?.outputTokens ?? 'n/a'} reasoningTokens=${usage?.reasoningTokens ?? 'n/a'}`,
      )
      throw new Error('The model returned empty notes')
    }

    await db.meeting.update({
      where: { id: meetingId },
      data: {
        enhancedNotes: body,
        actionItems: JSON.stringify(extractActionItems(body)),
        enhanceStatus: 'ready',
        enhanceError: null,
        ...(title && isDefaultTitle(meeting.title) ? { title } : {}),
      },
    })
  } catch (err: any) {
    console.error(`[Meetings] Enhancement error for ${meetingId}:`, err?.message ?? err)
    await db.meeting
      .update({
        where: { id: meetingId },
        data: { enhanceStatus: 'error', enhanceError: friendlyMeetingError('notes', err) },
      })
      .catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Search (the companion's "chat across meetings")
// ---------------------------------------------------------------------------

export interface MeetingSearchHit {
  id: string
  title: string | null
  createdAt: Date
  duration: number | null
  snippet: string
  score: number
}

const SEARCH_FIELDS = ['title', 'enhancedNotes', 'notes', 'transcript'] as const
const FIELD_WEIGHTS: Record<(typeof SEARCH_FIELDS)[number], number> = {
  title: 5,
  enhancedNotes: 3,
  notes: 3,
  transcript: 1,
}

export function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))].slice(0, 8)
}

function snippetAround(text: string, terms: string[], radius = 140): string {
  const lower = text.toLowerCase()
  let at = -1
  for (const term of terms) {
    const i = lower.indexOf(term)
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  if (at < 0) return text.slice(0, radius * 2).trim()
  const start = Math.max(0, at - radius)
  const end = Math.min(text.length, at + radius)
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let i = haystack.indexOf(needle)
  while (i >= 0 && count < 50) {
    count++
    i = haystack.indexOf(needle, i + needle.length)
  }
  return count
}

export function scoreMeeting(meeting: Record<string, any>, terms: string[]): { score: number; snippet: string } {
  let score = 0
  let bestField: string | null = null
  let bestFieldScore = 0
  for (const field of SEARCH_FIELDS) {
    const raw = field === 'transcript' ? transcriptToText(readTranscript(meeting.transcript)) : meeting[field]
    if (!raw) continue
    const lower = String(raw).toLowerCase()
    let fieldScore = 0
    for (const term of terms) fieldScore += Math.min(countOccurrences(lower, term), 10) * FIELD_WEIGHTS[field]
    score += fieldScore
    if (fieldScore > bestFieldScore && field !== 'title') {
      bestFieldScore = fieldScore
      bestField = String(raw)
    }
  }
  const fallback = meeting.enhancedNotes || meeting.notes || ''
  return { score, snippet: snippetAround(bestField ?? fallback, terms) }
}

export async function searchMeetings(
  workspaceId: string,
  query: string,
  options: { limit?: number; since?: Date } = {},
): Promise<MeetingSearchHit[]> {
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 50)
  const terms = searchTerms(query)
  const where: Prisma.MeetingWhereInput = { workspaceId }
  if (options.since) where.createdAt = { gte: options.since }
  if (terms.length > 0) {
    // SQLite has no `mode`; its LIKE is already case-insensitive for ASCII.
    const insensitive = isLocalMode() ? {} : { mode: 'insensitive' as const }
    where.OR = terms.flatMap((term) =>
      SEARCH_FIELDS.map((field): Prisma.MeetingWhereInput => ({ [field]: { contains: term, ...insensitive } })),
    )
  }
  const candidates = await db.meeting.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: terms.length > 0 ? 200 : limit,
    select: { id: true, title: true, createdAt: true, duration: true, notes: true, enhancedNotes: true, transcript: true },
  })
  const hits = candidates.map((m) => {
    const { score, snippet } = terms.length > 0 ? scoreMeeting(m, terms) : { score: 0, snippet: snippetAround(m.enhancedNotes || m.notes || '', []) }
    return { id: m.id, title: m.title, createdAt: m.createdAt, duration: m.duration, snippet, score }
  })
  if (terms.length > 0) hits.sort((a: MeetingSearchHit, b: MeetingSearchHit) => b.score - a.score || +b.createdAt - +a.createdAt)
  return hits.filter((h: MeetingSearchHit) => terms.length === 0 || h.score > 0).slice(0, limit)
}

// ---------------------------------------------------------------------------
// Sharing
// ---------------------------------------------------------------------------

export function newShareToken(): string {
  return randomBytes(18).toString('base64url')
}

/** What a share link exposes: the notes, never the transcript or audio. */
export function serializeSharedMeeting(meeting: Meeting) {
  return {
    title: meeting.title,
    createdAt: meeting.createdAt,
    duration: meeting.duration,
    enhancedNotes: meeting.enhancedNotes,
    actionItems: parseActionItems(meeting.actionItems),
  }
}
