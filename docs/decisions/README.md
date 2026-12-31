# Architecture decision records

Store consequential Machina architectural and protocol decisions here as numbered files (`0001-short-title.md`).

Use the next available number. Choose Proposed, Accepted or Superseded as the status. Keep the rationale understandable without reading issue history. Link the implementation brief for transient tasks.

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
