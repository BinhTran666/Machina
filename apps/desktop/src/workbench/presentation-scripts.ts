import { LEGACY_DEMO_SCRIPTS } from "./presentation-demo-scripts";

export type PreviewScript = {
  readonly agent: string;
  readonly time: string;
  readonly dot: string;
  readonly prompt: string;
  readonly intro: string;
  readonly heading: string;
  readonly steps: readonly (readonly [code: string, note: string])[];
  readonly file: string;
  readonly stats: readonly [add: number, del: number];
  readonly diff: readonly string[];
  readonly followUp?: string;
  readonly reply?: string;
  readonly replyTime?: string;
};

const PRESENTATION_SCRIPTS: Readonly<Record<string, PreviewScript>> = {
  "main/main": {
    agent: "Machina assistant",
    time: "2:48 PM",
    dot: "bg-positive",
    prompt: "Align the workbench frame, tabs, and right source control view.",
    intro:
      "Updated surface elevation, tab sizing, and right-panel spacing so all three panes read as distinct layers.",
    heading: "Recommended next steps",
    steps: [
      ["ActivityRail.tsx", "40px neutral rail aligned with search"],
      ["SessionTabStrip.tsx", "compact tabs with active pill highlight"],
      ["Workbench.tsx", "bounded flex slot keeps composer pinned"],
      ["layout-model.ts", "preserves 300px center minimum on shrink"],
    ],
    file: "apps/desktop/src/workbench/Workbench.tsx",
    stats: [2, 1],
    diff: [
      " {resolved.kind === 'ready' ? (",
      "-  <div data-slot='workbench-session-slot'>",
      "+  <div className='flex h-full min-h-0 flex-1 flex-col'>",
      "+    {renderSession(resolved.key)}",
      "   </div>",
    ],
  },
  "main/token-review": {
    agent: "Token review",
    time: "2:41 PM",
    dot: "bg-info",
    prompt: "Verify contrast for muted text and active session pills across Orca Dark.",
    intro:
      "Audited foreground pairs across the rail, worktree navigator, active tab pill, and diff rows.",
    heading: "Audit checklist",
    steps: [
      ["bg-tab-active", "pairs with text-fg for crisp active tab contrast"],
      ["bg-chat-composer", "subtle elevation above bg-chat-canvas"],
      ["text-git-modified", "highlights modified paths without raw palette classes"],
    ],
    file: "apps/desktop/src/workbench/SessionTabStrip.tsx",
    stats: [2, 2],
    diff: [
      " const tabClass = isActive",
      '-  ? "bg-tab-active text-fg-muted"',
      '-  : "text-fg-muted";',
      '+  ? "bg-tab-active font-medium text-fg"',
      '+  : "text-fg-muted hover:bg-elevated hover:text-fg";',
    ],
    followUp: "Are there any hardcoded colors left in workbench components?",
    reply: "No raw hex or palette utilities remain; every surface maps to semantic CSS tokens.",
    replyTime: "2:42 PM",
  },
  "main/shell-audit": {
    agent: "Shell check",
    time: "2:33 PM",
    dot: "bg-fg-muted",
    prompt: "Check landmark labels and toggle button uniqueness in both header modes.",
    intro:
      "Confirmed each mode exposes exactly one navigator toggle and one inspector toggle at all breakpoints.",
    heading: "Accessibility checks",
    steps: [
      ["tabs mode", "renders toggles in docked sidebars or collapses into strip"],
      ["summary mode", "keeps both toggles inside WorkspaceHeader"],
      ["OverlayDrawer", "traps focus and restores opener on Escape"],
    ],
    file: "apps/desktop/src/workbench/Workbench.tsx",
    stats: [3, 1],
    diff: [
      " const showStripNavToggle =",
      '-  headerMode === "tabs";',
      '+  headerMode === "tabs" && !showDockedNavigator;',
      "+const showStripInspToggle =",
      '+  headerMode === "tabs" && !showDockedInspector;',
    ],
    followUp: "Does narrow 320px avoid horizontal scrolling?",
    reply: "Yes. The activity rail hides on narrow widths and the tab strip truncates cleanly.",
    replyTime: "2:34 PM",
  },
  "agent-task-1/layout": {
    agent: "Layout worker",
    time: "2:45 PM",
    dot: "bg-warning",
    prompt: "Prevent side-pane resizes from drifting after the window shrinks below 1000px.",
    intro:
      "Updated resize handlers to start from the effective visible width rather than the unclipped saved width.",
    heading: "Changes applied",
    steps: [
      ["resolveEffectivePaneWidths", "shrinks excess above minimums first"],
      ["resizeNavigatorBy", "accepts chromeWidth for accurate budget math"],
      ["PaneResizeHandle", "displays effective max bounds via aria-valuemax"],
    ],
    file: "apps/desktop/src/workbench/layout-model.ts",
    stats: [3, 1],
    diff: [
      " export function resizeNavigatorBy(state, deltaPx, containerWidth, chromeWidth = 0) {",
      "-  const next = clampNavigatorWidth(state.navigatorWidth + deltaPx, containerWidth);",
      "+  const effective = resolveEffectivePaneWidths(state, containerWidth, chromeWidth);",
      "+  const baseWidth = effective.navigatorWidth;",
      "+  const next = clampNavigatorWidth(baseWidth + deltaPx, availableForPanes, opposing);",
    ],
  },
  "agent-task-2/chat": {
    agent: "Transcript worker",
    time: "2:43 PM",
    dot: "bg-positive",
    prompt: "Ensure long message streams scroll independently above the pinned composer.",
    intro:
      "Replaced outer scroll wrapping on ready sessions with a bounded flex column so only the transcript scrolls.",
    heading: "Verification notes",
    steps: [
      ["workbench-session-slot", "uses h-full min-h-0 flex-1 overflow-hidden"],
      ["workbench-center-scroll", "lives directly on the transcript container"],
    ],
    file: "apps/desktop/src/workbench/PresentationSessionPreview.tsx",
    stats: [2, 1],
    diff: [
      ' <div data-slot="presentation-session-preview" className="flex h-full min-h-0 flex-col">',
      '-  <div className="px-6 py-6">',
      '+  <div data-slot="workbench-center-scroll" className="min-h-0 flex-1 overflow-y-auto">',
      "+    {/* transcript messages */}",
    ],
    followUp: "Does the Send button stay visible during tall transcripts?",
    reply: "Yes. The floating composer is shrink-0 outside the scrolling region.",
    replyTime: "2:44 PM",
  },
  "chore-deps/deps": {
    agent: "Dependency check",
    time: "2:18 PM",
    dot: "bg-fg-muted",
    prompt: "Confirm icon imports and formatter versions stay aligned across workspace packages.",
    intro:
      "Checked desktop lucide-react exports and confirmed no extra dependencies were introduced for this pass.",
    heading: "Summary",
    steps: [
      ["lucide-react", "reused existing icon set for rail and composer controls"],
      ["oxlint", "zero raw-color or restyle violations across new files"],
    ],
    file: "apps/desktop/package.json",
    stats: [1, 1],
    diff: [
      '   "dependencies": {',
      '-    "lucide-react": "^0.460.0",',
      '+    "lucide-react": "^0.460.0",',
      "   }",
    ],
    followUp: "Do we need any new packages for the tab strip?",
    reply: "No. Everything uses native buttons, container queries, and shared primitives.",
    replyTime: "2:19 PM",
  },
  "studio-main/e2e": {
    agent: "Suite runner",
    time: "2:12 PM",
    dot: "bg-positive",
    prompt: "Run visual captures across wide, medium, and narrow fixture breakpoints.",
    intro:
      "Prepared deterministic headless screenshots covering Orca Dark, Slate, Light, and High Contrast.",
    heading: "Captured fixtures",
    steps: [
      ["OrcaPresentation", "1300px shell matching three-column proportions"],
      ["OrcaPresentationChanged", "modified files visible in source control panel"],
      ["Width320", "drawer opens cleanly with zero horizontal overflow"],
    ],
    file: "apps/desktop/src/workbench/Workbench.fixture.tsx",
    stats: [2, 0],
    diff: [
      "+export const OrcaPresentation = defineFixture({",
      "+  width: 1300,",
      "   render: () => <StaticWorkbenchStage headerMode='tabs' />,",
      " });",
    ],
    followUp: "Are all captures headless without stealing desktop focus?",
    reply: "Yes. Fixture runs execute purely inside headless Chromium.",
    replyTime: "2:13 PM",
  },
};

export function resolvePreviewScript(worktreeId: string, sessionId: string): PreviewScript {
  const composite = `${worktreeId}/${sessionId}`;
  return (
    PRESENTATION_SCRIPTS[composite] ??
    LEGACY_DEMO_SCRIPTS[composite] ?? {
      agent: "Session preview",
      time: "2:30 PM",
      dot: "bg-fg-muted",
      prompt: `Summarize the active state for ${worktreeId} / ${sessionId}.`,
      intro:
        "Preview of layout proportions, typography, and diff styling without a live agent transport.",
      heading: "Context summary",
      steps: [
        [composite, "composite worktree and session key"],
        ["tokens.css", "semantic surface tokens"],
      ],
      file: `src/${composite}.ts`,
      stats: [2, 1],
      diff: [
        " export function describeSelection(key) {",
        "-  return key.sessionId;",
        "+  return `${key.worktreeId}/${key.sessionId}`;",
        "+  // Keeps colliding session IDs distinct.",
        " }",
      ],
      followUp: "Where does real agent chat live?",
      reply:
        "Live prompts, streaming turns, and tool approvals are owned by a separate workstream.",
      replyTime: "2:31 PM",
    }
  );
}
