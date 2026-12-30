import type {
  CatalogEntry,
  CatalogQuery,
  CatalogReply,
  ModelId,
  ProfileId,
  ProviderId,
  SessionError,
} from "../../../bindings/bindings";
import type { AgentSelection } from "../session-contract";
import { assessCatalogEntry } from "./catalog-assessment";
import { buildValidatedSelection, validateAgentSelection } from "./selection-validation";
import {
  type ExternalLoginState,
  getProviderProfileMeta,
  isSameCatalogQuery,
  isSameExecutionHost,
  type PickerResolutionNotice,
  toEntryKey,
} from "./catalog-types";

export type PickerState = {
  readonly activeQuery: CatalogQuery | null;
  readonly loading: boolean;
  readonly reply: CatalogReply | null;
  readonly error: SessionError | null;
  readonly chosenEntryKey: string | null;
  readonly selection: AgentSelection | null;
  readonly resolutionNotice: PickerResolutionNotice | null;
  readonly login: ExternalLoginState;
  readonly discardedStaleCount: number;
};

export type PickerAction =
  | { readonly kind: "discovery_dispatched"; readonly query: CatalogQuery }
  | { readonly kind: "discovery_succeeded"; readonly reply: CatalogReply }
  | {
      readonly kind: "discovery_failed";
      readonly query: CatalogQuery;
      readonly error: SessionError;
    }
  | {
      readonly kind: "select_entry";
      readonly providerId: ProviderId;
      readonly profileId: ProfileId;
    }
  | { readonly kind: "select_model"; readonly modelId: ModelId }
  | { readonly kind: "select_effort"; readonly effort: string | null }
  | {
      readonly kind: "login_begin";
      readonly entry: CatalogEntry;
      readonly startedAtMs: number;
      readonly timeoutMs: number;
    }
  | { readonly kind: "login_cancel" }
  | { readonly kind: "login_timeout" }
  | { readonly kind: "login_recheck_started" }
  | { readonly kind: "login_dismiss" }
  | { readonly kind: "clear_notice" };

export function createInitialPickerState(): PickerState {
  return {
    activeQuery: null,
    loading: false,
    reply: null,
    error: null,
    chosenEntryKey: null,
    selection: null,
    resolutionNotice: null,
    login: { kind: "idle" },
    discardedStaleCount: 0,
  };
}

function defaultModelFor(entry: CatalogEntry) {
  if (!entry.capabilities.modelSelection) return null;
  const first = entry.models[0];
  return first ? { modelId: first.modelId, effort: null } : null;
}

function isSameTarget(a: CatalogQuery, b: CatalogQuery): boolean {
  return isSameExecutionHost(a.host, b.host) && a.worktreeId === b.worktreeId;
}

function handleDiscoveryDispatched(state: PickerState, query: CatalogQuery): PickerState {
  const switchingTarget = state.activeQuery !== null && !isSameTarget(state.activeQuery, query);
  const hadSelection = state.selection !== null || state.chosenEntryKey !== null;
  return {
    ...state,
    activeQuery: query,
    loading: true,
    error: null,
    reply: switchingTarget ? null : state.reply,
    chosenEntryKey: switchingTarget ? null : state.chosenEntryKey,
    selection: switchingTarget ? null : state.selection,
    resolutionNotice: switchingTarget
      ? hadSelection
        ? {
            reason: "host_changed",
            message: "Execution host changed. Choose an agent and profile for this host.",
          }
        : null
      : state.resolutionNotice,
    login: switchingTarget && state.login.kind !== "idle" ? { kind: "idle" } : state.login,
  };
}

function handleDiscoverySucceeded(state: PickerState, reply: CatalogReply): PickerState {
  if (!state.activeQuery || !isSameCatalogQuery(reply.query, state.activeQuery)) {
    return { ...state, discardedStaleCount: state.discardedStaleCount + 1 };
  }
  const previous = state.selection;
  const validated = validateAgentSelection(reply, previous);
  const preservedKey =
    validated.chosenEntryKey ??
    (state.chosenEntryKey && reply.entries.some((item) => toEntryKey(item) === state.chosenEntryKey)
      ? state.chosenEntryKey
      : null);
  const nextLogin: ExternalLoginState =
    state.login.kind === "rechecking" ? { kind: "idle" } : state.login;
  return {
    ...state,
    loading: false,
    reply,
    error: null,
    chosenEntryKey: preservedKey,
    selection: validated.selection,
    resolutionNotice:
      validated.notice ??
      (switchingNoticeOnly(state.resolutionNotice) ? state.resolutionNotice : null),
    login: nextLogin,
  };
}

function switchingNoticeOnly(notice: PickerResolutionNotice | null): boolean {
  return notice?.reason === "host_changed";
}

function handleSelectEntry(
  state: PickerState,
  providerId: ProviderId,
  profileId: ProfileId,
): PickerState {
  if (!state.reply) return state;
  const entry = state.reply.entries.find(
    (item) => item.providerId === providerId && item.profileId === profileId,
  );
  if (!entry || !assessCatalogEntry(entry).selectable) return state;
  const selection = buildValidatedSelection(state.reply, entry, defaultModelFor(entry));
  if (!selection) return state;
  return {
    ...state,
    chosenEntryKey: toEntryKey(entry),
    selection,
    resolutionNotice: null,
  };
}

function handleSelectModel(state: PickerState, modelId: ModelId): PickerState {
  if (!state.reply || !state.chosenEntryKey) return state;
  const entry = state.reply.entries.find((item) => toEntryKey(item) === state.chosenEntryKey);
  if (!entry || !entry.capabilities.modelSelection) return state;
  const listed = entry.models.find((item) => item.modelId === modelId);
  if (!listed) return state;
  const selection = buildValidatedSelection(state.reply, entry, {
    modelId: listed.modelId,
    effort: null,
  });
  return selection ? { ...state, selection, resolutionNotice: null } : state;
}

function handleSelectEffort(state: PickerState, effort: string | null): PickerState {
  if (!state.reply || !state.selection || !state.selection.model) return state;
  const entry = state.reply.entries.find(
    (item) =>
      item.providerId === state.selection?.entry.providerId &&
      item.profileId === state.selection.entry.profileId,
  );
  if (!entry) return state;
  const selection = buildValidatedSelection(state.reply, entry, {
    modelId: state.selection.model.modelId,
    effort,
  });
  return selection ? { ...state, selection, resolutionNotice: null } : state;
}

function loginBase(login: Exclude<ExternalLoginState, { readonly kind: "idle" }>) {
  return {
    host: login.host,
    providerId: login.providerId,
    profileId: login.profileId,
    profileLabel: login.profileLabel,
    command: login.command,
  };
}

function handleLoginTransition(state: PickerState, action: PickerAction): PickerState {
  switch (action.kind) {
    case "login_begin": {
      if (!state.reply) return state;
      const command = getProviderProfileMeta(action.entry.providerId).loginCommand;
      if (!command) return state;
      return {
        ...state,
        login: {
          kind: "pending",
          host: state.reply.query.host,
          providerId: action.entry.providerId,
          profileId: action.entry.profileId,
          profileLabel: action.entry.profileLabel,
          command,
          startedAtMs: action.startedAtMs,
          timeoutMs: action.timeoutMs,
        },
      };
    }
    case "login_cancel":
      if (state.login.kind !== "pending" && state.login.kind !== "rechecking") return state;
      return { ...state, login: { kind: "cancelled", ...loginBase(state.login) } };
    case "login_timeout":
      if (state.login.kind !== "pending") return state;
      return { ...state, login: { kind: "timed_out", ...loginBase(state.login) } };
    case "login_recheck_started":
      if (state.login.kind !== "pending") return state;
      return { ...state, login: { kind: "rechecking", ...loginBase(state.login) } };
    case "login_dismiss":
      return { ...state, login: { kind: "idle" } };
    case "discovery_dispatched":
    case "discovery_succeeded":
    case "discovery_failed":
    case "select_entry":
    case "select_model":
    case "select_effort":
    case "clear_notice":
      return state;
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export function pickerReducer(state: PickerState, action: PickerAction): PickerState {
  switch (action.kind) {
    case "discovery_dispatched":
      return handleDiscoveryDispatched(state, action.query);
    case "discovery_succeeded":
      return handleDiscoverySucceeded(state, action.reply);
    case "discovery_failed":
      if (!state.activeQuery || !isSameCatalogQuery(action.query, state.activeQuery)) {
        return { ...state, discardedStaleCount: state.discardedStaleCount + 1 };
      }
      return {
        ...state,
        loading: false,
        error: action.error,
        login: state.login.kind === "rechecking" ? { kind: "idle" } : state.login,
      };
    case "select_entry":
      return handleSelectEntry(state, action.providerId, action.profileId);
    case "select_model":
      return handleSelectModel(state, action.modelId);
    case "select_effort":
      return handleSelectEffort(state, action.effort);
    case "login_begin":
    case "login_cancel":
    case "login_timeout":
    case "login_recheck_started":
    case "login_dismiss":
      return handleLoginTransition(state, action);
    case "clear_notice":
      return { ...state, resolutionNotice: null };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}
