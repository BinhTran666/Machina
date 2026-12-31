import type { CSSProperties } from "react";
import { defineFixture } from "../../../component-fixtures/define-fixture";
import type { ChatView } from "../session-contract";
import { LiveInputCard } from "./LiveInputCard";
import {
  FULL_CAPABILITIES,
  MULTI_FIELD_SPEC,
  noopReply,
  RICH_SCOPE,
  SAMPLE_INPUT_REQUEST,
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
  pending: SAMPLE_INPUT_REQUEST,
  error: null,
  onReply: noopReply,
};

export const choiceAndNote = defineFixture({
  width: 520,
  render: () => (
    <LiveInputCard
      view={BASE_VIEW}
      turn={SAMPLE_INPUT_REQUEST.turn}
      request={SAMPLE_INPUT_REQUEST.request}
      actionable
    />
  ),
});

export const multiFieldForm = defineFixture({
  width: 520,
  render: () => (
    <LiveInputCard
      view={BASE_VIEW}
      turn={SAMPLE_INPUT_REQUEST.turn}
      request={SAMPLE_INPUT_REQUEST.request}
      fields={MULTI_FIELD_SPEC}
      actionable
    />
  ),
});

export const narrow320 = defineFixture({
  width: 320,
  render: () => (
    <LiveInputCard
      view={BASE_VIEW}
      turn={SAMPLE_INPUT_REQUEST.turn}
      request={SAMPLE_INPUT_REQUEST.request}
      fields={MULTI_FIELD_SPEC}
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
      <LiveInputCard
        view={BASE_VIEW}
        turn={SAMPLE_INPUT_REQUEST.turn}
        request={SAMPLE_INPUT_REQUEST.request}
        fields={MULTI_FIELD_SPEC}
        actionable
      />
    </div>
  ),
});
