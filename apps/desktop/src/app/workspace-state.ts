import type {
  Capabilities,
  ExecutionHost,
  ModelOption,
  ModelSelection,
  SessionScope,
  ShellInfo,
} from "../bindings/bindings";
import { type AgentSelection, decodeSessionScope } from "../features/chat";
import type { SessionKey } from "../features/worktrees";

export type ProductionSessionEntry = {
  readonly id: string;
  readonly title: string;
  readonly scope: SessionScope | null;
  readonly capabilities: Capabilities | null;
  readonly initialModel: ModelSelection | null;
  readonly modelOptions: readonly ModelOption[];
  readonly activeSelection: AgentSelection | null;
  readonly attemptCounter: number;
};

export type ProductionWorktreeEntry = {
  readonly id: string;
  readonly repositoryId: string;
  readonly repositoryName: string;
  readonly name: string;
  readonly branch: string;
  readonly path: string;
  readonly host: ExecutionHost;
  readonly hostId: string;
  readonly sessions: readonly ProductionSessionEntry[];
};

export type ProductionWorkspaceState = {
  readonly hosts: readonly ExecutionHost[];
  readonly worktrees: readonly ProductionWorktreeEntry[];
  readonly selection: SessionKey | null;
  readonly nextSessionOrdinal: number;
};

export function shellInfoToExecutionHost(info: ShellInfo): ExecutionHost {
  const os = info.os.toLowerCase();
  if (os === "macos" || os === "darwin") return { kind: "macos" };
  if (os === "linux") return { kind: "linux" };
  return { kind: "windows" };
}

export function toHostId(host: ExecutionHost): string {
  return host.kind === "wsl" ? `wsl:${host.distro}` : host.kind;
}

export function isSameHost(a: ExecutionHost, b: ExecutionHost): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "wsl" && b.kind === "wsl" ? a.distro === b.distro : true;
}

export function createEmptyWorkspaceState(
  localHost: ExecutionHost | null,
): ProductionWorkspaceState {
  return {
    hosts: localHost ? [localHost] : [],
    worktrees: [],
    selection: null,
    nextSessionOrdinal: 1,
  };
}

function deriveWorktreeLabels(
  rawId: string,
  repositoryName?: string,
): {
  readonly repoName: string;
  readonly worktreeName: string;
} {
  const normalized = rawId.trim().replaceAll("\\", "/");
  const segments = normalized.split("/").filter((part) => part.length > 0);
  const worktreeName = segments[segments.length - 1] ?? normalized;
  const derivedRepo =
    repositoryName && repositoryName.trim().length > 0
      ? repositoryName.trim()
      : segments.length > 1
        ? (segments[0] ?? worktreeName)
        : worktreeName;
  return { repoName: derivedRepo, worktreeName };
}

function ensureHostPresent(
  hosts: readonly ExecutionHost[],
  host: ExecutionHost,
): readonly ExecutionHost[] {
  return hosts.some((existing) => isSameHost(existing, host)) ? hosts : [...hosts, host];
}

let fallbackSessionSeq = 0;

function createUniqueSessionId(ordinal: number): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${(fallbackSessionSeq += 1).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `session-${ordinal}-${uuid}`;
}

export function openWorktreeInState(
  state: ProductionWorkspaceState,
  input: {
    readonly worktreeId: string;
    readonly host: ExecutionHost;
    readonly repositoryName?: string | undefined;
    readonly branch?: string | undefined;
  },
): ProductionWorkspaceState {
  const worktreeId = input.worktreeId.trim();
  if (worktreeId.length === 0) return state;
  const existing = state.worktrees.find(
    (wt) => (wt.path === worktreeId || wt.id === worktreeId) && isSameHost(wt.host, input.host),
  );
  if (existing) {
    const firstSession = existing.sessions[0];
    return {
      ...state,
      hosts: ensureHostPresent(state.hosts, input.host),
      selection: firstSession ? { worktreeId: existing.id, sessionId: firstSession.id } : null,
    };
  }
  const { repoName, worktreeName } = deriveWorktreeLabels(worktreeId, input.repositoryName);
  const sessionId = createUniqueSessionId(state.nextSessionOrdinal);
  const hostId = toHostId(input.host);
  const uniqueId = state.worktrees.some((wt) => wt.id === worktreeId)
    ? `${worktreeId}@${hostId}`
    : worktreeId;
  const entry: ProductionWorktreeEntry = {
    id: uniqueId,
    repositoryId: `repo:${repoName}`,
    repositoryName: repoName,
    name: worktreeName,
    branch: input.branch?.trim() || "working-tree",
    path: worktreeId,
    host: input.host,
    hostId,
    sessions: [
      {
        id: sessionId,
        title: "New session",
        scope: null,
        capabilities: null,
        initialModel: null,
        modelOptions: [],
        activeSelection: null,
        attemptCounter: 0,
      },
    ],
  };
  return {
    hosts: ensureHostPresent(state.hosts, input.host),
    worktrees: [...state.worktrees, entry],
    selection: { worktreeId: entry.id, sessionId },
    nextSessionOrdinal: state.nextSessionOrdinal + 1,
  };
}

export function addSessionToWorktree(
  state: ProductionWorkspaceState,
  worktreeId: string,
): { readonly state: ProductionWorkspaceState; readonly sessionId: string | null } {
  const target = state.worktrees.find((wt) => wt.id === worktreeId);
  if (!target) return { state, sessionId: null };
  const sessionId = createUniqueSessionId(state.nextSessionOrdinal);
  const nextSession: ProductionSessionEntry = {
    id: sessionId,
    title: `Session ${state.nextSessionOrdinal}`,
    scope: null,
    capabilities: null,
    initialModel: null,
    modelOptions: [],
    activeSelection: null,
    attemptCounter: 0,
  };
  return {
    sessionId,
    state: {
      ...state,
      worktrees: state.worktrees.map((wt) =>
        wt.id === worktreeId ? { ...wt, sessions: [...wt.sessions, nextSession] } : wt,
      ),
      selection: { worktreeId, sessionId },
      nextSessionOrdinal: state.nextSessionOrdinal + 1,
    },
  };
}

export function bindSessionScope(
  state: ProductionWorkspaceState,
  input: {
    readonly worktreeId: string;
    readonly sessionId: string;
    readonly selection: AgentSelection;
  },
): { readonly state: ProductionWorkspaceState; readonly scope: SessionScope | null } {
  const worktree = state.worktrees.find((wt) => wt.id === input.worktreeId);
  const existing = worktree?.sessions.find((s) => s.id === input.sessionId);
  if (!worktree || !existing) return { state, scope: null };
  const nextAttempt = existing.attemptCounter + 1;
  const scope = decodeSessionScope({
    host: input.selection.query.host,
    worktreeId: worktree.path,
    providerId: input.selection.entry.providerId,
    profileId: input.selection.entry.profileId,
    sessionId: existing.id,
    attemptId: `a${nextAttempt}`,
  });
  const title = `${input.selection.entry.providerId} · ${input.selection.entry.profileLabel}`;
  const nextState: ProductionWorkspaceState = {
    ...state,
    hosts: ensureHostPresent(state.hosts, scope.host),
    worktrees: state.worktrees.map((wt) =>
      wt.id === input.worktreeId
        ? {
            ...wt,
            sessions: wt.sessions.map((s) =>
              s.id === input.sessionId
                ? {
                    ...s,
                    title,
                    scope,
                    capabilities: input.selection.entry.capabilities,
                    initialModel: input.selection.model,
                    modelOptions: input.selection.entry.models,
                    activeSelection: input.selection,
                    attemptCounter: nextAttempt,
                  }
                : s,
            ),
          }
        : wt,
    ),
  };
  return { state: nextState, scope };
}

export function advanceSessionAttempt(
  state: ProductionWorkspaceState,
  input: { readonly worktreeId: string; readonly sessionId: string },
): { readonly state: ProductionWorkspaceState; readonly scope: SessionScope | null } {
  const worktree = state.worktrees.find((wt) => wt.id === input.worktreeId);
  const existing = worktree?.sessions.find((s) => s.id === input.sessionId);
  if (!worktree || !existing?.scope) return { state, scope: null };
  const nextAttempt = existing.attemptCounter + 1;
  const nextScope = decodeSessionScope({
    ...existing.scope,
    attemptId: `a${nextAttempt}`,
  });
  const nextState: ProductionWorkspaceState = {
    ...state,
    worktrees: state.worktrees.map((wt) =>
      wt.id === input.worktreeId
        ? {
            ...wt,
            sessions: wt.sessions.map((s) =>
              s.id === input.sessionId
                ? { ...s, scope: nextScope, attemptCounter: nextAttempt }
                : s,
            ),
          }
        : wt,
    ),
  };
  return { state: nextState, scope: nextScope };
}
