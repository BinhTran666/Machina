import type { SessionScope } from "../../../bindings/bindings";
import { Button } from "../../../design-system/primitives";
import { INPUT_REQ_1, makeHarnessEvent, PERM_REQ_1, PERM_REQ_2 } from "./live-harness-scopes";
import type { LiveSessionState } from "./live-session-types";
import type { ScriptedHostClient } from "./scripted-host-client";

export type LiveHarnessControlsProps = {
  readonly client: ScriptedHostClient;
  readonly activeScope: SessionScope;
  readonly state: LiveSessionState;
  readonly nextSeq: (scope: SessionScope) => number;
  readonly onDisconnect: () => void;
  readonly onReconnect: () => void;
  readonly onColdRemount: () => void;
  readonly onToggleCommands: () => void;
};

/** Fixture-only toolbar for emitting deterministic host events into LiveChatHarness. */
export function LiveHarnessControls({
  client,
  activeScope,
  state,
  nextSeq,
  onDisconnect,
  onReconnect,
  onColdRemount,
  onToggleCommands,
}: LiveHarnessControlsProps) {
  const latestTurn = state.turns[state.turns.length - 1];
  const emitTurn = (update: unknown) => {
    const turn = state.activeTurn ?? latestTurn?.turn;
    if (!turn) return;
    client.enqueueEvent(
      makeHarnessEvent(activeScope, nextSeq(activeScope), { kind: "turn", turn, update }),
    );
  };

  return (
    <div
      role="toolbar"
      aria-label="Scripted host event controls"
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line-subtle bg-elevated px-2.5 py-1.5"
    >
      <Button
        variant="outline"
        size="xs"
        data-script-reply
        onClick={() => {
          emitTurn({
            kind: "text",
            delta: activeScope.providerId === "fifth" ? "Hello back" : "Streamed response.",
          });
          emitTurn({ kind: "completed", reason: "endTurn" });
        }}
      >
        Emit reply
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-perm
        onClick={() =>
          emitTurn({
            kind: "permissionRequested",
            requestId: PERM_REQ_1,
            toolCallId: "tool-1",
            action: "edit",
            target: "note.txt",
          })
        }
      >
        Permission
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-perm-supersede
        onClick={() =>
          emitTurn({
            kind: "permissionRequested",
            requestId: PERM_REQ_2,
            toolCallId: "tool-2",
            action: "write",
            target: "other.txt",
          })
        }
      >
        Supersede
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-input
        onClick={() =>
          emitTurn({
            kind: "inputRequested",
            requestId: INPUT_REQ_1,
            prompt: "Length?",
            choices: ["Short", "Long"],
          })
        }
      >
        Input
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-tool
        onClick={() =>
          emitTurn({
            kind: "tool",
            toolCallId: "tool-1",
            title: "Inspect note",
            status: "completed",
            output: "ok",
          })
        }
      >
        Tool
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-context
        onClick={() => emitTurn({ kind: "context", used: 42, limit: 100 })}
      >
        Context
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-gap
        onClick={() => {
          const turn = state.activeTurn ?? latestTurn?.turn;
          if (!turn) return;
          client.enqueueEvent(
            makeHarnessEvent(activeScope, nextSeq(activeScope) + 2, {
              kind: "turn",
              turn,
              update: { kind: "text", delta: "GAP" },
            }),
          );
        }}
      >
        Seq gap
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-fail
        onClick={() => emitTurn({ kind: "failed", error: "unavailable" })}
      >
        Fail
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-cancel
        onClick={() => emitTurn({ kind: "completed", reason: "cancelled" })}
      >
        Cancel
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-uncertain
        onClick={() => emitTurn({ kind: "delivery", state: "unconfirmed" })}
      >
        Uncertain
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-not-sent
        onClick={() => emitTurn({ kind: "delivery", state: "notSent" })}
      >
        Not sent
      </Button>
      <Button
        variant="outline"
        size="xs"
        data-script-late
        onClick={() => {
          const sealed = state.turns.find((t) => t.sealed);
          if (!sealed) return;
          client.enqueueEvent(
            makeHarnessEvent(activeScope, nextSeq(activeScope), {
              kind: "turn",
              turn: sealed.turn,
              update: { kind: "text", delta: "LATE" },
            }),
          );
        }}
      >
        Late chunk
      </Button>
      <Button variant="outline" size="xs" data-script-disconnect onClick={onDisconnect}>
        Disconnect
      </Button>
      <Button variant="outline" size="xs" data-script-reconnect onClick={onReconnect}>
        Reconnect a2
      </Button>
      <Button variant="outline" size="xs" data-script-remount onClick={onColdRemount}>
        Cold remount
      </Button>
      <Button variant="ghost" size="xs" data-script-toggle-cmds onClick={onToggleCommands}>
        Log
      </Button>
    </div>
  );
}
