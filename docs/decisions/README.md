# Architecture decision records

Store consequential Machina architectural and protocol decisions here as numbered files (`0001-short-title.md`).

Use the next available number. Choose Proposed, Accepted or Superseded as the status. Keep the rationale understandable without reading issue history. Link the implementation brief for transient tasks.

## Pre-decision HTML brief (for human review)

Before committing to an architecture choice that is expensive to reverse, the Manager prepares a compact, self-contained, local HTML comparison from [decision-brief.template.html](decision-brief.template.html) (see worked ACP example [acp-provider-registration.html](examples/acp-provider-registration.html)).

- **Proposal only:** an HTML decision brief presents one decision question, a recommendation, trade-offs, cost of reversal, change amplification/risk, initial scope, expected next change, stable boundaries, non-goals and a falsifiable verification plan. It never presumes approval.
- **Local and non-intrusive:** private drafts live under `.local/manger/`, make zero network requests and never auto-launch browsers or steal focus (external auto-opening skills such as `charlie947/show-me` are intentionally omitted).
- **Durable record after approval:** once the human chooses a direction, record the accepted decision and rationale in a numbered ADR below and reuse it from `.local/manger/<run-id>.md` on resume. Skip the HTML brief for routine, easily reversible work.

## Template

```md
# <Decision in one sentence>

Status: Proposed
Related brief and prior decisions:

## Context
What observed failure or constraint forces a decision? Which behavior must remain compatible? Describe relevant differences between the UI and execution hosts on WIN, WSL, MAC and LNX.

## Decision
Which component owns the operation? What invariant must hold across failure, interruption and recovery? Explain why this approach meets the constraint.

## Alternatives considered
For each viable alternative, explain its advantage and the specific cost or risk that ruled it out.

## Consequences and verification
What becomes simpler, what becomes harder, and which tests or native observations could reveal a broken assumption?
```

## When a decision changes

Link the replacement record to its predecessor. Once accepted, mark the older decision Superseded and link forward. Preserve the original rationale so a future reader can tell which constraint changed.

## Example

Choosing the execution host as the sole owner of dispatch intent affects storage, reconnection and duplicate prevention. Explain why the desktop cannot infer delivery from a lost connection, how the journal handles ambiguity and what a disconnect test must observe. A routine function rename belongs in the change history.
