import type { Availability, CatalogEntry } from "../../../bindings/bindings";

export type BlockedReason =
  | "cli_missing"
  | "cli_incompatible"
  | "cli_unsupported"
  | "cli_unavailable"
  | "cli_unverified"
  | "adapter_missing"
  | "adapter_incompatible"
  | "adapter_unsupported"
  | "adapter_unavailable"
  | "adapter_unverified"
  | "adapter_auth_rejected"
  | "account_signed_out"
  | "account_pending"
  | "account_unknown"
  | "models_unavailable";

export type EntryLaunchAssessment =
  | {
      readonly status: "ready";
      readonly selectable: true;
      readonly summary: string;
      readonly adapterUnverified: boolean;
    }
  | {
      readonly status: "unverified";
      readonly selectable: true;
      readonly summary: string;
      readonly adapterUnverified: boolean;
    }
  | {
      readonly status: "blocked";
      readonly selectable: false;
      readonly reason: BlockedReason;
      readonly summary: string;
    };

function assessInstallation(availability: Availability): BlockedReason | null {
  switch (availability) {
    case "ready":
      return null;
    case "missing":
      return "cli_missing";
    case "incompatible":
      return "cli_incompatible";
    case "unsupported":
      return "cli_unsupported";
    case "unavailable":
      return "cli_unavailable";
    case "unverified":
      return "cli_unverified";
    default: {
      const _exhaustive: never = availability;
      return _exhaustive;
    }
  }
}

function assessAdapter(availability: Availability): BlockedReason | null {
  switch (availability) {
    case "ready":
      return null;
    case "missing":
      return "adapter_missing";
    case "incompatible":
      return "adapter_incompatible";
    case "unsupported":
      return "adapter_unsupported";
    case "unavailable":
      return "adapter_unavailable";
    case "unverified":
      return "adapter_unverified";
    default: {
      const _exhaustive: never = availability;
      return _exhaustive;
    }
  }
}

const BLOCKED_SUMMARIES: Readonly<Record<BlockedReason, string>> = {
  cli_missing: "CLI executable not found on this host.",
  cli_incompatible: "Installed CLI version is incompatible.",
  cli_unsupported: "CLI does not support required capabilities on this host.",
  cli_unavailable: "CLI probe failed or timed out.",
  cli_unverified: "CLI installation has not been verified.",
  adapter_missing: "ACP adapter is missing on this host.",
  adapter_incompatible: "ACP adapter protocol version is incompatible.",
  adapter_unsupported: "ACP adapter is unsupported on this host.",
  adapter_unavailable: "ACP adapter probe failed or timed out.",
  adapter_unverified: "ACP adapter handshake is unverified.",
  adapter_auth_rejected: "ACP adapter rejected authentication.",
  account_signed_out: "Signed out. Complete sign-in in an external terminal.",
  account_pending: "External sign-in is pending. Recheck after returning.",
  account_unknown: "Account status could not be verified.",
  models_unavailable: "No models are currently available for this profile.",
};

function blocked(reason: BlockedReason): EntryLaunchAssessment {
  return { status: "blocked", selectable: false, reason, summary: BLOCKED_SUMMARIES[reason] };
}

export function assessCatalogEntry(entry: CatalogEntry): EntryLaunchAssessment {
  const cliIssue = assessInstallation(entry.installation);
  if (cliIssue) return blocked(cliIssue);
  if (entry.adapterAccount === "signedOut") return blocked("adapter_auth_rejected");
  const adapterIssue = assessAdapter(entry.adapter);
  if (adapterIssue) return blocked(adapterIssue);
  if (entry.account === "pending" || entry.adapterAccount === "pending") {
    return blocked("account_pending");
  }
  if (entry.account === "signedOut") return blocked("account_signed_out");
  if (entry.account === "unknown") return blocked("account_unknown");
  if (entry.capabilities.modelSelection && entry.models.length === 0) {
    return blocked("models_unavailable");
  }
  const adapterUnverified = entry.adapterAccount !== "signedIn";
  if (entry.account === "unsupported") {
    return {
      status: "unverified",
      selectable: true,
      adapterUnverified,
      summary: adapterUnverified
        ? "Account and adapter auth remain unverified."
        : "Account probe is unsupported; status stays unverified.",
    };
  }
  const _signedInCheck: "signedIn" = entry.account;
  void _signedInCheck;
  return {
    status: "ready",
    selectable: true,
    adapterUnverified,
    summary: adapterUnverified
      ? "CLI signed in. Adapter auth remains unverified."
      : "Ready for new sessions.",
  };
}
