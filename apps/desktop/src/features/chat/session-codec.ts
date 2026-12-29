import type {
  Capabilities,
  CatalogEntry,
  CatalogQuery,
  CatalogReply,
  ExecutionHost,
  SessionScope,
  TurnRef,
  ModelSelection,
} from "../../bindings/bindings";

// Decode JSON by projecting known fields into fresh objects. Never copy untrusted
// extensions into a command or reflect rejected input in an error.
export function invalid(): never {
  throw new TypeError("Invalid agent session message");
}

function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function fields(value: unknown, exact?: readonly string[]) {
  if (!record(value) || (exact && Object.keys(value).some((key) => !exact.includes(key)))) {
    invalid();
  }
  return value;
}

export function oneOf<const T extends readonly string[]>(value: unknown, ...choices: T): T[number] {
  const match = choices.find((choice) => choice === value);
  return match ?? invalid();
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

export function list<T>(value: unknown, decode: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) invalid();
  return Array.from(value, (item) => decode(item));
}

export function uint(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? value
    : invalid();
}

type NumericId = number & { readonly __id: string };
type StringId = string & { readonly __id: string };

function positive<T extends NumericId>(value: unknown): value is T {
  return uint(value) > 0;
}

export function ordinal<T extends NumericId>(value: unknown): T {
  return positive<T>(value) ? value : invalid();
}

const encoder = new TextEncoder();

function identifier<T extends StringId>(value: unknown): value is T {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !/^\p{White_Space}|\p{White_Space}$/u.test(value) &&
    !/\p{Cc}|\p{Cs}/u.test(value) &&
    encoder.encode(value).length <= 256
  );
}

export function id<T extends StringId>(value: unknown): T {
  return identifier<T>(value) ? value : invalid();
}

export function version(value: unknown): 1 {
  return value === 1 ? value : invalid();
}

function executionHost(value: unknown): ExecutionHost {
  const host = fields(value);
  const kind = oneOf(host.kind, "windows", "linux", "macos", "wsl");
  fields(value, kind === "wsl" ? ["kind", "distro"] : ["kind"]);
  return kind === "wsl" ? { kind, distro: id(host.distro) } : { kind };
}

export function decodeSessionScope(value: unknown): SessionScope {
  const v = fields(value, [
    "host",
    "worktreeId",
    "providerId",
    "profileId",
    "sessionId",
    "attemptId",
  ]);
  return {
    host: executionHost(v.host),
    worktreeId: id(v.worktreeId),
    providerId: id(v.providerId),
    profileId: ordinal(v.profileId),
    sessionId: id(v.sessionId),
    attemptId: id(v.attemptId),
  };
}

export function turnRef(value: unknown): TurnRef {
  const v = fields(value, ["turnId", "submissionId"]);
  return { turnId: id(v.turnId), submissionId: id(v.submissionId) };
}

export function selection(value: unknown): ModelSelection {
  const v = fields(value, ["modelId", "effort"]);
  return { modelId: id(v.modelId), effort: v.effort == null ? null : text(v.effort) };
}

export function readySelection(value: unknown): ModelSelection {
  const v = fields(value);
  return { modelId: id(v.modelId), effort: v.effort == null ? null : text(v.effort) };
}

export function capabilities(value: unknown): Capabilities {
  const v = fields(value);
  function enabled(key: keyof Capabilities) {
    if (!Object.hasOwn(v, key)) return false;
    const claim = v[key];
    return typeof claim === "boolean" ? claim : invalid();
  }
  return {
    resume: enabled("resume"),
    queue: enabled("queue"),
    steer: enabled("steer"),
    permissions: enabled("permissions"),
    input: enabled("input"),
    attachments: enabled("attachments"),
    mcp: enabled("mcp"),
    modelSelection: enabled("modelSelection"),
    effort: enabled("effort"),
    plans: enabled("plans"),
    context: enabled("context"),
    childWork: enabled("childWork"),
  };
}

export function decodeCatalogQuery(value: unknown): CatalogQuery {
  const q = fields(value, ["protocolVersion", "host", "worktreeId", "attemptId"]);
  return {
    protocolVersion: version(q.protocolVersion),
    host: executionHost(q.host),
    worktreeId: id(q.worktreeId),
    attemptId: id(q.attemptId),
  };
}

function catalogEntry(value: unknown): CatalogEntry {
  const v = fields(value);
  const account = (s: unknown) =>
    oneOf(s, "signedIn", "signedOut", "pending", "unsupported", "unknown");
  const availability = (s: unknown) =>
    oneOf(s, "ready", "missing", "incompatible", "unsupported", "unavailable", "unverified");
  return {
    providerId: id(v.providerId),
    profileId: ordinal(v.profileId),
    profileLabel: text(v.profileLabel),
    installation: availability(v.installation),
    cliVersion: v.cliVersion == null ? null : text(v.cliVersion),
    account: account(v.account),
    source: oneOf(v.source, "builtIn", "external"),
    adapter: availability(v.adapter),
    adapterVersion: v.adapterVersion == null ? null : text(v.adapterVersion),
    adapterAccount: account(v.adapterAccount),
    capabilities: capabilities(v.capabilities),
    models: list(v.models, (item) => {
      const model = fields(item);
      return { modelId: id(model.modelId), efforts: list(model.efforts, text) };
    }),
  };
}

export function decodeCatalogReply(value: unknown): CatalogReply {
  const v = fields(value);
  return { query: decodeCatalogQuery(v.query), entries: list(v.entries, catalogEntry) };
}
