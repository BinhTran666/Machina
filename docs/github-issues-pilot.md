# GitHub Issues pilot for Machina

Operating workflow for the first ten implementation issues. Stages 1 and 2 are wired into the repository: upgraded `machina-*` skills, [issue/PR templates](../.github/ISSUE_TEMPLATE/brief.yml), [tracker configuration](../.github/tracker-config.json), offline `spec-check` validation and read-only `gh` discovery commands (`just backlog`, `just next`, `just issue`, `just spec-check`, `just decisions`, `just review`). Automated worker claims and issue mutations remain disabled until the read-only queue proves reliable.

**Acceptance test for the workflow** — Give a fresh coding agent the issue number and a clean checkout. Can it identify the required behavior, the first failing test, the limits of its authority and the evidence needed for completion without reading prior chat?

## 1. Give each fact one home

| Fact | Authoritative location |
| --- | --- |
| Product outcome, cross-cutting constraints and open decisions | Parent issue for multi-slice work. A standalone bug can skip the parent. |
| One independently verifiable change | A maintained issue body using the brief below. Preserve an external reporter's original issue and create a linked implementation issue if needed. |
| Ordering and release scope | Native blocking relationships and a GitHub milestone. Parentage alone says nothing about ordering. |
| Implementation policy, architecture, test commands | Versioned repository files at the worktree revision. Use GitHub issue numbers instead of a parallel ticket numbering scheme. |
| Current work | A single workflow label, assignee and linked PR. GitHub Projects shows these facts as views. |
| Proof | Regression tests and PR evidence tied to a commit, with linked CI runs and native results. |

Keep comments for new evidence, decisions and handoffs. Fold accepted changes back into the maintained brief and increment its revision. If the brief changes during a run, recheck the affected criteria before continuing. Keep previous evidence only where it still applies.

## 2. Use the existing skills as a pipeline

| Step | Lead skill | Exit condition |
| --- | --- | --- |
| Intake | `triage` and `machina-diagnose` | Search for duplicates, inspect existing behavior, reproduce safely or name the missing evidence. Route suspected vulnerabilities privately. |
| Specify | `machina-plan` with `to-spec` and `domain-modeling` | Separate observations, requested outcomes, assumptions and decisions. Give a concrete example and a counterexample for each important rule. |
| Challenge | A second pass in a fresh context | Try to satisfy the written tests with a broken implementation. Tighten any criterion that allows it. Verify the starting symbols and commands. |
| Slice | `to-tickets` | One coherent behavior per issue. Link blockers and preserve parent-level integration tests. A blocked ticket stays out of the dispatch queue. |
| Parallel dispatch | [V3 planning check](parallel-work.md) | Check overlapping tasks together. Record the approved baseline, shared proof and release condition in each affected brief before branching. |
| Implement | `machina-implement` with `tdd` | Confirm the revision and scope, demonstrate the failing behavior, implement and record [scoped checks](development.md#choosing-checks) before committing. |
| Submit | `machina-fire-pr` | Map acceptance evidence, publish the verified branch, tag CodeRabbit and own the [15-minute follow-up](development.md#15-minute-pr-heartbeat) in the same session. |
| Fix feedback | `machina-fix-pr` | Verify findings, push scoped fixes, resolve matching threads when authorized and recheck the new head. |

Use the brief below for all implementation slices. Use paths as revision-specific starting hints and symbols as durable identifiers. Verify before requesting input. Reserve `grill-with-docs` for genuine product decisions or requested interviews.

## 3. The implementation brief

Use this template in a maintainer-controlled issue. Keep intake forms short. An agent can turn a two-sentence bug report into this brief.

```md
## Outcome
Who is affected? Describe the action, the visible result and why it matters.

## Grounding
- Brief revision: 1
- Base commit: <SHA>
- Parent or origin, blockers and integration owner:
- Affected hosts (WIN, WSL, MAC, LNX), including UI and execution host:
- Current behavior, trigger, expected behavior and smallest reproduction:
- Existing symbols and starting paths at the base commit:
- Interfaces, persisted state and compatibility requirements:
- Confirmed requirements and supporting evidence:
- Reversible assumptions and how to check them:
- Unresolved decisions: None

## Boundaries
- In scope and owned by this slice:
- Excluded work and follow-up owner:
- Behavior and compatibility guarantees that must survive:
- Trust boundary, allowed effects and data that must remain private:

## Acceptance
AC1 — Given ... when ... then ... | test or independent observation
AC2 — Given a failure or interruption ... then ... | negative check
AC3 — Existing behavior preserved | regression check

## Verification
- Existing command, test name and expected signal:
- Proposed regression and the defect it must catch before the fix:
- Parent architectural criteria (if applicable, else N/A): named owner, negative case and independent system check
- Host-specific evidence and any unavailable runs:
- Parent integration scenario, owner and release condition:

## Stop conditions
Which observation invalidates the design or requires a new permission? Name the decision owner and the event that allows work to resume.
```

The worker receives a small trusted dispatch record containing repository, issue number, brief revision or digest, base commit and allowed actions. Fetch the current issue body, parents and blockers before dispatch. Verify the revision against a trusted record. A public edit cannot grant execution privileges. If a third-party report changes, re-triage the changed evidence.

Check drafts with `just spec-check <file> --strict-sha` after filling in the base SHA. A pass checks structure, AC IDs, the local commit and paths in the current checkout. Inspect the named paths at the base commit independently. A local draft has no GitHub state or dependency data.

New [issue forms](../.github/ISSUE_TEMPLATE/brief.yml) start in `state:backlog`. A maintainer must vet the author and contents and move the brief to the appropriate state before agents can read it by number. Before proposing `state:ready`, independently challenge the criteria, verify the revision and base, clear outstanding decisions and check native blockers. Use `just issue <N>` for that evidence on vetted issues. Only `state:ready` triggers the validator's blocker and unresolved-decision errors. A passing check alone never authorizes dispatch.

When a child slice implements part of a parent architectural requirement, preserve that criterion in the brief, delegation handoff, review and [PR template](../.github/PULL_REQUEST_TEMPLATE.md) with a **named owner**, **negative case** and **independent system check**. For example, `#18 AC2` and `#27 AC4` require a fifth ACP provider on the production path: a four-name switch or a mock-only fifth provider test cannot satisfy that requirement, nor can testing a built-in provider with fewer capabilities. Keep routine standalone issues lightweight by recording `N/A`.

## 4. Triage and progress

Use one workflow label for each open implementation issue. Treat a missing label as backlog. An allowlisted maintainer creates a linked brief for an external report before dispatch. Moving the original report alone does not grant access. Keep classification, priority and milestone separate. Add a priority label only if it changes ordering.

| State | Meaning and next action |
| --- | --- |
| `state:backlog` | Initial untriaged state (legacy `state:inbox` and unlabeled issues are treated identically). Blocked from coding-agent reads until a maintainer reviews and moves it to a vetted state. |
| `state:waiting` | Name the missing dependency, reporter input or host evidence and the event that resumes work. Prefer the native blocker relationship when another issue owns it. |
| `state:decision` | One owner choice is required. Give options, recommendation, trade-off and affected issues in one message. |
| `state:ready` | Brief passes review and all prerequisites are satisfied. |
| `state:active` | One worker owns the current revision and a branch or worktree. |
| `state:review` | A PR is available with per-criterion evidence. Route failed checks back to its owner. |

Use GitHub's closed state plus its completion reason. An issue closed as a duplicate or declined does not automatically satisfy dependent work. For partial delivery link the issue without a closing keyword. For a complete change use `Closes #N` on a PR targeting the default branch. Close the parent only after its cross-slice acceptance scenario passes.

Create views for **Decisions**, **Ready**, **Active and review**, **Waiting** and **Milestone outcomes**. Show parent and sub-issue progress in the last view. Keep untriaged reports visible in a separate inbox. Count verified behaviors and unresolved host checks alongside closed issue totals.

Start with one dispatcher. A status label is not a lock. Serialize claims, re-read ownership and blockers, and prevent concurrent claims on the same issue or overlapping write scopes. An expired claim prompts inspection of the branch, commits and PR before reassignment. Keep the latest checkpoint concise and replace it only when the state changes.

```text
Issue <number> / brief <revision> / base <sha> / worker <id> / branch <name>
AC1 passed <evidence> | AC2 failing <reproduction> | AC3 pending <reason>
Last verified commit <sha> | next action <one concrete step> | resume when <event>
```

An exception digest should contain decisions, stale claims, failing checks without an owner and blocked release evidence. No routine narration. A worker that lacks a host should record the missing run and continue independent work. After two attempts with no new evidence, record the failed hypotheses and route to diagnosis. Escalate to the owner only for a real decision or permission.

## 5. Worked M0 example

**Parent outcome** — A relaunched desktop reconnects to the original authenticated daemon and an incompatible client cannot start a business operation. The parent requires end-to-end evidence on WIN, WSL, MAC and LNX.

**Candidate child issue** — Reject incompatible protocol versions before dispatch.

**Grounding** — Draft revision 1. In the current bootstrap working tree, `cargo run --locked -q -p machina-daemon -- --version` reports protocol 1. The constant `PROTOCOL_VERSION` lives in `crates/machina-ipc-protocol/src/lib.rs`. The existing `first_shell_payload_remains_readable` test exercises shell information only. The daemon does not yet accept connections. Record a real base SHA containing this code before dispatch.

**Proposed rule** — Compare the peer's version against the local supported version at a testable dispatch boundary. Assume exact equality for this draft. Check the parent compatibility decision before promotion. If version ranges are required, settle negotiation semantics first.

**Scope** — In-process admission decision with a recording handler. No socket, credentials, database access, agent invocation or UI changes. Authentication and on-wire enforcement remain distinct parent requirements.

| ID | Condition and expected outcome | Independent evidence |
| --- | --- | --- |
| AC1 | Compatible protocol 1 reaches the handler once. | A recording handler counts one invocation. |
| AC2 | Unsupported values 0 and 2 return an explicit incompatibility result and cause zero calls. | Assert both the result and an empty call record for each input. |
| AC3 | A rejected attempt leaves a later valid attempt usable. | On one fixture submit 2 then 1. Only the second reaches the handler. |
| AC4 | The existing shell payload still decodes and round-trips. | Run the existing compatibility test unchanged. |

**Challenge** — A handler that writes first and then returns an error would pass a test that checked only the error. AC2 catches that bug. A handler that rejects everything fails AC1. Neither test proves that a real socket authenticates its peer.

**Verification** — Add and run an admission test in the owning crate. First demonstrate an observable failure with an unchecked dispatch. Record each test name and count. Run `cargo test --locked -p machina-ipc-protocol --test contract` for AC4, then `just agent check-diff` before committing. Run `just agent verify` on the integrated wire change. Require native Rust test evidence on Windows, macOS and Linux. Keep the real WSL relay and four-host reconnect scenarios on the parent. Never report a filtered run with zero tests as passing evidence.

**Disposition** — Waiting for a committed bootstrap and a confirmed compatibility rule. This example is a draft, not an existing GitHub issue.

## 6. Roll out in stages

1. Establish a reviewed baseline and canonical repository. For the first milestone use native issue relationships and manual dispatch with the same brief, before enabling automated writes.
2. Pilot a read-only `next` query and a brief checker. Measure incorrect ready classifications, requests for clarification per completed issue, duplicate work and defects missed by green checks.
3. Once the queue is reliable, authorize only the specific mutations needed for claims, labels and a single progress comment. Keep external reports untrusted, PR CI read-only and signing or publishing isolated. Require owner review for changes to trust, destructive behavior, release scope and irreversible data migrations.
4. Revisit the automation after ten issues. Remove fields that never affected a decision and add a regression check for repeated misunderstandings.

GitHub references cover [dependencies](https://docs.github.com/en/rest/issues/issue-dependencies), [sub-issues](https://docs.github.com/en/rest/issues/sub-issues), [progress fields](https://docs.github.com/en/issues/planning-and-tracking-with-projects/understanding-fields/about-parent-issue-and-sub-issue-progress-fields), [issue closure](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue) and [untrusted workflow inputs](https://docs.github.com/en/actions/concepts/security/script-injections).
