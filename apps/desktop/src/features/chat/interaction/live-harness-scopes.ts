import type {
  AttachmentId,
  Capabilities,
  EventFrame,
  ModelOption,
  RequestId,
  SessionScope,
} from "../../../bindings/bindings";
import type { SessionPhase, SubmissionNotice } from "../conversation-types";
import { decodeSessionScope } from "../session-codec";
import { decodeEventFrame } from "../session-frames";
import type { ComposerAttachmentOption, LiveSessionState } from "./live-session-types";

export const FULL_LIVE_CAPS: Capabilities = {
  resume: true,
  queue: true,
  steer: true,
  permissions: true,
  input: true,
  attachments: true,
  mcp: true,
  modelSelection: true,
  effort: true,
  plans: true,
  context: true,
  childWork: true,
};

const BASE = {
  worktreeId: "Oak/a",
  providerId: "sample",
  profileId: 7,
  sessionId: "main",
  attemptId: "a1",
};

export const WIN_SCOPE = decodeSessionScope({ ...BASE, host: { kind: "windows" } });
export const WSL_SCOPE = decodeSessionScope({ ...BASE, host: { kind: "wsl", distro: "Ubuntu" } });
export const WSL_A2_SCOPE = decodeSessionScope({ ...WSL_SCOPE, attemptId: "a2" });
export const FIFTH_SCOPE = decodeSessionScope({
  host: { kind: "windows" },
  worktreeId: "Oak/a",
  providerId: "fifth",
  profileId: 1,
  sessionId: "main",
  attemptId: "a1",
});

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid AttachmentId literals
export const NOTE_ATTACHMENT = "note.txt" as AttachmentId;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid AttachmentId literals
export const SPEC_ATTACHMENT = "spec.md" as AttachmentId;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid RequestId literal
export const PERM_REQ_1 = "r-perm-1" as RequestId;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid RequestId literal
export const PERM_REQ_2 = "r-perm-2" as RequestId;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid RequestId literal
export const INPUT_REQ_1 = "r-input-1" as RequestId;

export const SAMPLE_MODELS: readonly ModelOption[] = [
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid ModelId literals
  { modelId: "local-fast" as ModelOption["modelId"], efforts: ["low", "high"] },
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture declares valid ModelId literals
  { modelId: "local-deep" as ModelOption["modelId"], efforts: ["medium", "high"] },
];

export const SAMPLE_ATTACHMENTS: readonly ComposerAttachmentOption[] = [
  { id: NOTE_ATTACHMENT, label: "note.txt" },
  { id: SPEC_ATTACHMENT, label: "spec.md" },
];

export const HARNESS_SESSIONS: readonly {
  readonly id: string;
  readonly label: string;
  readonly scope: SessionScope;
}[] = [
  { id: "windows", label: "Windows · Oak/a", scope: WIN_SCOPE },
  { id: "wsl", label: "WSL Ubuntu · Oak/a", scope: WSL_SCOPE },
  { id: "fifth", label: "Fifth · minimal", scope: FIFTH_SCOPE },
];

export function makeHarnessEvent(
  scope: SessionScope,
  sequence: number,
  event: unknown,
): EventFrame {
  return decodeEventFrame({ protocolVersion: 1, scope, sequence, event });
}

export function mapComposerPhase(state: LiveSessionState): SessionPhase {
  if (state.activeTurn) {
    const turn = state.turns.find((t) => t.turn.turnId === state.activeTurn?.turnId);
    if (state.pending) {
      return {
        kind: "waiting_for_permission",
        turnId: state.activeTurn.turnId,
        requestId: state.pending.request.requestId,
      };
    }
    if (turn?.status === "submitting") {
      return { kind: "sending", turnId: state.activeTurn.turnId, pendingText: turn.prompt };
    }
    return { kind: "streaming", turnId: state.activeTurn.turnId };
  }
  if (state.notice.kind === "known_failure") {
    return { kind: "failed", turnId: state.notice.failedTurnId, reason: state.notice.reason };
  }
  if (state.notice.kind === "uncertain_delivery") {
    return {
      kind: "uncertain_delivery",
      turnId: state.notice.uncertainTurnId,
      reason: state.notice.reason,
    };
  }
  if (state.notice.kind === "cancelled") {
    return { kind: "cancelled", turnId: state.notice.turnId };
  }
  return { kind: "idle" };
}

export function mapComposerNotice(state: LiveSessionState): SubmissionNotice {
  if (state.notice.kind === "known_failure") {
    return {
      kind: "known_failure",
      failedTurnId: state.notice.failedTurnId,
      messageText: state.notice.messageText,
      reason: state.notice.reason,
      retryCount: state.notice.retryCount,
    };
  }
  if (state.notice.kind === "uncertain_delivery") {
    return {
      kind: "uncertain_delivery",
      uncertainTurnId: state.notice.uncertainTurnId,
      messageText: state.notice.messageText,
      reason: state.notice.reason,
    };
  }
  return { kind: "none" };
}
