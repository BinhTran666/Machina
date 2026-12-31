import { Mic, Plus, Shield } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import type { CatalogQuery, CatalogReply, ExecutionHost } from "../../../bindings/bindings";
import { defineFixture } from "../../../component-fixtures/define-fixture";
import { Button } from "../../../design-system/primitives";
import type { AgentSelection, HostResult } from "../session-contract";
import { AgentPicker } from "./AgentPicker";
import type { CatalogClient } from "./catalog-types";
import {
  buildAllStatesShowcaseEntries,
  buildSeedReply,
  buildWindowsEntries,
  buildWslEntries,
  createStaticCatalogClient,
  SEED_ACTIVE_SESSION,
  SEED_HOSTS,
  SEED_WINDOWS,
  SEED_WORKTREE,
} from "./seeded-catalog";

type DeferredWindows = {
  readonly query: CatalogQuery;
  readonly resolve: (result: HostResult<CatalogReply>) => void;
};

function InteractiveHarness() {
  const [host, setHost] = useState<ExecutionHost>(SEED_WINDOWS);
  const [selection, setSelection] = useState<AgentSelection | null>(null);
  const [saved, setSaved] = useState<AgentSelection | null>(null);
  const [holdWindows, setHoldWindows] = useState(false);
  const [codexSignedIn, setCodexSignedIn] = useState(false);
  const [shrunkModels, setShrunkModels] = useState(false);
  const [lockActiveSession, setLockActiveSession] = useState(true);
  const [pendingWinCount, setPendingWinCount] = useState(0);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const holdWinRef = useRef(holdWindows);
  const codexRef = useRef(codexSignedIn);
  const shrunkRef = useRef(shrunkModels);
  const deferredRef = useRef<DeferredWindows[]>([]);

  const client = useMemo<CatalogClient>(
    () => ({
      discover(query) {
        if (query.host.kind === "windows" && holdWinRef.current) {
          return new Promise<HostResult<CatalogReply>>((resolve) => {
            deferredRef.current.push({ query, resolve });
            setPendingWinCount(deferredRef.current.length);
          });
        }
        if (query.host.kind === "windows") {
          const entries = buildWindowsEntries({
            codexSignedIn: codexRef.current,
            shrunkModels: shrunkRef.current,
          });
          return Promise.resolve({ ok: true, value: buildSeedReply(query, entries) });
        }
        if (query.host.kind === "wsl" && query.host.distro === "Ubuntu") {
          return Promise.resolve({ ok: true, value: buildSeedReply(query, buildWslEntries()) });
        }
        return Promise.resolve({ ok: true, value: buildSeedReply(query, []) });
      },
    }),
    [],
  );

  const releaseDelayedWindows = useCallback(() => {
    const queue = deferredRef.current.splice(0);
    setPendingWinCount(0);
    for (const item of queue) {
      const entries = buildWindowsEntries({ codexSignedIn: true, shrunkModels: false });
      item.resolve({ ok: true, value: buildSeedReply(item.query, entries) });
    }
  }, []);

  const externalTerminalAction = useMemo(
    () => ({
      label: "Run fake login",
      onRun: () => {
        codexRef.current = true;
        setCodexSignedIn(true);
      },
    }),
    [],
  );

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-3 text-xs text-fg">
      <div className="flex flex-wrap items-center gap-2 border-b border-line-subtle pb-2">
        <Button
          variant={holdWindows ? "secondary" : "outline"}
          size="xs"
          aria-pressed={holdWindows}
          data-fixture-hold-windows
          onClick={() => {
            const next = !holdWinRef.current;
            holdWinRef.current = next;
            setHoldWindows(next);
          }}
        >
          Hold Windows replies: {holdWindows ? "On" : "Off"}
        </Button>
        <Button
          variant="outline"
          size="xs"
          data-fixture-release-windows
          disabled={pendingWinCount === 0}
          onClick={releaseDelayedWindows}
        >
          Release Windows ({pendingWinCount})
        </Button>
        <Button
          variant={shrunkModels ? "secondary" : "outline"}
          size="xs"
          aria-pressed={shrunkModels}
          data-fixture-shrink-models
          onClick={() => {
            const next = !shrunkRef.current;
            shrunkRef.current = next;
            setShrunkModels(next);
            setRefreshSignal((n) => n + 1);
          }}
        >
          Shrink capabilities
        </Button>
        <Button
          variant={lockActiveSession ? "secondary" : "outline"}
          size="xs"
          aria-pressed={lockActiveSession}
          data-fixture-toggle-active-session
          onClick={() => setLockActiveSession((prev) => !prev)}
        >
          Active session: {lockActiveSession ? "Locked" : "None"}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 @md:grid-cols-[minmax(0,1fr)_280px]">
        <AgentPicker
          inline
          host={{ ...host }}
          selection={selection}
          hosts={SEED_HOSTS}
          onHostChange={setHost}
          worktreeId={SEED_WORKTREE}
          client={client}
          onSelectionChange={setSelection}
          activeSession={lockActiveSession ? SEED_ACTIVE_SESSION : null}
          loginTimeoutMs={5000}
          refreshSignal={refreshSignal}
          externalTerminalAction={externalTerminalAction}
        />

        <div className="flex flex-col gap-1.5 rounded-lg border border-line-subtle bg-surface p-2.5">
          <Button
            variant="outline"
            size="xs"
            disabled={!selection && !saved}
            onClick={() => {
              if (selection) {
                setSaved(selection);
                setSelection(null);
              } else setSelection(saved);
            }}
          >
            {selection ? "Clear choice" : "Restore choice"}
          </Button>
          <span className="font-semibold text-fg-muted">Emitted AgentSelection</span>
          <pre
            data-fixture-emitted-selection
            className="m-0 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line-subtle bg-canvas p-2 font-mono text-xs text-fg"
          >
            {selection
              ? JSON.stringify(
                  {
                    host: selection.query.host,
                    attemptId: selection.query.attemptId,
                    providerId: selection.entry.providerId,
                    profileId: selection.entry.profileId,
                    model: selection.model,
                  },
                  null,
                  2,
                )
              : "null"}
          </pre>
        </div>
      </div>
    </div>
  );
}

const SHOWCASE_CLIENT = createStaticCatalogClient(buildAllStatesShowcaseEntries(), "ok");
const WINDOWS_CLIENT = createStaticCatalogClient(
  buildWindowsEntries({ codexSignedIn: false, shrunkModels: false }),
  "ok",
);
const EMPTY_CLIENT = createStaticCatalogClient([], "empty");
const TIMEOUT_CLIENT = createStaticCatalogClient([], "timeout");

function ComposerSurroundings({ widthLabel }: { readonly widthLabel: string }) {
  return (
    <div
      aria-label={`Composer picker surroundings at ${widthLabel}`}
      className="flex flex-col gap-2 rounded-lg border border-line bg-chat-composer p-2.5"
    >
      <div className="rounded-sm border border-line-subtle bg-canvas px-3 py-2 text-xs text-fg-muted">
        Draft prompt placeholder…
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <Button variant="ghost" size="icon-sm" disabled aria-label="Add attachment">
            <Plus aria-hidden className="size-4" />
          </Button>
          <Button variant="ghost" size="icon-sm" disabled aria-label="Permission policy">
            <Shield aria-hidden className="size-4" />
          </Button>
          <div className="min-w-0 max-w-full">
            <AgentPicker
              host={SEED_WINDOWS}
              hosts={SEED_HOSTS}
              worktreeId={SEED_WORKTREE}
              client={WINDOWS_CLIENT}
              activeSession={SEED_ACTIVE_SESSION}
            />
          </div>
        </div>
        <Button variant="ghost" size="icon-sm" disabled aria-label="Voice input">
          <Mic aria-hidden className="size-4" />
        </Button>
      </div>
    </div>
  );
}

export const Interactive = defineFixture({
  width: 960,
  render: () => <InteractiveHarness />,
});

export const AllProviderStates720 = defineFixture({
  width: 720,
  render: () => (
    <AgentPicker
      inline
      host={SEED_WINDOWS}
      worktreeId={SEED_WORKTREE}
      client={SHOWCASE_CLIENT}
      activeSession={SEED_ACTIVE_SESSION}
    />
  ),
});

export const ExternalLoginGuidance390 = defineFixture({
  width: 390,
  render: () => (
    <AgentPicker
      inline
      host={SEED_WINDOWS}
      worktreeId={SEED_WORKTREE}
      client={WINDOWS_CLIENT}
      externalTerminalAction={{ label: "Run fake login", onRun: () => {} }}
    />
  ),
  interact: (frame) => {
    frame
      .querySelector<HTMLButtonElement>('[data-agent-picker-sign-in="[\\"codex\\",3]"]')
      ?.click();
  },
});

export const EmptyAndErrorStates390 = defineFixture({
  width: 390,
  render: () => (
    <div className="flex flex-col gap-3">
      <AgentPicker inline host={SEED_WINDOWS} worktreeId={SEED_WORKTREE} client={EMPTY_CLIENT} />
      <AgentPicker inline host={SEED_WINDOWS} worktreeId={SEED_WORKTREE} client={TIMEOUT_CLIENT} />
    </div>
  ),
});

export const Narrow320 = defineFixture({
  width: 320,
  render: () => (
    <AgentPicker
      inline
      host={SEED_WINDOWS}
      hosts={SEED_HOSTS}
      onHostChange={() => {}}
      worktreeId={SEED_WORKTREE}
      client={SHOWCASE_CLIENT}
    />
  ),
});

export const Compact320 = defineFixture({
  width: 320,
  render: () => (
    <AgentPicker
      inline
      density="compact"
      host={SEED_WINDOWS}
      hosts={SEED_HOSTS}
      onHostChange={() => {}}
      worktreeId={SEED_WORKTREE}
      client={WINDOWS_CLIENT}
    />
  ),
});

export const Surroundings320 = defineFixture({
  width: 320,
  render: () => <ComposerSurroundings widthLabel="320px" />,
});

export const Surroundings390 = defineFixture({
  width: 390,
  render: () => <ComposerSurroundings widthLabel="390px" />,
});

export const Surroundings720 = defineFixture({
  width: 720,
  render: () => <ComposerSurroundings widthLabel="720px" />,
});

export const PopoverOpen390 = defineFixture({
  width: 390,
  render: () => <ComposerSurroundings widthLabel="390px popover open" />,
  interact: (frame) => {
    frame.querySelector<HTMLButtonElement>("[data-agent-picker-trigger]")?.click();
  },
});
