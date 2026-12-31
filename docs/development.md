# Development workflow

## Commands

| Command | What it verifies |
| --- | --- |
| `just doctor` | Tool versions on PATH. Follow Tauri's OS guide for native prerequisites. |
| `just setup` | Frozen pnpm installation |
| `just check-diff` | Policy and affected workspace checks for changes against HEAD including untracked files |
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

## Project skills

The four [Machina workflows](../AGENTS.md) coordinate planning, implementation, diagnosis and PR review with GitHub Issues as the single tracker (see the [GitHub Issues workflow](github-issues-pilot.md) and [architecture decisions](decisions/README.md)). The [skill catalog](skills.md) lists the pinned imports and their invocation rules. Use `just skills` to list groups and `just skills-check` to check integrity. Normal verification does not run the optional upstream scripts or contact an issue tracker.

## Review

CodeRabbit is the only configured AI reviewer. Check the [automatic review configuration](../.coderabbit.yaml) and follow [machina-pr](../.agents/skills/machina-pr/SKILL.md) before requesting a manual review. Follow [CodeRabbit's OSS instructions](https://kb.coderabbit.ai/articles/8856795235-how-do-i-activate-coderabbit-pro-for-my-open-source-project). Local CLI usage and public PR reviews have separate limits. Avoid uploading local artifacts, paying for overages or requiring a bot verdict to merge.

Keep CI and maintainer review authoritative. A PR needs an observed outcome, the commands that passed and the platform tests that remain. Add a focused regression check when a failure keeps recurring.
