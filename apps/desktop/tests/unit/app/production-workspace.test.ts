import { describe, expect, it } from "vitest";
import { toWorktreeCatalogState } from "../../../src/app/workspace-catalog-projection";
import {
  addSessionToWorktree,
  advanceSessionAttempt,
  bindSessionScope,
  createEmptyWorkspaceState,
  openWorktreeInState,
  shellInfoToExecutionHost,
} from "../../../src/app/workspace-state";
import { restoreWorkspaceState, saveWorkspaceState } from "../../../src/app/workspace-persistence";
import {
  type AgentSelection,
  decodeCatalogQuery,
  decodeCatalogReply,
  EMPTY_CAPABILITIES,
  toSessionKey,
} from "../../../src/features/chat";
import { createLiveChatStore } from "../../../src/features/chat/interaction/live-session-reducer";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

function makeSelection(
  host: { readonly kind: "windows" } | { readonly kind: "wsl"; readonly distro: string },
): AgentSelection {
  const query = decodeCatalogQuery({
    protocolVersion: 1,
    host,
    worktreeId: "Oak/a",
    attemptId: "p1",
  });
  const reply = decodeCatalogReply({
    query,
    entries: [
      {
        providerId: "opencode",
        profileId: 1,
        profileLabel: "Primary",
        installation: "ready",
        cliVersion: "1.2.3",
        account: "unsupported",
        source: "builtIn",
        adapter: "ready",
        adapterVersion: "1.2.3",
        adapterAccount: "unknown",
        capabilities: { ...EMPTY_CAPABILITIES, modelSelection: true },
        models: [{ modelId: "oc-1", efforts: [] }],
      },
    ],
  });
  const entry = reply.entries[0];
  if (!entry) throw new Error("Expected catalog entry");
  const firstModel = entry.models[0];
  return {
    query,
    entry,
    model: firstModel ? { modelId: firstModel.modelId, effort: null } : null,
  };
}

describe("production workspace state and persistence", () => {
  it("starts completely empty with zero seeded repositories or fake hosts", () => {
    const host = shellInfoToExecutionHost({ protocolVersion: 1, os: "windows", arch: "x86_64" });
    const empty = createEmptyWorkspaceState(host);
    expect(empty.worktrees).toEqual([]);
    expect(empty.hosts).toEqual([{ kind: "windows" }]);
    expect(empty.selection).toBeNull();

    const catalog = toWorktreeCatalogState(empty, createLiveChatStore(), {
      protocolVersion: 1,
      os: "windows",
      arch: "x86_64",
    });
    expect(catalog.kind).toBe("ready");
    if (catalog.kind === "ready") {
      expect(catalog.repositories).toEqual([]);
      expect(Object.keys(catalog.hosts)).toEqual(["windows"]);
    }
  });

  it("opens worktrees on Windows and WSL, adds concurrent sessions, binds scopes, and advances attempts on reload", () => {
    const storage = createMemoryStorage();
    const initial = createEmptyWorkspaceState({ kind: "windows" });
    const withWin = openWorktreeInState(initial, {
      worktreeId: "Oak/a",
      host: { kind: "windows" },
    });
    expect(withWin.worktrees).toHaveLength(1);
    const firstSessionId = withWin.selection?.sessionId ?? "";
    expect(withWin.selection).toEqual({ worktreeId: "Oak/a", sessionId: firstSessionId });
    expect(firstSessionId.length).toBeGreaterThan(0);

    const withSecond = addSessionToWorktree(withWin, "Oak/a");
    expect(withSecond.sessionId).not.toBe(firstSessionId);
    expect(withSecond.state.worktrees[0]?.sessions).toHaveLength(2);

    const bound = bindSessionScope(withSecond.state, {
      worktreeId: "Oak/a",
      sessionId: firstSessionId,
      selection: makeSelection({ kind: "windows" }),
    });
    expect(bound.scope?.attemptId).toBe("a1");
    expect(bound.scope?.providerId).toBe("opencode");
    expect(bound.scope?.profileId).toBe(1);

    const reconnected = advanceSessionAttempt(bound.state, {
      worktreeId: "Oak/a",
      sessionId: firstSessionId,
    });
    expect(reconnected.scope?.attemptId).toBe("a2");

    saveWorkspaceState(storage, reconnected.state);
    const restored = restoreWorkspaceState(storage, { kind: "windows" });
    const restoredSession = restored.worktrees[0]?.sessions[0];
    // Reload advances attemptId again so old attempts can never receive stale events/approvals.
    expect(restoredSession?.scope?.attemptId).toBe("a3");
    expect(restoredSession?.scope ? toSessionKey(restoredSession.scope) : "").not.toBe(
      reconnected.scope ? toSessionKey(reconnected.scope) : "",
    );
  });

  it("rejects malformed persisted hosts without leaking invalid objects into catalog projection", () => {
    const storage = createMemoryStorage();
    storage.setItem(
      "machina.desktop.workspace.v1",
      JSON.stringify({
        hosts: [{ kind: "windows" }],
        worktrees: [
          {
            id: "bad-wt",
            path: "bad-wt",
            host: { kind: "invalid" },
            sessions: [{ id: "s1", title: "Bad" }],
          },
        ],
        selection: { worktreeId: "bad-wt", sessionId: "s1" },
        nextSessionOrdinal: 2,
      }),
    );
    const restored = restoreWorkspaceState(storage, { kind: "windows" });
    expect(restored.worktrees).toEqual([]);
    const catalog = toWorktreeCatalogState(restored, createLiveChatStore(), {
      protocolVersion: 1,
      os: "windows",
      arch: "x86_64",
    });
    expect(catalog.kind).toBe("ready");
    if (catalog.kind === "ready") {
      expect(catalog.repositories).toEqual([]);
    }
  });

  it("reopening a cross-host worktree reuses the existing entry and sessions instead of duplicating", () => {
    const initial = createEmptyWorkspaceState({ kind: "windows" });
    const withWin = openWorktreeInState(initial, {
      worktreeId: "Oak/a",
      host: { kind: "windows" },
    });
    const wslHost = decodeCatalogQuery({
      protocolVersion: 1,
      host: { kind: "wsl", distro: "Ubuntu" },
      worktreeId: "Oak/a",
      attemptId: "p1",
    }).host;
    const withWsl = openWorktreeInState(withWin, {
      worktreeId: "Oak/a",
      host: wslHost,
    });
    expect(withWsl.worktrees).toHaveLength(2);
    const wslEntry = withWsl.worktrees[1];
    const wslSessionId = wslEntry?.sessions[0]?.id;

    const reopenedWsl = openWorktreeInState(withWsl, {
      worktreeId: "Oak/a",
      host: wslHost,
    });
    expect(reopenedWsl.worktrees).toHaveLength(2);
    expect(reopenedWsl.selection).toEqual({
      worktreeId: wslEntry?.id,
      sessionId: wslSessionId,
    });
    expect(reopenedWsl.worktrees[1]?.sessions).toHaveLength(1);
  });

  it("generates distinct durable session IDs across fresh empty workspace caches", () => {
    const first = openWorktreeInState(createEmptyWorkspaceState({ kind: "windows" }), {
      worktreeId: "Oak/a",
      host: { kind: "windows" },
    });
    const second = openWorktreeInState(createEmptyWorkspaceState({ kind: "windows" }), {
      worktreeId: "Oak/a",
      host: { kind: "windows" },
    });
    expect(first.selection?.sessionId).toBeDefined();
    expect(second.selection?.sessionId).toBeDefined();
    expect(first.selection?.sessionId).not.toBe(second.selection?.sessionId);
  });
});
