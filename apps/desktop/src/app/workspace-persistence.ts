import type {
  Capabilities,
  ExecutionHost,
  ModelOption,
  ModelSelection,
  SessionScope,
} from "../bindings/bindings";
import {
  type AgentSelection,
  decodeCatalogQuery,
  decodeCatalogReply,
  decodeSessionScope,
  EMPTY_CAPABILITIES,
} from "../features/chat";
import {
  createEmptyWorkspaceState,
  isSameHost,
  type ProductionSessionEntry,
  type ProductionWorkspaceState,
  type ProductionWorktreeEntry,
  toHostId,
} from "./workspace-state";

export const WORKSPACE_STORAGE_KEY = "machina.desktop.workspace.v1";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ensureHost(
  hosts: readonly ExecutionHost[],
  host: ExecutionHost,
): readonly ExecutionHost[] {
  return hosts.some((existing) => isSameHost(existing, host)) ? hosts : [...hosts, host];
}

function decodePersistedHost(value: unknown): ExecutionHost | null {
  try {
    return decodeCatalogQuery({
      protocolVersion: 1,
      host: value,
      worktreeId: "check",
      attemptId: "check",
    }).host;
  } catch {
    // reason: invalid persisted host is rejected instead of leaking malformed data into the UI.
    return null;
  }
}

function decodeNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? value
    : fallback;
}

function decodeCapabilities(value: unknown): Capabilities | null {
  if (!isPlainRecord(value)) return null;
  const read = (key: keyof Capabilities): boolean => value[key] === true;
  return {
    ...EMPTY_CAPABILITIES,
    resume: read("resume"),
    queue: read("queue"),
    steer: read("steer"),
    permissions: read("permissions"),
    input: read("input"),
    attachments: read("attachments"),
    mcp: read("mcp"),
    modelSelection: read("modelSelection"),
    effort: read("effort"),
    plans: read("plans"),
    context: read("context"),
    childWork: read("childWork"),
  };
}

function decodeModelSelection(value: unknown): ModelSelection | null {
  if (!isPlainRecord(value) || typeof value.modelId !== "string" || value.modelId.length === 0) {
    return null;
  }
  const effort = value.effort === null || typeof value.effort === "string" ? value.effort : null;
  try {
    const reply = decodeCatalogReply({
      query: {
        protocolVersion: 1,
        host: { kind: "windows" },
        worktreeId: "check",
        attemptId: "check",
      },
      entries: [
        {
          providerId: "check",
          profileId: 1,
          profileLabel: "check",
          installation: "unverified",
          cliVersion: null,
          account: "unknown",
          source: "builtIn",
          adapter: "unverified",
          adapterVersion: null,
          adapterAccount: "unknown",
          capabilities: EMPTY_CAPABILITIES,
          models: [{ modelId: value.modelId, efforts: effort === null ? [] : [effort] }],
        },
      ],
    });
    const modelId = reply.entries[0]?.models[0]?.modelId;
    return modelId ? { modelId, effort } : null;
  } catch {
    // reason: invalid persisted model selection is ignored and reset to null.
    return null;
  }
}

function decodeModelOptions(value: unknown): ModelOption[] {
  if (!Array.isArray(value)) return [];
  try {
    const reply = decodeCatalogReply({
      query: {
        protocolVersion: 1,
        host: { kind: "windows" },
        worktreeId: "check",
        attemptId: "check",
      },
      entries: [
        {
          providerId: "check",
          profileId: 1,
          profileLabel: "check",
          installation: "unverified",
          cliVersion: null,
          account: "unknown",
          source: "builtIn",
          adapter: "unverified",
          adapterVersion: null,
          adapterAccount: "unknown",
          capabilities: EMPTY_CAPABILITIES,
          models: value,
        },
      ],
    });
    return reply.entries[0]?.models ?? [];
  } catch {
    return [];
  }
}

function decodeActiveSelection(value: unknown): AgentSelection | null {
  if (!isPlainRecord(value) || !isPlainRecord(value.query) || !isPlainRecord(value.entry)) {
    return null;
  }
  try {
    const query = decodeCatalogQuery(value.query);
    const entry = value.entry;
    const reply = decodeCatalogReply({
      query,
      entries: [
        {
          providerId: entry.providerId,
          profileId: entry.profileId,
          profileLabel: entry.profileLabel,
          installation: "unverified",
          cliVersion: typeof entry.cliVersion === "string" ? entry.cliVersion : null,
          account: "unknown",
          source: entry.source === "external" ? "external" : "builtIn",
          adapter: "unverified",
          adapterVersion: typeof entry.adapterVersion === "string" ? entry.adapterVersion : null,
          adapterAccount: "unknown",
          capabilities: decodeCapabilities(entry.capabilities) ?? EMPTY_CAPABILITIES,
          models: decodeModelOptions(entry.models),
        },
      ],
    });
    const decoded = reply.entries[0];
    return decoded
      ? { query: reply.query, entry: decoded, model: decodeModelSelection(value.model) }
      : null;
  } catch {
    // reason: invalid persisted agent selection is dropped without crashing restoration.
    return null;
  }
}

function decodePersistedSession(raw: unknown): ProductionSessionEntry | null {
  if (!isPlainRecord(raw) || typeof raw.id !== "string" || raw.id.length === 0) return null;
  const baseCounter = decodeNonNegativeInt(raw.attemptCounter, 0);
  let scope: SessionScope | null = null;
  let attemptCounter = baseCounter;
  if (raw.scope !== null && raw.scope !== undefined) {
    try {
      const candidate = decodeSessionScope(raw.scope);
      attemptCounter = baseCounter + 1;
      scope = decodeSessionScope({
        ...candidate,
        attemptId: `a${attemptCounter}`,
      });
    } catch {
      // reason: invalid persisted session scope drops the corrupted session entry.
      return null;
    }
  }
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : raw.id,
    scope,
    capabilities: decodeCapabilities(raw.capabilities),
    initialModel: decodeModelSelection(raw.initialModel),
    modelOptions: decodeModelOptions(raw.modelOptions),
    activeSelection: decodeActiveSelection(raw.activeSelection),
    attemptCounter,
  };
}

function decodePersistedWorktree(raw: unknown): ProductionWorktreeEntry | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.path !== "string" ||
    raw.path.length === 0
  ) {
    return null;
  }
  const host = decodePersistedHost(raw.host);
  if (!host) return null;
  const rawSessions = Array.isArray(raw.sessions) ? raw.sessions : [];
  const sessions: ProductionSessionEntry[] = [];
  for (const item of rawSessions) {
    const decoded = decodePersistedSession(item);
    if (decoded) sessions.push(decoded);
  }
  return {
    id: raw.id,
    repositoryId: typeof raw.repositoryId === "string" ? raw.repositoryId : `repo:${raw.id}`,
    repositoryName: typeof raw.repositoryName === "string" ? raw.repositoryName : raw.id,
    name: typeof raw.name === "string" ? raw.name : raw.id,
    branch: typeof raw.branch === "string" ? raw.branch : "working-tree",
    path: raw.path,
    host,
    hostId: toHostId(host),
    sessions,
  };
}

function decodeSelection(raw: unknown): ProductionWorkspaceState["selection"] {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.worktreeId !== "string" || typeof raw.sessionId !== "string") return null;
  return { worktreeId: raw.worktreeId, sessionId: raw.sessionId };
}

export function saveWorkspaceState(storage: Storage | null, state: ProductionWorkspaceState): void {
  if (!storage) return;
  try {
    storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // reason: storage quota or restricted mode must not block interactive workspace use.
  }
}

export function restoreWorkspaceState(
  storage: Storage | null,
  localHost: ExecutionHost | null,
): ProductionWorkspaceState {
  const empty = createEmptyWorkspaceState(localHost);
  if (!storage) return empty;
  let parsed: unknown;
  try {
    const raw = storage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return empty;
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.worktrees)) return empty;
  const worktrees: ProductionWorktreeEntry[] = [];
  let hosts: readonly ExecutionHost[] = localHost ? [localHost] : [];
  for (const rawWorktree of parsed.worktrees) {
    const entry = decodePersistedWorktree(rawWorktree);
    if (!entry) continue;
    hosts = ensureHost(hosts, entry.host);
    for (const session of entry.sessions) {
      if (session.scope) hosts = ensureHost(hosts, session.scope.host);
    }
    worktrees.push(entry);
  }
  const parsedOrdinal = decodeNonNegativeInt(parsed.nextSessionOrdinal, 1);
  return {
    hosts,
    worktrees,
    selection: decodeSelection(parsed.selection),
    nextSessionOrdinal: Math.max(1, parsedOrdinal),
  };
}
