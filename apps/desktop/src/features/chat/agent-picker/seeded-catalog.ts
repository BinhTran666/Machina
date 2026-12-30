import type {
  Capabilities,
  CatalogEntry,
  CatalogQuery,
  CatalogReply,
  ExecutionHost,
  SessionScope,
} from "../../../bindings/bindings";
import { decodeCatalogQuery, decodeCatalogReply, decodeSessionScope } from "../session-codec";
import type { CatalogClient, HostOption } from "./catalog-types";

export const SEED_FULL_CAPS: Capabilities = {
  resume: true,
  queue: true,
  steer: true,
  permissions: true,
  input: true,
  attachments: true,
  mcp: true,
  modelSelection: true,
  effort: true,
  plans: true,
  context: true,
  childWork: true,
};

export const SEED_NO_EFFORT_CAPS: Capabilities = {
  ...SEED_FULL_CAPS,
  effort: false,
};

export const SEED_NO_MODEL_CAPS: Capabilities = {
  ...SEED_FULL_CAPS,
  modelSelection: false,
  effort: false,
};

export const SEED_WORKTREE = "Oak/a";

export const SEED_WINDOWS: ExecutionHost = { kind: "windows" };
export const SEED_WSL_UBUNTU: ExecutionHost = decodeCatalogQuery({
  protocolVersion: 1,
  host: { kind: "wsl", distro: "Ubuntu" },
  worktreeId: SEED_WORKTREE,
  attemptId: "seed",
}).host;
export const SEED_WSL_DEBIAN: ExecutionHost = decodeCatalogQuery({
  protocolVersion: 1,
  host: { kind: "wsl", distro: "Debian" },
  worktreeId: SEED_WORKTREE,
  attemptId: "seed",
}).host;

export const SEED_HOSTS: readonly HostOption[] = [
  { id: "win", host: SEED_WINDOWS, label: "Windows" },
  { id: "ubuntu", host: SEED_WSL_UBUNTU, label: "WSL · Ubuntu" },
  { id: "debian", host: SEED_WSL_DEBIAN, label: "WSL · Debian" },
];

export const SEED_ACTIVE_SESSION: Readonly<SessionScope> = decodeSessionScope({
  host: SEED_WINDOWS,
  worktreeId: SEED_WORKTREE,
  providerId: "claude",
  profileId: 2,
  sessionId: "main",
  attemptId: "a1",
});

export function buildSeedReply(query: CatalogQuery, rawEntries: readonly unknown[]): CatalogReply {
  return decodeCatalogReply({ query, entries: rawEntries });
}

export function buildWindowsEntries(options: {
  readonly codexSignedIn: boolean;
  readonly shrunkModels: boolean;
}): readonly CatalogEntry[] {
  const raw = [
    {
      providerId: "opencode",
      profileId: 1,
      profileLabel: "OpenRouter",
      installation: "ready",
      cliVersion: "2.4.1",
      account: "unsupported",
      source: "builtIn",
      adapter: "ready",
      adapterVersion: "2.4.1",
      adapterAccount: "unknown",
      capabilities: SEED_NO_EFFORT_CAPS,
      models: [{ modelId: "oc-standard", efforts: [] }],
    },
    {
      providerId: "claude",
      profileId: 2,
      profileLabel: "Work",
      installation: "ready",
      cliVersion: "2.1.357",
      account: "signedIn",
      source: "external",
      adapter: "ready",
      adapterVersion: "1.4.0",
      adapterAccount: "signedIn",
      capabilities: options.shrunkModels ? SEED_NO_EFFORT_CAPS : SEED_FULL_CAPS,
      models: options.shrunkModels
        ? [{ modelId: "claude-sonnet-next", efforts: [] }]
        : [
            { modelId: "claude-sonnet-primary", efforts: ["low", "high"] },
            { modelId: "claude-sonnet-next", efforts: ["medium"] },
          ],
    },
    {
      providerId: "codex",
      profileId: 3,
      profileLabel: "Personal",
      installation: "ready",
      cliVersion: "0.180.0",
      account: options.codexSignedIn ? "signedIn" : "signedOut",
      source: "external",
      adapter: "ready",
      adapterVersion: "0.9.0",
      adapterAccount: options.codexSignedIn ? "unknown" : "unknown",
      capabilities: SEED_FULL_CAPS,
      models: options.codexSignedIn
        ? [{ modelId: "codex-win-primary", efforts: ["low", "high"] }]
        : [],
    },
    {
      providerId: "agy",
      profileId: 4,
      profileLabel: "Shared host",
      installation: "ready",
      cliVersion: "1.6.4",
      account: "signedIn",
      source: "builtIn",
      adapter: "ready",
      adapterVersion: "1.6.4",
      adapterAccount: "unknown",
      capabilities: SEED_NO_MODEL_CAPS,
      models: [],
    },
  ];
  return decodeCatalogReply({
    query: {
      protocolVersion: 1,
      host: SEED_WINDOWS,
      worktreeId: SEED_WORKTREE,
      attemptId: "seed",
    },
    entries: raw,
  }).entries;
}

export function buildWslEntries(): readonly CatalogEntry[] {
  return decodeCatalogReply({
    query: {
      protocolVersion: 1,
      host: SEED_WSL_UBUNTU,
      worktreeId: SEED_WORKTREE,
      attemptId: "seed",
    },
    entries: [
      {
        providerId: "codex",
        profileId: 3,
        profileLabel: "Personal",
        installation: "ready",
        cliVersion: "0.180.0",
        account: "signedOut",
        source: "external",
        adapter: "ready",
        adapterVersion: "0.9.0",
        adapterAccount: "unknown",
        capabilities: SEED_FULL_CAPS,
        models: [],
      },
      {
        providerId: "claude",
        profileId: 8,
        profileLabel: "WSL Work",
        installation: "ready",
        cliVersion: "2.1.357",
        account: "signedIn",
        source: "external",
        adapter: "ready",
        adapterVersion: "1.4.0",
        adapterAccount: "unknown",
        capabilities: SEED_FULL_CAPS,
        models: [{ modelId: "claude-wsl-primary", efforts: ["low", "medium"] }],
      },
    ],
  }).entries;
}

export function buildAllStatesShowcaseEntries(): readonly CatalogEntry[] {
  return decodeCatalogReply({
    query: {
      protocolVersion: 1,
      host: SEED_WINDOWS,
      worktreeId: SEED_WORKTREE,
      attemptId: "showcase",
    },
    entries: [
      {
        providerId: "agy",
        profileId: 10,
        profileLabel: "Shared host",
        installation: "ready",
        cliVersion: "1.6.4",
        account: "signedIn",
        source: "builtIn",
        adapter: "ready",
        adapterVersion: "1.6.4",
        adapterAccount: "signedIn",
        capabilities: SEED_FULL_CAPS,
        models: [{ modelId: "agy-standard", efforts: ["low", "high"] }],
      },
      {
        providerId: "opencode",
        profileId: 11,
        profileLabel: "OpenRouter",
        installation: "ready",
        cliVersion: "2.4.1",
        account: "unsupported",
        source: "builtIn",
        adapter: "ready",
        adapterVersion: "2.4.1",
        adapterAccount: "unknown",
        capabilities: SEED_FULL_CAPS,
        models: [],
      },
      {
        providerId: "claude",
        profileId: 12,
        profileLabel: "Work",
        installation: "ready",
        cliVersion: "2.1.357",
        account: "unknown",
        source: "external",
        adapter: "unverified",
        adapterVersion: null,
        adapterAccount: "signedOut",
        capabilities: SEED_FULL_CAPS,
        models: [],
      },
      {
        providerId: "codex",
        profileId: 13,
        profileLabel: "Personal",
        installation: "unavailable",
        cliVersion: null,
        account: "unknown",
        source: "external",
        adapter: "missing",
        adapterVersion: null,
        adapterAccount: "unknown",
        capabilities: SEED_FULL_CAPS,
        models: [],
      },
    ],
  }).entries;
}

export function createStaticCatalogClient(
  entries: readonly CatalogEntry[],
  mode: "ok" | "empty" | "timeout" = "ok",
): CatalogClient {
  return {
    async discover(query) {
      if (mode === "timeout") return { ok: false, error: "timeout" };
      return {
        ok: true,
        value: {
          query,
          entries: mode === "empty" ? [] : [...entries],
        },
      };
    },
  };
}
