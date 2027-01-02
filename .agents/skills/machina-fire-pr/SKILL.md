---
name: machina-fire-pr
description: Prepare, verify and submit a Machina pull request, tag CodeRabbit and fix confirmed feedback in the same session. Use for fire PR, open PR or publish for review.
---

# Submit a Machina PR

Follow [publication scope](../../../docs/github-untrusted-input.md#3-execution-and-blast-radius-boundaries). For a local review only, inspect untracked files before any authorized `coderabbit review --agent --uncommitted --include-untracked` and stop before publication.

## Pre-handoff audit

1. Inspect `git status` including untracked files (`git ls-files --others --exclude-standard`), the intended base commit and the scoped diff. Ensure unpublished research (`MACHINA-RESEARCH.md`, `docs/research/`), credentials, local logs (`.local/`) and unrelated edits stay out of Git and external reviews.
2. Run `just agent verify` and resolve every failing stage before requesting review. For desktop changes check the [desktop test rules](../../../apps/desktop/AGENTS.md#desktop-tests).
3. Verify acceptance evidence using `just review <N>` (or local diff inspection): map every `AC1..ACN` from the implementation brief to a real test name, command and observed output tied to the current commit. Include applicable parent architectural criteria with named owner, negative case and independent system check (or `N/A` for standalone routine tasks).
4. Follow the [desktop capture scope](../../../apps/desktop/AGENTS.md#component-fixture--visual-review-loop). For visible changes provide seeded before/after evidence and reviewer findings. Otherwise give a brief reason for `N/A`.
5. Record explicit platform coverage for `WIN`, `WSL`, `MAC` and `LNX`, clearly separating verified hosts from remaining gaps.
6. For multi-worker delivery use [integration preflight](../../../docs/worktree-handoffs.md#integration-preflight). Compare each candidate with its own recorded base and the final combined SHA with the latest seed. Require real interaction evidence before closing the parent.

## Issue linking rules

- Use `Closes #N` only when the PR targets the default branch and satisfies every acceptance criterion of issue `#N`.
- Use non-closing links (`Refs #N` or `Part of #N`) for partial delivery.
- Leave parent issues open until their cross-slice integration scenario passes.

## Publish and request review

1. Update affected docs and run `corepack pnpm run review:quality` before final verification. Investigate new signals against the intended base. Reverify after edits.
2. Commit only the scoped changes. Push the verified branch without force. Confirm the remote head SHA. Check for an existing open PR with the same repository, head branch and intended base before creating one.
3. Use the [PR template](../../../.github/PULL_REQUEST_TEMPLATE.md) to describe impact, risks, compatibility, evidence and remaining platform gaps. Verify the returned URL, base and head. Respect draft or no-review instructions.
4. For a submitted PR, post one top-level comment containing `@coderabbitai review`. Check for a previous manual request first, including after an uncertain write. [Automatic review](../../../.coderabbit.yaml) can also run. Never repeat the tag on routine updates.
5. Read `just pr-feedback <N>` and report the PR link, verified SHA and tag status. Unless the user requested publication only, own the [15-minute PR heartbeat](../../../docs/development.md#15-minute-pr-heartbeat) in this session. Tell the user when you will resume. Use [machina-fix-pr](../machina-fix-pr/SKILL.md) yourself for confirmed findings within the original scope.
