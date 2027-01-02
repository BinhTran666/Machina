import type {
  AccountState,
  Availability,
  SessionError,
  SessionScope,
} from "../../../bindings/bindings";
import type { AgentSelection } from "../session-contract";
import { getProviderProfileMeta } from "./catalog-types";

export function formatAvailabilityLabel(availability: Availability): string {
  switch (availability) {
    case "ready":
      return "Ready";
    case "missing":
      return "Missing";
    case "incompatible":
      return "Incompatible";
    case "unsupported":
      return "Unsupported";
    case "unavailable":
      return "Unavailable";
    case "unverified":
      return "Unverified";
    default: {
      const _exhaustive: never = availability;
      return String(_exhaustive);
    }
  }
}

export function formatAccountStateLabel(state: AccountState, isAdapter: boolean): string {
  switch (state) {
    case "signedIn":
      return isAdapter ? "Verified" : "Signed in";
    case "signedOut":
      return isAdapter ? "Auth rejected" : "Signed out";
    case "pending":
      return "Pending";
    case "unsupported":
      return "Unsupported";
    case "unknown":
      return isAdapter ? "Unverified" : "Unknown";
    default: {
      const _exhaustive: never = state;
      return String(_exhaustive);
    }
  }
}

export function formatSessionError(error: SessionError): string {
  switch (error) {
    case "invalid":
      return "Catalog request was invalid.";
    case "stale":
      return "Catalog reply was superseded by a newer request.";
    case "unsupported":
      return "Agent discovery is unsupported on this host.";
    case "unavailable":
      return "Execution host is unavailable.";
    case "authenticationRequired":
      return "Sign-in is required on the execution host.";
    case "interrupted":
      return "Connection to the execution host was interrupted.";
    case "conflict":
      return "Selection conflicts with the active session identity.";
    case "timeout":
      return "Timed out waiting for agent discovery on this host.";
    default: {
      const _exhaustive: never = error;
      return String(_exhaustive);
    }
  }
}

export function formatTriggerSummary(
  selection: AgentSelection | null,
  needsResolution: boolean,
  options?: {
    readonly compact?: boolean | undefined;
    readonly activeSession?: Readonly<SessionScope> | null | undefined;
    readonly activeProfileLabel?: string | undefined;
  },
): string {
  if (!selection) {
    if (needsResolution) return "Resolve selection";
    if (options?.activeSession) {
      const meta = getProviderProfileMeta(options.activeSession.providerId);
      const profile = options.activeProfileLabel ?? `#${options.activeSession.profileId}`;
      return `${meta.displayName} · ${profile}`;
    }
    return "Select agent…";
  }
  const meta = getProviderProfileMeta(selection.entry.providerId);
  if (options?.compact) {
    return `${meta.displayName} · ${selection.entry.profileLabel}`;
  }
  const modelPart = selection.model
    ? selection.model.effort
      ? ` · ${selection.model.modelId} (${selection.model.effort})`
      : ` · ${selection.model.modelId}`
    : "";
  return `${meta.displayName} · ${selection.entry.profileLabel}${modelPart}`;
}
