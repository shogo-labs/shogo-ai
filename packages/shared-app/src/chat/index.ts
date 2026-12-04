// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
export {
  extractTextContent,
  formatErrorMessage,
  formatApiError,
  fillErrorCodeMessage,
  isTunnelDisconnectError,
  isClientNetworkFailure,
  isChatUnauthorizedError,
  formatToolName,
  getToolCategory,
  ERROR_CODE_MESSAGES,
  UNAUTHORIZED_ERROR_CODE,
  CHAT_SESSION_EXPIRED_MESSAGE,
  channelDispatchOf,
  projectCallOf,
  taskNotificationOf,
  parseTaskUpdates,
  parseUsageLimitError,
} from './message-helpers'
export type { ChannelDispatch, ProjectCallPrompt, TaskNotification, TaskUpdateLine, UsageLimitCode } from './message-helpers'

export {
  buildChatStreamErrorReport,
  classifyChatError,
  shouldReportChatError,
  chatErrorMessage,
  isReactUpdateDepthError,
  shouldInterruptStuckToolsOnStreamError,
  SHOGO_TELEMETRY_TAG,
  type ChatErrorClass,
  type ChatErrorContext,
  type ChatErrorReport,
} from './chat-error-telemetry'

export {
  useChatTransportConfig,
  buildChatApiUrl,
  buildChatTurnUrl,
  buildChatTasksUrl,
  outgoingChatMessages,
  prepareChatSendBody,
  type ChatTransportOptions,
  type ChatTransportConfig,
} from './useChatTransport'

export {
  trimLegacyInlineAttachments,
  LEGACY_INLINE_IMAGE_KEEP_BYTES,
  LEGACY_INLINE_IMAGE_KEEP_COUNT,
} from './trim-history-attachments'

export {
  createAutoResumingFetch,
  defaultBuildResumeUrl,
  type AutoResumingFetchOptions,
  type QueuedChatTurn,
} from './auto-resuming-fetch'

export {
  useRemoteChatTransportConfig,
  buildRemoteChatApiUrl,
  type RemoteChatTransportOptions,
} from './useRemoteChatTransport'

export {
  truncateMessagesFrom,
  getPrecedingCheckpoint,
  rollbackProjectToCheckpoint,
  SHOGO_FILES_REVERTED_EVENT,
  type TruncateFromResult,
  type PrecedingCheckpoint,
  type PrecedingCheckpointReason,
  type PrecedingCheckpointResult,
  type RollbackResult,
  type FilesRevertedDetail,
} from './message-edit-api'

export {
  setMessageFeedback,
  clearMessageFeedback,
  getSessionFeedback,
  type MessageFeedbackThumbs,
  type SetMessageFeedbackResult,
  type SessionFeedbackResult,
} from './feedback-api'

export { forkChatSession, type ForkSessionResult } from './fork-api'
