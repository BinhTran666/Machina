import { useId, useState } from "react";

export type DemoSessionStandInProps = {
  worktreeId: string;
  sessionId: string;
  switchHistory?: readonly string[];
  demoLabel?: string;
};

type TimelineEntry = {
  readonly id: string;
  readonly timestamp: string;
  readonly role: string;
  readonly summary: string;
};

const DEMO_TIMELINE: readonly TimelineEntry[] = [
  {
    id: "evt-01",
    timestamp: "09:12",
    role: "Session",
    summary: "Attached stand-in host slot without remounting the session view.",
  },
  {
    id: "evt-02",
    timestamp: "09:14",
    role: "Layout",
    summary: "Checked minimum center pane protection while resizing docked panes.",
  },
  {
    id: "evt-03",
    timestamp: "09:16",
    role: "Navigator",
    summary: "Confirmed composite worktree and session keys distinguish colliding session IDs.",
  },
  {
    id: "evt-04",
    timestamp: "09:19",
    role: "Inspector",
    summary: "Synced branch, changed file count, and execution host metadata to active selection.",
  },
  {
    id: "evt-05",
    timestamp: "09:22",
    role: "Keyboard",
    summary: "Verified arrow keys, Shift steps, Home, End, and Enter on pane resize handles.",
  },
  {
    id: "evt-06",
    timestamp: "09:25",
    role: "Host",
    summary: "Simulated unavailable execution host while keeping last-known context visible.",
  },
  {
    id: "evt-07",
    timestamp: "09:28",
    role: "Scroll",
    summary: "Confirmed center timeline scrolls independently from navigator and inspector panes.",
  },
  {
    id: "evt-08",
    timestamp: "09:31",
    role: "Focus",
    summary: "Checked inset focus rings inside clipped overflow regions.",
  },
  {
    id: "evt-09",
    timestamp: "09:34",
    role: "Overlay",
    summary: "Validated narrow navigator and inspector drawers remain mutually exclusive.",
  },
  {
    id: "evt-10",
    timestamp: "09:37",
    role: "Persistence",
    summary: "Marker input remains intact across collapse, resize, and valid context switches.",
  },
];

function keyedHistoryEntries(entries: readonly string[]) {
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const count = (seen.get(entry) ?? 0) + 1;
    seen.set(entry, count);
    return { key: `${entry}#${count}`, label: entry };
  });
}

export function DemoSessionStandIn({
  worktreeId,
  sessionId,
  switchHistory,
  demoLabel = "Demo",
}: DemoSessionStandInProps) {
  const instanceId = useId();
  const markerId = useId();
  const [mountCount] = useState(1);
  const [marker, setMarker] = useState("");
  const compositeId = `${worktreeId}/${sessionId}`;
  const historyItems = switchHistory ? keyedHistoryEntries(switchHistory) : [];

  return (
    <div
      data-slot="demo-session-stand-in"
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-fg"
    >
      <div
        data-slot="workbench-center-scroll"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overflow-x-hidden p-4"
      >
        <section className="flex flex-col gap-3 rounded-lg border border-line-subtle bg-surface p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted">
              {demoLabel}
            </span>
            <h2 className="text-sm font-semibold text-fg">Interactive Session Stand-In</h2>
            <div className="ml-auto flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
              <span className="inline-flex items-center gap-1 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5">
                Instance
                <span data-slot="standin-instance-id" className="font-mono text-fg">
                  {instanceId}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5">
                Mounts
                <span data-slot="standin-mount-count" className="font-mono text-fg">
                  {mountCount}
                </span>
              </span>
            </div>
          </div>

          <dl className="flex flex-wrap gap-2">
            <div className="flex min-w-36 flex-1 flex-col gap-0.5 rounded-md border border-line-subtle bg-elevated px-3 py-2">
              <dt className="text-xs text-fg-muted">Worktree</dt>
              <dd
                data-slot="standin-worktree-id"
                className="font-mono text-sm font-medium text-fg break-all"
              >
                {worktreeId}
              </dd>
            </div>
            <div className="flex min-w-36 flex-1 flex-col gap-0.5 rounded-md border border-line-subtle bg-elevated px-3 py-2">
              <dt className="text-xs text-fg-muted">Session</dt>
              <dd
                data-slot="standin-session-id"
                className="font-mono text-sm font-medium text-fg break-all"
              >
                {sessionId}
              </dd>
            </div>
            <div className="flex min-w-36 flex-1 flex-col gap-0.5 rounded-md border border-line-subtle bg-elevated px-3 py-2">
              <dt className="text-xs text-fg-muted">Composite key</dt>
              <dd
                data-slot="standin-composite-id"
                className="font-mono text-sm font-medium text-info break-all"
              >
                {compositeId}
              </dd>
            </div>
          </dl>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={markerId} className="text-xs font-medium text-fg">
              Session marker
            </label>
            <p className="text-xs text-fg-muted">
              Typed text stays intact across pane collapse, resize, and valid session switches while
              the workbench keeps this mounted slot alive.
            </p>
            <textarea
              id={markerId}
              aria-label="Session marker"
              rows={3}
              value={marker}
              onChange={(event) => setMarker(event.target.value)}
              placeholder="Type a marker note to verify mount stability…"
              className="w-full resize-y rounded-md border border-line-input bg-editor-surface px-2.5 py-2 font-mono text-xs text-fg placeholder:text-fg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
            />
          </div>

          {historyItems.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <h3 className="text-xs font-medium text-fg-muted">Recent context switches</h3>
              <ul data-slot="standin-switch-history" className="flex flex-wrap gap-1.5">
                {historyItems.map((item) => (
                  <li
                    key={item.key}
                    className="rounded-sm border border-line-subtle bg-elevated px-2 py-0.5 font-mono text-xs text-fg"
                  >
                    {item.label}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-fg-muted">Session timeline</h3>
            <span className="rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs text-fg-muted">
              Demo preview
            </span>
          </div>
          <ol className="flex flex-col gap-2">
            {DEMO_TIMELINE.map((entry) => (
              <li
                key={entry.id}
                className="flex flex-col gap-1 rounded-md border border-line-subtle bg-surface px-3 py-2.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs text-fg-muted">
                  <span className="font-medium text-fg">{entry.role}</span>
                  <span className="font-mono">{entry.timestamp}</span>
                </div>
                <p className="text-xs text-fg-muted">{entry.summary}</p>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  );
}
