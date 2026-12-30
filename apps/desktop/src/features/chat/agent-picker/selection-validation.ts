import type {
  CatalogEntry,
  CatalogReply,
  ModelSelection,
  SessionScope,
} from "../../../bindings/bindings";
import type { AgentSelection } from "../session-contract";
import { assessCatalogEntry } from "./catalog-assessment";
import { isSameExecutionHost, type PickerResolutionNotice, toEntryKey } from "./catalog-types";

export function buildValidatedSelection(
  reply: CatalogReply,
  entry: CatalogEntry,
  model: ModelSelection | null,
): AgentSelection | null {
  if (!assessCatalogEntry(entry).selectable) return null;
  if (!entry.capabilities.modelSelection) {
    return model === null ? { query: reply.query, entry, model: null } : null;
  }
  if (model === null) return null;
  const listed = entry.models.find((item) => item.modelId === model.modelId);
  if (!listed) return null;
  if (
    model.effort !== null &&
    (!entry.capabilities.effort || !listed.efforts.includes(model.effort))
  ) {
    return null;
  }
  return { query: reply.query, entry, model };
}

export function validateAgentSelection(
  reply: CatalogReply,
  previous: AgentSelection | null,
): {
  readonly selection: AgentSelection | null;
  readonly chosenEntryKey: string | null;
  readonly notice: PickerResolutionNotice | null;
} {
  if (!previous) {
    return { selection: null, chosenEntryKey: null, notice: null };
  }
  if (
    !isSameExecutionHost(previous.query.host, reply.query.host) ||
    previous.query.worktreeId !== reply.query.worktreeId
  ) {
    return {
      selection: null,
      chosenEntryKey: null,
      notice: {
        reason: "host_changed",
        message: "Execution host changed. Choose an agent and profile for this host.",
      },
    };
  }
  const entryKey = toEntryKey(previous.entry);
  const matching = reply.entries.find(
    (item) =>
      item.providerId === previous.entry.providerId && item.profileId === previous.entry.profileId,
  );
  if (!matching || !assessCatalogEntry(matching).selectable) {
    return {
      selection: null,
      chosenEntryKey: null,
      notice: {
        reason: "profile_unavailable",
        message: "Previously selected profile is unavailable. Choose a profile explicitly.",
      },
    };
  }
  if (!matching.capabilities.modelSelection) {
    if (previous.model !== null) {
      return {
        selection: null,
        chosenEntryKey: null,
        notice: {
          reason: "model_unavailable",
          message: "This provider now manages the model. Select the profile again to continue.",
        },
      };
    }
    return {
      selection: { query: reply.query, entry: matching, model: null },
      chosenEntryKey: entryKey,
      notice: null,
    };
  }
  if (previous.model === null) {
    return {
      selection: null,
      chosenEntryKey: entryKey,
      notice: {
        reason: "model_unavailable",
        message: "Select an available model before starting a new session.",
      },
    };
  }
  const listedModel = matching.models.find((item) => item.modelId === previous.model?.modelId);
  if (!listedModel) {
    return {
      selection: null,
      chosenEntryKey: entryKey,
      notice: {
        reason: "model_unavailable",
        message: `Model "${previous.model.modelId}" is no longer available. Choose another model.`,
        detail: previous.model.modelId,
      },
    };
  }
  if (
    previous.model.effort !== null &&
    (!matching.capabilities.effort || !listedModel.efforts.includes(previous.model.effort))
  ) {
    return {
      selection: null,
      chosenEntryKey: entryKey,
      notice: {
        reason: "effort_unavailable",
        message: `Effort "${previous.model.effort}" is no longer available for "${listedModel.modelId}". Reselect the model, then choose an available effort if offered.`,
        detail: previous.model.effort,
      },
    };
  }
  return {
    selection: { query: reply.query, entry: matching, model: previous.model },
    chosenEntryKey: entryKey,
    notice: null,
  };
}

export function isProfileChangeForActiveSession(
  activeSession: Readonly<SessionScope> | null | undefined,
  selection: AgentSelection | null,
): boolean {
  if (!activeSession || !selection) return false;
  return (
    !isSameExecutionHost(activeSession.host, selection.query.host) ||
    activeSession.worktreeId !== selection.query.worktreeId ||
    activeSession.providerId !== selection.entry.providerId ||
    activeSession.profileId !== selection.entry.profileId
  );
}
