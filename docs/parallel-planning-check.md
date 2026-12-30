# Can these worktrees proceed independently?

Review the proposed split in a fresh, read-only session. Use the parent outcome, acceptance criteria, task briefs and pinned code. Do not edit, publish, assign or dispatch. Report the strongest evidence both for and against a split.

## 0. Triage first

Confirm brief revisions and baseline SHAs. Inspect cited files plus one direct hop to the caller, enforcement point and nearest test. Stop there. If a brief omits paths, request the smallest missing anchor. Cite `path:symbol@SHA` for existing behavior and conflicts. Reuse evidence IDs. Label proposed behavior `PROPOSED` and missing proof `UNVERIFIED`.

If an essential boundary is still unclear, mark only that interaction `BLOCKER – EVIDENCE` with the exact lookup needed. Continue independent decisions. If tasks demonstrably share no identity, authority, state transition, host boundary, recovery or external effect and file overlap is mechanical, **stop here**. Return the baseline, independence evidence, one regression per task and a merge owner per overlapping file.

Otherwise return only these sections for interacting tasks.

## 1. Outcome and red line

- What must the developer observe?
- What concrete failure blocks delivery?

## 2. Shared rules

| Rule or effect | Evidence | ID creator | Allowed mutation and boundary | What survives interruption |
| --- | --- | --- | --- | --- |

## 3. Proof scenarios

Give a short success trace and an interrupted trace with exact state, call counts and forbidden effects. Then test the strongest plausible disagreement.

1. What does A do, and which local assertion or stub lets it pass?
2. What does B do, and why does its local check pass?
3. In what order do they interact, and which combined observation violates the rule?

Tag the catching assertion `EXISTING (path:test@SHA)` or `NEEDS WAVE 0`. If existing proof excludes the failure, say so. Recommend **combine** or **sequence** for a conflict only when the trace identifies a concrete mechanism supported by evidence. Record speculation without a hold. Missing evidence and unresolved human decisions have separate labels.

## 4. Coverage and blockers

| Scenario | One accountable owner | First failing test | Integrated check with real components |
| --- | --- | --- | --- |

For each dispatch constraint, name affected tasks and original reason. Use `BLOCKER – CONTRADICTION`, `BLOCKER – EVIDENCE` or `BLOCKER – DEV DECISION`. Mark reversible gaps `ASSUMPTION` and proceed.

## 5. Interaction decisions

| Tasks | Semantic or mechanical overlap | Combine, sequence, parallelize or ask | Trace reference or file owner |
| --- | --- | --- | --- |

Name one merge owner per shared file. For large combined work, give passing checkpoints for sequential sessions under one owner.

## 6. Dispatch plan for this run only

- **Wave 0** — Existing tested SHA or minimal shared files, owner and reference-pass / deliberately-wrong rejection check. Mark future SHAs `PENDING`.
- **Wave 1** — Safe now vs. unlocked by Wave 0. Give each task its starting SHA or `WAVE 0`, exact read-only paths, specific test target and any runtime collision.
- **Release gates** — One proof, commit or human answer per hold.
- **Earliest integration** — Owner, candidate order and first trace from section 3.

Omit standing Git and reporting procedures.
