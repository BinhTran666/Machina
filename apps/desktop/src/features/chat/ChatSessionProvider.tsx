import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  createChatStore,
  isTurnActive,
  reduceChatStore,
  selectSessionState,
} from "./conversation-reducer";
import type {
  ChatStoreState,
  ConversationSessionState,
  PermissionDecision,
  RetrySource,
  ScenarioSendMode,
  SimulatedModelOption,
} from "./conversation-types";
import { createInitialDemoSessions, createSeededSession } from "./demo-seed";
import type { DemoPlaybackMode } from "./DemoScenarioBar";
import { isBlankMessage } from "./keyboard-submission";
import { type ChatSessionRef, toSessionKey } from "./session-identity";
import {
  createLateChunkEvent,
  createSimulatedAgentDriver,
  planSimulatedTurn,
} from "./simulated-agent";

export const SIMULATED_MODELS: readonly SimulatedModelOption[] = [
  { id: "atlas-4.2", label: "Atlas-4.2", effortLabel: "High" },
  { id: "kestrel-3", label: "Kestrel-3", effortLabel: "Medium" },
  { id: "vesper-fast", label: "Vesper-Fast", effortLabel: "Low" },
];

const DEFAULT_MODEL_ID = "atlas-4.2";

export type ChatSessionProviderProps = {
  readonly initialSessions?: readonly ConversationSessionState[] | undefined;
  readonly initialModelId?: string | undefined;
  readonly unavailableSessions?: readonly ChatSessionRef[] | undefined;
  readonly unavailableReason?: string | undefined;
  readonly children: ReactNode;
};

export type ChatSessionRuntime = {
  readonly getSessionState: (session: ChatSessionRef) => ConversationSessionState;
  readonly getPendingStepCount: (session: ChatSessionRef) => number;
  readonly sendMode: ScenarioSendMode;
  readonly playbackMode: DemoPlaybackMode;
  readonly selectedModelId: string;
  readonly setSendMode: (mode: ScenarioSendMode) => void;
  readonly setPlaybackMode: (mode: DemoPlaybackMode) => void;
  readonly setSelectedModelId: (modelId: string) => void;
  readonly setDraft: (session: ChatSessionRef, draft: string) => void;
  readonly submitDraft: (session: ChatSessionRef) => void;
  readonly stopTurn: (session: ChatSessionRef) => void;
  readonly retryKnownFailure: (session: ChatSessionRef, source?: RetrySource | undefined) => void;
  readonly dismissNotice: (session: ChatSessionRef) => void;
  readonly restoreUncertainDraft: (session: ChatSessionRef) => void;
  readonly decidePermission: (
    session: ChatSessionRef,
    requestId: string,
    decision: PermissionDecision,
  ) => void;
  readonly stepNext: (session: ChatSessionRef) => void;
  readonly injectLateChunk: (session: ChatSessionRef, turnId: string) => void;
  readonly resetSession: (session: ChatSessionRef) => void;
  readonly interruptSessions: (
    sessions: readonly ChatSessionRef[],
    reason?: string | undefined,
  ) => void;
};

type SimulatedDriver = ReturnType<typeof createSimulatedAgentDriver>;

const ChatSessionContext = createContext<ChatSessionRuntime | null>(null);

/**
 * Owns in-memory simulated chat state and driver lifecycle above conditional
 * pane slots so drafts and history persist while explicit host disconnection
 * interrupts only affected sessions (regardless of which pane is visible).
 */
export function ChatSessionProvider({
  initialSessions,
  initialModelId,
  unavailableSessions,
  unavailableReason,
  children,
}: ChatSessionProviderProps) {
  const [store, dispatch] = useReducer(reduceChatStore, initialSessions, (sessions) =>
    createChatStore(sessions ?? createInitialDemoSessions()),
  );
  const [sendMode, setSendModeState] = useState<ScenarioSendMode>("auto");
  const [playbackMode, setPlaybackModeState] = useState<DemoPlaybackMode>("paced");
  const resolveModel = (id: string | undefined) =>
    id && SIMULATED_MODELS.some((m) => m.id === id) ? id : DEFAULT_MODEL_ID;
  const [selectedModelId, setSelectedModelId] = useState<string>(() =>
    resolveModel(initialModelId),
  );
  const [pendingCounts, setPendingCounts] = useState<Readonly<Record<string, number>>>({});

  const storeRef = useRef<ChatStoreState>(store);
  const driverRef = useRef<SimulatedDriver | null>(null);
  const sendModeRef = useRef<ScenarioSendMode>(sendMode);
  const pendingOneShotModesRef = useRef<Map<string, ScenarioSendMode>>(new Map());
  const playbackModeRef = useRef<DemoPlaybackMode>(playbackMode);
  const startedTurnIdsRef = useRef<Set<string>>(new Set());
  const trackedSessionsRef = useRef<Map<string, ChatSessionRef>>(new Map());
  const prevUnavailableKeysRef = useRef<Set<string>>(new Set());

  useLayoutEffect(() => {
    storeRef.current = store;
  }, [store]);

  const syncPendingCounts = useCallback(() => {
    const driver = driverRef.current;
    if (!driver) return;
    setPendingCounts((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [key, ref] of trackedSessionsRef.current.entries()) {
        const count = driver.getPendingCount(ref);
        next[key] = count;
        if (prev[key] !== count) changed = true;
      }
      if (!changed && Object.keys(prev).length === Object.keys(next).length) return prev;
      return next;
    });
  }, []);

  useEffect(() => {
    const driver = createSimulatedAgentDriver({
      dispatch,
      stepDelayMs: 120,
      onQueueChange: syncPendingCounts,
    });
    driver.setPlaybackMode(playbackModeRef.current);
    driverRef.current = driver;
    return () => {
      driver.dispose();
      driverRef.current = null;
    };
  }, [syncPendingCounts]);

  useEffect(() => {
    const driver = driverRef.current;
    if (!driver) return;
    for (const sessionState of Object.values(store.sessions)) {
      const key = toSessionKey(sessionState.session);
      trackedSessionsRef.current.set(key, sessionState.session);
      if (sessionState.phase.kind !== "sending") continue;
      const { turnId, pendingText } = sessionState.phase;
      if (startedTurnIdsRef.current.has(turnId)) continue;
      startedTurnIdsRef.current.add(turnId);
      const completedTurnCount = sessionState.entries.filter(
        (entry) => entry.kind === "assistant_turn" && entry.status === "completed",
      ).length;
      const oneShot = pendingOneShotModesRef.current.get(key);
      if (oneShot !== undefined) pendingOneShotModesRef.current.delete(key);
      const mode = oneShot ?? sendModeRef.current;
      const script = planSimulatedTurn({
        session: sessionState.session,
        turnId,
        promptText: pendingText,
        mode,
        completedTurnCount,
        timestamp: new Date().toISOString(),
      });
      driver.startTurn(script);
    }
  }, [store.sessions]);

  const consumeOneShotMode = useCallback((session: ChatSessionRef) => {
    if (sendModeRef.current === "known_failure" || sendModeRef.current === "uncertain_delivery") {
      pendingOneShotModesRef.current.set(toSessionKey(session), sendModeRef.current);
      sendModeRef.current = "auto";
      setSendModeState("auto");
    }
  }, []);

  const setSendMode = useCallback((mode: ScenarioSendMode) => {
    sendModeRef.current = mode;
    setSendModeState(mode);
  }, []);

  const setPlaybackMode = useCallback((mode: DemoPlaybackMode) => {
    playbackModeRef.current = mode;
    setPlaybackModeState(mode);
    driverRef.current?.setPlaybackMode(mode);
  }, []);

  const setDraft = useCallback((session: ChatSessionRef, draft: string) => {
    dispatch({ type: "set_draft", session, draft });
  }, []);

  const submitDraft = useCallback(
    (session: ChatSessionRef) => {
      const current = selectSessionState(storeRef.current, session);
      if (isBlankMessage(current.draft) || isTurnActive(current.phase)) return;
      consumeOneShotMode(session);
      dispatch({
        type: "submit_draft",
        session,
        timestamp: new Date().toISOString(),
      });
    },
    [consumeOneShotMode],
  );

  const stopTurn = useCallback((session: ChatSessionRef) => {
    pendingOneShotModesRef.current.delete(toSessionKey(session));
    driverRef.current?.cancel(session);
    dispatch({ type: "cancel_turn", session, timestamp: new Date().toISOString() });
  }, []);

  const retryKnownFailure = useCallback(
    (session: ChatSessionRef, source?: RetrySource | undefined) => {
      const current = selectSessionState(storeRef.current, session);
      if (
        current.notice.kind !== "known_failure" ||
        current.phase.kind !== "failed" ||
        isTurnActive(current.phase)
      ) {
        return;
      }
      const effectiveSource = source ?? "current_draft";
      if (effectiveSource === "current_draft" && isBlankMessage(current.draft)) return;
      consumeOneShotMode(session);
      dispatch({
        type: "retry_known_failure",
        session,
        source,
        timestamp: new Date().toISOString(),
      });
    },
    [consumeOneShotMode],
  );

  const dismissNotice = useCallback((session: ChatSessionRef) => {
    dispatch({ type: "dismiss_notice", session });
  }, []);

  const restoreUncertainDraft = useCallback((session: ChatSessionRef) => {
    dispatch({ type: "restore_uncertain_draft", session });
  }, []);

  const decidePermission = useCallback(
    (session: ChatSessionRef, requestId: string, decision: PermissionDecision) => {
      const current = selectSessionState(storeRef.current, session);
      const pending = current.pendingPermission;
      const matchesCurrent =
        current.phase.kind === "waiting_for_permission" &&
        pending !== null &&
        pending.requestId === requestId &&
        pending.turnId === current.phase.turnId &&
        pending.resolution.status === "pending";

      dispatch({
        type: "decide_permission",
        session,
        requestId,
        decision,
        timestamp: new Date().toISOString(),
      });

      if (!matchesCurrent || !pending) return;
      if (decision === "allow_once") {
        driverRef.current?.resumeAfterAllow(session, pending.turnId);
      } else {
        driverRef.current?.cancel(session);
      }
    },
    [],
  );

  const stepNext = useCallback((session: ChatSessionRef) => {
    driverRef.current?.stepNext(session);
  }, []);

  const injectLateChunk = useCallback((session: ChatSessionRef, turnId: string) => {
    dispatch({ type: "apply_agent_event", event: createLateChunkEvent(session, turnId) });
  }, []);

  const resetSession = useCallback((session: ChatSessionRef) => {
    pendingOneShotModesRef.current.delete(toSessionKey(session));
    driverRef.current?.cancel(session);
    dispatch({ type: "reset_session", session, initialState: createSeededSession(session) });
  }, []);

  const interruptSessions = useCallback(
    (sessions: readonly ChatSessionRef[], reason?: string | undefined) => {
      if (sessions.length === 0) return;
      for (const session of sessions) {
        pendingOneShotModesRef.current.delete(toSessionKey(session));
        driverRef.current?.cancel(session);
      }
      dispatch({
        type: "interrupt_sessions",
        sessions,
        timestamp: new Date().toISOString(),
        ...(reason !== undefined ? { reason } : {}),
      });
    },
    [],
  );

  useEffect(() => {
    const nextMap = new Map<string, ChatSessionRef>();
    for (const ref of unavailableSessions ?? []) {
      const key = toSessionKey(ref);
      if (!nextMap.has(key)) nextMap.set(key, ref);
    }
    const toInterrupt: ChatSessionRef[] = [];
    for (const [key, ref] of nextMap.entries()) {
      const current = storeRef.current.sessions[key];
      if (!prevUnavailableKeysRef.current.has(key) || (current && isTurnActive(current.phase))) {
        toInterrupt.push(ref);
      }
    }
    prevUnavailableKeysRef.current = new Set(nextMap.keys());
    if (toInterrupt.length > 0) interruptSessions(toInterrupt, unavailableReason);
  }, [unavailableSessions, unavailableReason, interruptSessions]);

  const getSessionState = useCallback(
    (session: ChatSessionRef) => selectSessionState(store, session),
    [store],
  );
  const getPendingStepCount = useCallback(
    (session: ChatSessionRef) => pendingCounts[toSessionKey(session)] ?? 0,
    [pendingCounts],
  );

  const runtime = useMemo<ChatSessionRuntime>(
    () => ({
      getSessionState,
      getPendingStepCount,
      sendMode,
      playbackMode,
      selectedModelId,
      setSendMode,
      setPlaybackMode,
      setSelectedModelId,
      setDraft,
      submitDraft,
      stopTurn,
      retryKnownFailure,
      dismissNotice,
      restoreUncertainDraft,
      decidePermission,
      stepNext,
      injectLateChunk,
      resetSession,
      interruptSessions,
    }),
    [
      getSessionState,
      getPendingStepCount,
      sendMode,
      playbackMode,
      selectedModelId,
      setSendMode,
      setPlaybackMode,
      setDraft,
      submitDraft,
      stopTurn,
      retryKnownFailure,
      dismissNotice,
      restoreUncertainDraft,
      decidePermission,
      stepNext,
      injectLateChunk,
      resetSession,
      interruptSessions,
    ],
  );

  return <ChatSessionContext value={runtime}>{children}</ChatSessionContext>;
}

export function useOptionalChatSessionRuntime(): ChatSessionRuntime | null {
  return useContext(ChatSessionContext);
}
