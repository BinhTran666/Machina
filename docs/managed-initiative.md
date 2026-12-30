# One manager conversation, concurrent work

M4 design proposal · [Feature brief and acceptance criteria #39](https://github.com/Machina-corp/Machina/issues/39) · [Roadmap](roadmap.md)

A developer asks Machina to integrate two worktrees. A third worker finishes and needs a review. The developer wants to discuss a design question right now. Can they do all three without managing three agent chats?

## The first minute

| Moment | What the developer sees | What Machina does |
| --- | --- | --- |
| Request integration of A and B | One card names both revisions, destination and verification plan. The composer remains available. | Check ownership and authorization. Assemble a local candidate in an isolated worktree. Publishing and merging into the default branch require separate authority. |
| Worker C finishes | A review appears in the activity list. The conversation stays where it was. | Match the report to the current assignment and commit. Start a permitted review once or show the missing approval. A repeated notification updates the same item. |
| Ask about design D | The answer appears in the conversation while integration and review continue. | Keep exploration advisory. If capacity is exhausted, explain what is queued and offer prioritization. A status lookup still works locally. |
| Inspect C | A detail pane shows the finding, affected behavior, test evidence and diff. Its composer targets C. | Keep an independent draft and history for C. A direct worker view remains accessible. |
| Return to D | Restore the original draft, selection, focus and scroll position. | Update earlier cards in place. Never insert raw worker logs into the foreground discussion. |

## Interaction model

**Conversation.** The initiative is the stable entry point. A conversation can outlive individual model sessions. Show the target of a direction before dispatch if multiple activities could match it. A question about a possible change does not modify an approved plan.

**Activity.** The inline card and sidebar refer to the same work. Show target, owner, current step, last observed change, evidence and next action. Distinguish queued, running, paused, blocked, awaiting verification and verified. A worker saying “done” moves work to verification. Separate local verification, external review and merge status. A completion can update an unread indicator without stealing focus.

**Decision.** Explain the consequence, recommendation, alternatives, affected work and what may proceed. Discuss, apply or leave as a draft. Interrupt only for an immediate risk or a finding that invalidates the current discussion. Routine progress and recoverable failures belong in activity details.

## When the conversation changes the work

Suppose A and B relied on snapshot v1. During D the developer proposes v2. Show an impact preview before applying it. On confirmation, identify the checks that must run again, preserve old results as historical evidence and continue C if independent. Never present a late v1 success as a v2 approval. If C also depends on the snapshot contract, include it in the impact preview.

## Continuity and control

The runtime owns observable task status, active attempts, worktree identity, receipts and the link to evidence. The manager interprets intent, evaluates trade-offs and routes work. Workers implement and verify. A status read, pause request or review lookup should not require model inference.

On takeover, confirm the old writer and any automatic resume are stopped before assigning a new writer. Preserve local edits. After an interrupted write, show “Outcome unknown” until a read-only check establishes what happened. If the receipt cannot be recovered, explain the uncertainty and keep retry blocked. Preserve the [host and session boundaries](agent-sessions.md) across restarts.

## Pilot decision

Replay the same interruption sequence with direct chats, a shared activity view and a manager. Count missed decisions, duplicate actions, erroneous acceptance and human interventions alongside supervision time and measured tokens. Treat missing telemetry as unknown. Reject any option that grants stale authority or repeats an uncertain action. Prefer the simpler shared view if conversation adds no observable benefit. The experiment does not commit Machina to a particular model, session length or orchestration service.
