// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Voice hooks and provider without the Three.js visualizations.
 * Import `@shogo-ai/voice/react/visuals` (or the sdk shim) for
 * OrganicParticles / OrganicSphere so the app entry does not load `three`.
 */
export {
  useVoiceConversation,
  type UseVoiceConversationOptions,
  type UseVoiceConversationResult,
} from './useVoiceConversation.js'

export {
  isWebSocketLiveSession,
  useLiveVoiceConversation,
  type LiveSessionMint,
  type LiveVoiceSessionResponse,
  type LiveWebSocketSessionResponse,
  type LiveTranscriptTurn,
  type LiveDelegationRequest,
  type UseLiveVoiceConversationOptions,
  type UseLiveVoiceConversationResult,
} from './useLiveVoiceConversation.js'

export type { LivePauseMode, VoicePauseControls } from '../shared/types.js'

export {
  ShogoVoiceProvider,
  type ShogoVoiceProviderProps,
} from './ShogoVoiceProvider.js'
