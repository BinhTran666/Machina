import { Unplug } from "lucide-react";
import { useState } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { Button } from "../../design-system/primitives";
import { ChatDemo } from "./ChatDemo";
import { ChatSessionProvider } from "./ChatSessionProvider";
import {
  type ChatSessionRef,
  formatSessionBadge,
  isSameSession,
  toSessionKey,
} from "./session-identity";

const OAK_MAIN: ChatSessionRef = { worktreeId: "oak", sessionId: "main" };
const PINE_MAIN: ChatSessionRef = { worktreeId: "pine", sessionId: "main" };
const UPPER_OAK_MAIN: ChatSessionRef = { worktreeId: "Oak", sessionId: "main" };
const PINE_HOST_SESSIONS: readonly ChatSessionRef[] = [PINE_MAIN];
const NO_UNAVAILABLE_SESSIONS: readonly ChatSessionRef[] = [];
const PINE_DISCONNECT_REASON = "Simulated pine host disconnected before send confirmation arrived.";

const HARNESS_SESSIONS: readonly {
  readonly ref: ChatSessionRef;
  readonly attr: string;
}[] = [
  { ref: OAK_MAIN, attr: "oak/main" },
  { ref: PINE_MAIN, attr: "pine/main" },
  { ref: UPPER_OAK_MAIN, attr: "Oak/main" },
];

function HostLossRecoveryHarness() {
  const [selected, setSelected] = useState<ChatSessionRef>(PINE_MAIN);
  const [pineHostLost, setPineHostLost] = useState(false);

  const selectedIsPine = isSameSession(selected, PINE_MAIN);
  const pineUnavailable = pineHostLost && selectedIsPine;

  return (
    <ChatSessionProvider
      unavailableSessions={pineHostLost ? PINE_HOST_SESSIONS : NO_UNAVAILABLE_SESSIONS}
      unavailableReason={PINE_DISCONNECT_REASON}
    >
      <div className="flex h-[740px] flex-col overflow-hidden rounded-lg border border-line bg-canvas">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-elevated px-3 py-2">
          <div
            role="group"
            aria-label="Session switcher"
            className="flex flex-wrap items-center gap-1.5"
          >
            {HARNESS_SESSIONS.map(({ ref, attr }) => {
              const active = isSameSession(selected, ref);
              return (
                <Button
                  key={toSessionKey(ref)}
                  variant={active ? "secondary" : "ghost"}
                  size="xs"
                  aria-pressed={active}
                  data-host-session={attr}
                  onClick={() => setSelected(ref)}
                >
                  {formatSessionBadge(ref)}
                </Button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="destructive"
              size="xs"
              disabled={pineHostLost}
              data-host-simulate-loss
              onClick={() => setPineHostLost(true)}
            >
              Simulate pine host loss
            </Button>
            <Button
              variant="outline"
              size="xs"
              disabled={!pineHostLost}
              data-host-restore
              onClick={() => setPineHostLost(false)}
            >
              Restore pine host
            </Button>
          </div>
        </div>

        <div className="min-h-0 flex-1">
          {pineUnavailable ? (
            <div
              role="status"
              aria-live="polite"
              data-host-unavailable
              className="flex h-full flex-col items-center justify-center gap-3 bg-surface px-6 text-center"
            >
              <Unplug aria-hidden className="size-6 text-warning" />
              <div className="max-w-md space-y-1.5">
                <h2 className="text-sm font-semibold text-fg">pine / main host disconnected</h2>
                <p className="text-xs leading-relaxed text-fg-muted">
                  The simulated pine host became unavailable and its active turns were halted and
                  sealed regardless of which pane was visible. Restoring connectivity will not
                  resume, grant, or resend interrupted turns. Drafts and transcript history remain
                  preserved in the session provider above this slot.
                </p>
              </div>
            </div>
          ) : (
            <ChatDemo
              worktreeId={selected.worktreeId}
              sessionId={selected.sessionId}
              showScenarioControls
            />
          )}
        </div>
      </div>
    </ChatSessionProvider>
  );
}

export const HostLossRecovery = defineFixture({
  width: 770,
  render: () => <HostLossRecoveryHarness />,
});
