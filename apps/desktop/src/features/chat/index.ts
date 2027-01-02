export { ChatDemo, type ChatDemoProps } from "./ChatDemo";
export {
  ChatPane,
  type ChatPaneProps,
  type LiveChatPaneProps,
  type SimulatedChatPaneProps,
} from "./ChatPane";
export {
  ChatSessionProvider,
  type ChatSessionProviderProps,
  type ChatSessionRuntime,
  createDeterministicIdentityAllocator,
  createRestartSafeIdentityAllocator,
  type DraftSelection,
  type LiveChatController,
  type LiveComposerNotice,
  type LiveConnectionStatus,
  type LiveSessionState,
  type MessageComposerLiveControls,
  type QueuedFollowUp,
  type SessionSnapshot,
  type SessionSnapshotRecord,
  type SessionSnapshotSource,
  SIMULATED_MODELS,
  type TurnIdentityAllocator,
  useLiveChatController,
  useOptionalChatSessionRuntime,
  useOptionalLiveChatController,
} from "./ChatSessionProvider";
export type {
  AgentEvent,
  ChatAction,
  ChatContextMetadata,
  ChatDensity,
  ChatPaneChrome,
  ConversationSessionState,
  PermissionDecision,
  PermissionRequest,
  RetrySource,
  SessionPhase,
  SimulatedModelOption,
  SubmissionNotice,
  ToolCallRecord,
  TranscriptEntry,
} from "./conversation-types";
export {
  formatQuotedDraft,
  mapLiveComposerNotice,
  mapLiveComposerPhase,
} from "./interaction/live-composer-mapping";
export {
  EMPTY_CAPABILITIES,
  formatHostLabel,
  formatSessionError,
  isUncertainDeliveryError,
} from "./interaction/live-session-errors";
export type { ConnectSessionOptions } from "./interaction/live-session-types";
export { decodeCatalogQuery, decodeCatalogReply, decodeSessionScope } from "./session-codec";
export {
  type AgentHostClient,
  type AgentSelection,
  type ChatReply,
  type ChatView,
  type HostResult,
  type LiveTurn,
  matchesPendingReply,
} from "./session-contract";
export {
  decodeCommandFrame,
  decodeEventFrame,
  decodeHostSessionSnapshot,
  isNextLiveEvent,
} from "./session-frames";
export {
  type ChatSessionRef,
  isSameSession,
  toConversationKey,
  toSessionKey,
} from "./session-identity";
