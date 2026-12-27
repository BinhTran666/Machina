import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { defineFixture } from "../component-fixtures/define-fixture";
import { Button } from "../design-system/primitives";
import {
  ChatDemo,
  ChatSessionProvider,
  type ChatSessionRef,
  type ConversationSessionState,
  type TranscriptEntry,
} from "../features/chat";
import {
  createDemoCatalog,
  createSelectionRequestGuard,
  resolveSelection,
  type SessionKey,
  withHostConnection,
  type WorktreeCatalogState,
} from "../features/worktrees";
import { type SessionContext, Workbench } from "./Workbench";

const INITIAL_SELECTION: SessionKey = { worktreeId: "oak", sessionId: "review" };
const OAK_MAIN: ChatSessionRef = { worktreeId: "oak", sessionId: "main" };
const OAK_REVIEW: ChatSessionRef = { worktreeId: "oak", sessionId: "review" };
const PINE_MAIN: ChatSessionRef = { worktreeId: "pine", sessionId: "main" };
const WSL_HOST_ID = "host-wsl";
const WSL_DISCONNECT_REASON = "Simulated WSL relay transport drop before confirmation arrived.";

const LONG_TRANSCRIPT_TOPICS: readonly {
  readonly prompt: string;
  readonly summary: string;
  readonly detail: string;
}[] = [
  {
    prompt: "Verify the bounded session slot keeps the composer visible on a long transcript.",
    summary: "Checked flex containment from workbench root through ChatPane.",
    detail:
      "Each container keeps min-h-0 and overflow-hidden so MessageTranscript scrolls while MessageComposer stays pinned at the bottom.",
  },
  {
    prompt: "Confirm oak/main and pine/main drafts stay isolated with identical session IDs.",
    summary: "Verified composite tuple session keys across both worktrees.",
    detail:
      "ChatSessionProvider stores state under canonical [worktreeId, sessionId] pairs, preventing collisions across worktrees and case variants.",
  },
  {
    prompt: "Check 970px container behavior after maximizing both side panes.",
    summary: "Reviewed pane budget clamping with CENTER_MIN_WIDTH = 300.",
    detail:
      "When the viewport shrinks after maximizing both side panes, docked panes trim proportionally so the center pane remains usable.",
  },
  {
    prompt: "Audit active host-wsl disconnect while pine/main awaits tool permission.",
    summary: "Confirmed ChatSessionProvider stays mounted above Workbench.",
    detail:
      "On host-wsl loss, Workbench unmounts ChatDemo and shows unavailable state while the provider cancels turns, clears queues, and preserves drafts.",
  },
  {
    prompt: "Verify background host-wsl loss leaves an active oak/main approval intact.",
    summary: "Scoped unavailableSessions strictly to host-wsl worktrees.",
    detail:
      "Only pine/main and pine/triage interrupt on host-wsl disconnect. Healthy oak/main keeps its pending permission prompt and draft intact.",
  },
  {
    prompt: "Inspect stale selection guard ordering when oak/review arrives late.",
    summary: "Checked monotonic generation tokens in createSelectionRequestGuard().",
    detail:
      "A newer pine/main request advances the generation token so the delayed oak/review callback returns false and cannot overwrite pine/main.",
  },
  {
    prompt: "Confirm late simulated chunks are rejected after cancellation.",
    summary: "Checked sealedTurnIds enforcement on interrupted turns.",
    detail:
      "Once halted by host loss or Stop, the turnId is sealed and any injected late chunk increments rejected events without mutating the transcript.",
  },
];

function createEmptyState(session: ChatSessionRef): ConversationSessionState {
  return {
    session,
    draft: "",
    phase: { kind: "idle" },
    entries: [],
    pendingPermission: null,
    notice: { kind: "none" },
    sealedTurnIds: [],
    rejectedEventCount: 0,
    lastRejectedReason: null,
  };
}

function createLongOakReviewState(): ConversationSessionState {
  const entries: TranscriptEntry[] = [];
  const sealedTurnIds: string[] = [];
  LONG_TRANSCRIPT_TOPICS.forEach((topic, index) => {
    const turnNumber = index + 1;
    const turnId = `integrated_oak_review_${turnNumber}`;
    const minute = String(10 + index * 2).padStart(2, "0");
    const codeSnippet =
      turnNumber === 4
        ? "\n```ts\nconst affected = deriveUnavailableSessions(catalog);\n// Only disconnected host sessions are halted; healthy panes stay intact.\n```"
        : "";
    sealedTurnIds.push(turnId);
    entries.push(
      {
        kind: "user_message",
        id: `${turnId}:user`,
        turnId,
        text: `${turnNumber}. ${topic.prompt}`,
        timestamp: `2026-12-27T09:${minute}:00.000Z`,
      },
      {
        kind: "assistant_turn",
        id: `${turnId}:assistant`,
        turnId,
        text: `### ${topic.summary}\n\n${topic.detail}${codeSnippet}`,
        toolCalls: [],
        permissionReceipts: [],
        status: "completed",
        stopReason: "end_turn",
        timestamp: `2026-12-27T09:${minute}:04.000Z`,
        simulated: true,
      },
    );
  });
  const lastTurnId = sealedTurnIds[sealedTurnIds.length - 1];
  return {
    ...createEmptyState(OAK_REVIEW),
    entries,
    phase: lastTurnId ? { kind: "completed", turnId: lastTurnId } : { kind: "idle" },
    sealedTurnIds,
  };
}

function createPineMainInitialState(): ConversationSessionState {
  const turnId = "integrated_pine_main_1";
  return {
    ...createEmptyState(PINE_MAIN),
    entries: [
      {
        kind: "user_message",
        id: `${turnId}:user`,
        turnId,
        text: "Confirm pine / main starts isolated from oak / main.",
        timestamp: "2026-12-27T09:30:00.000Z",
      },
      {
        kind: "assistant_turn",
        id: `${turnId}:assistant`,
        turnId,
        text: "Ready in `pine / main` on `host-wsl`. Drafts and approvals stay scoped to this session.",
        toolCalls: [],
        permissionReceipts: [],
        status: "completed",
        stopReason: "end_turn",
        timestamp: "2026-12-27T09:30:02.000Z",
        simulated: true,
      },
    ],
    phase: { kind: "completed", turnId },
    sealedTurnIds: [turnId],
  };
}

function createInitialIntegratedSessions(): readonly ConversationSessionState[] {
  return [createEmptyState(OAK_MAIN), createLongOakReviewState(), createPineMainInitialState()];
}

function deriveUnavailableSessions(catalog: WorktreeCatalogState): readonly ChatSessionRef[] {
  if (catalog.kind !== "ready") return [];
  const refs: ChatSessionRef[] = [];
  for (const repo of catalog.repositories) {
    for (const worktree of repo.worktrees) {
      if (catalog.hosts[worktree.hostId]?.connection.kind === "connected") continue;
      for (const session of worktree.sessions) {
        refs.push({ worktreeId: worktree.id, sessionId: session.id });
      }
    }
  }
  return refs;
}

function IntegratedChatWorkbenchHarness() {
  const [providerKey, setProviderKey] = useState(0);
  const [catalog, setCatalog] = useState<WorktreeCatalogState>(() => createDemoCatalog());
  const [selection, setSelection] = useState<SessionKey | null>(INITIAL_SELECTION);
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedRepoIds, setCollapsedRepoIds] = useState<ReadonlySet<string>>(() => new Set());
  const [raceNotice, setRaceNotice] = useState<string | null>(null);

  const guardRef = useRef(createSelectionRequestGuard());
  const hostRetryGenRef = useRef<Map<string, number>>(new Map());
  const timersRef = useRef<number[]>([]);

  const bumpHostRetryGen = useCallback((hostId: string): number => {
    const next = (hostRetryGenRef.current.get(hostId) ?? 0) + 1;
    hostRetryGenRef.current.set(hostId, next);
    return next;
  }, []);

  const clearPendingTimers = useCallback(() => {
    for (const timer of timersRef.current) window.clearTimeout(timer);
    timersRef.current = [];
  }, []);

  useEffect(() => () => clearPendingTimers(), [clearPendingTimers]);

  const initialSessions = useMemo(() => createInitialIntegratedSessions(), []);
  const unavailableSessions = useMemo(() => deriveUnavailableSessions(catalog), [catalog]);
  const wslUnavailable =
    catalog.kind === "ready" &&
    catalog.hosts[WSL_HOST_ID] !== undefined &&
    catalog.hosts[WSL_HOST_ID].connection.kind !== "connected";

  const handleSelectSession = useCallback((key: SessionKey) => {
    const token = guardRef.current.begin(key);
    if (!guardRef.current.canCommit(token, key)) return;
    setSelection(key);
    setRaceNotice(null);
  }, []);

  const handleToggleRepo = useCallback((repoId: string) => {
    setCollapsedRepoIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  }, []);

  const handleToggleWslHostLoss = () => {
    bumpHostRetryGen(WSL_HOST_ID);
    setCatalog((prev) => {
      if (prev.kind !== "ready") return prev;
      if (prev.hosts[WSL_HOST_ID]?.connection.kind === "connected") {
        return withHostConnection(prev, WSL_HOST_ID, {
          kind: "unavailable",
          reason: WSL_DISCONNECT_REASON,
          lastSeenLabel: "just now",
        });
      }
      return withHostConnection(prev, WSL_HOST_ID, { kind: "connected", latencyMs: 19 });
    });
  };

  const handleRetryHost = useCallback(
    (hostId: string) => {
      const retryGen = bumpHostRetryGen(hostId);
      setCatalog((prev) => {
        if (prev.kind !== "ready") return prev;
        return withHostConnection(prev, hostId, { kind: "reconnecting", attempt: 1 });
      });
      const timer = window.setTimeout(() => {
        if (hostRetryGenRef.current.get(hostId) !== retryGen) return;
        setCatalog((prev) => {
          if (prev.kind !== "ready") return prev;
          return withHostConnection(prev, hostId, { kind: "connected", latencyMs: 18 });
        });
      }, 200);
      timersRef.current.push(timer);
    },
    [bumpHostRetryGen],
  );

  const handleSimulateStaleOakReview = () => {
    const staleKey: SessionKey = { worktreeId: "oak", sessionId: "review" };
    const newerKey: SessionKey = { worktreeId: "pine", sessionId: "main" };
    const staleToken = guardRef.current.begin(staleKey);
    const newerToken = guardRef.current.begin(newerKey);
    if (guardRef.current.canCommit(newerToken, newerKey)) {
      setSelection(newerKey);
    }
    setRaceNotice("Pending late oak/review selection; active session is pine/main.");
    const timer = window.setTimeout(() => {
      if (guardRef.current.canCommit(staleToken, staleKey)) {
        setSelection(staleKey);
        setRaceNotice("Unexpected stale oak/review commit.");
        return;
      }
      setRaceNotice("Blocked late oak/review selection; kept pine/main.");
    }, 180);
    timersRef.current.push(timer);
  };

  const handleReset = () => {
    clearPendingTimers();
    hostRetryGenRef.current.clear();
    guardRef.current = createSelectionRequestGuard();
    setCatalog(createDemoCatalog());
    setSelection(INITIAL_SELECTION);
    setFilterQuery("");
    setCollapsedRepoIds(new Set());
    setRaceNotice(null);
    setProviderKey((prev) => prev + 1);
  };

  const renderSession = useCallback(
    (context: SessionContext) => {
      const resolved = resolveSelection(catalog, context);
      const repoProps =
        resolved.kind === "ready"
          ? { projectName: resolved.repository.name, branchName: resolved.worktree.branch }
          : {};
      return (
        <ChatDemo
          worktreeId={context.worktreeId}
          sessionId={context.sessionId}
          chrome="embedded"
          showScenarioControls
          {...repoProps}
        />
      );
    },
    [catalog],
  );

  return (
    <ChatSessionProvider
      key={providerKey}
      initialSessions={initialSessions}
      unavailableSessions={unavailableSessions}
      unavailableReason={WSL_DISCONNECT_REASON}
    >
      <div className="flex h-[720px] w-full min-w-0 flex-col gap-2 overflow-hidden bg-canvas text-fg">
        <div
          role="toolbar"
          aria-label="Integrated test controls"
          className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-lg border border-line-subtle bg-surface px-2.5 py-1.5 text-xs"
        >
          <span className="inline-flex shrink-0 items-center rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 font-semibold text-fg">
            Integrated fixture · Simulated
          </span>
          <Button
            variant={wslUnavailable ? "secondary" : "destructive"}
            size="xs"
            disabled={catalog.kind !== "ready"}
            onClick={handleToggleWslHostLoss}
          >
            {wslUnavailable ? "Restore host-wsl" : "Simulate host-wsl loss"}
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={catalog.kind !== "ready"}
            onClick={handleSimulateStaleOakReview}
          >
            Simulate stale oak/review
          </Button>
          <Button variant="ghost" size="xs" onClick={handleReset}>
            Reset fixture
          </Button>
          {raceNotice ? (
            <span
              role="status"
              aria-live="polite"
              className="ml-auto rounded-sm border border-line-subtle bg-elevated px-2 py-0.5 font-mono text-fg"
            >
              {raceNotice}
            </span>
          ) : null}
        </div>

        <Workbench
          catalog={catalog}
          selection={selection}
          onSelectSession={handleSelectSession}
          renderSession={renderSession}
          filterQuery={filterQuery}
          onFilterQueryChange={setFilterQuery}
          collapsedRepoIds={collapsedRepoIds}
          onToggleRepo={handleToggleRepo}
          onRetryHost={handleRetryHost}
          demoLabel="Simulated demo"
          loadingDelayMs={0}
          className="min-h-0 flex-1"
        />
      </div>
    </ChatSessionProvider>
  );
}

export const Integrated = defineFixture({
  width: 1200,
  render: () => <IntegratedChatWorkbenchHarness />,
});
