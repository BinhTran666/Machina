import type { ChatSessionRef } from "./session-identity";

export type ChatDensity = "compact" | "comfortable";

export type ChatPaneChrome = "standalone" | "embedded";

export type RetrySource = "current_draft" | "original";

export type SimulatedModelOption = {
  readonly id: string;
  readonly label: string;
  readonly effortLabel: string;
};

export type ChatContextMetadata = {
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
};

export type ScenarioSendMode =
  | "auto"
  | "tool_permission"
  | "long_stream"
  | "known_failure"
  | "uncertain_delivery";

export type TurnStopReason =
  | "end_turn"
  | "cancelled"
  | "permission_denied"
  | "permission_dismissed"
  | "error";

export type ToolExecutionStatus =
  | "pending"
  | "awaiting_permission"
  | "running"
  | "completed"
  | "denied"
  | "dismissed"
  | "cancelled"
  | "failed";

export type ToolCallKind = "read" | "edit" | "command" | "search";

export type ToolCallRecord = {
  readonly id: string;
  readonly turnId: string;
  readonly name: string;
  readonly kind: ToolCallKind;
  readonly target: string;
  readonly summary: string;
  readonly status: ToolExecutionStatus;
  readonly output: string;
  readonly durationLabel?: string | undefined;
  readonly simulated: true;
};

export type PermissionDecision = "allow_once" | "deny" | "dismiss";

export type PermissionResolution =
  | { readonly status: "pending" }
  | {
      readonly status: "allowed" | "denied" | "dismissed" | "cancelled";
      readonly decidedAt: string;
    };

export type PermissionRequest = {
  readonly requestId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly session: ChatSessionRef;
  readonly action: string;
  readonly target: string;
  readonly rationale: string;
  readonly commandPreview?: string | undefined;
  readonly simulated: true;
  readonly resolution: PermissionResolution;
};

export type UserMessageEntry = {
  readonly kind: "user_message";
  readonly id: string;
  readonly turnId: string;
  readonly text: string;
  readonly timestamp: string;
};

export type AssistantTurnStatus =
  | "streaming"
  | "waiting_for_permission"
  | "completed"
  | "cancelled"
  | "failed";

export type AssistantTurnEntry = {
  readonly kind: "assistant_turn";
  readonly id: string;
  readonly turnId: string;
  readonly text: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly permissionReceipts: readonly PermissionRequest[];
  readonly status: AssistantTurnStatus;
  readonly stopReason?: TurnStopReason | undefined;
  readonly errorMessage?: string | undefined;
  readonly timestamp: string;
  readonly simulated: true;
};

export type TranscriptEntry = UserMessageEntry | AssistantTurnEntry;

export type SubmissionNotice =
  | { readonly kind: "none" }
  | {
      readonly kind: "known_failure";
      readonly failedTurnId: string;
      readonly messageText: string;
      readonly reason: string;
      readonly retryCount: number;
    }
  | {
      readonly kind: "uncertain_delivery";
      readonly uncertainTurnId: string;
      readonly messageText: string;
      readonly reason: string;
    };

export type SessionPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "sending"; readonly turnId: string; readonly pendingText: string }
  | { readonly kind: "streaming"; readonly turnId: string }
  | {
      readonly kind: "waiting_for_permission";
      readonly turnId: string;
      readonly requestId: string;
    }
  | { readonly kind: "cancelled"; readonly turnId: string }
  | { readonly kind: "completed"; readonly turnId: string }
  | { readonly kind: "failed"; readonly turnId: string; readonly reason: string }
  | { readonly kind: "uncertain_delivery"; readonly turnId: string; readonly reason: string };

export type ConversationSessionState = {
  readonly session: ChatSessionRef;
  readonly draft: string;
  readonly phase: SessionPhase;
  readonly entries: readonly TranscriptEntry[];
  readonly pendingPermission: PermissionRequest | null;
  readonly notice: SubmissionNotice;
  readonly sealedTurnIds: readonly string[];
  readonly rejectedEventCount: number;
  readonly lastRejectedReason: string | null;
};

export type ChatStoreState = {
  readonly sessions: Readonly<Record<string, ConversationSessionState>>;
  readonly nextSequence: number;
};

/**
 * Events arriving from an agent runtime (simulated today, ACP-backed later).
 * Every event carries explicit session and turn identity so stale or
 * cross-session events can never mutate another conversation.
 */
export type AgentEvent =
  | {
      readonly type: "send_accepted";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly timestamp: string;
    }
  | {
      readonly type: "send_failed_known";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly reason: string;
    }
  | {
      readonly type: "send_outcome_uncertain";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly reason: string;
    }
  | {
      readonly type: "assistant_chunk";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly delta: string;
    }
  | {
      readonly type: "tool_started";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly toolCall: Omit<ToolCallRecord, "turnId" | "simulated">;
    }
  | {
      readonly type: "tool_output";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly toolCallId: string;
      readonly outputDelta: string;
      readonly status?: ToolExecutionStatus | undefined;
    }
  | {
      readonly type: "tool_finished";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly toolCallId: string;
      readonly status: "completed" | "failed";
      readonly outputAppend?: string | undefined;
      readonly durationLabel?: string | undefined;
    }
  | {
      readonly type: "permission_requested";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly request: Omit<PermissionRequest, "turnId" | "session" | "simulated" | "resolution">;
      readonly toolCall: Omit<ToolCallRecord, "turnId" | "simulated" | "status">;
    }
  | {
      readonly type: "turn_completed";
      readonly session: ChatSessionRef;
      readonly turnId: string;
      readonly stopReason: "end_turn" | "error";
      readonly errorMessage?: string | undefined;
    };

export type ChatAction =
  | {
      readonly type: "set_draft";
      readonly session: ChatSessionRef;
      readonly draft: string;
    }
  | {
      readonly type: "submit_draft";
      readonly session: ChatSessionRef;
      readonly timestamp: string;
    }
  | {
      readonly type: "retry_known_failure";
      readonly session: ChatSessionRef;
      readonly timestamp: string;
      readonly source?: RetrySource | undefined;
    }
  | {
      readonly type: "dismiss_notice";
      readonly session: ChatSessionRef;
    }
  | {
      readonly type: "restore_uncertain_draft";
      readonly session: ChatSessionRef;
    }
  | {
      readonly type: "interrupt_sessions";
      readonly sessions: readonly ChatSessionRef[];
      readonly timestamp: string;
      readonly reason?: string | undefined;
    }
  | {
      readonly type: "cancel_turn";
      readonly session: ChatSessionRef;
      readonly timestamp: string;
    }
  | {
      readonly type: "decide_permission";
      readonly session: ChatSessionRef;
      readonly requestId: string;
      readonly decision: PermissionDecision;
      readonly timestamp: string;
    }
  | {
      readonly type: "apply_agent_event";
      readonly event: AgentEvent;
    }
  | {
      readonly type: "reset_session";
      readonly session: ChatSessionRef;
      readonly initialState?: ConversationSessionState | undefined;
    };
