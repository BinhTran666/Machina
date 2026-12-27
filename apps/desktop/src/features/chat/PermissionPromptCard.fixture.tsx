import type { CSSProperties } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { PermissionPromptCard } from "./PermissionPromptCard";
import type { PermissionDecision, PermissionRequest } from "./conversation-types";

type ThemeOverrideStyle = CSSProperties & Record<`--${string}`, string>;

const DECOY_THEME: ThemeOverrideStyle = {
  "--surface": "oklch(0.65 0.25 330)",
  "--accent": "oklch(0.85 0.25 140)",
  "--fg": "oklch(0.2 0.1 260)",
};

const BASE_REQUEST: PermissionRequest = {
  requestId: "perm_01JFX9K2M4",
  turnId: "turn_04",
  toolCallId: "tool_09",
  session: {
    worktreeId: "feat/chat-surface",
    sessionId: "sess_01JFX9",
  },
  action: "Run workspace test command",
  target: "crates/machina-ipc-protocol",
  rationale:
    "Simulated request to run protocol unit tests before reporting completion. Nothing is executed in this demo.",
  commandPreview: "cargo test -p machina-ipc-protocol -- --nocapture",
  simulated: true,
  resolution: { status: "pending" },
};

const LONG_TARGET_REQUEST: PermissionRequest = {
  ...BASE_REQUEST,
  requestId: "perm_01JFX9NARROW8821",
  target: "apps/desktop/src/features/chat/very/long/nested/directory/conversation-reducer.test.mjs",
  commandPreview:
    "node --test apps/desktop/src/features/chat/conversation-reducer.test.mjs --test-name-pattern=cross-session",
};

const RESOLVED_DENIED_REQUEST: PermissionRequest = {
  ...BASE_REQUEST,
  requestId: "perm_01JFX9DENY07",
  resolution: {
    status: "denied",
    decidedAt: "2026-12-27T10:42:18Z",
  },
};

function handleDecide(_requestId: string, _decision: PermissionDecision): void {
  // Fixture preview does not execute decisions.
}

export const pendingApproval = defineFixture({
  width: 520,
  render: () => <PermissionPromptCard request={BASE_REQUEST} onDecide={handleDecide} />,
});

export const narrow320 = defineFixture({
  width: 320,
  render: () => <PermissionPromptCard request={LONG_TARGET_REQUEST} onDecide={handleDecide} />,
});

export const resistsThemeOverride = defineFixture({
  width: 480,
  render: () => (
    <div
      className="flex flex-col gap-3 rounded-lg border border-line-subtle p-3"
      style={DECOY_THEME}
    >
      <div className="rounded-sm bg-surface p-2 text-xs text-fg">
        Parent theme override (outside SecuritySurface)
      </div>
      <PermissionPromptCard request={BASE_REQUEST} onDecide={handleDecide} />
    </div>
  ),
});

export const focusedDeny = defineFixture({
  width: 420,
  render: () => <PermissionPromptCard request={BASE_REQUEST} onDecide={handleDecide} />,
  interact: (frame) => {
    frame.querySelector<HTMLButtonElement>("[data-chat-permission-deny]")?.focus();
  },
});

export const resolvedDenied = defineFixture({
  width: 480,
  render: () => <PermissionPromptCard request={RESOLVED_DENIED_REQUEST} onDecide={handleDecide} />,
});
