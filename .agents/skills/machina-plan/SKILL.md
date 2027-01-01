---
name: machina-plan
description: Turn a Machina change request into agent-ready GitHub implementation briefs, dependency-ordered slices, and challenged acceptance criteria. Use for planning, scope changes and milestone breakdowns.
---

# Machina plan

Use GitHub Issues as the single source of truth for feature specs, implementation briefs, milestones, sub-issues and native blocking dependencies. Do not invent a parallel ticket numbering scheme or duplicate specs in separate markdown trackers. Draft locally unless GitHub mutation is explicitly authorized.

## Orchestrated skills

- For tracker work start with [triage](../triage/SKILL.md) and check vetted duplicates (`just backlog`, `just next`). Inspect the owning code, [task map](../../../README.md#where-to-work), [architecture](../../../docs/architecture.md) and [roadmap](../../../docs/roadmap.md) before asking questions.
- Use [to-spec](../to-spec/SKILL.md) and [domain-modeling](../domain-modeling/SKILL.md) for behavioral rules, concrete examples, counterexamples and ADRs in `docs/decisions/`. Use the Machina implementation brief below.
- Use `codebase-design` to lock module seams and traits before slicing.
- Use [to-tickets](../to-tickets/SKILL.md) for vertical, independently verifiable child slices. Propose `state:ready` only after the challenge pass, with native blockers closed and decisions cleared.
- Reserve `grill-with-docs` and `grilling` for consequential product, security, compatibility or scope decisions that genuinely need owner judgment.

## Decide what can run in parallel

Follow the [parallel worktree pilot](../../../docs/parallel-work.md) when several briefs touch the same decision, recovery path or external effect. Trace the caller, enforcement point and test at the checked SHA. Ask a fresh read-only session to apply the [bounded planning prompt](../../../docs/parallel-planning-check.md) to overlapping tasks. For independent changes keep the normal brief and focused regression.

Give each unresolved rule one owner. Require a concrete failure trace before combining or sequencing tasks. Record each base SHA, protected paths, merge owner and release gate in the affected briefs.

## Implementation brief structure

Use the [implementation brief](../../../docs/github-issues-pilot.md#3-the-implementation-brief) for local drafts and the [issue form](../../../.github/ISSUE_TEMPLATE/brief.yml) for authorized publication. Keep the issue body authoritative. Include starting paths at the base commit and at least two unique AC IDs with independent evidence. Cover success, failure or denial, interruption where relevant, and existing behavior that must survive. When slicing under a parent issue with architectural criteria, carry each applicable criterion into the child brief with a **named owner**, **negative case** and **independent system check**; write `N/A` for standalone routine work.

## Independent challenge pass

Before marking a brief `state:ready`, challenge it in a fresh context or adversarial pass:

- Try to satisfy every AC with a broken implementation (for example, mutating state before returning an error, rejecting all inputs, or satisfying an N+1 provider extension requirement such as `#18 AC2` / `#27 AC4` with a hardcoded four-name switch or a mock-only fifth provider). Tighten any AC that lets a defect or shortcut slip through.
- Verify referenced symbols, starting paths and commands against the checked commit, and run `just spec-check <file-or-vetted-issue> --strict-sha`. Follow the vetting and dispatch checks in the brief guide.
- Verify dependencies are real blockers, not artificial serialization, and keep cross-slice integration tests and named independent proof owners on the parent issue.

## Owner escalations

Never silently drop a release target (`WIN`, `WSL`, `MAC`, `LNX`) or alter security/compatibility guarantees. When a genuine decision is needed, propose `state:decision` and present one concise decision request with options, recommendation, trade-off and blocked issues. For consequential architecture choices that are expensive to reverse, pair the escalation with a compact, self-contained local HTML decision brief from [decision-brief.template.html](../../../docs/decisions/decision-brief.template.html) (see [acp-provider-registration.html](../../../docs/decisions/examples/acp-provider-registration.html)) without auto-launching a browser, making network requests or presuming approval. Record the chosen direction in [`docs/decisions/`](../../../docs/decisions/README.md) after a real decision.
