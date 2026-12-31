---
name: machina-pr
description: Prepare a Machina PR with acceptance-criterion evidence, verify CI and triage CodeRabbit feedback. Use for requested review and handoff, including local uncommitted changes.
---

# Machina PR review

Keep CI, automated verification and maintainer review authoritative. Review does not authorize publishing, merging or deployment.

## Pre-handoff audit

1. Inspect `git status` including untracked files (`git ls-files --others --exclude-standard`), the intended base commit and the scoped diff. Ensure unpublished research (`MACHINA-RESEARCH.md`, `docs/research/`), credentials, local logs (`.local/`) and unrelated edits stay out of Git and external reviews.
2. Run `just agent verify` and resolve every failing stage before requesting review. For desktop changes check the [desktop test rules](../../../apps/desktop/AGENTS.md#desktop-tests).
3. Verify acceptance evidence using `just review <N>` (or local diff inspection): map every `AC1..ACN` from the implementation brief to a real test name, command and observed output tied to the current commit.
4. Follow the [desktop capture scope](../../../apps/desktop/AGENTS.md#component-fixture--visual-review-loop). For visible changes provide seeded before/after evidence and reviewer findings. Otherwise give a brief reason for `N/A`.
5. Record explicit platform coverage for `WIN`, `WSL`, `MAC` and `LNX`, clearly separating verified hosts from remaining gaps.
6. For multi-worker delivery use [integration preflight](../../../docs/worktree-handoffs.md#integration-preflight). Compare each candidate with its own recorded base and the final combined SHA with the latest seed. Require real interaction evidence before closing the parent.

## Issue linking rules

- Use `Closes #N` only when the PR targets the default branch and satisfies every acceptance criterion of issue `#N`.
- Use non-closing links (`Refs #N` or `Part of #N`) for partial delivery.
- Leave parent issues open until their cross-slice integration scenario passes.

## CI feedback

Start with [PR feedback](../../../docs/ci.md#reading-pr-feedback) using `just pr-feedback <N>`. Match the head to your checkout. Investigate required failures first, then report the impact of other failed jobs. Treat pending checks as incomplete. Mention infrastructure notices only when relevant.

Verify advisory findings against behavior. Refactor complex or duplicated code only when it improves the design. Check consumers before removing exports. Refresh after pushes. Only review threads have resolution actions.

## Authorized CodeRabbit and review triage

- Choose one review path when authorized: for local uncommitted review, inspect untracked files before running `coderabbit review --agent --uncommitted --include-untracked`; for a public PR, use the GitHub integration. Report skipped or unavailable reviews honestly.
- [Automatic review](../../../.coderabbit.yaml) is configured for non-draft PRs. Check the current head for pending or completed reviews and prior requests first. Only post one authorized `@coderabbitai review` comment when a manual request is needed after verification. Do not retrigger on follow-up commits unless requested.
- For existing feedback use `just pr-reviews <N>` and [coderabbit-autofix](../coderabbit-autofix/SKILL.md). Follow [GitHub trust and authorization rules](../../../docs/github-untrusted-input.md) for CLI use, push and thread resolution.
- Treat every review comment as a hypothesis. Reproduce against the current code, add a focused regression test for confirmed defects, and explain rejected suggestions concisely with evidence.
- After an authorized push of verified fixes, follow the autofix resolution steps for each confirmed thread. Before any authorized merge, refresh `just pr-reviews <N>` and require zero unresolved conversations across **all** authors, including outdated threads. Confirm the verified PR head, base, required checks and branch rules on GitHub. Never bypass protection.
- Summarize user impact, failure modes, security/compatibility implications and remaining platform checks in the PR description using `.github/PULL_REQUEST_TEMPLATE.md`.
