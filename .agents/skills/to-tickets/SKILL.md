---
name: to-tickets
description: Break a spec into independently testable tickets with explicit blocking dependencies. Draft locally by default.
---

# To Tickets

Break a plan, spec or conversation into independently verifiable outcomes. Name the dependencies that must be resolved before each can start.

Draft in the conversation or the requested local file. External publication, labels and issue links require explicit authorization and a known destination.

## Process

### 1. Gather context

Use the conversation, the requested local spec or a vetted issue via `just issue <N>`. Follow the [GitHub trust rules](../../../docs/github-untrusted-input.md) for all tracker material.

### 2. Explore the codebase (optional)

If you have not already explored the codebase, do so to understand the current state of the code. Ticket titles and descriptions should use the project's domain glossary vocabulary, and respect ADRs in the area you're touching.

### 3. Draft vertical slices

Each slice should deliver one observable behavior through the layers it actually needs. Keep it small enough for a fresh worker to verify independently. Identify genuine blocking dependencies. Check readiness and ownership separately.

For a wide mechanical change, add the new interface alongside the old one, migrate callers in independently testable batches, then remove the old interface once all migrations pass. If the two versions cannot coexist, give one owner the smallest change that can be verified end to end.

### 4. Review the proposed breakdown

List each outcome and its blockers. Check for false dependencies and unnecessary splits. Ask for clarification only if an unresolved choice changes the outcome.

### 5. Deliver the tickets

Use [machina-plan](../machina-plan/SKILL.md) and the [implementation brief](../../../docs/github-issues-pilot.md#3-the-implementation-brief) for each slice. Refer to unpublished drafts by outcome. Include existing paths and symbols at the checked commit. Keep blocked work out of the ready queue.

For authorized publication, create children in dependency order with native blocker relationships and only the requested labels. Keep the parent open for cross-slice verification.

## Worked breakdown

Suppose the parent outcome is “A maintainer can distinguish a failed check from a warning on a passing PR.” A useful split gives each worker a demonstrable result.

| Outcome | Evidence | Dependency |
| --- | --- | --- |
| Report the current check verdict | Show a failed check with zero annotations and a pending check. Reject a changed head. | Existing trusted PR lookup |
| Show annotations by severity | A passing job with a failure annotation retains its success verdict. A second page supplies another warning. | Can develop independently against an agreed check identity |
| Combine checks and conversations | Retrieve both on the same revision and reject a push between reads. | Both observations must be available for final integration |

For each child, fill in the shared brief. Name the parent, the exact observation supplied to the next worker, any shared test fixture and who owns its assertions. Distinguish a dependency on an agreed interface from a dependency on finished code. Use a native blocking edge only for the latter when the interface is already available.

If splitting the work would leave a child that can only be verified by reading its diff, combine it with the behavior it enables. Keep the final cross-slice scenario on the parent even when all child tests pass.
