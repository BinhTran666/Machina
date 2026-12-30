import { defineFixture } from "../../../component-fixtures/define-fixture";
import { LiveToolCard } from "./LiveToolCard";
import type { ProjectedToolCall } from "./transcript-projection";
import {
  fixtureToolId,
  LONG_OUTPUT_TEXT,
  LONG_PARSED_DIFF,
  SAMPLE_TOOL_CALL,
} from "./transcript-samples.fixture";

const INTERLEAVED_TOOLS: readonly ProjectedToolCall[] = [
  {
    toolCallId: fixtureToolId("tc-pending"),
    title: "Run check",
    status: "pending",
    output: "",
    diffs: [],
  },
  {
    toolCallId: fixtureToolId("tc-running"),
    title: "Run check",
    status: "running",
    output: "Checking files...",
    diffs: [],
  },
  {
    toolCallId: fixtureToolId("tc-completed"),
    title: "Run check",
    status: "completed",
    output: "ok",
    diffs: [],
  },
  {
    toolCallId: fixtureToolId("tc-denied"),
    title: "Run check",
    status: "denied",
    output: "Denied by user",
    diffs: [],
  },
  {
    toolCallId: fixtureToolId("tc-failed"),
    title: "Run check",
    status: "failed",
    output: "Exit code 1",
    diffs: [],
  },
  {
    toolCallId: fixtureToolId("tc-cancelled"),
    title: "Run check",
    status: "cancelled",
    output: "Stopped",
    diffs: [],
  },
];

export const interleavedStatuses = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col gap-2">
      {INTERLEAVED_TOOLS.map((tool) => (
        <LiveToolCard key={tool.toolCallId} tool={tool} />
      ))}
    </div>
  ),
});

export const expandedWithDiff = defineFixture({
  width: 640,
  render: () => (
    <LiveToolCard
      tool={{
        ...SAMPLE_TOOL_CALL,
        output: "Applied edit preview.",
        diffs: [LONG_PARSED_DIFF],
      }}
      defaultExpanded
    />
  ),
});

export const expandedLongOutput = defineFixture({
  width: 520,
  render: () => (
    <LiveToolCard
      tool={{
        ...SAMPLE_TOOL_CALL,
        output: LONG_OUTPUT_TEXT,
        diffs: [],
      }}
      defaultExpanded
    />
  ),
});

export const narrow320Compact = defineFixture({
  width: 320,
  render: () => <LiveToolCard tool={SAMPLE_TOOL_CALL} density="compact" defaultExpanded />,
});
