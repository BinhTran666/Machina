import type {
  CatalogEntry,
  CatalogQuery,
  ExecutionHost,
  ProfileId,
  ProviderId,
  SessionScope,
} from "../../../bindings/bindings";
import type { AgentHostClient, AgentSelection } from "../session-contract";
import { decodeCatalogQuery } from "../session-codec";
import type { ChatDensity } from "../conversation-types";

export type HostOption = {
  readonly id: string;
  readonly host: ExecutionHost;
  readonly label?: string | undefined;
};

export type CatalogClient = Pick<AgentHostClient, "discover">;

export type ProviderProfileKind =
  | "provider_choice"
  | "shared_login"
  | "named_profile"
  | "account_home"
  | "host_profile";

export type ProviderProfileMeta = {
  readonly displayName: string;
  readonly kind: ProviderProfileKind;
  readonly kindLabel: string;
  readonly kindSummary: string;
  readonly loginCommand: string | null;
};

const BUILTIN_PROVIDERS: Readonly<Record<string, ProviderProfileMeta>> = {
  opencode: {
    displayName: "OpenCode",
    kind: "provider_choice",
    kindLabel: "Provider choice",
    kindSummary:
      "Selects an underlying model provider. Account verification stays unsupported even after sign-in.",
    loginCommand: "opencode auth login",
  },
  agy: {
    displayName: "Antigravity CLI",
    kind: "shared_login",
    kindLabel: "Shared host login",
    kindSummary: "Uses one shared login per execution host.",
    loginCommand: "agy login",
  },
  claude: {
    displayName: "Claude Code",
    kind: "named_profile",
    kindLabel: "Claude profile",
    kindSummary: "Uses an isolated named profile on this execution host.",
    loginCommand: "claude auth login",
  },
  codex: {
    displayName: "Codex",
    kind: "account_home",
    kindLabel: "Account home",
    kindSummary: "Uses an isolated account home directory kept on this execution host.",
    loginCommand: "codex login",
  },
};

export function getProviderProfileMeta(providerId: ProviderId): ProviderProfileMeta {
  const known = BUILTIN_PROVIDERS[providerId];
  if (known) return known;
  return {
    displayName: providerId,
    kind: "host_profile",
    kindLabel: "Host profile",
    kindSummary: "Uses an opaque host-local profile handle.",
    loginCommand: null,
  };
}

export function formatExecutionHost(host: ExecutionHost): string {
  switch (host.kind) {
    case "windows":
      return "Windows";
    case "macos":
      return "macOS";
    case "linux":
      return "Linux";
    case "wsl":
      return `WSL · ${host.distro}`;
    default: {
      const _exhaustive: never = host;
      return String(_exhaustive);
    }
  }
}

export function toExecutionHostKey(host: ExecutionHost): string {
  return JSON.stringify([host.kind, host.kind === "wsl" ? host.distro : null]);
}

export function isSameExecutionHost(a: ExecutionHost, b: ExecutionHost): boolean {
  return toExecutionHostKey(a) === toExecutionHostKey(b);
}

export function toCatalogTargetKey(host: ExecutionHost, worktreeId: string): string {
  return JSON.stringify([toExecutionHostKey(host), worktreeId]);
}

export function isSameCatalogQuery(a: CatalogQuery, b: CatalogQuery): boolean {
  return (
    a.protocolVersion === b.protocolVersion &&
    isSameExecutionHost(a.host, b.host) &&
    a.worktreeId === b.worktreeId &&
    a.attemptId === b.attemptId
  );
}

export function toEntryKey(entry: Pick<CatalogEntry, "providerId" | "profileId">): string {
  return JSON.stringify([entry.providerId, entry.profileId]);
}

export function createCatalogQuery({
  host,
  worktreeId,
  attemptId,
}: {
  readonly host: ExecutionHost;
  readonly worktreeId: string;
  readonly attemptId: string;
}): CatalogQuery {
  return decodeCatalogQuery({
    protocolVersion: 1,
    host,
    worktreeId,
    attemptId,
  });
}

export type PickerResolutionNotice = {
  readonly reason:
    | "host_changed"
    | "profile_unavailable"
    | "model_unavailable"
    | "effort_unavailable";
  readonly message: string;
  readonly detail?: string | undefined;
};

export type ExternalLoginState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "pending";
      readonly host: ExecutionHost;
      readonly providerId: ProviderId;
      readonly profileId: ProfileId;
      readonly profileLabel: string;
      readonly command: string;
      readonly startedAtMs: number;
      readonly timeoutMs: number;
    }
  | {
      readonly kind: "rechecking";
      readonly host: ExecutionHost;
      readonly providerId: ProviderId;
      readonly profileId: ProfileId;
      readonly profileLabel: string;
      readonly command: string;
    }
  | {
      readonly kind: "cancelled";
      readonly host: ExecutionHost;
      readonly providerId: ProviderId;
      readonly profileId: ProfileId;
      readonly profileLabel: string;
      readonly command: string;
    }
  | {
      readonly kind: "timed_out";
      readonly host: ExecutionHost;
      readonly providerId: ProviderId;
      readonly profileId: ProfileId;
      readonly profileLabel: string;
      readonly command: string;
    };

/** Fixture-only callback simulating the user running the login command in an external terminal. */
export type ExternalTerminalAction = {
  readonly label: string;
  readonly onRun: (login: {
    readonly host: ExecutionHost;
    readonly providerId: ProviderId;
    readonly profileId: ProfileId;
  }) => void;
};

export type AgentPickerProps = {
  readonly host: ExecutionHost;
  readonly hosts?: readonly HostOption[] | undefined;
  readonly onHostChange?: ((host: ExecutionHost) => void) | undefined;
  readonly worktreeId: string;
  readonly client: CatalogClient;
  readonly selection?: AgentSelection | null | undefined;
  readonly onSelectionChange?: ((selection: AgentSelection | null) => void) | undefined;
  readonly activeSession?: Readonly<SessionScope> | null | undefined;
  readonly density?: ChatDensity | undefined;
  readonly inline?: boolean | undefined;
  readonly compactTrigger?: boolean | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly loginTimeoutMs?: number | undefined;
  readonly refreshSignal?: number | undefined;
  readonly externalTerminalAction?: ExternalTerminalAction | undefined;
  readonly className?: string | undefined;
};
