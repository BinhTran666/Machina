import type { PreviewScript } from "./presentation-scripts";

export const LEGACY_DEMO_SCRIPTS: Readonly<Record<string, PreviewScript>> = {
  "oak/main": {
    agent: "Workbench agent",
    time: "2:46 PM",
    dot: "bg-positive",
    prompt: "Align the desktop shell chrome with the lifted sidebar and hairline divider.",
    intro:
      "Updated shell surfaces and header geometry so the navigator reads as a lifted rail beside the canvas.",
    heading: "Updated modules",
    steps: [
      ["WorkspaceHeader.tsx", "40px bar with rounded active tab pill"],
      ["PaneResizeHandle.tsx", "transparent left seam, divider on right"],
      ["Workbench.tsx", "keeps center slot mounted across tiers"],
    ],
    file: "apps/desktop/src/workbench/WorkspaceHeader.tsx",
    stats: [2, 2],
    diff: [
      " export function WorkspaceHeader(props) {",
      '-  return <header className="h-11 bg-surface px-2">',
      '+  return <header className="h-10 bg-canvas px-2">',
      '+    <span className="h-7 rounded-md bg-tab-active px-2.5">',
      '-    <span className="font-mono text-xs">',
    ],
    followUp: "Does narrow 320px still avoid horizontal scroll?",
    reply:
      "Yes. Host, branch, and title chips hide progressively via container queries while the active pill truncates.",
    replyTime: "2:47 PM",
  },
  "oak/review": {
    agent: "Token audit",
    time: "2:39 PM",
    dot: "bg-info",
    prompt: "Check focus rings and semantic status colors across the shell chrome.",
    intro:
      "Separated needs-review from waiting amber and neutral primary actions using the info token.",
    heading: "Review findings",
    steps: [
      ["tokens.css", "verified info, warning, and focus-ring contrast"],
      ["WorkbenchStatusViews.tsx", "inset focus ring on modal drawers"],
    ],
    file: "apps/desktop/src/workbench/WorkspaceHeader.tsx",
    stats: [2, 2],
    diff: [
      '   "needs-review": {',
      '-    dotClass: "bg-accent",',
      '-    textClass: "text-accent",',
      '+    dotClass: "bg-info",',
      '+    textClass: "text-info",',
      "   },",
    ],
    followUp: "Are any raw hex or palette classes left inside workbench?",
    reply: "None reported. Every surface, hairline divider, and diff line uses semantic tokens.",
    replyTime: "2:40 PM",
  },
  "pine/main": {
    agent: "Relay agent",
    time: "2:44 PM",
    dot: "bg-warning",
    prompt: "Why does the WSL relay drop frames after sleeping the host for five minutes?",
    intro:
      "Handshake retry reused an expired sequence cursor after socket close. Resetting it restores ordered delivery.",
    heading: "Root cause & fix",
    steps: [
      ["session.rs", "invalidates stale cursor before re-handshake"],
      ["handshake.rs", "caps backoff delay and logs attempt count"],
    ],
    file: "crates/machina-wsl-relay/src/session.rs",
    stats: [2, 1],
    diff: [
      " fn begin_reconnect(state: &mut RelayState) {",
      "-    state.connect_existing_cursor();",
      "+    state.last_ack = None;",
      "+    state.send_handshake();",
      " }",
    ],
    followUp: "Will pending output pause cleanly if the relay disappears?",
    reply:
      "Yes. Center and inspector panes switch together to the host-unavailable view until retry completes.",
    replyTime: "2:45 PM",
  },
  "cedar/protocol-audit": {
    agent: "Protocol check",
    time: "2:25 PM",
    dot: "bg-fg-muted",
    prompt: "Verify reconnect envelope fields against compatibility fixture v1.",
    intro:
      "Mandatory v1 fields stay unchanged; backoff diagnostics stays optional with a safe decode default.",
    heading: "Compatibility notes",
    steps: [
      ["reconnect.rs", "marks diagnostics optional with serde default"],
      ["transport.rs", "omits empty diagnostics on legacy frames"],
    ],
    file: "crates/machina-ipc-protocol/src/reconnect.rs",
    stats: [2, 1],
    diff: [
      " pub struct ReconnectEnvelope {",
      "     pub session_id: String,",
      "-    pub backoff_ms: u64,",
      "+    #[serde(default)]",
      "+    pub backoff_ms: Option<u64>,",
    ],
    followUp: "Does the long branch name truncate inside the header chip?",
    reply:
      "Yes. Container rules cap the branch pill and preserve the full branch in its title attribute.",
    replyTime: "2:26 PM",
  },
  "birch/verify": {
    agent: "Suite runner",
    time: "2:42 PM",
    dot: "bg-error",
    prompt: "Investigate the schema mismatch reported by the Linux compatibility suite.",
    intro:
      "One fixture sent protocol version 2 against a v1 decoder assertion. Aligning the fixture resolves it.",
    heading: "Resolution",
    steps: [["compat_v1.json", "restores expected envelope version field"]],
    file: "fixtures/ipc/compat_v1.json",
    stats: [1, 1],
    diff: [
      " {",
      '-  "protocolVersion": 2,',
      '+  "protocolVersion": 1,',
      '   "channel": "session"',
      " }",
    ],
    followUp: "Are any other hosts affected?",
    reply: "Only the Linux compatibility fixture used version 2; runtime decoders remain intact.",
    replyTime: "2:43 PM",
  },
};
