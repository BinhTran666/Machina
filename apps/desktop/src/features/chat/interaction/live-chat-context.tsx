import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SessionScope } from "../../../bindings/bindings";
import type { AgentHostClient } from "../session-contract";
import { type ChatSessionRef, toSessionKey } from "../session-identity";
import type { TurnIdentityAllocator } from "./live-id-allocator";
import {
  projectChatView,
  selectConversationDraft,
  selectLiveSessionState,
} from "./live-session-reducer";
import { createLiveSessionController } from "./live-session-transport";
import type {
  LiveChatController,
  LiveChatStoreState,
  SessionSnapshotSource,
} from "./live-session-types";

const LiveChatContext = createContext<LiveChatController | null>(null);

export type LiveChatSessionProviderProps = {
  readonly hostClient: AgentHostClient;
  readonly snapshotSource?: SessionSnapshotSource | undefined;
  readonly idAllocator?: TurnIdentityAllocator | undefined;
  readonly draftSaveDebounceMs?: number | undefined;
  readonly unavailableSessions?: readonly ChatSessionRef[] | undefined;
  readonly unavailableReason?: string | undefined;
  readonly children: ReactNode;
};

function isFullScope(ref: ChatSessionRef): ref is Readonly<SessionScope> {
  return ref.host !== undefined;
}

/**
 * React boundary for live session state backed by an injected AgentHostClient.
 * Never falls back to the local simulator.
 */
export function LiveChatSessionProvider({
  hostClient,
  snapshotSource,
  idAllocator,
  draftSaveDebounceMs,
  unavailableSessions,
  unavailableReason,
  children,
}: LiveChatSessionProviderProps) {
  const controllerRef = useRef<LiveChatController | null>(null);
  const prevUnavailableKeysRef = useRef<Set<string>>(new Set());

  const controller = useMemo(
    () =>
      createLiveSessionController({
        hostClient,
        snapshotSource,
        idAllocator,
        draftSaveDebounceMs,
        onStateChange: (nextStore) => {
          setStore(nextStore);
        },
      }),
    [hostClient, snapshotSource, idAllocator, draftSaveDebounceMs],
  );
  const [store, setStore] = useState<LiveChatStoreState>(() => controller.getStore());

  useEffect(() => {
    controllerRef.current = controller;
    setStore(controller.getStore());
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [controller]);

  useEffect(() => {
    const nextKeys = new Set<string>();
    for (const ref of unavailableSessions ?? []) {
      if (!isFullScope(ref)) continue;
      const key = toSessionKey(ref);
      nextKeys.add(key);
      if (!prevUnavailableKeysRef.current.has(key)) {
        controller.disconnectSession(ref, unavailableReason);
      }
    }
    prevUnavailableKeysRef.current = nextKeys;
  }, [controller, unavailableSessions, unavailableReason]);

  const runtime = useMemo<LiveChatController>(
    () => ({
      ...controller,
      getStore: () => store,
      getSessionState: (scope) => selectLiveSessionState(store, scope),
      getDraftState: (scope) => selectConversationDraft(store, scope),
      getChatView: (scope) =>
        projectChatView(store, scope, (reply) => void controller.replyToPending(scope, reply)),
    }),
    [controller, store],
  );

  return <LiveChatContext value={runtime}>{children}</LiveChatContext>;
}

export function useOptionalLiveChatController(): LiveChatController | null {
  return useContext(LiveChatContext);
}

export function useLiveChatController(): LiveChatController {
  const ctx = useContext(LiveChatContext);
  if (!ctx) {
    throw new Error(
      "useLiveChatController requires ChatSessionProvider with an injected hostClient.",
    );
  }
  return ctx;
}
