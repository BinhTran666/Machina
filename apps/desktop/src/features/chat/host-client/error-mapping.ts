import type { CatalogQuery, ExecutionHost, SessionError } from "../../../bindings/bindings";

const ACL_KEYWORDS = ["not allowed", "permission", "acl", "forbidden", "unauthorized", "denied"];
const INVALID_KEYWORDS = [
  "invalid args",
  "invalid type",
  "missing field",
  "unknown variant",
  "unknown field",
  "deserialize",
];
const TIMEOUT_KEYWORDS = ["timed out", "timeout"];

export function parseSessionError(value: unknown): SessionError | null {
  switch (value) {
    case "invalid":
    case "stale":
    case "unsupported":
    case "unavailable":
    case "authenticationRequired":
    case "interrupted":
    case "conflict":
    case "timeout":
      return value;
    default:
      return null;
  }
}

function readErrorProperty(value: unknown): SessionError | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.hasOwn(value, "error")) {
    const parsed = parseSessionError(Reflect.get(value, "error"));
    if (parsed !== null) return parsed;
  }
  if (Object.hasOwn(value, "code")) {
    const parsed = parseSessionError(Reflect.get(value, "code"));
    if (parsed !== null) return parsed;
  }
  return null;
}

export function mapInvokeError(thrown: unknown): SessionError {
  const direct = parseSessionError(thrown);
  if (direct !== null) return direct;

  const nested = readErrorProperty(thrown);
  if (nested !== null) return nested;

  const lowered =
    typeof thrown === "string"
      ? thrown.toLowerCase()
      : thrown instanceof Error
        ? thrown.message.toLowerCase()
        : "";

  if (ACL_KEYWORDS.some((keyword) => lowered.includes(keyword))) {
    return "authenticationRequired";
  }
  if (INVALID_KEYWORDS.some((keyword) => lowered.includes(keyword))) {
    return "invalid";
  }
  if (TIMEOUT_KEYWORDS.some((keyword) => lowered.includes(keyword))) {
    return "timeout";
  }
  return "unavailable";
}

export function isHostEqual(a: ExecutionHost, b: ExecutionHost): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "wsl" && b.kind === "wsl" ? a.distro === b.distro : true;
}

export function isCatalogQueryEqual(a: CatalogQuery, b: CatalogQuery): boolean {
  return (
    a.protocolVersion === b.protocolVersion &&
    isHostEqual(a.host, b.host) &&
    a.worktreeId === b.worktreeId &&
    a.attemptId === b.attemptId
  );
}
