import { MessageSquare, ShieldAlert } from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { Button, SecuritySurface } from "../../../design-system/primitives";
import type { ChatReply, ChatView } from "../session-contract";
import "./chat-interaction.css";
import { formatHostLabel, formatStopReason } from "./live-session-errors";
import type { LiveSessionState, LiveTurnState } from "./live-session-types";

const TURN_STATUS_LABEL: Readonly<Record<LiveTurnState["status"], string>> = {
  submitting: "Sending",
  queued: "Queued",
  streaming: "Streaming",
  waiting_for_permission: "Awaiting approval",
  waiting_for_input: "Awaiting input",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  uncertain_delivery: "Uncertain",
};

function formatStatusLabel(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
}

function PendingRequestCard({
  pending,
  scope,
  onReply,
}: {
  readonly pending: NonNullable<ChatView["pending"]>;
  readonly scope: ChatView["scope"];
  readonly onReply: (reply: ChatReply) => void;
}) {
  const [answer, setAnswer] = useState(
    pending.request.kind === "inputRequested" ? (pending.request.choices[0] ?? "") : "",
  );
  const { request, turn } = pending;

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && request.kind === "permissionRequested") {
      event.preventDefault();
      onReply({
        scope,
        command: {
          kind: "permission",
          turn,
          requestId: request.requestId,
          decision: "dismiss",
        },
      });
    }
  };

  return (
    <div className="shrink-0 border-t border-line-subtle bg-canvas px-3 pt-2 pb-2">
      <SecuritySurface>
        <section
          role="region"
          aria-label={
            request.kind === "permissionRequested" ? "Permission required" : "Input requested"
          }
          data-live-pending-request={request.requestId}
          onKeyDown={handleKeyDown}
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-line p-3 text-xs shadow-xs"
        >
          <div className="flex items-center gap-2">
            <ShieldAlert aria-hidden className="size-4 shrink-0 text-warning" />
            <h3 className="m-0 min-w-0 flex-1 font-semibold text-fg">
              {request.kind === "permissionRequested" ? "Approval required" : "Input requested"}
            </h3>
            <span className="shrink-0 font-mono text-fg-muted">{formatHostLabel(scope.host)}</span>
          </div>
          {request.kind === "permissionRequested" ? (
            <>
              <p className="m-0 break-words text-fg">
                <span className="font-medium">{request.action}</span> —{" "}
                <span className="font-mono text-fg-muted">{request.target}</span>
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  data-live-permission-dismiss
                  onClick={() =>
                    onReply({
                      scope,
                      command: {
                        kind: "permission",
                        turn,
                        requestId: request.requestId,
                        decision: "dismiss",
                      },
                    })
                  }
                >
                  Dismiss
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-live-permission-deny
                  onClick={() =>
                    onReply({
                      scope,
                      command: {
                        kind: "permission",
                        turn,
                        requestId: request.requestId,
                        decision: "deny",
                      },
                    })
                  }
                >
                  Deny
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  data-live-permission-allow
                  onClick={() =>
                    onReply({
                      scope,
                      command: {
                        kind: "permission",
                        turn,
                        requestId: request.requestId,
                        decision: "allowOnce",
                      },
                    })
                  }
                >
                  Allow once
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="m-0 break-words text-fg">{request.prompt}</p>
              {request.choices.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {request.choices.map((choice) => (
                    <Button
                      key={choice}
                      variant={answer === choice ? "secondary" : "outline"}
                      size="xs"
                      aria-pressed={answer === choice}
                      data-live-input-choice={choice}
                      onClick={() => setAnswer(choice)}
                    >
                      {choice}
                    </Button>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <input
                  type="text"
                  aria-label="Response input"
                  data-live-input-field
                  value={answer}
                  onChange={(event) => setAnswer(event.target.value)}
                  className="min-w-0 flex-1 rounded-sm border border-line bg-canvas px-2 py-1 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                />
                <Button
                  variant="default"
                  size="sm"
                  data-live-input-submit
                  onClick={() =>
                    onReply({
                      scope,
                      command: {
                        kind: "input",
                        turn,
                        requestId: request.requestId,
                        answer,
                      },
                    })
                  }
                >
                  Submit answer
                </Button>
              </div>
            </>
          )}
        </section>
      </SecuritySurface>
    </div>
  );
}

export type LiveTranscriptViewProps = {
  readonly view: ChatView;
  readonly state: LiveSessionState;
  readonly onReply: (reply: ChatReply) => void;
};

/** Minimal live ChatView renderer for interaction fixtures and E2E harnesses. */
export function LiveTranscriptView({ view, state, onReply }: LiveTranscriptViewProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        role="log"
        tabIndex={0}
        data-live-transcript
        aria-label={`Live transcript for ${formatHostLabel(view.scope.host)} ${view.scope.worktreeId}/${view.scope.sessionId}`}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring"
      >
        {state.turns.length === 0 ? (
          <div
            data-live-empty
            className="mx-auto flex flex-1 flex-col items-center justify-center gap-2 text-center text-fg-muted"
          >
            <MessageSquare aria-hidden className="size-5" />
            <p className="m-0">No turns yet for {view.scope.providerId}.</p>
          </div>
        ) : (
          state.turns.map((turn) => {
            const statusText = TURN_STATUS_LABEL[turn.status];
            const stopText = turn.stopReason ? formatStopReason(turn.stopReason) : null;
            return (
              <article
                key={turn.turn.turnId}
                data-live-turn={turn.turn.turnId}
                data-live-turn-status={turn.status}
                data-live-delivery={turn.delivery}
                className="flex min-w-0 flex-col gap-1.5 rounded-md border border-line-subtle bg-surface p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-fg break-words">
                    {turn.prompt || "(no prompt)"}
                  </span>
                  <span className="chat-live-status-pill shrink-0 px-1.5 py-0.5 text-fg-muted">
                    {statusText}
                    {stopText && stopText !== statusText ? ` · ${stopText}` : ""}
                  </span>
                </div>
                {turn.attachments.length > 0 ? (
                  <p className="m-0 font-mono text-fg-muted">
                    Attachments: {turn.attachments.join(", ")}
                  </p>
                ) : null}
                {turn.text ? (
                  <p
                    data-live-turn-text={turn.turn.turnId}
                    className="m-0 whitespace-pre-wrap break-words text-fg"
                  >
                    {turn.text}
                  </p>
                ) : null}
                {turn.tools.map((tool) => (
                  <div
                    key={tool.toolCallId}
                    data-live-tool-id={tool.toolCallId}
                    data-live-tool-status={tool.status}
                    className="chat-live-receipt-row flex flex-wrap items-center justify-between gap-2 px-2 py-1"
                  >
                    <span className="font-medium text-fg">{tool.title}</span>
                    <span className="text-fg-muted">{formatStatusLabel(tool.status)}</span>
                  </div>
                ))}
                {turn.receipts.map((receipt) => (
                  <div
                    key={`${receipt.requestId}:${receipt.status}`}
                    data-live-receipt-id={receipt.requestId}
                    data-live-receipt-status={receipt.status}
                    data-live-receipt-answer={receipt.answer ?? ""}
                    className="chat-live-receipt-row flex flex-wrap items-center justify-between gap-2 px-2 py-1"
                  >
                    <span className="min-w-0 truncate font-medium text-fg" title={receipt.summary}>
                      {receipt.summary}
                    </span>
                    <span className="shrink-0 text-fg-muted">
                      {formatStatusLabel(receipt.status)}
                      {receipt.answer ? `: ${receipt.answer}` : ""}
                    </span>
                  </div>
                ))}
              </article>
            );
          })
        )}
      </div>
      {view.pending ? (
        <PendingRequestCard
          key={view.pending.request.requestId}
          pending={view.pending}
          scope={view.scope}
          onReply={onReply}
        />
      ) : null}
    </div>
  );
}
