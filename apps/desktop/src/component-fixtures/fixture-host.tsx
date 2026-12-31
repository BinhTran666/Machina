import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyThemeToElement, resolveTheme } from "../design-system/themes";
import "../design-system/tokens.css";
import type { FixtureTheme } from "./define-fixture";
import { allFixtures, type FixtureEntry, findFixture } from "./fixture-registry";

type FixtureHostApi = {
  list: () => { id: string; file: string }[];
  render: (id: string, theme: FixtureTheme) => void;
};

declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- global Window augmentation requires interface merging
  interface Window {
    __machinaFixtureHost?: FixtureHostApi;
  }
}

const DATA_THEME: Record<FixtureTheme, string> = {
  dark: "slate-dark",
  light: "editorial-light",
  "high-contrast": "high-contrast",
};

function setDocumentTheme(theme: FixtureTheme) {
  applyThemeToElement(document.documentElement, resolveTheme(DATA_THEME[theme]));
}

function setOutcome(state: "pending" | "ready" | "error", error?: string, clip?: string | null) {
  document.documentElement.dataset.fixtureState = state;
  if (error) document.documentElement.dataset.fixtureError = error;
  else delete document.documentElement.dataset.fixtureError;
  if (clip) document.documentElement.dataset.fixtureClip = clip;
  else delete document.documentElement.dataset.fixtureClip;
}

class FixtureErrorBoundary extends Component<
  { onError: (error: Error) => void; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo) {
    this.props.onError(error);
  }

  override render() {
    return this.state.hasError ? null : this.props.children;
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function computePortalClip(frame: HTMLElement): string | null {
  const frameRect = frame.getBoundingClientRect();
  let left = frameRect.left;
  let top = frameRect.top;
  let right = frameRect.right;
  let bottom = frameRect.bottom;
  let expanded = false;

  for (const child of Array.from(document.body.children)) {
    if (child.id === "root") continue;
    const rect = child.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    expanded = true;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }

  if (!expanded) return null;
  const pad = 12;
  const x = Math.max(0, Math.floor(left - pad));
  const y = Math.max(0, Math.floor(top - pad));
  const width = Math.min(window.innerWidth - x, Math.ceil(right - left + pad * 2));
  const height = Math.min(window.innerHeight - y, Math.ceil(bottom - top + pad * 2));
  return JSON.stringify({ x, y, width, height });
}

function FixtureContent({ render }: { render: () => ReactNode }) {
  return <>{render()}</>;
}

function runFixtureSetup(entry: FixtureEntry): string | null {
  try {
    entry.fixture.setup?.();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function FixtureStage({
  entry,
  theme,
  runId,
}: {
  entry: FixtureEntry;
  theme: FixtureTheme;
  runId: number;
}) {
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDocumentTheme(theme);
    let cancelled = false;
    void (async () => {
      try {
        await document.fonts.ready;
        await nextFrame();
        await nextFrame();
        const frame = frameRef.current;
        if (!frame || cancelled) return;
        if (entry.fixture.interact) {
          await entry.fixture.interact(frame);
          await nextFrame();
          await nextFrame();
        }
        if (cancelled) return;
        setOutcome("ready", undefined, computePortalClip(frame));
      } catch (error) {
        if (!cancelled) {
          setOutcome("error", error instanceof Error ? error.message : String(error));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entry, theme, runId]);

  const width = entry.fixture.width ?? 640;

  return (
    <div className="min-h-screen bg-canvas p-4 text-fg">
      <div
        id="component-fixture-frame"
        ref={frameRef}
        className="bg-canvas p-4 text-fg"
        style={{ width }}
      >
        <FixtureErrorBoundary
          key={`${entry.id}:${runId}`}
          onError={(error) => setOutcome("error", error.message)}
        >
          <FixtureContent render={entry.fixture.render} />
        </FixtureErrorBoundary>
      </div>
    </div>
  );
}

function Explorer({
  active,
  setupError,
}: {
  active: FixtureEntry | undefined;
  setupError: string | null;
}) {
  const [selectedTheme, setSelectedTheme] = useState<FixtureTheme>(
    () => readThemeParam() ?? "dark",
  );

  if (active) {
    if (setupError) {
      return (
        <main className="p-6 font-mono text-xs text-error" role="alert">
          Fixture setup failed ({active.id}): {setupError}
        </main>
      );
    }
    return <FixtureStage entry={active} theme={readThemeParam() ?? selectedTheme} runId={0} />;
  }

  return (
    <main className="mx-auto max-w-3xl p-6 text-fg">
      <header className="mb-4 flex items-center justify-between border-b border-line-subtle pb-3">
        <h1 className="text-lg font-semibold">Machina Component Fixtures</h1>
        <div className="flex items-center gap-2">
          {(["dark", "light", "high-contrast"] as const).map((theme) => (
            <button
              key={theme}
              type="button"
              onClick={() => {
                setSelectedTheme(theme);
                setDocumentTheme(theme);
              }}
              className="rounded-sm border border-line-subtle bg-surface px-2.5 py-1 text-xs text-fg hover:bg-elevated"
            >
              {theme}
            </button>
          ))}
        </div>
      </header>
      <ul className="flex flex-col gap-1.5">
        {allFixtures.map((entry) => (
          <li key={entry.id}>
            <a
              href={`/fixtures.html?id=${encodeURIComponent(entry.id)}&theme=${selectedTheme}`}
              className="flex items-center justify-between rounded-sm border border-line-subtle bg-surface px-3 py-2 font-mono text-xs text-fg hover:bg-elevated"
            >
              <span>{entry.id}</span>
              <span className="text-fg-muted">{entry.file}</span>
            </a>
          </li>
        ))}
      </ul>
    </main>
  );
}

function readThemeParam(): FixtureTheme | undefined {
  const value = new URLSearchParams(window.location.search).get("theme");
  if (value === "dark" || value === "light" || value === "high-contrast") return value;
  return undefined;
}

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Missing fixture root element");
const root = createRoot(rootEl);

const params = new URLSearchParams(window.location.search);
if (params.get("worker") === "1") {
  let runId = 0;
  setDocumentTheme("dark");
  window.__machinaFixtureHost = {
    list: () => allFixtures.map(({ id, file }) => ({ id, file })),
    render: (id, theme) => {
      runId += 1;
      setOutcome("pending");
      const entry = findFixture(id);
      if (!entry) {
        setOutcome("error", `Unknown fixture id: ${id}`);
        return;
      }
      setDocumentTheme(theme);
      const setupError = runFixtureSetup(entry);
      if (setupError) {
        setOutcome("error", setupError);
        return;
      }
      root.render(<FixtureStage key={runId} entry={entry} theme={theme} runId={runId} />);
    },
  };
} else {
  setDocumentTheme(readThemeParam() ?? "dark");
  const initialId = params.get("id");
  const active = initialId ? findFixture(initialId) : undefined;
  const setupError = active ? runFixtureSetup(active) : null;
  if (setupError) setOutcome("error", setupError);
  root.render(<Explorer active={active} setupError={setupError} />);
}
