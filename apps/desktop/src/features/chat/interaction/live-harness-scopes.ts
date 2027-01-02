import type {
  AttachmentId,
  Capabilities,
  EventFrame,
  ModelOption,
  RequestId,
  SessionScope,
} from "../../../bindings/bindings";
import { decodeSessionScope } from "../session-codec";
import { decodeEventFrame } from "../session-frames";
import type { ComposerAttachmentOption } from "./live-session-types";

export {
  mapLiveComposerNotice as mapComposerNotice,
  mapLiveComposerPhase as mapComposerPhase,
} from "./live-composer-mapping";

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
