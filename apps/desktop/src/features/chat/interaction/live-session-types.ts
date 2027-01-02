import type {
  AttachmentId,
  Capabilities,
  CommandFrame,
  Delivery,
  EventFrame,
  ModelOption,
  ModelSelection,
  PermissionDecision,
  RequestId,
  SendMode,
  ServerId,
  SessionError,
  SessionScope,
  StopReason,
  SubmissionId,
  ToolCallId,
  ToolStatus,
  TurnId,
  TurnRef,
  TurnUpdate,
} from "../../../bindings/bindings";
import type { ChatReply, ChatView, HostResult } from "../session-contract";

export type DraftSelection = {
  readonly start: number;
  readonly end: number;
  readonly direction?: "forward" | "backward" | "none" | undefined;
};

export type SessionSnapshotRecord =
  | { readonly kind: "intent"; readonly frame: CommandFrame }
  | { readonly kind: "event"; readonly frame: EventFrame };

export type SessionSnapshot = {
  readonly scope: SessionScope;
  readonly resumeAfter: number;
  readonly journalOffset?: number | undefined;
  readonly partialHistory?: boolean | undefined;
  readonly capabilities?: Capabilities | undefined;
  readonly model?: ModelSelection | null | undefined;
  readonly draft?: string | undefined;
  readonly records: readonly SessionSnapshotRecord[];
};

export type SessionSnapshotSource = {
  readonly supportsResync?: boolean | undefined;
  load(scope: SessionScope, signal: AbortSignal): Promise<HostResult<SessionSnapshot | null>>;
};

export type LiveConnectionStatus =
  | "idle"
  | "connecting"
  | "ready"
  | "reconnecting"
  | "disconnected"
  | "stale";

export type LiveToolState = {
  readonly toolCallId: ToolCallId;
  readonly title: string;
  readonly status: ToolStatus;
  readonly output: string;
};

export type LiveDiffState = {
  readonly toolCallId: ToolCallId;
  readonly path: string;
  readonly patch: string;
};

export type LiveChildWorkState = {
  readonly taskId: ToolCallId;
  readonly title: string;
  readonly status: ToolStatus;
};

export type LiveDecisionReceiptStatus =
  | "allowed"
  | "denied"
  | "dismissed"
  | "answered"
  | "expired"
  | "cancelled"
  | "superseded"
  | "interrupted";

export type LiveDecisionReceipt = {
  readonly requestId: RequestId;
  readonly turn: TurnRef;
  readonly requestKind: "permission" | "input";
  readonly summary: string;
  readonly status: LiveDecisionReceiptStatus;
  readonly decision?: PermissionDecision | undefined;
  readonly answer?: string | undefined;
};

export type LivePendingRequest = {
  readonly turn: TurnRef;
  readonly request: Extract<TurnUpdate, { kind: "permissionRequested" | "inputRequested" }>;
  readonly submitting: boolean;
};

export type LiveTurnStatus =
  | "submitting"
  | "queued"
  | "streaming"
  | "waiting_for_permission"
  | "waiting_for_input"
  | "completed"
  | "cancelled"
  | "failed"
  | "uncertain_delivery";

export type LiveTurnSubmission = {
  readonly submissionId: SubmissionId;
  readonly mode: SendMode;
  readonly text: string;
  readonly attachments: readonly AttachmentId[];
};

export type LiveTurnState = {
  readonly turn: TurnRef;
  readonly latestSubmissionId: SubmissionId;
  readonly submissions: readonly LiveTurnSubmission[];
  readonly resolvedSubmissionIds: readonly SubmissionId[];
  readonly prompt: string;
  readonly attachments: readonly AttachmentId[];
  readonly mode: SendMode;
  readonly updates: readonly TurnUpdate[];
  readonly text: string;
  readonly tools: readonly LiveToolState[];
  readonly diffs: readonly LiveDiffState[];
  readonly plan: readonly string[];
  readonly context: { readonly used: number; readonly limit: number } | null;
  readonly childWork: readonly LiveChildWorkState[];
  readonly receipts: readonly LiveDecisionReceipt[];
  readonly delivery: Delivery | "pending";
  readonly status: LiveTurnStatus;
  readonly stopReason: StopReason | null;
  readonly error: SessionError | null;
  readonly sealed: boolean;
};

export type QueuedFollowUp = {
  readonly id: string;
  readonly turn: TurnRef | null;
  readonly text: string;
  readonly attachments: readonly AttachmentId[];
  readonly status: "waiting" | "submitting" | "queued" | "paused" | "failed";
  readonly error: SessionError | null;
};

export type LiveComposerNotice =
  | { readonly kind: "none" }
  | {
      readonly kind: "known_failure";
      readonly failedTurnId: string;
      readonly messageText: string;
      readonly attachments: readonly AttachmentId[];
      readonly reason: string;
      readonly error: SessionError | null;
      readonly retryCount: number;
    }
  | {
      readonly kind: "uncertain_delivery";
      readonly uncertainTurnId: string;
      readonly messageText: string;
      readonly reason: string;
    }
  | { readonly kind: "stale"; readonly reason: string; readonly canResync: boolean }
  | { readonly kind: "cancelled"; readonly turnId: string; readonly reason: string }
  | { readonly kind: "session_failed"; readonly error: SessionError; readonly reason: string }
  | { readonly kind: "unsupported"; readonly action: string; readonly reason: string };

export type ConversationDraftState = {
  readonly draft: string;
  readonly selection: DraftSelection | null;
  readonly lastSavedDraft: string | null;
};

export type LiveSessionState = {
  readonly scope: SessionScope;
  readonly connectionStatus: LiveConnectionStatus;
  readonly capabilities: Capabilities;
  readonly model: ModelSelection | null;
  readonly modelOptions: readonly ModelOption[];
  readonly lastEventSequence: number;
  readonly lastHostSnapshotSequence: number;
  readonly resumeCursor: number;
  readonly sessionEstablished: boolean;
  readonly journalOffset: number;
  readonly seenTurnIds: readonly TurnId[];
  readonly seenSubmissionIds: readonly SubmissionId[];
  readonly resyncRequired: boolean;
  readonly canResync: boolean;
  readonly turns: readonly LiveTurnState[];
  readonly activeTurn: TurnRef | null;
  readonly activeTurnSteerable: boolean;
  readonly pending: LivePendingRequest | null;
  readonly queuedFollowUps: readonly QueuedFollowUp[];
  readonly queuePaused: boolean;
  readonly queuePauseReason: string | null;
  readonly stopPending: boolean;
  readonly notice: LiveComposerNotice;
  readonly sessionError: SessionError | null;
  readonly rejectedEventCount: number;
  readonly lastRejectedReason: string | null;
};

export type LiveChatStoreState = {
  readonly sessions: Readonly<Record<string, LiveSessionState>>;
  readonly activeScopesByConversation: Readonly<Record<string, SessionScope>>;
  readonly draftsByConversation: Readonly<Record<string, ConversationDraftState>>;
};

export type ComposerAttachmentOption = {
  readonly id: AttachmentId;
  readonly label: string;
};

export type MessageComposerLiveControls = {
  readonly capabilities: Capabilities;
  readonly connectionStatus: LiveConnectionStatus;
  readonly modelOptions: readonly ModelOption[];
  readonly selectedModel: ModelSelection | null;
  readonly onSelectModel?: ((model: ModelSelection) => void) | undefined;
  readonly availableAttachments: readonly ComposerAttachmentOption[];
  readonly selectedAttachments: readonly AttachmentId[];
  readonly onToggleAttachment: (attachmentId: AttachmentId) => void;
  readonly contextUsage: { readonly used: number; readonly limit: number } | null;
  readonly queuedFollowUps: readonly QueuedFollowUp[];
  readonly queuePaused: boolean;
  readonly queuePauseReason: string | null;
  readonly onQueueFollowUp: () => void;
  readonly onSteerTurn: () => void;
  readonly onResumeQueue: () => void;
  readonly onRemoveQueuedFollowUp: (id: string) => void;
  readonly onRestoreQueuedFollowUp: (id: string) => void;
  readonly stopPending: boolean;
  readonly notice: LiveComposerNotice;
  readonly canResync?: boolean | undefined;
  readonly canSteerActiveTurn?: boolean | undefined;
  readonly onResync?: (() => void) | undefined;
  readonly hostLabel?: string | undefined;
  readonly providerLabel?: string | undefined;
  readonly connectionLabel?: string | undefined;
  readonly shortcutHint?: string | undefined;
  readonly focusReturnToken?: number | undefined;
};

export type ConnectSessionOptions = {
  readonly model?: ModelSelection | null | undefined;
  readonly modelOptions?: readonly ModelOption[] | undefined;
  readonly capabilities?: Capabilities | undefined;
  readonly mcpServers?: readonly ServerId[] | undefined;
  readonly resumeAfter?: number | undefined;
};

export type LiveChatController = {
  readonly getStore: () => LiveChatStoreState;
  readonly getSessionState: (scope: SessionScope) => LiveSessionState;
  readonly getDraftState: (scope: SessionScope) => ConversationDraftState;
  readonly getChatView: (scope: SessionScope) => ChatView;
  readonly connectSession: (
    scope: SessionScope,
    options?: ConnectSessionOptions | undefined,
  ) => Promise<void>;
  readonly resyncSession: (scope: SessionScope) => Promise<void>;
  readonly disconnectSession: (scope: SessionScope, reason?: string | undefined) => void;
  readonly setDraft: (scope: SessionScope, draft: string) => void;
  readonly setDraftSelection: (scope: SessionScope, selection: DraftSelection | null) => void;
  readonly flushDraft: (scope: SessionScope) => Promise<void>;
  readonly submitDraft: (
    scope: SessionScope,
    attachments?: readonly AttachmentId[] | undefined,
  ) => Promise<boolean>;
  readonly queueFollowUp: (
    scope: SessionScope,
    attachments?: readonly AttachmentId[] | undefined,
  ) => Promise<boolean>;
  readonly steerTurn: (
    scope: SessionScope,
    attachments?: readonly AttachmentId[] | undefined,
  ) => Promise<boolean>;
  readonly stopTurn: (scope: SessionScope) => Promise<boolean>;
  readonly selectModel: (scope: SessionScope, model: ModelSelection) => Promise<boolean>;
  readonly replyToPending: (scope: SessionScope, reply: ChatReply) => Promise<boolean>;
  readonly retryKnownFailure: (
    scope: SessionScope,
    source?: "current_draft" | "original" | undefined,
  ) => Promise<boolean>;
  readonly restoreUncertainDraft: (scope: SessionScope) => void;
  readonly dismissNotice: (scope: SessionScope) => void;
  readonly resumeQueue: (scope: SessionScope) => Promise<void>;
  readonly removeQueuedFollowUp: (scope: SessionScope, id: string) => void;
  readonly restoreQueuedFollowUp: (scope: SessionScope, id: string) => void;
  readonly dispose: () => void;
};
