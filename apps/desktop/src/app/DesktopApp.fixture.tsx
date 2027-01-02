import { useMemo } from "react";
import type {
  Capabilities,
  CatalogReply,
  EventFrame,
  SessionScope,
  ShellInfo,
} from "../bindings/bindings";
import { defineFixture } from "../component-fixtures/define-fixture";
import {
  type AgentHostClient,
  decodeCatalogReply,
  decodeEventFrame,
  decodeSessionScope,
  toSessionKey,
} from "../features/chat";
import { createTauriHostClient, type HostInvokeFn } from "../features/chat/host-client";
import { DesktopApp } from "./DesktopApp";
import type { ProductionWorkspaceState } from "./workspace-state";

const FIXTURE_SHELL: ShellInfo = {
  protocolVersion: 1,
  os: "windows",
  arch: "x86_64",
};

const FIXTURE_CAPS: Capabilities = {
  resume: true,
  queue: true,
  steer: true,
  permissions: true,
  input: true,
  attachments: true,
  mcp: false,
  modelSelection: true,
  effort: true,
  plans: true,
  context: true,
  childWork: false,
};

const ACTIVE_SCOPE: SessionScope = decodeSessionScope({
  host: { kind: "windows" },
  worktreeId: "Oak/a",
  providerId: "opencode",
  profileId: 1,
  sessionId: "session-1",
  attemptId: "a1",
});

function buildFixtureWorkspace(): ProductionWorkspaceState {
  const reply = decodeCatalogReply({
    query: {
      protocolVersion: 1,
      host: { kind: "windows" },
      worktreeId: "Oak/a",
      attemptId: "fixture",
    },
    entries: [
      {
        providerId: "opencode",
        profileId: 1,
        profileLabel: "Work",
        installation: "ready",
        cliVersion: "2.4.1",
        account: "unsupported",
        source: "builtIn",
        adapter: "ready",
        adapterVersion: "2.4.1",
        adapterAccount: "unknown",
        capabilities: FIXTURE_CAPS,
        models: [{ modelId: "oc-fast", efforts: ["low", "high"] }],
      },
    ],
  });
  const entry = reply.entries[0];
  const firstModel = entry?.models[0];
  const initialModel = firstModel ? { modelId: firstModel.modelId, effort: "low" } : null;
  const activeSelection = entry ? { query: reply.query, entry, model: initialModel } : null;

  return {
    hosts: [{ kind: "windows" }],
    worktrees: [
      {
        id: "Oak/a",
        repositoryId: "repo:Oak",
        repositoryName: "Oak",
        name: "a",
        branch: "main",
        path: "Oak/a",
        host: { kind: "windows" },
        hostId: "windows",
        sessions: [
          {
            id: "session-1",
            title: "opencode · Work",
            scope: ACTIVE_SCOPE,
            capabilities: FIXTURE_CAPS,
            initialModel,
            modelOptions: entry?.models ?? [],
            activeSelection,
            attemptCounter: 1,
          },
        ],
      },
    ],
    selection: { worktreeId: "Oak/a", sessionId: "session-1" },
    nextSessionOrdinal: 2,
  };
}

function createFixtureClient(mode: "active" | "disconnected"): AgentHostClient {
  const scopeKey = toSessionKey(ACTIVE_SCOPE);
  const initialModel = buildFixtureWorkspace().worktrees[0]?.sessions[0]?.initialModel ?? null;
  const events: readonly EventFrame[] = [
    decodeEventFrame({
      protocolVersion: 1,
      scope: ACTIVE_SCOPE,
      sequence: 1,
      event: {
        kind: "ready",
        capabilities: FIXTURE_CAPS,
        model: initialModel,
      },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: ACTIVE_SCOPE,
      sequence: 2,
      event: {
        kind: "turn",
        turn: { turnId: "t-1", submissionId: "s-1" },
        update: {
          kind: "tool",
          toolCallId: "inspect-1",
          title: "Inspect",
          status: "completed",
          output: "Checked workspace files.",
        },
      },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: ACTIVE_SCOPE,
      sequence: 3,
      event: {
        kind: "turn",
        turn: { turnId: "t-1", submissionId: "s-1" },
        update: {
          kind: "permissionRequested",
          requestId: "req-1",
          toolCallId: "inspect-1",
          action: "Write file",
          target: "src/lib.rs",
        },
      },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: ACTIVE_SCOPE,
      sequence: 4,
      event: {
        kind: "turn",
        turn: { turnId: "t-1", submissionId: "s-1" },
        update: { kind: "permissionResolved", requestId: "req-1", decision: "deny" },
      },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: ACTIVE_SCOPE,
      sequence: 5,
      event: {
        kind: "turn",
        turn: { turnId: "t-1", submissionId: "s-1" },
        update: { kind: "text", delta: "reply-1 — Kept file unchanged after denial." },
      },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: ACTIVE_SCOPE,
      sequence: 6,
      event: {
        kind: "turn",
        turn: { turnId: "t-1", submissionId: "s-1" },
        update: { kind: "completed", reason: "endTurn" },
      },
    }),
  ];

  const invoke: HostInvokeFn = async (command, args) => {
    if (command === "agent_host_discover") {
      if (mode === "disconnected") throw "unavailable";
      const reply: CatalogReply = decodeCatalogReply({
        query: args.query,
        entries: [
          {
            providerId: "opencode",
            profileId: 1,
            profileLabel: "Work",
            installation: "ready",
            cliVersion: "2.4.1",
            account: "unsupported",
            source: "builtIn",
            adapter: "ready",
            adapterVersion: "2.4.1",
            adapterAccount: "unknown",
            capabilities: FIXTURE_CAPS,
            models: [{ modelId: "oc-fast", efforts: ["low", "high"] }],
          },
        ],
      });
      return reply;
    }
    if (command === "agent_host_submit") return null;
    if (command === "agent_host_cancel_next") return null;
    if (command === "agent_host_snapshot") {
      if (mode === "disconnected") throw "unavailable";
      return {
        protocolVersion: 1,
        scope: decodeSessionScope(args.scope),
        sequence: 0,
        capabilities: FIXTURE_CAPS,
        model: initialModel,
        activeTurn: null,
      };
    }
    if (command === "agent_host_next") {
      const scope = decodeSessionScope(args.scope);
      const after = typeof args.after === "number" ? args.after : 0;
      if (toSessionKey(scope) === scopeKey) {
        const nextFrame = events[after];
        if (nextFrame) return nextFrame;
      }
      if (mode === "disconnected") throw "unavailable";
      return new Promise(() => undefined);
    }
    throw "unsupported";
  };

  return createTauriHostClient({ invoke, isAvailable: () => true });
}

function FixtureStage({
  mode,
  heightClass = "h-[720px]",
}: {
  readonly mode: "active" | "disconnected" | "empty" | "browser";
  readonly heightClass?: string | undefined;
}) {
  const client = useMemo(
    () => createFixtureClient(mode === "disconnected" ? "disconnected" : "active"),
    [mode],
  );
  const workspace = useMemo(
    () => (mode === "active" || mode === "disconnected" ? buildFixtureWorkspace() : undefined),
    [mode],
  );

  return (
    <div className={heightClass}>
      <DesktopApp
        hostClient={client}
        probeShellInfo={async () => (mode === "browser" ? null : FIXTURE_SHELL)}
        storage={null}
        initialWorkspace={workspace}
      />
    </div>
  );
}

export const ActiveLiveSession = defineFixture({
  width: 1200,
  render: () => <FixtureStage mode="active" />,
});

export const OpenWorktreeSetup = defineFixture({
  width: 1200,
  render: () => <FixtureStage mode="empty" />,
});

export const DisconnectedState = defineFixture({
  width: 1200,
  render: () => <FixtureStage mode="disconnected" />,
});

export const Narrow390 = defineFixture({
  width: 390,
  render: () => <FixtureStage mode="active" heightClass="h-[680px]" />,
});

export const BrowserUnavailable = defineFixture({
  width: 1200,
  render: () => <FixtureStage mode="browser" />,
});
