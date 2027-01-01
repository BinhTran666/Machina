import { AlertTriangle, ChevronDown } from "lucide-react";
import {
  Content as PopoverContent,
  Portal as PopoverPortal,
  Root as PopoverRoot,
  Trigger as PopoverTrigger,
} from "radix-ui/popover";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { CatalogEntry, ModelId } from "../../../bindings/bindings";
import { Button, TruncatedLabel } from "../../../design-system/primitives";
import { decodeCatalogReply } from "../session-codec";
import type { AgentSelection } from "../session-contract";
import { AgentPickerPanel } from "./AgentPickerPanel";
import { isProfileChangeForActiveSession } from "./selection-validation";
import { formatTriggerSummary } from "./catalog-labels";
import {
  type AgentPickerProps,
  createCatalogQuery,
  formatExecutionHost,
  isSameCatalogQuery,
  isSameExecutionHost,
  toEntryKey,
} from "./catalog-types";
import { createInitialPickerState, pickerReducer } from "./picker-reducer";

const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;

/** Self-contained host-local agent, profile, and model selector for #26's picker slot. */
export function AgentPicker({
  host,
  hosts,
  onHostChange,
  worktreeId,
  client,
  selection: externalSelection,
  onSelectionChange,
  activeSession,
  density = "comfortable",
  inline = false,
  compactTrigger = false,
  defaultOpen = false,
  loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  refreshSignal = 0,
  externalTerminalAction,
  className,
}: AgentPickerProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [manualRefresh, setManualRefresh] = useState(0);
  const [state, dispatch] = useReducer(pickerReducer, undefined, createInitialPickerState);
  const attemptCounterRef = useRef(0);
  const activeQueryRef = useRef<ReturnType<typeof createCatalogQuery> | null>(null);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const stateRef = useRef(state);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange;
  }, [onSelectionChange]);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const hostKind = host.kind;
  const distro = host.kind === "wsl" ? host.distro : undefined;
  const emitSelection = useCallback((next: AgentSelection | null) => {
    onSelectionChangeRef.current?.(next);
  }, []);

  const commit = useCallback(
    (action: Parameters<typeof pickerReducer>[1], emit = false) => {
      const next = pickerReducer(stateRef.current, action);
      stateRef.current = next;
      dispatch(action);
      if (emit) emitSelection(next.selection);
      return next;
    },
    [emitSelection],
  );

  useEffect(() => {
    // Ignore the parent echoing our published selection, including null during refresh.
    if (externalSelection !== undefined && externalSelection !== stateRef.current.selection) {
      commit({ kind: "external_selection", selection: externalSelection });
    }
  }, [commit, externalSelection]);

  useEffect(() => {
    attemptCounterRef.current += 1;
    const query = createCatalogQuery({
      host: hostKind === "wsl" ? { kind: hostKind, distro: distro! } : { kind: hostKind },
      worktreeId,
      attemptId: `probe-${attemptCounterRef.current}`,
    });
    activeQueryRef.current = query;
    commit({ kind: "discovery_dispatched", query }, true);

    void client.discover(query).then(
      (result) => {
        if (!mountedRef.current) return;
        if (!result.ok) {
          commit({ kind: "discovery_failed", query, error: result.error });
          return;
        }
        try {
          const decoded = decodeCatalogReply(result.value);
          const isCurrent =
            activeQueryRef.current !== null &&
            isSameCatalogQuery(decoded.query, activeQueryRef.current);
          commit({ kind: "discovery_succeeded", reply: decoded }, isCurrent);
        } catch {
          commit({ kind: "discovery_failed", query, error: "invalid" });
        }
      },
      () => {
        if (!mountedRef.current) return;
        commit({ kind: "discovery_failed", query, error: "unavailable" });
      },
    );
  }, [client, commit, distro, hostKind, manualRefresh, refreshSignal, worktreeId]);

  useEffect(() => {
    if (state.login.kind !== "pending") return;
    const elapsed = Math.max(0, Date.now() - state.login.startedAtMs);
    const remaining = Math.max(0, state.login.timeoutMs - elapsed);
    const timer = setTimeout(() => {
      commit({ kind: "login_timeout" });
    }, remaining);
    return () => clearTimeout(timer);
  }, [commit, state.login]);

  // Never render a cached reply from a different host or worktree.
  const visibleReply =
    state.reply !== null &&
    isSameExecutionHost(state.reply.query.host, host) &&
    state.reply.query.worktreeId === worktreeId
      ? state.reply
      : null;
  const visibleSelection =
    state.selection !== null &&
    isSameExecutionHost(state.selection.query.host, host) &&
    state.selection.query.worktreeId === worktreeId
      ? state.selection
      : null;
  const visibleError =
    state.activeQuery !== null &&
    isSameExecutionHost(state.activeQuery.host, host) &&
    state.activeQuery.worktreeId === worktreeId
      ? state.error
      : null;
  const chosenEntry =
    visibleReply && state.chosenEntryKey
      ? (visibleReply.entries.find((item) => toEntryKey(item) === state.chosenEntryKey) ?? null)
      : null;
  const newSessionOnly = isProfileChangeForActiveSession(activeSession, visibleSelection);
  const needsResolution = state.resolutionNotice !== null;
  const hostLabel = formatExecutionHost(host);

  function triggerRefresh() {
    setManualRefresh((n) => n + 1);
  }

  function handleSelectEntry(entry: CatalogEntry) {
    commit(
      { kind: "select_entry", providerId: entry.providerId, profileId: entry.profileId },
      true,
    );
  }

  function handleSelectModel(modelId: ModelId) {
    commit({ kind: "select_model", modelId }, true);
  }

  function handleSelectEffort(effort: string | null) {
    commit({ kind: "select_effort", effort }, true);
  }

  function handleLoginRetry() {
    const current = state.login;
    if (current.kind === "idle" || !visibleReply) return;
    const entry = visibleReply.entries.find(
      (item) => item.providerId === current.providerId && item.profileId === current.profileId,
    );
    if (!entry) return;
    commit({
      kind: "login_begin",
      entry,
      startedAtMs: Date.now(),
      timeoutMs: loginTimeoutMs,
    });
  }

  const panel = (
    <AgentPickerPanel
      host={host}
      hosts={hosts}
      onHostChange={onHostChange}
      density={density}
      constrained={!inline}
      loading={state.loading}
      visibleReply={visibleReply}
      visibleSelection={visibleSelection}
      visibleError={visibleError}
      chosenEntry={chosenEntry}
      chosenEntryKey={state.chosenEntryKey}
      resolutionNotice={state.resolutionNotice}
      login={state.login}
      activeSession={activeSession}
      newSessionOnly={newSessionOnly}
      discardedStaleCount={state.discardedStaleCount}
      externalTerminalAction={externalTerminalAction}
      className={className}
      onRefresh={triggerRefresh}
      onSelectEntry={handleSelectEntry}
      onStartLogin={(entry) =>
        commit({
          kind: "login_begin",
          entry,
          startedAtMs: Date.now(),
          timeoutMs: loginTimeoutMs,
        })
      }
      onLoginRecheck={() => {
        commit({ kind: "login_recheck_started" });
        triggerRefresh();
      }}
      onLoginCancel={() => commit({ kind: "login_cancel" })}
      onLoginRetry={handleLoginRetry}
      onLoginDismiss={() => commit({ kind: "login_dismiss" })}
      onSelectModel={handleSelectModel}
      onSelectEffort={handleSelectEffort}
    />
  );

  if (inline) {
    return panel;
  }

  const matchingActiveSession =
    activeSession !== null &&
    activeSession !== undefined &&
    isSameExecutionHost(activeSession.host, host) &&
    activeSession.worktreeId === worktreeId
      ? activeSession
      : null;
  const activeProfileLabel =
    matchingActiveSession &&
    externalSelection &&
    externalSelection.entry.providerId === matchingActiveSession.providerId &&
    externalSelection.entry.profileId === matchingActiveSession.profileId
      ? externalSelection.entry.profileLabel
      : undefined;
  const triggerSummary = formatTriggerSummary(visibleSelection, needsResolution, {
    compact: compactTrigger,
    activeSession: matchingActiveSession,
    activeProfileLabel,
  });

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          data-agent-picker-trigger
          aria-label={`Agent selector: ${hostLabel}, ${triggerSummary}`}
          className="max-w-full min-w-0 justify-between gap-1.5"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {needsResolution ? (
              <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-warning" />
            ) : null}
            <span className="shrink-0 font-mono text-fg-muted">{hostLabel}</span>
            <span aria-hidden className="text-fg-muted">
              /
            </span>
            <span className="min-w-0">
              <TruncatedLabel text={triggerSummary} />
            </span>
          </span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
        </Button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          sideOffset={6}
          collisionPadding={12}
          onEscapeKeyDown={(event) => {
            if (
              event.target instanceof Element &&
              event.target.closest("[data-agent-picker-login-panel]")
            ) {
              event.preventDefault();
            }
          }}
          onOpenAutoFocus={(event) => {
            if (!(event.currentTarget instanceof HTMLElement)) return;
            const preferred =
              event.currentTarget.querySelector<HTMLButtonElement>(
                '[data-agent-picker-select][aria-checked="true"]:not(:disabled)',
              ) ??
              event.currentTarget.querySelector<HTMLButtonElement>(
                "[data-agent-picker-select]:not(:disabled)",
              );
            if (preferred) {
              event.preventDefault();
              preferred.focus();
            }
          }}
          className="z-50 w-[min(92vw,420px)] rounded-lg bg-surface shadow-floating outline-none"
        >
          {panel}
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>
  );
}
