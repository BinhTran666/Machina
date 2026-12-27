import { useState } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import type {
  ChatDensity,
  RetrySource,
  SessionPhase,
  SimulatedModelOption,
  SubmissionNotice,
} from "./conversation-types";
import { isBlankMessage } from "./keyboard-submission";
import { MessageComposer } from "./MessageComposer";
import type { ChatSessionRef } from "./session-identity";

const FIXTURE_SESSION: ChatSessionRef = {
  worktreeId: "wt-machina-ui",
  sessionId: "sess-demo-01",
};

const FIXTURE_MODELS: readonly SimulatedModelOption[] = [
  { id: "machina-demo", label: "Machina Demo", effortLabel: "Standard" },
  { id: "machina-fast", label: "Machina Fast", effortLabel: "Low" },
  { id: "machina-deep", label: "Machina Deep", effortLabel: "High" },
];

const FIXTURE_PROJECT = "Machina";
const FIXTURE_BRANCH = "feat/chat-composer";
const FIXTURE_DISCLOSURE = "Simulated locally — no model calls or file changes.";

const SIX_LINE_DRAFT = [
  "Review the composer layout changes across narrow and wide panes.",
  "Verify that multiline drafts cap height at 144px and scroll internally.",
  "Confirm Enter submits while Shift+Enter inserts a newline.",
  "Check IME composition commits do not trigger premature submission.",
  "Ensure the Send button stays unobstructed below the textarea at 320px.",
  "Report any contrast issues in slate-dark, editorial-light, and high-contrast.",
].join("\n");

const NO_NOTICE: SubmissionNotice = { kind: "none" };
const IDLE_PHASE: SessionPhase = { kind: "idle" };

type FixtureStateProps = {
  readonly initialDraft?: string | undefined;
  readonly initialPhase?: SessionPhase | undefined;
  readonly initialNotice?: SubmissionNotice | undefined;
  readonly density?: ChatDensity | undefined;
  readonly showMeta?: boolean | undefined;
};

function InteractiveComposer({
  initialDraft = "",
  initialPhase = IDLE_PHASE,
  initialNotice = NO_NOTICE,
  density = "comfortable",
  showMeta = true,
}: FixtureStateProps) {
  const [draft, setDraft] = useState(initialDraft);
  const [phase, setPhase] = useState<SessionPhase>(initialPhase);
  const [notice, setNotice] = useState<SubmissionNotice>(initialNotice);
  const [selectedModelId, setSelectedModelId] = useState(FIXTURE_MODELS[0]?.id ?? "");

  function handleRetryKnownFailure(source?: RetrySource | undefined) {
    if (notice.kind !== "known_failure") return;
    const pendingText = source === "original" ? notice.messageText : draft;
    if (source !== "original") {
      setDraft("");
    }
    setNotice(NO_NOTICE);
    setPhase({ kind: "sending", turnId: "t-retry", pendingText });
  }

  function handleRestoreUncertainDraft() {
    if (notice.kind !== "uncertain_delivery") return;
    setDraft(isBlankMessage(draft) ? notice.messageText : `${draft}\n\n${notice.messageText}`);
    setNotice(NO_NOTICE);
  }

  return (
    <MessageComposer
      session={FIXTURE_SESSION}
      draft={draft}
      phase={phase}
      notice={notice}
      density={density}
      models={showMeta ? FIXTURE_MODELS : undefined}
      selectedModelId={showMeta ? selectedModelId : undefined}
      onSelectModel={showMeta ? setSelectedModelId : undefined}
      projectName={showMeta ? FIXTURE_PROJECT : undefined}
      branchName={showMeta ? FIXTURE_BRANCH : undefined}
      simulationDisclosure={showMeta ? FIXTURE_DISCLOSURE : undefined}
      onDraftChange={setDraft}
      onSubmit={() => {
        setDraft("");
        setNotice(NO_NOTICE);
        setPhase({ kind: "completed", turnId: "t-fixture" });
      }}
      onStop={() => {
        setPhase({ kind: "cancelled", turnId: "t1" });
      }}
      onRetryKnownFailure={handleRetryKnownFailure}
      onDismissNotice={() => setNotice(NO_NOTICE)}
      onRestoreUncertainDraft={handleRestoreUncertainDraft}
    />
  );
}

export const emptyDefault = defineFixture({
  width: 720,
  render: () => <InteractiveComposer />,
});

export const multiline320 = defineFixture({
  width: 320,
  render: () => <InteractiveComposer initialDraft={SIX_LINE_DRAFT} />,
});

export const multiline720 = defineFixture({
  width: 720,
  render: () => <InteractiveComposer initialDraft={SIX_LINE_DRAFT} />,
});

export const compact320 = defineFixture({
  width: 320,
  render: () => <InteractiveComposer density="compact" />,
});

export const streamingWithStop = defineFixture({
  width: 390,
  render: () => <InteractiveComposer initialPhase={{ kind: "streaming", turnId: "t1" }} />,
});

export const streaming320 = defineFixture({
  width: 320,
  render: () => <InteractiveComposer initialPhase={{ kind: "streaming", turnId: "t1" }} />,
});

export const waitingForPermission = defineFixture({
  width: 390,
  render: () => (
    <InteractiveComposer
      initialPhase={{ kind: "waiting_for_permission", turnId: "t1", requestId: "r1" }}
    />
  ),
});

export const blankValidationError = defineFixture({
  width: 390,
  render: () => <InteractiveComposer />,
  interact: (frame) => {
    frame.querySelector<HTMLButtonElement>("[data-chat-send]")?.click();
  },
});

export const knownFailureNotice = defineFixture({
  width: 390,
  render: () => (
    <InteractiveComposer
      initialDraft="Summarize the IPC error handling changes in apps/desktop."
      initialPhase={{
        kind: "failed",
        turnId: "t-failed-1",
        reason: "The simulated runtime rejected the request before starting a turn.",
      }}
      initialNotice={{
        kind: "known_failure",
        failedTurnId: "t-failed-1",
        messageText: "Summarize the IPC error handling changes in apps/desktop.",
        reason: "The simulated runtime rejected the request before starting a turn.",
        retryCount: 0,
      }}
    />
  ),
});

export const knownFailureEditedDraft = defineFixture({
  width: 390,
  render: () => (
    <InteractiveComposer
      initialDraft="Summarize the IPC error handling changes and list affected Rust modules."
      initialPhase={{
        kind: "failed",
        turnId: "t-failed-2",
        reason: "The simulated runtime rejected the request before starting a turn.",
      }}
      initialNotice={{
        kind: "known_failure",
        failedTurnId: "t-failed-2",
        messageText: "Summarize the IPC error handling changes in apps/desktop.",
        reason: "The simulated runtime rejected the request before starting a turn.",
        retryCount: 1,
      }}
    />
  ),
});

export const knownFailureBlankDraft = defineFixture({
  width: 390,
  render: () => (
    <InteractiveComposer
      initialDraft=""
      initialPhase={{
        kind: "failed",
        turnId: "t-failed-3",
        reason: "The simulated runtime rejected the request before starting a turn.",
      }}
      initialNotice={{
        kind: "known_failure",
        failedTurnId: "t-failed-3",
        messageText: "Summarize the IPC error handling changes in apps/desktop.",
        reason: "The simulated runtime rejected the request before starting a turn.",
        retryCount: 1,
      }}
    />
  ),
});

export const uncertainDeliveryNotice = defineFixture({
  width: 390,
  render: () => (
    <InteractiveComposer
      initialPhase={{
        kind: "uncertain_delivery",
        turnId: "t-uncertain-1",
        reason: "Connection dropped after dispatch before an acknowledgement arrived.",
      }}
      initialNotice={{
        kind: "uncertain_delivery",
        uncertainTurnId: "t-uncertain-1",
        messageText: "Apply the patch to session-identity.ts and run unit tests.",
        reason: "Connection dropped after dispatch before an acknowledgement arrived.",
      }}
    />
  ),
});

export const uncertainDeliveryWithNewerDraft = defineFixture({
  width: 390,
  render: () => (
    <InteractiveComposer
      initialDraft="Before applying any patch, show me the diff summary first."
      initialPhase={{
        kind: "uncertain_delivery",
        turnId: "t-uncertain-2",
        reason: "Connection dropped after dispatch before an acknowledgement arrived.",
      }}
      initialNotice={{
        kind: "uncertain_delivery",
        uncertainTurnId: "t-uncertain-2",
        messageText: "Apply the patch to session-identity.ts and run unit tests.",
        reason: "Connection dropped after dispatch before an acknowledgement arrived.",
      }}
    />
  ),
});

export const focusedInput = defineFixture({
  width: 390,
  render: () => <InteractiveComposer />,
  interact: (frame) => {
    frame.querySelector<HTMLTextAreaElement>("[data-chat-composer-input]")?.focus();
  },
});
