import type { ReactNode } from "react";
import type { ConversationSessionState } from "./conversation-types";
import {
  LiveChatSessionProvider,
  useLiveChatController,
  useOptionalLiveChatController,
} from "./interaction/live-chat-context";
import type { TurnIdentityAllocator } from "./interaction/live-id-allocator";
import type { SessionSnapshotSource } from "./interaction/live-session-types";
import type { AgentHostClient } from "./session-contract";
import type { ChatSessionRef } from "./session-identity";
import {
  type ChatSessionRuntime,
  SIMULATED_MODELS,
  SimulatedChatSessionProvider,
  useOptionalChatSessionRuntime,
} from "./simulated-session-runtime";

export {
  SIMULATED_MODELS,
  type ChatSessionRuntime,
  useLiveChatController,
  useOptionalChatSessionRuntime,
  useOptionalLiveChatController,
};
export {
  createDeterministicIdentityAllocator,
  createRestartSafeIdentityAllocator,
  type TurnIdentityAllocator,
} from "./interaction/live-id-allocator";
export type {
  DraftSelection,
  LiveChatController,
  LiveComposerNotice,
  LiveConnectionStatus,
  LiveSessionState,
  MessageComposerLiveControls,
  QueuedFollowUp,
  SessionSnapshot,
  SessionSnapshotRecord,
  SessionSnapshotSource,
} from "./interaction/live-session-types";

export type ChatSessionProviderProps = {
  readonly hostClient?: AgentHostClient | undefined;
  readonly snapshotSource?: SessionSnapshotSource | undefined;
  readonly idAllocator?: TurnIdentityAllocator | undefined;
  readonly draftSaveDebounceMs?: number | undefined;
  readonly initialSessions?: readonly ConversationSessionState[] | undefined;
  readonly initialModelId?: string | undefined;
  readonly unavailableSessions?: readonly ChatSessionRef[] | undefined;
  readonly unavailableReason?: string | undefined;
  readonly children: ReactNode;
};

/**
 * Provides either the live AgentHostClient controller (when hostClient is
 * supplied) or the local simulated demo runtime (when omitted). Never falls
 * back from a live host client to the simulator.
 */
export function ChatSessionProvider({
  hostClient,
  snapshotSource,
  idAllocator,
  draftSaveDebounceMs,
  initialSessions,
  initialModelId,
  unavailableSessions,
  unavailableReason,
  children,
}: ChatSessionProviderProps) {
  if (hostClient !== undefined) {
    return (
      <LiveChatSessionProvider
        hostClient={hostClient}
        snapshotSource={snapshotSource}
        idAllocator={idAllocator}
        draftSaveDebounceMs={draftSaveDebounceMs}
        unavailableSessions={unavailableSessions}
        unavailableReason={unavailableReason}
      >
        {children}
      </LiveChatSessionProvider>
    );
  }
  return (
    <SimulatedChatSessionProvider
      initialSessions={initialSessions}
      initialModelId={initialModelId}
      unavailableSessions={unavailableSessions}
      unavailableReason={unavailableReason}
    >
      {children}
    </SimulatedChatSessionProvider>
  );
}
