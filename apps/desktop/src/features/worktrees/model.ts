export type SessionKey = {
  readonly worktreeId: string;
  readonly sessionId: string;
};

export type ExecutionHostKind = "windows" | "wsl" | "macos" | "linux";

export type HostConnectionState =
  | { readonly kind: "connected"; readonly latencyMs: number }
  | { readonly kind: "reconnecting"; readonly attempt: number }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      readonly lastSeenLabel: string;
    };

export type ExecutionHost = {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly kind: ExecutionHostKind;
  readonly detail: string;
  readonly connection: HostConnectionState;
};

export type SessionActivity = "running" | "waiting" | "idle" | "needs-review" | "error";

export type RightPanelView = "source-control" | "inspector";

export type WorktreeSession = {
  readonly id: string;
  readonly title: string;
  readonly activity: SessionActivity;
  readonly runtimeLabel: string;
  readonly updatedLabel: string;
  readonly modelLabel?: string;
  readonly shortUpdatedLabel?: string;
  readonly summary: string;
};

export type ChangedFileEntry = {
  readonly path: string;
  readonly status: "modified" | "added" | "deleted";
  readonly additions: number;
  readonly deletions: number;
};

export type WorktreeRecord = {
  readonly id: string;
  readonly repositoryId: string;
  readonly name: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly path: string;
  readonly hostId: string;
  readonly isPrimary?: boolean;
  readonly ahead: number;
  readonly behind: number;
  readonly changedFiles: readonly ChangedFileEntry[];
  readonly sessions: readonly WorktreeSession[];
};

export type RepositoryGroup = {
  readonly id: string;
  readonly name: string;
  readonly remoteLabel: string;
  readonly worktrees: readonly WorktreeRecord[];
};

export type WorktreeCatalogState =
  | { readonly kind: "loading"; readonly label: string }
  | {
      readonly kind: "ready";
      readonly repositories: readonly RepositoryGroup[];
      readonly hosts: Readonly<Record<string, ExecutionHost>>;
    };

export type ResolvedSelection =
  | { readonly kind: "none" }
  | { readonly kind: "loading"; readonly label: string }
  | {
      readonly kind: "host-unavailable";
      readonly key: SessionKey;
      readonly repository: RepositoryGroup;
      readonly worktree: WorktreeRecord;
      readonly session: WorktreeSession;
      readonly host: ExecutionHost;
    }
  | {
      readonly kind: "ready";
      readonly key: SessionKey;
      readonly repository: RepositoryGroup;
      readonly worktree: WorktreeRecord;
      readonly session: WorktreeSession;
      readonly host: ExecutionHost;
    };

export function sessionKeyEquals(a: SessionKey | null, b: SessionKey | null): boolean {
  if (a === null || b === null) return a === b;
  return a.worktreeId === b.worktreeId && a.sessionId === b.sessionId;
}

export function sessionKeyToken(key: SessionKey): string {
  return JSON.stringify([key.worktreeId, key.sessionId]);
}

export function resolveSelection(
  catalog: WorktreeCatalogState,
  selection: SessionKey | null,
): ResolvedSelection {
  if (catalog.kind === "loading") {
    return { kind: "loading", label: catalog.label };
  }
  if (selection === null) return { kind: "none" };
  for (const repository of catalog.repositories) {
    for (const worktree of repository.worktrees) {
      if (worktree.id !== selection.worktreeId) continue;
      const session = worktree.sessions.find((item) => item.id === selection.sessionId);
      if (!session) return { kind: "none" };
      const host = catalog.hosts[worktree.hostId];
      if (!host) return { kind: "none" };
      const key = { worktreeId: worktree.id, sessionId: session.id };
      if (host.connection.kind !== "connected") {
        return { kind: "host-unavailable", key, repository, worktree, session, host };
      }
      return { kind: "ready", key, repository, worktree, session, host };
    }
  }
  return { kind: "none" };
}

export function activityTextLabel(activity: SessionActivity): string {
  switch (activity) {
    case "running":
      return "Running";
    case "waiting":
      return "Waiting";
    case "idle":
      return "Idle";
    case "needs-review":
      return "Needs review";
    case "error":
      return "Error";
  }
}

export function changeCountLabel(files: readonly ChangedFileEntry[]): string {
  if (files.length === 0) return "Clean";
  if (files.length === 1) return "1 file";
  return `${files.length} files`;
}

export function formatHostStatusLabel(connection: HostConnectionState): string {
  switch (connection.kind) {
    case "connected":
      return "Connected";
    case "reconnecting":
      return "Reconnecting…";
    case "unavailable":
      return "Unavailable";
  }
}

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

const GRAPHEME_EXTENDER_RE = /^[\p{M}\uFE0E\uFE0F\u20E3\p{Emoji_Modifier}]$/u;
const REGIONAL_INDICATOR_RE = /^\p{Regional_Indicator}$/u;

function fallbackGraphemes(text: string): string[] {
  const points = Array.from(text);
  const clusters: string[] = [];
  for (let idx = 0; idx < points.length; idx += 1) {
    const ch = points[idx] ?? "";
    const prev = clusters.at(-1);
    if (prev !== undefined) {
      if (ch === "\u200D" && idx + 1 < points.length) {
        clusters[clusters.length - 1] = `${prev}${ch}${points[idx + 1] ?? ""}`;
        idx += 1;
        continue;
      }
      if (GRAPHEME_EXTENDER_RE.test(ch)) {
        clusters[clusters.length - 1] = `${prev}${ch}`;
        continue;
      }
      if (REGIONAL_INDICATOR_RE.test(ch) && REGIONAL_INDICATOR_RE.test(prev)) {
        clusters[clusters.length - 1] = `${prev}${ch}`;
        continue;
      }
    }
    clusters.push(ch);
  }
  return clusters;
}

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (entry) => entry.segment);
  }
  return fallbackGraphemes(text);
}

/** Grapheme-safe 1–2 glyph repository monogram that never splits surrogate pairs or emoji clusters. */
export function repositoryMonogram(name: string): string {
  const parts = name
    .split(/[-_\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const first = splitGraphemes(parts[0] ?? "")[0] ?? "";
    const second = splitGraphemes(parts[1] ?? "")[0] ?? "";
    return `${first}${second}`.toUpperCase();
  }
  return splitGraphemes(parts[0] ?? name.trim())
    .slice(0, 2)
    .join("")
    .toUpperCase();
}
