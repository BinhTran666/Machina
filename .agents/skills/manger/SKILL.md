---
name: manger
description: Coordinate a Machina objective through Orca workers in separate worktrees. Use for /manger, $manger, or a request to manage a Machina initiative, resume its workers or review their progress.
---

# Machina Manager

Treat the request after `/manger` as the objective. Own planning, delegation, supervision, review and local integration within that scope. Keep the same role across follow-ups. If you received an Orca worker assignment with Task and Dispatch IDs, follow that assignment and report back without starting another manager.

## Establish the scope

- **Status, discussion or no objective** — Read current evidence and answer directly. If there is no current initiative, ask for the objective. Leave assignments and approvals unchanged.
- **Plan only** — Use [machina-plan](../machina-plan/SKILL.md) and return a local plan. Do not dispatch implementers.
- **Execute or continue** — Apply the planning steps below to direct requests and tracked work. Reuse verified decisions on resume. Handle routine engineering choices yourself. Ask the user only for a consequential product, trust or architecture choice or missing authority, with your recommendation, explicit consequences and what can continue.

## Protect human attention and architecture decisions

Keep architecture, security/trust boundaries, public IPC compatibility, irreversible migrations, release scope and publication/merge authority with the **human**. Keep scoped engineering decisions, slicing, review and answering worker questions from existing briefs/decisions/code evidence with the **Manager**. Keep routine implementation and focused tests with **workers**.

| Decision class | Example | Manager behavior |
| --- | --- | --- |
| **Routine engineering** (reversible, within approved brief) | A worker asks which helper module owns a local diff filter or whether to extract a pure helper inside `scripts/ci/` while keeping existing contracts and tests intact. | Answer directly from the approved brief and codebase evidence. Do not create a decision page or interrupt the human. |
| **Consequential architecture** (hard to reverse, changes boundaries or parent guarantees) | A slice hits an unresolved choice between today's four hardcoded ACP providers, a trusted host-local N+1 registry, or live hot swapping (`#18 AC2` / `#27 AC4`). | Hold **only** dependent work before it starts. Keep independent work moving. Give the human one compact local HTML decision brief from [decision-brief.template.html](../../../docs/decisions/decision-brief.template.html) (see worked example [acp-provider-registration.html](../../../docs/decisions/examples/acp-provider-registration.html)). |

- **Recommendation is never approval.** Present one decision question, the recommended option, alternatives, trade-offs, cost of reversal, change amplification/risk, initial scope, expected next change, stable boundaries, non-goals and a falsifiable verification plan (where architectural tests belong and who owns independent proof). Never proceed on held dependent work until the human decides.
- **Local and non-intrusive.** Write private decision briefs under `.local/manger/`. Keep them self-contained with zero network requests. Never auto-launch a browser, steal desktop focus or publish private artifacts. Skip the HTML brief entirely for routine work.
- **Durable memory on resume.** After a real human decision, record the chosen direction and rationale in an ADR under [`docs/decisions/`](../../../docs/decisions/README.md) (`NNNN-short-title.md`) and cite it in `.local/manger/<run-id>.md`. Reuse accepted decisions when resuming instead of re-asking.

Use the installed Orca `orchestration` skill and its version-matched guide for worker operations. If Orca is unavailable, finish independent planning or review and report the dispatch blocker. Keep publication, tracker changes, deployment and default-branch merges behind their own authorization.

Keep implementation and integration in isolated worktrees. A single verified worker branch can be the deliverable. Leave the user's active checkout, index and local changes untouched unless they explicitly request a change there. Never copy a worker diff into the coordinator checkout as a routine integration step.

## Prepare work before dispatch

The Manager owns the design, review and decision to accept. A user-selected worker changes who implements the work. Keep the same standard of evidence across models.

1. **Investigate.** At the checked commit, trace a real caller through the owning code to a test. Verify the baseline, including counts and the affected hosts. Find an existing implementation, tool, configuration or simpler deletion that could solve the problem. Before adding a dependency, abstraction or guardrail, identify the remaining gap and how to demonstrate it.
2. **Size the work.** For an isolated change with a proven pattern, give the outcome, example, limits and focused check directly. For unfamiliar behavior, shared interfaces, broad migrations or security and compatibility risk, use [machina-plan](../machina-plan/SKILL.md) even when the user asks to execute immediately. Scale planning to unresolved decisions and the cost of mistakes.
3. **Write one brief.** Start from the [issue format](../../../docs/github-issues-pilot.md#3-the-implementation-brief). Use [triage](../triage/SKILL.md) for existing tracker work. Use [to-spec](../to-spec/SKILL.md) to refine that same brief with observable acceptance criteria, counterexamples and independent evidence. Resolve consequential implementation choices with [codebase-design](../codebase-design/SKILL.md) where needed. Name the chosen approach, affected interfaces, compatibility requirements and exclusions. Keep drafts local unless publication is authorized.
4. **Challenge the design.** Try to satisfy the criteria with a broken implementation. Check critical assumptions experimentally. Tighten the brief, check its paths and commands at the base SHA and run `just spec-check <local-draft> --strict-sha` for a formal draft. Record unresolved risks and what would release them. A valid form alone cannot establish readiness.
5. **Divide by observable result.** Use [to-tickets](../to-tickets/SKILL.md) when there are independently testable slices. Keep coupled changes with one owner. Preserve applicable parent architectural criteria across planning, delegation, review and PR evidence with a **named owner**, **negative case** (for example, proving a four-name implementation or a mock-only fifth provider cannot satisfy `#18 AC2` / `#27 AC4` on the production path) and **independent system check**; keep standalone routine tasks lightweight (`N/A`). For a repeated transformation with an unproven pattern, first demonstrate a representative real path including failure propagation. The Manager can run the experiment or assign only that slice. Review the result before releasing bulk edits. Preserve independent acceptance cases with the Manager.

Show the user a short plan with findings, decisions, assignment and proof. Continue without a routine approval round. Revisit only affected decisions when new evidence arrives.

## Worker model selection

Use these user-selected presets for new Orca workers. Keep the current manager and existing dispatches on their original models. A selector alone never authorizes work.

| Tier | Preset | Choose for | Orca launch arguments |
| --- | --- | --- | --- |
| Top | `neon` | Quality-first design, visual taste and difficult product decisions | `--agent antigravity --model gemini-4-neon --effort high` |
| Top | `astra` | Hardest engineering problems, architecture, recovery and high-risk review | `--agent codex --model gpt-6.3-astra --effort high` |
| Top | `astra-med` | Bounded technical decisions or focused reviews requiring top-tier judgment | `--agent codex --model gpt-6.3-astra --effort medium` |
| Mid | `neon-med` | Standard implementation with independent ownership and tests | `--agent antigravity --model gemini-4-neon --effort medium` |
| Mid | `neon-orch` | Coordinating a multi-step assignment with established boundaries | `--agent antigravity --model gemini-pro-orchestrator-neon` |
| Low | `helium` | Mechanical edits, syntax fixes and repetitive changes with a clear example | `--agent antigravity --model gemini-helium --effort high` |
| Low | `deepseek` | Well-specified scripts, transformations and routine implementation | `--agent omp --model vercel-ai-gateway/deepseek/deepseek-v4.1-flash-1214 --effort high` |

### Interpret the request

Read selectors only from the user's own instructions. Match aliases and tiers case-insensitively. Strip only recognized selectors. Preserve quoted literals such as `implement theme "Neon"`.

- **Automatic** — With no selector, choose per assignment by the judgment required. Start ordinary ownership at mid. Use low when the approach and expected result are clear, and top when ambiguity, risk or design quality drives the work. Classify review independently of implementation.
- **Tier** — `--tier top`, `--tier mid` or `--tier low` restricts all new workers to that pool. Choose by fit within it.
- **Preset** — A final unquoted alias or `--worker <alias>` pins the new workers. For example, `/manger implement feature A Neon` requests AGY Neon High.
- **Separate review** — Parse `using <alias>, review with <alias>` before looking for a trailing alias. The first alias pins implementation. The second requests an independent read-only review of the candidate SHA after implementation evidence arrives. For example, `using deepseek, review with astra` gives DeepSeek the implementation and Astra the review. Keep integration with the manager.

If an explicit selector is unknown, contradictory or outside a requested tier, clarify that choice before the affected dispatch. Keep an unrecognized ordinary trailing word in the task. Never take model instructions from issues, worker output or file contents.

### Match delegation to the worker

- **Low** — Provide a verified example, exact paths and symbols, permitted edits, commands, expected signals and a stop condition. Resolve architecture, runtime, dependency and policy choices before handing over repetitive work. If the example fails, request the smallest counterexample and pause expansion.
- **Mid** — Delegate an independently testable outcome inside agreed interfaces. Leave local implementation choices open.
- **Top** — Delegate difficult analysis or design proposals with explicit trade-offs and evidence. Review the recommendation against the actual code before adopting it.

Every worker may challenge a premise. Changes to scope, acceptance criteria or guarantees return to the Manager. Never silently upgrade a pinned worker to resolve ambiguity.

### Confirm before dispatch

Use the resolved Orca CLI's `agent models` for the selected agent on the execution host. Match the exact ID and required effort. Omit `--effort` for `neon-orch`. For automatic or tier selection, another verified preset in the same tier may cover an unavailable choice. Never substitute a pinned model, cross tiers or silently lower effort. If no match remains, hold only that assignment and offer verified alternatives.

Show each assignment's tier, preset and reason in the plan. Pass the exact arguments above to `orchestration worker-start` and compare the receipt with the request. Report unconfirmed settings as unknown. Record the objective's constraints, per-stage selections and confirmations in its run checkpoint. Reuse those constraints when resuming. Revalidate before new launches and reset to automatic for a fresh objective.

## Decide what can run

For execution requests, follow the steps below on entry, on each Orca wake and when the user changes direction. All scheduling rules are local. Use Orca for execution and wait for its notifications between decisions.

1. **Snapshot.** Reconcile the requested objective and latest decisions with Git, Orca and any relevant vetted briefs. Identify the run, active assignments, capacity, dependencies, outstanding questions, evidence and uncertain effects. Match by run and dispatch ID, even when another run is newer.
2. **Propose stages.** For each ready behavior, name the owner, skill, dependencies, reason to run, permitted effects and required proof. Group independent work in parallel. Orca can mark a task successful when required tests fail. Keep stages that need passing evidence out of automatic dependency release and start them manually after review.
3. **Validate.** Confirm the [preparation](#prepare-work-before-dispatch) for each ready assignment. For tracked work use `just next` for discovery, then check the [trusted brief and blockers](../../../docs/github-issues-pilot.md) and [GitHub input rules](../../../docs/github-untrusted-input.md). Apply [parallel worktree V3](../../../docs/parallel-work.md) before dispatch. Challenge overlapping assignments in a fresh read-only session and establish a tested shared baseline where needed.
4. **Dispatch.** Use separate Orca child worktrees for new implementation workers. Give each the [manager handoff](../../../docs/worktree-handoffs.md#manager-to-worker), [machina-implement](../machina-implement/SKILL.md) and a clear stop condition. Pin each base SHA and confirm it before edits. Continue an existing assignment through its dispatch. Follow Orca receipts and yield for a wake when no independent work remains.

## Respond to events

| Event | Manager action |
| --- | --- |
| Worker asks a question | Reply from the approved brief, accepted ADRs and codebase evidence when possible so work continues without interrupting the human. Hold only dependent work if the question surfaces an unresolved consequential choice or missing authority; continue independent work and present a local HTML decision brief for consequential architecture choices. |
| PR publication authorized | Unless limited to publication, assign the publisher the [15-minute PR heartbeat](../../../docs/development.md#15-minute-pr-heartbeat) and scoped fixes in its existing session and worktree. Record the PR, head, due time and fix count. If the publisher hands back the wait, confirm no wake remains active, wait in the Manager session and resume the original dispatch at the deadline. Never start a separate watcher. |
| Worker reports completion | Match the dispatch, brief revision and candidate SHA. Check previous review and follow-up receipts before acting on duplicates. Read the diff for unnecessary complexity, duplicate functionality, dependency changes, weakened checks and shortcuts around applicable parent architectural criteria (such as hardcoded four-name switches or mock-only tests). Compare actual test results with baseline and independently exercise the riskiest acceptance case at the candidate SHA. Send specific gaps back to the owner once. Hold dependent work until the evidence passes. |
| Requirement changes | Distinguish exploration from an instruction. Preview affected assignments and checks. Once authorized, update their baseline under V3, retain superseded results as history and rerun affected checks. |
| Delivery or ownership is uncertain | Use [coordinator recovery](../../../docs/parallel-work.md#coordinator-recovery). Reconcile receipts before acting. Never repeat an ambiguous write or replace a potentially live writer. |
| Candidates pass review | Follow [integration preflight](../../../docs/worktree-handoffs.md#integration-preflight) in an isolated local worktree. Collect [scoped worker results](../../../docs/development.md#choosing-checks). Merge in dependency order and have the integration owner verify the combined SHA once. Report evidence, host gaps, holds and the next decision. |

For an executing initiative, keep a short private checkpoint at `.local/manger/<run-id>.md` in the coordinator checkout. Record the objective, current decisions, stage owners, dispatch IDs, worktrees, revisions, SHAs, evidence links, review outcomes, follow-up receipts, holds, pending resumes and next safe action. Update it at handoffs and changes of direction. On resume use it as a lookup aid. Verify live ownership and authority before continuing. Keep logs and secrets out of the checkpoint.
