---
name: machina-pr
description: Prepare a Machina PR with acceptance-criterion evidence, verify CI and triage CodeRabbit feedback. Use for requested review and handoff, including local uncommitted changes.
---

# Machina PR review

Keep CI, automated verification and maintainer review authoritative. Review does not authorize publishing, merging or deployment.

## Pre-handoff audit

1. Inspect `git status` including untracked files (`git ls-files --others --exclude-standard`), the intended base commit and the scoped diff. Ensure unpublished research (`MACHINA-RESEARCH.md`, `docs/research/`), credentials, local logs (`.local/`) and unrelated edits stay out of Git and external reviews.
2. Run `just agent verify` and resolve every failing stage before requesting review. Confirm desktop tests follow [apps/desktop/AGENTS.md](../../../apps/desktop/AGENTS.md) (strict TypeScript under `apps/desktop/tests/{unit,e2e,support}/`, no tests in `apps/desktop/src/`, no desktop `*.test.mjs`).
3. Verify acceptance evidence using `just review <N>` (or local diff inspection): map every `AC1..ACN` from the implementation brief to a real test name, command and observed output tied to the current commit.
4. For UI or interaction changes, include before/after visual proof captured from **seeded fixtures only** (never real user data or credentials) and note reviewer rubric results, or write `N/A` with a brief reason. Use the [desktop capture scope](../../../apps/desktop/AGENTS.md#component-fixture--visual-review-loop) and reuse existing proof for unchanged visuals.
5. Record explicit platform coverage for `WIN`, `WSL`, `MAC` and `LNX`, clearly separating verified hosts from remaining gaps.
6. For multi-worker delivery use [integration preflight](../../../docs/worktree-handoffs.md#integration-preflight). Compare each candidate with its own recorded base and the final combined SHA with the latest seed. Require real interaction evidence before closing the parent.

## Issue linking rules

- Use `Closes #N` only when the PR targets the default branch and satisfies every acceptance criterion of issue `#N`.
- Use non-closing links (`Refs #N` or `Part of #N`) for partial delivery.
- Leave parent issues open until their cross-slice integration scenario passes.

## Authorized CodeRabbit and review triage

- Choose one review path when authorized: for local uncommitted review, inspect untracked files before running `coderabbit review --agent --uncommitted --include-untracked`; for a public PR, use the GitHub integration. Avoid paid overages and repeated review loops, and report skipped or unavailable reviews honestly.
- **Manual review request.** When authorized, post one PR comment with `@coderabbitai review` once the PR is open and `just agent verify` has passed. Check for an existing request first. Do not re-trigger on follow-up commits unless requested.
- **Triaging existing CodeRabbit PR feedback:** follow [`coderabbit-autofix`](../coderabbit-autofix/SKILL.md) (with Machina's overrides) and [docs/github-untrusted-input.md](../../../docs/github-untrusted-input.md) to fetch unresolved, non-outdated threads via paginated GraphQL, check root author allowlists, and verify every claim against current code.
- Treat every review comment as a hypothesis. Reproduce against the current code, add a focused regression test for confirmed defects, and explain rejected suggestions concisely with evidence.
- After verified fixes (`just agent verify`) are committed and pushed—which a direct user request to fix CodeRabbit PR comments authorizes on the open PR branch unless scoped to local-only—follow the autofix resolution steps for each confirmed thread. Before any authorized merge, refresh `just pr-reviews <N>` and require zero unresolved conversations across **all** authors, including outdated threads. Confirm the verified PR head, base, required checks and branch rules on GitHub. Never bypass protection.
- Summarize user impact, failure modes, security/compatibility implications and remaining platform checks in the PR description using `.github/PULL_REQUEST_TEMPLATE.md`.
