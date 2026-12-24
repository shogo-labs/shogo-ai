// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * EZ Mode's Gemini Live setup, composed server-side.
 *
 * GPT-Live takes the prompt and voice in a `session.start` body the API route
 * builds; Gemini takes them in the `setup` frame that opens the socket. The
 * browser holds neither, so the route mints a short-lived ticket and the relay
 * composes this setup when the socket opens (see `live-session-ticket.ts`).
 *
 * Background work still goes through `POST /voice/live/delegate` on Auto — the
 * route is provider-neutral. Gemini reaches it through one declared function,
 * `delegate_to_shogo`, marked NON_BLOCKING so Gemini keeps talking while it
 * waits for the answer.
 */

import { prisma } from './prisma'
import { resolveVoiceContext, composeVoiceSystemPrompt } from './voice-context'
import { TRANSLATOR_LIVE_CONVERSATION_PROMPT } from '@shogo/agent-runtime/src/voice-mode/translator-persona'
import type { GeminiLiveSetup } from './live-session'

/**
 * Gemini prebuilt voices are a fixed list; `Puck` is Google's own default demo
 * voice and the closest thing to the warm, conversational delivery GPT-Live
 * gets from `marin`. Overridable without a deploy.
 */
export const DEFAULT_EZ_MODE_GEMINI_VOICE = 'Puck'
export const DEFAULT_EZ_MODE_GEMINI_MODEL = 'gemini-4-live'

export const DELEGATE_TO_SHOGO_DECLARATION = {
  name: 'delegate_to_shogo',
  description:
    'Hand a request to the background build subsystem that edits the app, runs builds and tracks progress. Call this for anything that changes or inspects the project; chat, opinions and explanations you answer yourself.',
  parameters: {
    type: 'OBJECT',
    properties: {
      request: {
        type: 'STRING',
        description: "What the user asked for, in their own words — no code, file paths or identifiers.",
      },
    },
    required: ['request'],
  },
  // Gemini keeps the conversation running while the delegate works, so the
  // user can keep talking instead of hearing dead air.
  behavior: 'NON_BLOCKING',
} as const

export interface EzModeGeminiSetupInput {
  projectId: string
  /** Catalog slug or `models/<slug>`; defaults to the env-configured model. */
  model?: string
  voice?: string
}

function modelSlug(model: string | undefined): string {
  const configured = model || process.env.SHOGO_EZ_MODE_GEMINI_LIVE_MODEL || DEFAULT_EZ_MODE_GEMINI_MODEL
  return configured.startsWith('models/') ? configured.slice('models/'.length) : configured
}

async function contextBlockFor(projectId: string): Promise<string> {
  try {
    return await resolveVoiceContext({ projectId, signal: new AbortController().signal })
  } catch (error) {
    // Never block voice on context resolution, same as the SDP path.
    console.warn('[Voice] gemini live: resolveVoiceContext failed, using the bare persona:', error)
    return ''
  }
}

export async function composeEzModeGeminiSetup(
  input: EzModeGeminiSetupInput,
): Promise<GeminiLiveSetup> {
  const project = await prisma.project.findUnique({
    where: { id: input.projectId },
    select: { id: true },
  })
  if (!project) throw new Error('Project not found for this live voice session.')

  const contextBlock = await contextBlockFor(project.id)
  const voice =
    input.voice ||
    process.env.SHOGO_EZ_MODE_GEMINI_LIVE_VOICE ||
    DEFAULT_EZ_MODE_GEMINI_VOICE

  return {
    model: `models/${modelSlug(input.model)}`,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      // Gemini Live's own thinking is useful but not free; the plan calls for a
      // low level so a spoken turn stays snappy and the bill stays predictable.
      thinkingConfig: { thinkingLevel: 'LOW' },
    },
    systemInstruction: {
      parts: [{ text: composeVoiceSystemPrompt(TRANSLATOR_LIVE_CONVERSATION_PROMPT, contextBlock) }],
    },
    tools: [{ functionDeclarations: [DELEGATE_TO_SHOGO_DECLARATION] }],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    sessionResumption: {},
    contextWindowCompression: { slidingWindow: {} },
  }
}
