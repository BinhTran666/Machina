import type { CSSProperties } from "react";
import { defineFixture } from "../../../component-fixtures/define-fixture";
import type { ChatView } from "../session-contract";
import { LivePermissionCard } from "./LivePermissionCard";
import {
  FULL_CAPABILITIES,
  noopReply,
  RICH_SCOPE,
  SAMPLE_PERMISSION_REQUEST,
} from "./transcript-samples.fixture";

type ThemeOverrideStyle = CSSProperties & Record<`--${string}`, string>;

const DECOY_THEME: ThemeOverrideStyle = {
  "--surface": "oklch(0.65 0.25 330)",
  "--accent": "oklch(0.85 0.25 140)",
  "--fg": "oklch(0.2 0.1 260)",
};

const BASE_VIEW: ChatView = {
  scope: RICH_SCOPE,
  capabilities: FULL_CAPABILITIES,
  model: null,
  turns: [],
  draft: "",
  pending: SAMPLE_PERMISSION_REQUEST,
  error: null,
  onReply: noopReply,
};

export const pendingApproval = defineFixture({
  width: 520,
  render: () => (
    <LivePermissionCard
      view={BASE_VIEW}
      turn={SAMPLE_PERMISSION_REQUEST.turn}
      request={SAMPLE_PERMISSION_REQUEST.request}
      actionable
    />
  ),
});

export const narrow320 = defineFixture({
  width: 320,
  render: () => (
    <LivePermissionCard
      view={BASE_VIEW}
      turn={SAMPLE_PERMISSION_REQUEST.turn}
      request={SAMPLE_PERMISSION_REQUEST.request}
      actionable
      density="compact"
    />
  ),
});

export const resistsThemeOverride = defineFixture({
  width: 480,
  render: () => (
    <div
      className="flex flex-col gap-3 rounded-lg border border-line-subtle p-3"
      style={DECOY_THEME}
    >
      <div className="rounded-sm bg-surface p-2 text-xs text-fg">
        Decoy theme outside SecuritySurface
      </div>
      <LivePermissionCard
        view={BASE_VIEW}
        turn={SAMPLE_PERMISSION_REQUEST.turn}
        request={SAMPLE_PERMISSION_REQUEST.request}
        actionable
      />
    </div>
  ),
});

export const focusedAllow = defineFixture({
  width: 480,
  render: () => (
    <LivePermissionCard
      view={BASE_VIEW}
      turn={SAMPLE_PERMISSION_REQUEST.turn}
      request={SAMPLE_PERMISSION_REQUEST.request}
      actionable
    />
  ),
  interact: (frame) => {
    frame.querySelector<HTMLButtonElement>("[data-transcript-permission-allow]")?.focus();
  },
});

export const invalidatedHostLoss = defineFixture({
  width: 480,
  render: () => (
    <LivePermissionCard
      view={{ ...BASE_VIEW, error: "interrupted" }}
      turn={SAMPLE_PERMISSION_REQUEST.turn}
      request={SAMPLE_PERMISSION_REQUEST.request}
      actionable={false}
      invalidReason="The session was interrupted before completion."
    />
  ),
});
