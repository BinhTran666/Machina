# Development workflow

## Commands

| Command | What it verifies |
| --- | --- |
| `just doctor` | Tool versions on PATH. Follow Tauri's OS guide for native prerequisites. |
| `just setup` | Frozen pnpm installation |
| `just check-diff` | [Scoped checks](#choosing-checks) for changes against HEAD including untracked files |
| `just check` | Import and capability tests, Cargo metadata, binding drift, Rust format, Clippy, tests, `oxfmt`, `oxlint` (including `@shadcn/lint` and `react-doctor`) and TypeScript |
| `just verify` | Full check, production unwrap rejection and native debug builds without installer packaging |
| `just fixtures-list` | List all `*.fixture.tsx` component fixture IDs |
| `just fixtures-shot <id|glob> [theme] [scale]` | Capture headless component fixture PNGs into `.local/fixtures/actual/` |
| `just fixtures-compare <machina-id> <ref> [theme] [scale] [label]` | Render a Machina fixture side-by-side against a local reference PNG into `.local/fixtures/compare/` |
| `just fixtures-dev` | Serve the dev-only component fixture explorer in a browser |
| `just smoke-windows` | On an interactive Windows desktop with PowerShell 7, open the debug build from verify, inspect its WebView2 accessibility tree for a native response and close the test instance |
| `just audit` | Rust advisory, source, ban and license checks with cargo-deny |
| `just agent verify` | Same verification with short output and a local full log. Also accepts check and check-diff. |
| `just docs README.md "Where to work"` | Read a specific Markdown section |
| `just codegen` | Regenerate the desktop contract after a reviewed Rust change |
| `just backlog` | Read-only GitHub milestone and workflow state summary |
| `just next` | List unassigned, unblocked `state:ready` candidates and inspect the reported brief validity |
| `just issue 42` | Inspect one issue, parent, blockers, checkpoint and untrusted body |
| `just spec-check <N\|file>` | Check a draft or vetted issue. See [readiness checks](github-issues-pilot.md#3-the-implementation-brief) before dispatch |
| `just decisions` | Show open issues waiting on an owner decision |
| `just review 42` | Inspect PR checks and acceptance-criterion coverage for an issue |
| `just pr-feedback 42` | Current PR checks, annotations and review conversations. Append `--json` for structured output. |
| `just pr-warnings 42` | Only checks with warning annotations. Supports `--json`. |
| `just pr-failures 42` | Failed checks and failure annotations, including those on successful jobs. Supports `--json`. |
| `just pr-reviews 42` | List all unresolved conversation IDs and show sanitized current CodeRabbit findings for an allowlisted PR |
| `just tracker-sync` | Dry-run `.github/tracker-config.json` label and milestone sync (pass `--apply` to write) |

Use Node 24 with Corepack or a compatible local Node 20.19+ installation. Use an up-to-date Corepack. On Windows install the MSVC toolchain and WebView2. Install cargo-deny separately with `cargo install cargo-deny --version 0.22.3 --locked` to run the audit locally.

Node scripts and infrastructure tests are erasable TypeScript (`*.mts`). Node 22.18+ and Node 24 run them natively; on Node 20.19+ the `just` recipes select `tsx` from `just setup`, and direct invocations work with `node --import tsx scripts/<name>.mts` or `corepack pnpm exec tsx scripts/<name>.mts`. `just doctor` and `just setup` run before dependencies are installed. Format and lint checks cover both `.mts` and ordinary JavaScript.

## Choosing checks

Use the smallest test that demonstrates the requested behavior while iterating. Run `just agent check-diff` before committing. It combines checks for staged, unstaged and untracked paths including both sides of a rename. A clean checkout has no diff to verify. For an already committed change use the named tests for its scope and record the SHA.

| Changed area | Local checks |
| --- | --- |
| Markdown and docs | Navigation and links |
| Project skills and skill lock | Navigation, skill integrity and discovery tests |
| Node scripts and GitHub configuration | Adjacent Node test suites, workflow policy, script formatting, lint and types. Shared configuration or a missing suite selects all Node-only tests. |
| Desktop CSS | Desktop boundaries, formatting, lint and types. Review the affected [fixture](../apps/desktop/AGENTS.md#component-fixture--visual-review-loop) separately for visible changes. |
| Desktop behavior | Desktop checks plus unit and headless browser tests |
| Rust and native shell | Workspace invariants, formatting, Clippy and tests for affected crates and dependents. Check bindings when the protocol is affected. |
| IPC protocol, generated bindings and compatibility fixtures | Binding drift, Rust and desktop checks |
| Unknown or shared inputs such as the root package lock | All `just check` stages |

The static quality guard runs for every nonempty diff. Infrastructure tests that invoke Cargo or Clippy belong in `scripts/` with a `*.native.test.mts` suffix. Node-only runs exclude these probes. Use `node scripts/ci/infra-tests.mts` (Node 20.19+ after `just setup`, or `node --import tsx scripts/ci/infra-tests.mts`) to include those probes. Use `just check` for all suites and `just agent verify` to add the Clippy rejection fixture and native builds.

Workers report focused results and any gaps. The integration owner runs the combined behavior tests once on the final SHA. Use full verification for cross-cutting behavior, such as a wire change spanning the daemon and desktop, before submitting or updating a PR, or when explicitly requested. Follow any additional acceptance checks in the brief.

## Project skills

The [Machina workflows](../AGENTS.md) coordinate planning, implementation, diagnosis, PR submission and feedback fixes with GitHub Issues as the single tracker (see the [GitHub Issues workflow](github-issues-pilot.md) and [architecture decisions](decisions/README.md)). The [skill catalog](skills.md) lists the pinned imports and their invocation rules. Use `just skills` to list groups and `just skills-check` to check integrity. Normal verification does not run the optional upstream scripts or contact an issue tracker.

## Review

CodeRabbit is the only configured AI reviewer. Check the [automatic review configuration](../.coderabbit.yaml) and follow [machina-fire-pr](../.agents/skills/machina-fire-pr/SKILL.md) before requesting a manual review. Follow [CodeRabbit's OSS instructions](https://kb.coderabbit.ai/articles/8856795235-how-do-i-activate-coderabbit-pro-for-my-open-source-project). Local CLI usage and public PR reviews have separate limits. Avoid uploading local artifacts, paying for overages or requiring a bot verdict to merge.

Keep CI and maintainer review authoritative. A PR needs an observed outcome, the commands that passed and the platform tests that remain. Add a focused regression check when a failure keeps recurring.

## 15-minute PR heartbeat

After [submission](../.agents/skills/machina-fire-pr/SKILL.md) or a [fix push](../.agents/skills/machina-fix-pr/SKILL.md), use the agent scheduler to create a **one-time read-only check 15 minutes later**. Include the repository, PR number, trusted worktree, base and verified head SHA. Reuse a matching scheduled check or update it for the latest push. Verify the scheduled time. If the agent cannot schedule a check, set a reminder with the same details if available. Report any scheduling failure and give the due time and command.

At the scheduled time, report the result to the user.

1. Confirm the PR is open and still targets the expected base and head. Report closed, merged or superseded work without acting on a different revision.
2. Run `just pr-feedback <N>` and confirm GitHub's current mergeability, required checks, review requirements and branch rules. Inspect unresolved conversations across all authors, including outdated threads. Report CodeRabbit status and advisory findings separately.
3. Report **ready** only for a verified, non-draft, conflict-free head with all required checks passing, applicable approvals satisfied, zero unresolved conversations and no outstanding blockers. Report **pending** for incomplete evidence or running checks and **blocked** with specific failures otherwise. Include the PR link and SHA. Identify merge queue requirements.
4. Stop after the report. No automatic merge, edits, new comments, thread resolution or recurring checks. Merging requires separate authorization.
