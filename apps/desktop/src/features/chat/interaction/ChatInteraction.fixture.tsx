import type { RequestId, SubmissionId, TurnId, TurnRef } from "../../../bindings/bindings";
import { defineFixture } from "../../../component-fixtures/define-fixture";
import { selection } from "../session-codec";
import { decodeCommandFrame, decodeEventFrame } from "../session-frames";
import { EMPTY_CAPABILITIES } from "./live-session-errors";
import {
  FIFTH_SCOPE,
  FULL_LIVE_CAPS,
  LiveChatHarness,
  WIN_SCOPE,
  WSL_SCOPE,
} from "./LiveChatHarness";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture creates valid wire TurnRef
const T1: TurnRef = { turnId: "t1" as TurnId, submissionId: "s1" as SubmissionId };
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture creates valid wire RequestId
const REQ_PERM: RequestId = "r-perm-seed" as RequestId;

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 20);
  });

export const InteractiveLiveSessions = defineFixture({
  width: 770,
  render: () => <LiveChatHarness showControls />,
});

export const Surroundings320 = defineFixture({
  width: 320,
  render: () => <LiveChatHarness initialSession={WSL_SCOPE} heightClass="h-[540px]" />,
});

export const Surroundings390 = defineFixture({
  width: 390,
  render: () => <LiveChatHarness initialSession={WSL_SCOPE} heightClass="h-[540px]" />,
});

export const Surroundings720 = defineFixture({
  width: 720,
  render: () => <LiveChatHarness initialSession={WIN_SCOPE} heightClass="h-[540px]" />,
});

export const StaleAndPausedQueue390 = defineFixture({
  width: 390,
  render: () => (
    <LiveChatHarness
      initialSession={WSL_SCOPE}
      heightClass="h-[700px]"
      onReady={async ({ client, controller }) => {
        await flush();
        controller.setDraft(WSL_SCOPE, "Primary edit awaiting confirmation");
        await controller.submitDraft(WSL_SCOPE);
        const submitted = client
          .getRecordedCommands()
          .find((c) => c.command.kind === "submit" && c.scope.host.kind === "wsl");
        const turn = submitted?.command.kind === "submit" ? submitted.command.turn : T1;
        controller.setDraft(WSL_SCOPE, "Follow-up one: run focused tests");
        await controller.queueFollowUp(WSL_SCOPE);
        controller.setDraft(WSL_SCOPE, "Follow-up two: summarize diff");
        await controller.queueFollowUp(WSL_SCOPE);
        client.enqueueEvent(
          decodeEventFrame({
            protocolVersion: 1,
            scope: WSL_SCOPE,
            sequence: 2,
            event: { kind: "turn", turn, update: { kind: "failed", error: "unavailable" } },
          }),
        );
        await flush();
        client.enqueueEvent(
          decodeEventFrame({
            protocolVersion: 1,
            scope: WSL_SCOPE,
            sequence: 5,
            event: { kind: "turn", turn, update: { kind: "text", delta: "GAP" } },
          }),
        );
        client.setSnapshot(WSL_SCOPE, {
          scope: WSL_SCOPE,
          resumeAfter: 5,
          capabilities: FULL_LIVE_CAPS,
          model: selection({ modelId: "local-fast", effort: "low" }),
          records: [
            ...(submitted ? [{ kind: "intent" as const, frame: submitted }] : []),
            {
              kind: "event",
              frame: decodeEventFrame({
                protocolVersion: 1,
                scope: WSL_SCOPE,
                sequence: 2,
                event: { kind: "turn", turn, update: { kind: "failed", error: "unavailable" } },
              }),
            },
          ],
        });
        controller.setDraft(WSL_SCOPE, "Restored unsent follow-up draft");
      }}
    />
  ),
});

export const FifthProviderMinimal390 = defineFixture({
  width: 390,
  render: () => (
    <LiveChatHarness
      initialSession={FIFTH_SCOPE}
      heightClass="h-[540px]"
      onSeed={(client) => {
        client.setSnapshot(FIFTH_SCOPE, {
          scope: FIFTH_SCOPE,
          resumeAfter: 3,
          capabilities: EMPTY_CAPABILITIES,
          records: [
            {
              kind: "intent",
              frame: decodeCommandFrame({
                protocolVersion: 1,
                scope: FIFTH_SCOPE,
                command: {
                  kind: "submit",
                  turn: T1,
                  mode: "send",
                  text: "Hello",
                  attachments: [],
                },
              }),
            },
            {
              kind: "event",
              frame: decodeEventFrame({
                protocolVersion: 1,
                scope: FIFTH_SCOPE,
                sequence: 2,
                event: {
                  kind: "turn",
                  turn: T1,
                  update: { kind: "text", delta: "Hello back" },
                },
              }),
            },
            {
              kind: "event",
              frame: decodeEventFrame({
                protocolVersion: 1,
                scope: FIFTH_SCOPE,
                sequence: 3,
                event: {
                  kind: "turn",
                  turn: T1,
                  update: { kind: "completed", reason: "endTurn" },
                },
              }),
            },
          ],
        });
      }}
    />
  ),
});

export const PendingApprovalAndInput390 = defineFixture({
  width: 390,
  render: () => (
    <LiveChatHarness
      initialSession={WIN_SCOPE}
      heightClass="h-[620px]"
      onReady={async ({ client, controller }) => {
        await flush();
        controller.setDraft(WIN_SCOPE, "Apply edit to note.txt and verify output");
        await controller.submitDraft(WIN_SCOPE);
        const submitted = client
          .getRecordedCommands()
          .find((c) => c.command.kind === "submit" && c.scope.host.kind === "windows");
        const turn = submitted?.command.kind === "submit" ? submitted.command.turn : T1;
        client.enqueueEvent(
          decodeEventFrame({
            protocolVersion: 1,
            scope: WIN_SCOPE,
            sequence: 2,
            event: {
              kind: "turn",
              turn,
              update: {
                kind: "tool",
                toolCallId: "tool-1",
                title: "Inspect file",
                status: "completed",
                output: "ok",
              },
            },
          }),
        );
        client.enqueueEvent(
          decodeEventFrame({
            protocolVersion: 1,
            scope: WIN_SCOPE,
            sequence: 3,
            event: {
              kind: "turn",
              turn,
              update: {
                kind: "permissionRequested",
                requestId: REQ_PERM,
                toolCallId: "tool-2",
                action: "edit",
                target: "note.txt",
              },
            },
          }),
        );
      }}
    />
  ),
});

export const ColdRestoredSnapshot390 = defineFixture({
  width: 390,
  render: () => (
    <LiveChatHarness
      initialSession={WIN_SCOPE}
      heightClass="h-[560px]"
      onSeed={(client) => {
        client.setSnapshot(WIN_SCOPE, {
          scope: WIN_SCOPE,
          resumeAfter: 3,
          capabilities: FULL_LIVE_CAPS,
          draft: "Restored draft after cold restart",
          records: [
            {
              kind: "intent",
              frame: decodeCommandFrame({
                protocolVersion: 1,
                scope: WIN_SCOPE,
                command: {
                  kind: "submit",
                  turn: T1,
                  mode: "send",
                  text: "Apply pending edit",
                  attachments: [],
                },
              }),
            },
            {
              kind: "event",
              frame: decodeEventFrame({
                protocolVersion: 1,
                scope: WIN_SCOPE,
                sequence: 2,
                event: {
                  kind: "turn",
                  turn: T1,
                  update: {
                    kind: "permissionRequested",
                    requestId: REQ_PERM,
                    toolCallId: "tool-seed",
                    action: "edit",
                    target: "note.txt",
                  },
                },
              }),
            },
            {
              kind: "event",
              frame: decodeEventFrame({
                protocolVersion: 1,
                scope: WIN_SCOPE,
                sequence: 3,
                event: {
                  kind: "turn",
                  turn: T1,
                  update: { kind: "completed", reason: "endTurn" },
                },
              }),
            },
          ],
        });
      }}
    />
  ),
});
