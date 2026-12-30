import type {
  Capabilities,
  ExecutionHost,
  SessionError,
  StopReason,
} from "../../../bindings/bindings";

export const EMPTY_CAPABILITIES: Capabilities = {
  resume: false,
  queue: false,
  steer: false,
  permissions: false,
  input: false,
  attachments: false,
  mcp: false,
  modelSelection: false,
  effort: false,
  plans: false,
  context: false,
  childWork: false,
};

/** Safe closed-code messages. Never include raw frames or transport diagnostics. */
export function formatSessionError(error: SessionError): string {
  switch (error) {
    case "invalid":
      return "The host rejected the request as invalid.";
    case "stale":
      return "This session is out of date. Resynchronize before continuing.";
    case "unsupported":
      return "This action is not supported by the active session.";
    case "unavailable":
      return "The execution host is currently unavailable.";
    case "authenticationRequired":
      return "Authentication is required on the execution host.";
    case "interrupted":
      return "The connection was interrupted before delivery was confirmed.";
    case "conflict":
      return "Another active operation conflicted with this request.";
    case "timeout":
      return "Timed out waiting for confirmation from the execution host.";
    default: {
      const _exhaustive: never = error;
      return _exhaustive;
    }
  }
}

export function isUncertainDeliveryError(error: SessionError): boolean {
  return error === "interrupted" || error === "timeout";
}

export function formatHostLabel(host: ExecutionHost): string {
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
      return _exhaustive;
    }
  }
}

export function formatStopReason(reason: StopReason): string {
  switch (reason) {
    case "endTurn":
      return "Completed";
    case "cancelled":
      return "Cancelled";
    case "maxTokens":
      return "Token limit reached";
    case "maxTurnRequests":
      return "Request limit reached";
    case "refusal":
      return "Refused by provider";
    case "error":
      return "Ended with error";
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}
