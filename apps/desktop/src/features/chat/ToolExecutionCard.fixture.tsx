import { defineFixture } from "../../component-fixtures/define-fixture";
import { ToolExecutionCard } from "./ToolExecutionCard";
import type { ToolCallRecord } from "./conversation-types";

const BASE_TOOL_CALL: ToolCallRecord = {
  id: "tool_01",
  turnId: "turn_01",
  name: "run_command",
  kind: "command",
  target: "cargo test -p machina-ipc-protocol",
  summary: "Simulated protocol test run inside the active worktree.",
  status: "completed",
  output: [
    "running 4 tests",
    "test codec::roundtrip_session_id ... ok",
    "test codec::rejects_unknown_version ... ok",
    "test events::preserves_turn_order ... ok",
    "test events::isolates_cross_session ... ok",
    "",
    "test result: ok. 4 passed; 0 failed; 0 ignored",
  ].join("\n"),
  durationLabel: "142 ms",
  simulated: true,
};

const ALL_STATUS_CALLS: readonly ToolCallRecord[] = [
  {
    ...BASE_TOOL_CALL,
    id: "tool_pending",
    name: "read_file",
    kind: "read",
    target: "apps/desktop/src/features/chat/conversation-types.ts",
    status: "pending",
    output: "",
    durationLabel: undefined,
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_awaiting",
    name: "run_command",
    kind: "command",
    target: "cargo test -p machina-ipc-protocol",
    status: "awaiting_permission",
    output: "",
    durationLabel: undefined,
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_running",
    name: "search_text",
    kind: "search",
    target: "SecuritySurface",
    status: "running",
    output: "Scanning apps/desktop/src/features/chat...",
    durationLabel: undefined,
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_completed",
    name: "edit_file",
    kind: "edit",
    target: "apps/desktop/src/features/chat/ToolExecutionCard.tsx",
    status: "completed",
    durationLabel: "84 ms",
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_denied",
    name: "run_command",
    kind: "command",
    target: "git push --force origin feature/chat",
    status: "denied",
    durationLabel: undefined,
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_dismissed",
    name: "run_command",
    kind: "command",
    target: "pnpm --filter desktop build",
    status: "dismissed",
    durationLabel: undefined,
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_cancelled",
    name: "search_text",
    kind: "search",
    target: "formatSessionBadge",
    status: "cancelled",
    durationLabel: "210 ms",
  },
  {
    ...BASE_TOOL_CALL,
    id: "tool_failed",
    name: "run_command",
    kind: "command",
    target: "cargo check -p machina-daemon",
    status: "failed",
    durationLabel: "1.4 s",
  },
];

const LONG_OUTPUT_CALL: ToolCallRecord = {
  ...BASE_TOOL_CALL,
  id: "tool_long",
  name: "search_text",
  kind: "search",
  target: "apps/desktop/src/features/chat/really/deeply/nested/module/path/conversation-state.ts",
  summary: "Simulated search returning wide lines and escaped markup characters.",
  output: [
    'apps/desktop/src/features/chat/conversation-types.ts:148: export type AgentEvent = { readonly type: "send_accepted"; readonly session: ChatSessionRef; readonly turnId: string; readonly timestamp: string; };',
    "apps/desktop/src/features/chat/session-identity.ts:14: return JSON.stringify([ref.worktreeId, ref.sessionId]) as SessionKey;",
    'escaped literal: <script>alert("never executed")</script> & <img src=x onerror=alert(1)>',
    "line 04: stdout sample with extra horizontal padding to confirm pre overflow-auto scrolling works cleanly inside narrow cards without pushing layout",
    "line 05: check result ok for session wk_alpha / sess_01JFX9",
    "line 06: check result ok for session wk_beta / sess_02KGA1",
    "line 07: check result ok for session wk_gamma / sess_03MHB2",
    "line 08: check result ok for session wk_delta / sess_04NJC3",
    "line 09: check result ok for session wk_epsilon / sess_05PKD4",
    "line 10: check result ok for session wk_zeta / sess_06QLE5",
    "line 11: check result ok for session wk_eta / sess_07RMF6",
    "line 12: check result ok for session wk_theta / sess_08SNG7",
    "line 13: check result ok for session wk_iota / sess_09TPH8",
    "line 14: check result ok for session wk_kappa / sess_10VQJ9",
    "line 15: simulated output complete.",
  ].join("\n"),
  durationLabel: "312 ms",
};

export const allStatusesCollapsed = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col gap-2">
      {ALL_STATUS_CALLS.map((toolCall) => (
        <ToolExecutionCard key={toolCall.id} toolCall={toolCall} />
      ))}
    </div>
  ),
});

export const expandedCommandOutput = defineFixture({
  width: 640,
  render: () => <ToolExecutionCard toolCall={BASE_TOOL_CALL} defaultExpanded />,
});

export const expandedLongOutput = defineFixture({
  width: 520,
  render: () => <ToolExecutionCard toolCall={LONG_OUTPUT_CALL} defaultExpanded />,
});

export const narrow320Compact = defineFixture({
  width: 320,
  render: () => <ToolExecutionCard toolCall={LONG_OUTPUT_CALL} density="compact" defaultExpanded />,
});

export const focusedTrigger = defineFixture({
  width: 420,
  render: () => <ToolExecutionCard toolCall={BASE_TOOL_CALL} />,
  interact: (frame) => {
    frame.querySelector<HTMLButtonElement>("button")?.focus();
  },
});
