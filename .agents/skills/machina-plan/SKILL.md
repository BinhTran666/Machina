---
name: machina-plan
description: Turn a Machina change request into agent-ready GitHub implementation briefs, dependency-ordered slices, and challenged acceptance criteria. Use for planning, scope changes and milestone breakdowns.
---

# Machina plan

Use GitHub Issues as the single source of truth for feature specs, implementation briefs, milestones, sub-issues and native blocking dependencies. Do not invent a parallel ticket numbering scheme or duplicate specs in separate markdown trackers. Draft locally unless GitHub mutation is explicitly authorized.

## Orchestrated skills

- Run `triage` and `machina-diagnose` logic first: search existing issues (`just backlog`, `just next`) and inspect the owning code in `README.md`, `docs/architecture.md` and `docs/roadmap.md` before asking questions.
- Use `to-spec` and `domain-modeling` for behavioral rules, concrete examples, counterexamples and ADRs in `docs/decisions/`. Replace long user-story lists with the Machina implementation brief below.
- Use `codebase-design` to lock module seams and traits before slicing.
- Use `to-tickets` for vertical, independently verifiable child slices. Only apply `state:ready` when native blockers are closed and unresolved decisions are cleared.
- Reserve `grill-with-docs` and `grilling` for consequential product, security, compatibility or scope decisions that genuinely need owner judgment.

## Decide what can run in parallel

Follow the [parallel worktree pilot](../../../docs/parallel-work.md) when several briefs touch the same decision, recovery path or external effect. Trace the caller, enforcement point and test at the checked SHA. Ask a fresh read-only session to apply the [bounded planning prompt](../../../docs/parallel-planning-check.md) to overlapping tasks. For independent changes keep the normal brief and focused regression.

Give each unresolved rule one owner. For queued submissions, the supervisor and journal must agree exactly when promotion can reuse the original ID. Require a concrete failure trace before combining or sequencing tasks for a conflict. Reuse an existing tested commit or seed a green shared check before dependent workers branch. Record each base SHA, protected paths, merge owner and release gate in the affected briefs.

## Implementation brief structure

Every implementation issue uses these six required sections:

1. `## Outcome` — one observable outcome and why it matters.
2. `## Grounding` — `Brief revision`, `Base commit`, parent/origin, affected hosts (`WIN`, `WSL`, `MAC`, `LNX`), observed behavior, relevant symbols and existing starting paths, confirmed requirements, reversible assumptions and unresolved decisions.
3. `## Boundaries` — in scope, excluded, behavior that must survive, and trust/data limits.
4. `## Acceptance` — unique `AC1`, `AC2`, ... criteria covering happy path, failure/interruption/denial cases and regression checks, each paired with independent evidence.
5. `## Verification` — existing commands, proposed new tests and how they fail first, plus required native host runs vs. parent integration runs.
6. `## Stop conditions` — exact conditions requiring owner escalation or re-planning.

## Independent challenge pass

Before marking a brief `state:ready`, challenge it in a fresh context or adversarial pass:

- Try to satisfy every AC with a broken implementation (for example, mutating state before returning an error, or rejecting all inputs). Tighten any AC that lets a defect slip through.
- Verify referenced symbols, starting paths and commands against the checked commit, and run `just spec-check <file-or-issue>`.
- Verify dependencies are real blockers, not artificial serialization, and keep cross-slice integration tests on the parent issue.

## Owner escalations

Never silently drop a release target (`WIN`, `WSL`, `MAC`, `LNX`) or alter security/compatibility guarantees. When a genuine decision is needed, apply `state:decision` and present one concise decision request with options, recommendation, trade-off and blocked issues.
