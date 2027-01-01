import { describe, expect, it } from "vitest";
import type { Capabilities, ExecutionHost } from "../../../../src/bindings/bindings";
import {
  decodeCatalogQuery,
  decodeCatalogReply,
  decodeSessionScope,
} from "../../../../src/features/chat/session-codec";
import {
  assessCatalogEntry,
  createInitialPickerState,
  formatSessionError,
  formatTriggerSummary,
  getProviderProfileMeta,
  isProfileChangeForActiveSession,
  pickerReducer,
  validateAgentSelection,
} from "../../../../src/features/chat/agent-picker";

const FULL_CAPS: Capabilities = {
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

const WINDOWS: ExecutionHost = { kind: "windows" };
const WSL_UBUNTU = decodeCatalogQuery({
  protocolVersion: 1,
  host: { kind: "wsl", distro: "Ubuntu" },
  worktreeId: "Oak/a",
  attemptId: "bootstrap",
}).host;

function makeQuery(host: ExecutionHost, attemptId: string) {
  return decodeCatalogQuery({
    protocolVersion: 1,
    host,
    worktreeId: "Oak/a",
    attemptId,
  });
}

function makeReply(host: ExecutionHost, attemptId: string, entries: readonly unknown[]) {
  return decodeCatalogReply({ query: makeQuery(host, attemptId), entries });
}

function entryJson(overrides: Record<string, unknown> = {}) {
  return {
    providerId: "codex",
    profileId: 7,
    profileLabel: "Work",
    installation: "ready",
    cliVersion: "0.180.0",
    account: "signedIn",
    source: "external",
    adapter: "ready",
    adapterVersion: "1.0.0",
    adapterAccount: "signedIn",
    capabilities: FULL_CAPS,
    models: [{ modelId: "m-primary", efforts: ["low", "high"] }],
    ...overrides,
  };
}

describe("agent-picker AC1 delayed Windows reply after WSL switch", () => {
  it("discards a delayed Windows catalog reply after switching to WSL with identical provider and profile", () => {
    const winReply = makeReply(WINDOWS, "win-1", [
      entryJson({
        account: "signedIn",
        models: [{ modelId: "win-model", efforts: ["high"] }],
      }),
    ]);
    const wslReply = makeReply(WSL_UBUNTU, "wsl-1", [
      entryJson({
        account: "signedOut",
        adapterAccount: "unknown",
        models: [],
      }),
    ]);

    let state = createInitialPickerState();
    state = pickerReducer(state, { kind: "discovery_dispatched", query: winReply.query });
    state = pickerReducer(state, { kind: "discovery_dispatched", query: wslReply.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: wslReply });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: winReply });

    expect(state.reply?.query).toEqual(wslReply.query);
    expect(state.reply?.entries[0]?.account).toBe("signedOut");
    expect(state.reply?.entries[0]?.models).toEqual([]);
    expect(state.selection).toBeNull();
    expect(state.discardedStaleCount).toBe(1);
  });

  it("clears prior Windows selection immediately when switching to WSL", () => {
    const winReply = makeReply(WINDOWS, "win-1", [entryJson()]);
    const wslQuery = makeQuery(WSL_UBUNTU, "wsl-1");
    const entry = winReply.entries[0];
    if (!entry) throw new Error("Expected fixture entry");

    let state = createInitialPickerState();
    state = pickerReducer(state, { kind: "discovery_dispatched", query: winReply.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: winReply });
    state = pickerReducer(state, {
      kind: "select_entry",
      providerId: entry.providerId,
      profileId: entry.profileId,
    });
    expect(state.selection).not.toBeNull();

    state = pickerReducer(state, { kind: "discovery_dispatched", query: wslQuery });
    expect(state.reply).toBeNull();
    expect(state.selection).toBeNull();
    expect(state.resolutionNotice?.reason).toBe("host_changed");
  });
});

describe("agent-picker AC2 independent provider availability states", () => {
  it("classifies missing CLI, missing adapter, unsupported probe, unknown account, rejected adapter auth, timeout, and unavailable models while keeping healthy selectable", () => {
    const reply = makeReply(WINDOWS, "states-1", [
      entryJson({ providerId: "agy", profileId: 1 }),
      entryJson({ providerId: "claude", profileId: 2, installation: "missing" }),
      entryJson({ providerId: "claude", profileId: 3, adapter: "missing" }),
      entryJson({
        providerId: "opencode",
        profileId: 4,
        account: "unsupported",
        adapterAccount: "unknown",
      }),
      entryJson({ providerId: "codex", profileId: 5, account: "unknown" }),
      entryJson({ providerId: "claude", profileId: 6, adapterAccount: "signedOut" }),
      entryJson({
        providerId: "codex",
        profileId: 7,
        installation: "unavailable",
        adapter: "unavailable",
        account: "unknown",
      }),
      entryJson({ providerId: "codex", profileId: 8, models: [] }),
    ]);
    const [
      healthy,
      missingCli,
      missingAdapter,
      unsupportedAccount,
      unknownAccount,
      rejectedAuth,
      timedOut,
      noModels,
    ] = reply.entries;
    if (
      !healthy ||
      !missingCli ||
      !missingAdapter ||
      !unsupportedAccount ||
      !unknownAccount ||
      !rejectedAuth ||
      !timedOut ||
      !noModels
    ) {
      throw new Error("Expected all 8 entries");
    }

    expect(assessCatalogEntry(healthy)).toMatchObject({
      status: "ready",
      selectable: true,
      adapterUnverified: false,
    });
    expect(assessCatalogEntry(missingCli)).toMatchObject({
      status: "blocked",
      selectable: false,
      reason: "cli_missing",
    });
    expect(assessCatalogEntry(missingAdapter)).toMatchObject({
      status: "blocked",
      selectable: false,
      reason: "adapter_missing",
    });
    expect(assessCatalogEntry(unsupportedAccount)).toMatchObject({
      status: "unverified",
      selectable: true,
      adapterUnverified: true,
    });
    expect(assessCatalogEntry(unknownAccount)).toMatchObject({
      status: "blocked",
      selectable: false,
      reason: "account_unknown",
    });
    expect(assessCatalogEntry(rejectedAuth)).toMatchObject({
      status: "blocked",
      selectable: false,
      reason: "adapter_auth_rejected",
    });
    expect(assessCatalogEntry(timedOut)).toMatchObject({
      status: "blocked",
      selectable: false,
      reason: "cli_unavailable",
    });
    expect(assessCatalogEntry(noModels)).toMatchObject({
      status: "blocked",
      selectable: false,
      reason: "models_unavailable",
    });
    expect(formatSessionError("timeout")).toContain("Timed out");
  });
});

describe("agent-picker AC3 external login transitions", () => {
  it("tracks begin, cancel, timeout, retry, and recheck without losing unverified status", () => {
    const reply = makeReply(WINDOWS, "login-1", [
      entryJson({ providerId: "codex", profileId: 3, account: "signedOut", models: [] }),
    ]);
    const entry = reply.entries[0];
    if (!entry) throw new Error("Expected codex entry");

    let state = createInitialPickerState();
    state = pickerReducer(state, { kind: "discovery_dispatched", query: reply.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply });
    state = pickerReducer(state, { kind: "login_begin", entry, startedAtMs: 100, timeoutMs: 5000 });
    expect(state.login).toMatchObject({ kind: "pending", command: "codex login", profileId: 3 });

    state = pickerReducer(state, { kind: "login_cancel" });
    expect(state.login.kind).toBe("cancelled");

    state = pickerReducer(state, { kind: "login_begin", entry, startedAtMs: 200, timeoutMs: 5000 });
    state = pickerReducer(state, { kind: "login_timeout" });
    expect(state.login.kind).toBe("timed_out");

    state = pickerReducer(state, { kind: "login_begin", entry, startedAtMs: 300, timeoutMs: 5000 });
    state = pickerReducer(state, { kind: "login_recheck_started" });
    expect(state.login.kind).toBe("rechecking");

    const refreshed = makeReply(WINDOWS, "login-2", [
      entryJson({
        providerId: "codex",
        profileId: 3,
        account: "signedIn",
        adapterAccount: "unknown",
      }),
    ]);
    state = pickerReducer(state, { kind: "discovery_dispatched", query: refreshed.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: refreshed });
    expect(state.login.kind).toBe("idle");
    const refreshedEntry = state.reply?.entries[0];
    if (!refreshedEntry) throw new Error("Expected refreshed entry");
    expect(assessCatalogEntry(refreshedEntry)).toMatchObject({
      status: "ready",
      adapterUnverified: true,
    });
  });
});

describe("agent-picker AC4 profile kinds and active session isolation", () => {
  it("distinguishes the four built-in integrations and a fifth custom provider", () => {
    const ids = ["opencode", "agy", "claude", "codex", "custom-agent"] as const;
    const metas = ids.map((raw) =>
      getProviderProfileMeta(
        makeReply(WINDOWS, "m", [entryJson({ providerId: raw })]).entries[0]!.providerId,
      ),
    );
    expect(metas.map((m) => m.kind)).toEqual([
      "provider_choice",
      "shared_login",
      "named_profile",
      "account_home",
      "host_profile",
    ]);
    expect(metas.slice(0, 4).map((m) => m.loginCommand)).toEqual([
      "opencode auth login",
      "agy login",
      "claude auth login",
      "codex login",
    ]);
    expect(metas[4]?.loginCommand).toBeNull();
  });

  it("flags profile or host changes against an active session and rejects cross-host validation", () => {
    const active = decodeSessionScope({
      host: WINDOWS,
      worktreeId: "Oak/a",
      providerId: "claude",
      profileId: 2,
      sessionId: "main",
      attemptId: "a1",
    });
    const winReply = makeReply(WINDOWS, "w1", [
      entryJson({ providerId: "claude", profileId: 2 }),
      entryJson({ providerId: "claude", profileId: 9 }),
    ]);
    const wslReply = makeReply(WSL_UBUNTU, "u1", [
      entryJson({ providerId: "claude", profileId: 2 }),
    ]);
    const sameEntry = winReply.entries[0];
    const otherEntry = winReply.entries[1];
    if (!sameEntry || !otherEntry) throw new Error("Expected entries");

    const sameSel = { query: winReply.query, entry: sameEntry, model: null };
    const changedSel = { query: winReply.query, entry: otherEntry, model: null };
    expect(isProfileChangeForActiveSession(active, sameSel)).toBe(false);
    expect(isProfileChangeForActiveSession(active, changedSel)).toBe(true);
    expect(validateAgentSelection(wslReply, sameSel).notice?.reason).toBe("host_changed");
  });
});

describe("agent-picker AC5 refresh without silent model or effort substitution", () => {
  it("clears selection and emits a resolution notice when a chosen model or effort disappears", () => {
    const initial = makeReply(WINDOWS, "r1", [
      entryJson({ models: [{ modelId: "m-old", efforts: ["low", "high"] }] }),
    ]);
    const entry = initial.entries[0];
    if (!entry) throw new Error("Expected entry");
    const firstModel = entry.models[0];
    if (!firstModel) throw new Error("Expected model");

    let state = createInitialPickerState();
    state = pickerReducer(state, { kind: "discovery_dispatched", query: initial.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: initial });
    state = pickerReducer(state, {
      kind: "select_entry",
      providerId: entry.providerId,
      profileId: entry.profileId,
    });
    state = pickerReducer(state, { kind: "select_model", modelId: firstModel.modelId });
    state = pickerReducer(state, { kind: "select_effort", effort: "high" });
    expect(state.selection?.model).toEqual({ modelId: "m-old", effort: "high" });

    // Effort disappears while model stays.
    const effortRemoved = makeReply(WINDOWS, "r2", [
      entryJson({ models: [{ modelId: "m-old", efforts: ["low"] }] }),
    ]);
    state = pickerReducer(state, { kind: "discovery_dispatched", query: effortRemoved.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: effortRemoved });
    expect(state.selection).toBeNull();
    expect(state.resolutionNotice?.reason).toBe("effort_unavailable");

    // Re-select valid model and then remove the model entirely.
    state = pickerReducer(state, { kind: "select_model", modelId: firstModel.modelId });
    const modelRemoved = makeReply(WINDOWS, "r3", [
      entryJson({ models: [{ modelId: "m-replacement", efforts: ["low"] }] }),
    ]);
    state = pickerReducer(state, { kind: "discovery_dispatched", query: modelRemoved.query });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply: modelRemoved });
    expect(state.selection).toBeNull();
    expect(state.resolutionNotice?.reason).toBe("model_unavailable");
  });
});

describe("picker launch evidence", () => {
  const models = [
    { modelId: "first", efforts: [] },
    { modelId: "second", efforts: ["low", "high"] },
  ];
  const reply = makeReply(WINDOWS, "initial", [entryJson({ models })]);
  const entry = reply.entries[0]!;
  const choose = {
    kind: "select_entry",
    providerId: entry.providerId,
    profileId: entry.profileId,
  } as const;
  const model = { kind: "select_model", modelId: entry.models[1]!.modelId } as const;
  function selected() {
    let state = pickerReducer(createInitialPickerState(), {
      kind: "discovery_dispatched",
      query: reply.query,
    });
    state = pickerReducer(state, { kind: "discovery_succeeded", reply });
    state = pickerReducer(state, choose);
    state = pickerReducer(state, model);
    return pickerReducer(state, { kind: "select_effort", effort: "high" });
  }
  it("keeps model and effort when the checked agent is selected again", () => {
    expect(pickerReducer(selected(), choose).selection?.model).toEqual({
      modelId: "second",
      effort: "high",
    });
  });
  it("withholds launch during refresh and failure until fresh validation", () => {
    const original = selected();
    const query = makeQuery(WINDOWS, "pending");
    const pending = pickerReducer(original, { kind: "discovery_dispatched", query });
    const failed = pickerReducer(pending, { kind: "discovery_failed", query, error: "timeout" });
    for (const state of [pending, failed]) {
      expect(state.selection).toBeNull();
      expect(pickerReducer(state, choose).selection).toBeNull();
      expect(pickerReducer(state, model).selection).toBeNull();
    }
    const retry = makeReply(WINDOWS, "retry", [entryJson({ models })]);
    const loading = pickerReducer(failed, { kind: "discovery_dispatched", query: retry.query });
    expect(pickerReducer(loading, { kind: "discovery_succeeded", reply: retry }).selection).toEqual(
      { ...original.selection, query: retry.query },
    );
  });
  it.each([
    { reason: "profile_unavailable", entries: [] },
    { reason: "model_unavailable", entries: [entryJson()] },
    {
      reason: "effort_unavailable",
      entries: [entryJson({ models: [{ modelId: "second", efforts: ["low"] }] })],
    },
  ])("keeps $reason until explicit resolution", ({ reason, entries }) => {
    let state = selected();
    for (const attempt of ["one", "two"]) {
      const next = makeReply(WINDOWS, attempt, entries);
      state = pickerReducer(state, { kind: "discovery_dispatched", query: next.query });
      state = pickerReducer(state, { kind: "discovery_succeeded", reply: next });
      expect(state.resolutionNotice?.reason).toBe(reason);
    }
    if (reason === "effort_unavailable") {
      expect(state.resolutionNotice?.message).toMatch(/reselect the model/i);
      state = pickerReducer(state, model);
      state = pickerReducer(state, { kind: "select_effort", effort: "low" });
      expect(state.selection?.model?.effort).toBe("low");
      expect(state.resolutionNotice).toBeNull();
    }
  });
  it("requires confirmation before changing an explicit model to provider managed", () => {
    const managed = makeReply(WINDOWS, "managed", [
      entryJson({
        models: [],
        capabilities: { ...FULL_CAPS, modelSelection: false, effort: false },
      }),
    ]);
    expect(validateAgentSelection(managed, selected().selection)).toMatchObject({
      selection: null,
      notice: { reason: "model_unavailable" },
    });
    const previous = { query: managed.query, entry: managed.entries[0]!, model: null };
    expect(validateAgentSelection(managed, previous).selection).toEqual(previous);
  });

  it("formats compact trigger summary and preserves active session provider while discovery is pending or offline", () => {
    const active = decodeSessionScope({
      host: WINDOWS,
      worktreeId: "Oak/a",
      providerId: "opencode",
      profileId: 1,
      sessionId: "session-1",
      attemptId: "a1",
    });
    const opencodeReply = makeReply(WINDOWS, "t1", [
      entryJson({
        providerId: "opencode",
        profileId: 1,
        profileLabel: "Work",
        account: "unsupported",
        models: [{ modelId: "oc-fast", efforts: ["low", "high"] }],
      }),
    ]);
    const opencodeEntry = opencodeReply.entries[0]!;
    const sel = {
      query: opencodeReply.query,
      entry: opencodeEntry,
      model: { modelId: opencodeEntry.models[0]!.modelId, effort: "low" },
    };

    expect(formatTriggerSummary(sel, false)).toBe("OpenCode · Work · oc-fast (low)");
    expect(formatTriggerSummary(sel, false, { compact: true })).toBe("OpenCode · Work");
    expect(
      formatTriggerSummary(null, false, { activeSession: active, activeProfileLabel: "Work" }),
    ).toBe("OpenCode · Work");
    expect(formatTriggerSummary(null, false, { activeSession: active })).toBe("OpenCode · #1");
    expect(formatTriggerSummary(null, true, { activeSession: active })).toBe("Resolve selection");
    expect(formatTriggerSummary(null, false)).toBe("Select agent…");
  });
});
