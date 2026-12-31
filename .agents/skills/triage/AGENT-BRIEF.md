# Writing agent briefs

Follow [machina-plan](../machina-plan/SKILL.md) and the [implementation brief](../../../docs/github-issues-pilot.md#3-the-implementation-brief). Keep the maintained issue body authoritative. Record the revision, base SHA, existing paths and symbols so the worker can check the starting context.

## Describe behavior

Name the observable result, limits and evidence for each criterion. For example, a vetted issue with an open blocker stays out of the dispatch queue. Pair that with a positive case showing that an eligible issue appears. This catches an implementation that excludes every issue.

Identify excluded work and behavior that must survive the change.

## Worked example for a bug report

A maintainer reports that the CLI says a PR passed after a push during pagination. First determine whether two different revisions actually supplied the results. A changed job conclusion on a single revision is a separate case.

```md
## Outcome
A maintainer reading PR feedback sees one coherent revision or an explicit incomplete result, so stale evidence cannot authorize a merge.

## Grounding
- Brief revision: 1
- Base commit: <SHA>
- Origin: maintainer reproduction with two simulated pages
- Hosts: WIN, WSL, MAC, LNX running the CLI
- Reproduction: page one reports head A, then page two reports head B.
- Existing owner: collectFeedback in `scripts/pr-feedback.mjs`
- Confirmed: reports must identify the checked revision.
- Assumption: the caller can request a fresh snapshot.
- Unresolved decisions: None

## Boundaries
Preserve the author and repository checks. Do not post comments, retry writes, or change the remote PR. A rerun on the same commit may update the check result.

## Acceptance
AC1 — Both pages belong to A. The report contains both results once and names A. Verify with two distinct job IDs.
AC2 — The second page belongs to B. Retrieval fails and emits no mixed report. Assert the error and absence of a returned snapshot.
AC3 — The author is not allowed. No findings are returned. Verify denial before any follow-up pagination.

## Verification
Run `node --test scripts/pr-feedback.test.mjs` with synthetic responses. A collector that reads only the first page fails AC1. One that appends every response without checking the head fails AC2. Confirm the output shape separately on a vetted PR.

## Stop conditions
Stop if the provider cannot supply a stable revision or a proposed fix would relax repository provenance.
```

This example illustrates the format. Verify actual behavior and substitute a checked SHA before dispatch. If the current implementation already rejects mixed revisions, record the passing evidence and ask for the missing reproduction.

## Adapting a brief to an existing change

For a feature, include the current workaround, the user-visible improvement and the capability that remains out of scope. For a partially implemented PR, identify the exact head, what already works, the remaining acceptance gaps and the specific evidence needed to close each gap. Keep review threads as supporting evidence.
