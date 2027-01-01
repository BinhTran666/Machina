# Worktree handoffs

Use the relevant block only. Replace uppercase placeholders with recorded values. Run Git comparisons at the repository root. No publication or default-branch merge is implied.

## Manager to worker

- Issue, brief revision, one owned behavior and forbidden effect
- Applicable parent architectural criteria (if any, else `N/A`): named owner, negative case and independent system check
- Full `WORKER_BASE` SHA, approved read-only paths for this baseline, shared case IDs and exact test commands
- Worker-owned test adapter, first failing observation and expected result
- Execution host, per-run database and endpoints, build directory or scheduled exclusive slot
- Stop on a conflicting rule. Send the smallest trace and affected tasks. Preserve scoped commits. Never rebase.

## Worker to integration

- Full base and clean candidate SHA, actual host and missing platforms
- Focused command, named test, observed failure before the fix, passing count and externally visible result after it
- Applicable parent architectural criteria results (or `N/A`), naming the negative case and independent system check owner
- Shared case IDs actually executed, including data source, side-effect counts and checks against real components
- `just agent check-diff` results before committing, any skipped checks, runtime contention and outstanding limitations
- One line per flagged change explaining why the check still runs and detects the intended failure. Group identical findings by cause and name the paths.

## Integration preflight

Run independently on every candidate. Use its recorded `WORKER_BASE` and protected list, even when the integration branch has advanced. Obtain those from the approved brief. Check a clean tree including untracked files at handoff. Require the actual candidate object and every protected path. Execute the path lookup for each entry. Omit path checks only if no shared contract applies.

```text
git status --short --untracked-files=all
git merge-base --is-ancestor WORKER_BASE WORKER_SHA
git cat-file -e WORKER_BASE:PROTECTED_PATH
git diff --exit-code WORKER_BASE WORKER_SHA -- PROTECTED_PATHS
```

A dirty handoff, wrong ancestry, changed protected file or command error requires resolution. A changed expectation needs manager review and an updated shared baseline before acceptance. A branch remaining on an older seed must still be independent of the changed behavior.

**Review cues.** Run these read-only Git queries for the same pair. The first lists the entire change including renames and removals. The others highlight likely runner, build and test-selection changes. Include the actual runner paths used by the brief. Inspect the added or removed lines in flagged files.

```sh
git diff --name-status WORKER_BASE WORKER_SHA
git diff --name-status --no-renames WORKER_BASE WORKER_SHA -- ':(glob)**/Cargo.*' ':(glob)**/package.json' ':(glob)**/*lock.*' ':(glob,icase)**/justfile' 'Cargo.lock' '**/Cargo.lock' ':(glob)**/build.rs' ':(glob)**/*.config.*' '.cargo' '.github/workflows' 'scripts'
git diff --no-renames -U0 -G '(#\[[[:space:]]*ignore|\.(skip|only|todo|fixme)\b|todo!|unimplemented!|cfg[[:space:]]*\(test)' WORKER_BASE WORKER_SHA --
```

Treat matches as review cues. A legitimate test module may use `cfg(test)`. Require the worker's explanation for runner changes and newly added skips, focused tests, stubs or alternate test paths. Review modified or removed assertions, mocks and adapters against the original expectation. A text scan misses indirect bypasses. Run the approved target independently and confirm the named cases execute with nonzero counts. A skip or zero-match run cannot satisfy a required case.

## Integration to manager

Begin a clean local worktree at `LATEST_SEED`. Record `git merge-base HEAD WORKER_SHA` and the incoming HEAD before each `git merge WORKER_SHA`. Follow dependency order. The assigned file owner resolves mechanical conflicts. Pause semantic conflicts for the rule owner. Run the riskiest shared trace as soon as its real components exist.

Compare the **combined commit** against the latest approved contract, including new paths introduced since an older worker branched. Repeat the review queries across the combined diff for merge-only changes.

```text
git merge-base --is-ancestor LATEST_SEED FINAL_SHA
git diff --exit-code LATEST_SEED FINAL_SHA -- LATEST_PROTECTED_PATHS
```

Return the full latest seed, candidate baselines and SHAs, merge order and bases, conflict resolutions, clean final SHA, protected-path results, named real-component traces and counts, [combined verification](development.md#choosing-checks) at that SHA, and host gaps for WIN, WSL, MAC and LNX. Report outstanding holds with original reasons. Repeat affected evidence if the candidate changes.
