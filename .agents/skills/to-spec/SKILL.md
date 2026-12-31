---
name: to-spec
description: Turn a discussion into a testable project specification. Draft locally by default.
---

Synthesize the current discussion and codebase evidence. Ask only about unresolved choices that materially change the outcome.

Draft in the conversation or the requested local file. External publication, labels and issue links require explicit authorization and a known destination.

## Process

1. Explore the repo to understand the current state of the codebase, if you haven't already. Use the project's domain glossary vocabulary throughout the spec, and respect any ADRs in the area you're touching.

2. Identify a public boundary that can demonstrate the outcome and its failure cases. Prefer existing interfaces and record any assumptions.

3. Draft the [Machina implementation brief](../../../docs/github-issues-pilot.md#3-the-implementation-brief) using [machina-plan](../machina-plan/SKILL.md). Explain the user problem, desired behavior, boundary decisions, affected hosts and failure cases. Include verifiable symbols and starting paths at the base commit. Record consequential design choices in [decisions](../../../docs/decisions/README.md).

## Turning a discussion into a brief

Start with a concrete incident. Who was doing what, under which conditions, and what observation would convince them the problem is fixed? For a feature, describe the current workaround and the decision the user can make once it ships. Include a counterexample that should keep behaving as it does today.

Trace the behavior from the caller to the owner of the state change. Describe the inputs, result, error semantics and any persistent effects. If an interface changes, explain how an older client, stored record or interrupted operation behaves. Name the interface and the checked revision so a worker can find it again. Leave internal implementation choices open unless a constraint depends on them.

For each acceptance criterion, name the independent observation that could disprove it. A success response cannot prove that a denied write never reached the driver. In that case, count driver calls as well. Identify what a local test can prove and which scenario still needs a real host.

Before delivery, check that an implementer can distinguish confirmed requirements from assumptions and recognize when to stop. Put unresolved choices in Grounding. Keep the parent responsible for scenarios that require several child changes.
