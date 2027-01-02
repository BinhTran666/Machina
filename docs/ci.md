# Continuous Integration, Quality Gates, and Supply-Chain Security

Machina CI enforces formatting, strict lint and coding-agent anti-slop rules, architecture invariants, generated IPC bindings, desktop Vitest and Playwright E2E suites, Rust tests and Clippy checks, native debug builds, and credential-free supply-chain security across Linux, Windows, and macOS.

## Observed Baseline (Before This Redesign)

All durations below come from recorded GitHub Actions runs on `BinhTran666/Machina` (no projected numbers):

| Run | Event / Scope | Total wall time | Job durations | Notes |
| --- | --- | --- | --- | --- |
| [52159574858](https://github.com/BinhTran666/Machina/actions/runs/52159574858) (PR #7) | Pre-#9 (no desktop suites) | 4m53s | Windows finished last | Cold builds, no fast-feedback lane |
| [52160970535](https://github.com/BinhTran666/Machina/actions/runs/52160970535) (PR #8) | Pre-#9 (no desktop suites) | 4m38s | Windows finished last | Cold builds, no fast-feedback lane |
| [52171672449](https://github.com/BinhTran666/Machina/actions/runs/52171672449) (PR #13) | Post-#9 (Vitest + Playwright enabled) | 6m24s | `dependencies` 52s, `verify (ubuntu-24.04)` 4m18s, `verify (macos-26)` 4m40s, `verify (windows-2025)` 6m21s | First run with desktop TS suites |
| [52240374448](https://github.com/BinhTran666/Machina/actions/runs/52240374448) (`master` @ `366e42c`) | Post-#9 push to `master` | 4m54s | `dependencies` 36s, `verify (ubuntu-24.04)` 3m52s, `verify (windows-2025)` 4m16s, `verify (macos-26)` 4m33s | No build/pnpm/Playwright caches; `master` run `52240270194` was cancelled by unconditional `cancel-in-progress: true` |

## Before / After Job Map

### Triggers, Permissions, and Cancellation

| Aspect | Before ([ci.yml](../.github/workflows/ci.yml)) | After ([ci.yml](../.github/workflows/ci.yml) + [ci-nightly.yml](../.github/workflows/ci-nightly.yml)) |
| --- | --- | --- |
| PR & push triggers | `push` (`main`, `master`), `pull_request`, `workflow_dispatch` | Unchanged on `ci.yml` (no path filters on required workflows) |
| Daily schedule | None | `ci-nightly.yml` runs daily at `04:00 UTC` + `workflow_dispatch` |
| Permissions | `contents: read` | `contents: read` everywhere; zero secrets referenced |
| Concurrency cancel | `cancel-in-progress: true` (cancelled `master` pushes too) | `cancel-in-progress: ${{ github.event_name == 'pull_request' }}` (cancels superseded PR runs only) |

### Job Inventory and Local Equivalents

| Workflow | Job ID | GitHub check name | Runner(s) | Timeout | What it enforces | Local equivalent |
| --- | --- | --- | --- | --- | --- | --- |
| `ci.yml` | `ci-scope` | `CI Scope (Linux)` | `ubuntu-24.04` | 5m | Runs [ci-scope.mts](../scripts/ci/ci-scope.mts) from a trusted checkout of `github.event.pull_request.base.sha` (Node 24 only, no npm install). Selects `docs-skills` only on `pull_request` when every changed path (both sides of renames and deletions) is approved Markdown docs, `AGENTS.md`, or inert skill docs/metadata with regular `100644` mode; fails closed to `full` otherwise | `node --test scripts/ci/ci-scope.test.mts` |
| `ci.yml` | `fast-checks` | `Fast Checks (Linux)` | `ubuntu-24.04` | 10m | Always runs intact: [Workflow policy](../scripts/ci/workflow-policy.mts), CI unit tests, skill/boundary/navigation/quality guards, binding drift, `cargo fmt`, `oxfmt`, strict `oxlint` + `@shadcn/lint` + `react-doctor`, `tsc` (app + tests + scripts), Vitest unit tests | `just check` also runs Playwright and Rust checks. Use [scoped checks](development.md#choosing-checks) during development. |
| `ci.yml` | `verify` | `verify (ubuntu-24.04)`, `verify (windows-2025)`, `verify (macos-26)` | 3-OS matrix (`fail-fast: false`) | 45m | Full mode: frozen `just setup`, pinned Playwright Chromium install, authoritative `just verify` via [run-verify-ci.mts](../scripts/ci/run-verify-ci.mts). Scoped `docs-skills` PR mode: omits native builds and browser matrix, writes [scoped summary](../scripts/ci/ci-scope-summary.mts). Both paths unconditionally enforce [verify-leg-outcome.mts](../scripts/ci/verify-leg-outcome.mts) | `just setup` then `just test-desktop-browsers` then `just verify` |
| `ci.yml` | `dependencies` | `dependencies` | `ubuntu-24.04` | 15m | Full mode: Rust `cargo-deny check` ([deny.toml](../deny.toml)) + frozen `pnpm audit --json` via [audit-policy.mts](../scripts/ci/audit-policy.mts) and [security-exceptions.json](../.github/security-exceptions.json). Scoped `docs-skills` PR mode: omits audits and writes [scoped summary](../scripts/ci/ci-scope-summary.mts). Unconditionally enforces [verify-leg-outcome.mts](../scripts/ci/verify-leg-outcome.mts) | `just audit` and `node --import tsx scripts/ci/audit-policy.mts --run` |
| `ci.yml` | `security` | `Security Scanning (Linux)` | `ubuntu-24.04` | 15m | Always runs intact: SHA256-verified `actionlint` + `zizmor --offline`, `gitleaks` (`--redact`) with synthetic policy self-test, pinned Semgrep OSS (`--metrics=off`) with rule-fixture verification | `node --import tsx scripts/ci/secret-scan.mts --verify-policy`, `node --import tsx scripts/ci/verify-semgrep-rules.mts` |
| `ci.yml` | `ci-required` | `CI required` | `ubuntu-24.04` | 5m | Runs with `if: always()`; requires explicit `success` from `ci-scope`, `fast-checks`, `verify`, `dependencies`, and `security` plus valid `CI_MODE` / event pairing via [evaluate-required-gate.mts](../scripts/ci/evaluate-required-gate.mts) | `node --import tsx --test scripts/ci/evaluate-required-gate.test.mts` |
| `ci-nightly.yml` | `advisory-refresh` | `Daily Dependency & Full-History Security Audit` | `ubuntu-24.04` | 15m | Refreshes RustSec and npm advisories daily without commits, full-history redacted Gitleaks scan, full Semgrep OSS scan, workflow audits | `just audit`, `node --import tsx scripts/ci/audit-policy.mts --run`, `node --import tsx scripts/ci/secret-scan.mts --run --full-history` |
| `ci-nightly.yml` | `cold-cache-verify` | `Cold-Cache Verify & Synthetic UI Smoke (Linux)` | `ubuntu-24.04` | 45m | Clean install with zero restored caches, full `just verify`, headless synthetic UI fixture captures (`Button:variants`, `SecuritySurface:approvalCard`) | `just verify` and `just fixtures-shot "design-system/primitives/Button:variants" both` |

Existing required check names (`verify (ubuntu-24.04)`, `verify (windows-2025)`, `verify (macos-26)`, `dependencies`, and `CI required`) are preserved verbatim with zero trigger path filters and zero branch-protection changes.

### PR-Scoped Docs and Skill Mode (`docs-skills` vs `full`)

CI runs in exactly two modes decided by `ci-scope` using the **trusted base commit** (`github.event.pull_request.base.sha`):

- **`docs-skills` (PR-only):** Applies **only** on `pull_request` when every changed path (both sides of renames and deletions) is approved Markdown documentation (`README.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `THIRD_PARTY_NOTICES.md`, `docs/**/*.md` excluding `docs/research/**`, `AGENTS.md`) or inert skill files under `.agents/skills/<name>/` (`*.md` outside `scripts/`, `agents/openai.yaml`, `metadata.json`, `LICENSE`, `LICENSE.txt`) with regular file mode `100644`. `Fast Checks (Linux)` and `Security Scanning (Linux)` still run intact; each `verify` OS leg and `dependencies` stays visible with an accurate summary and unconditional outcome verification while omitting native builds, Playwright browser matrix, and dependency audits.
- **`full` (fail-closed default):** Mandatory for all `push`, `merge_group`, and `workflow_dispatch` runs, shallow repositories, mismatched checkout `HEAD` (must equal `head.sha` or be a verified synthetic merge with exact `[base.sha, head.sha]` parents), ambiguous merge bases, executable skills (`.agents/skills/*/scripts/**`, `.py`, `.sh`, mode `100755`), `.agents/skills.lock.json`, `.github/**`, `scripts/**` (including classifier edits), HTML files, manifests, product edits, symlinks/submodules/typechanges, missing/unknown refs, empty or malformed diffs, missing base classifier, and mixed changes. Step summaries report safe counts and reasons without echoing raw untrusted filenames. Measure actual runner time after rollout before claiming wall-time savings.

## Coding-Agent Quality Control & Strict Lint Policy

Full verification and CI enforce all four static layers. Local handoffs use the [checks for the changed behavior](development.md#choosing-checks).

1. **Strict Oxlint & Design-System Rules** ([.oxlintrc.json](../.oxlintrc.json), [oxlint.design-system.json](../oxlint.design-system.json)):
   - Bans `debugger`, `eval`, `new Function`, `javascript:` URLs, empty `catch` blocks, `dangerouslySetInnerHTML`, `@ts-ignore`, `@ts-nocheck`, unreasoned `@ts-expect-error`, explicit `any`, and production `console.*` in `apps/desktop/src/**`.
   - Enforces `react-hooks/rules-of-hooks`, `react-hooks/exhaustive-deps`, `react-doctor`, and `@shadcn/lint` (`no-restyle`, `no-raw-colors`, `require-static-classes`).
2. **Architecture & Boundary Guardrails** ([boundaries.mts](../scripts/boundaries.mts), [check-workspace-invariants.mts](../scripts/check-workspace-invariants.mts)):
   - Enforces Rust crate dependency edges, workspace lint inheritance, picker isolation, sibling feature APIs, file line budgets (`.ts` <= 300, `.tsx` <= 400), no vague module names (`utils`/`helpers`/`misc`), and Tauri shell capability isolation.
3. **Cross-Platform Coding-Agent Quality & Static Security Guard** ([quality-guard.mts](../scripts/ci/quality-guard.mts)):
   - Runs in `just check`, `just check-diff`, `just verify`, and `fast-checks` using Git and the pinned Rust toolchain.
   - Rejects committed `.env` / `.local/` files, unexplained lint/security suppressions (including Rust `#[allow(clippy::unwrap_used)]` / `#[allow(unsafe_code)]`), focused or unconditionally skipped tests (`.only`, `.skip`, bare `#[ignore]`), DOM XSS sinks, `eval`/`new Function`, desktop references to provider secret env vars, interpolated shell `exec`/`execSync` calls, weakened Tauri CSP, and `playwright-core` vs `@playwright/test` version drift.
4. **Rust Workspace Safety Lints** ([Cargo.toml](../Cargo.toml), [test-clippy.mts](../scripts/test-clippy.mts)):
   - `unsafe_code = "forbid"`, `clippy::all`, `unwrap_used`, `expect_used`, `panic`, `todo`, `unimplemented`, `dbg_macro`, `await_holding_lock`, and `wildcard_enum_match_arm` denied; verified by the negative unwrap-rejection fixture on every `just verify`.

### Tier 1 blocking checks

Run `node --import tsx scripts/ci/infra-tests.mts` to discover every `scripts/**/*.test.mts` suite. Empty discovery fails. Both Fast Checks and `just verify` run this command. The suite parses the CI workflow as YAML and checks that mandatory commands remain in unconditional steps in their owning jobs. Changes to a required command should update [the execution contract](../scripts/ci/workflow-execution.mts) and its mutation tests together.

- [Type-aware Oxlint](../oxlint.promises.json) checks desktop source and tests for floating promises. Await the operation or handle rejection. Use explicit `void` only for deliberate background tasks with error handling.
- [The syntax guard](../scripts/ci/code-quality.mts) checks desktop code and Node scripts for casts through `unknown` or `any` and silent error handlers. For intentional best-effort cleanup, explain why failure can be ignored with a `// reason: ...` comment inside the handler.
- Tests must observe a result. Constant assertions, self-comparisons and timer sleeps fail. For browser state, use `await expect(locator).toHaveCount(2)` or `await expect.poll(() => locator.inputValue()).toContain(fragment)`. Capture a named snapshot when the value at a particular instant is itself the contract.
- The Rust guard reads `deny` and `forbid` from workspace lint tables. It rejects production suppressions of protected lints and detects removal or weakening relative to the base manifest. When lint rules change, it checks group membership with the pinned Clippy driver and applies Cargo priorities before comparing levels. Fast Checks fetches history and sets `REVIEW_BASE` from the event. Local checks default to `HEAD` and can use a full base commit SHA in that variable. A missing base stops the check and identifies the commit to fetch.

### Tier 2 review warnings

Run `corepack pnpm run review:quality` after `just setup`. The advisory Fast Checks step prints the full report. Inline annotations cover new findings in changed files compared with `REVIEW_BASE`. Moving a function or editing comments leaves its syntax unchanged and does not repeat an existing complexity warning. Warnings do not affect the job verdict.

- [Review signals](../scripts/ci/review-signals.mts) scan desktop TypeScript and Node scripts. They flag repeated syntax blocks of at least four statements and 250 characters, functions scoring above 20 for nesting-weighted decisions, three or more suppression comments in one file, desktop exports with only test consumers among resolved relative imports and test callbacks with no detected outcome assertion. Check helper-based assertions manually.
- [Knip](../knip.json) lists potentially unused files, exports, types and dependencies. Review forwarding modules and compatibility aliases for external consumers before removing anything.
- The report compares direct runtime dependency names in package and Cargo manifests against the same base as the Rust guard. It includes target-specific dependencies and excludes development dependencies.

### Reading PR feedback

Run `just pr-feedback <N>` for an allowlisted PR. It reads GitHub's check rollup on the current head, including legacy commit statuses, and the existing review report. Filter CI output with `just pr-warnings <N>` or `just pr-failures <N>`. All three accept `--json`. JSON includes the head, total and pending counts, selected checks and their annotations. Combined output adds unresolved conversation IDs and the sanitized review report.

On the same head, only the latest run per app, workflow, event and check name contributes annotations and counts. Queued runs without start times use the check run ID for ordering. Commit statuses use the latest creation time per context.

A successful command means retrieval completed. Check the job result and required flag separately from annotation severity. A successful job can carry failure annotations. The failure view also includes cancellations, timeouts and checks requiring action. Missing or pending checks leave verification open. Rerun after pushes or reruns. Incomplete pagination, changed heads and access failures stop retrieval.

GitHub may limit inline annotations. Use the local Tier 2 report for baseline findings and Knip results. Annotations have no conversation to resolve. Verify each finding in the checkout and preserve intentional public APIs.

### Designing Lint and Guardrail Rules

Before adding a checker, run a failing example against the existing owners. Extend the owner that already sees the input. Add a custom check only for a demonstrated gap, and move its positive and negative examples with it when ownership changes.

| Concern | Owner |
| --- | --- |
| Language and framework rules | Type system, Clippy and Oxlint configuration first |
| Rust source patterns beyond compiler lints | [Semgrep rules](../.semgrep/machina.yml) with paired fixtures under `.semgrep/tests/` |
| JS/TS source security and test discipline | [Quality guard](../scripts/ci/quality-guard.mts) and its [code checks](../scripts/ci/code-quality.mts). Cover scripts and tests as well as desktop source. Oxlint alone misses cases such as window.eval and object-form HTML props. |
| Import boundaries, picker isolation and Tauri capabilities | [Boundaries](../scripts/boundaries.mts) |
| Workflow syntax and general security | actionlint and offline zizmor in the security and nightly audits |
| Machina workflow requirements | [Workflow policy](../scripts/ci/workflow-policy.mts) rejects duplicate keys and aliases to keep workflow fields explicit. It runs after `just setup` in fast checks and full verification, including the nightly cold run. [Execution tests](../scripts/ci/workflow-execution.test.mts) check which commands actually run. |
| Advisory complexity and maintainability | [Review signals](../scripts/ci/review-signals.mts) |

Use these criteria for each change.

1. **Solve the root failure class, not the symptom:** Identify *why* the mistake could compile or pass review (for example, untyped JSON construction, string-literal map lookups, or wildcard enum matches) rather than matching today's specific method prefix, field name, or provider with a hardcoded regex.
2. **Enforce at the strongest structural layer first:**
   - **Type system & API boundaries:** Typed Serde structs, enums, and validated newtypes so invalid payloads or unknown variants fail to compile.
   - **Compiler / language linters:** Workspace-wide lints in [Cargo.toml](../Cargo.toml) (`[workspace.lints]`) and [.oxlintrc.json](../.oxlintrc.json) before crate-local attributes.
3. **Scope to all production code by default:** Target `crates/**/src/**`, `apps/**/src/**`, or `apps/desktop/src/**` so new modules inherit the guardrail automatically, while keeping test files free to express independent wire/fixture assertions.
4. **Prove both failure and pass cases:** Back every new guardrail with positive (`ruleid:`) and negative (`ok:`) fixtures (or unit tests) and verify it catches the motivating bug without false positives.

## Security Scanning Policy

### Scanners, Versions, and Integrity

| Layer | Tool & Pin | Integrity Check | Local Credential-Free Fallback |
| --- | --- | --- | --- |
| Rust advisories, bans, licenses | `cargo-deny` via `EmbarkStudios/cargo-deny-action` (pinned SHA) | Full 40-char action SHA | `just audit` (`cargo deny check`) |
| JS frozen dependency graph | `corepack pnpm audit --json` via [audit-policy.mts](../scripts/ci/audit-policy.mts) | Pinned `pnpm@10.34.3` | Same command locally |
| Workflow syntax & security | `actionlint v1.7.12`, `zizmor v1.33.1` (`--offline`) | Verified SHA256 in [install-pinned-tool.mts](../scripts/ci/install-pinned-tool.mts) | [workflow-policy.mts](../scripts/ci/workflow-policy.mts) |
| Secret scanning | `gitleaks v8.30.1` (`--redact`, [.gitleaks.toml](../.gitleaks.toml)) | Verified SHA256 in [install-pinned-tool.mts](../scripts/ci/install-pinned-tool.mts) | [secret-scan.mts](../scripts/ci/secret-scan.mts) fallback patterns |
| Rust source security (SAST) | `semgrep==1.190.0` via pinned `uv 0.14.0` ([.semgrep/machina.yml](../.semgrep/machina.yml)) | Pinned `uv` SHA256 + pinned top-level `semgrep==1.190.0` (transitive PyPI wheels resolve at install time) + `--metrics=off` | `node --import tsx scripts/ci/verify-semgrep-rules.mts --require-semgrep` |

### Optional Semgrep Cloud Managed Scans (Owner-Controlled, 0 GHA Minutes)

The `security` job runs Semgrep OSS locally with `--metrics=off --disable-version-check` so pull requests work without tokens, secrets, or source uploads. If the repository owner also wants **Semgrep Cloud Managed Scans** (0 GitHub Actions minutes, managed dashboard):

1. Enable the Semgrep GitHub App in Semgrep Cloud Platform directly on the canonical repository (owner action outside this PR).
2. Sync [.semgrep/machina.yml](../.semgrep/machina.yml) as custom repository rules in Semgrep UI (matching the local rule test suite under `.semgrep/tests/`).
3. Do **not** add `SEMGREP_APP_TOKEN` or upload steps into `.github/workflows/ci.yml` for untrusted PRs.
4. Note the privacy boundary: enabling Semgrep Cloud Managed Scans grants Semgrep's GitHub App read access to repository code; keep it disabled if source must stay strictly inside GitHub runners.

### Severity Handling, Baselines, Expiring Exceptions, and Scanner Outages

- **Blocking immediately:** confirmed secret findings (`gitleaks`), `cargo-deny` violations, `high` / `critical` `pnpm audit` advisories, `actionlint` / `zizmor` / `workflow-policy` findings, `quality-guard` findings, and `ERROR`-severity Semgrep rules.
- **Time-boxed reporting phase:** `WARNING`-severity Semgrep rules (currently `machina-no-rust-shell-command`) are logged to `$GITHUB_STEP_SUMMARY` while execution adapters are built so findings can be inventoried before promotion to `ERROR`.
- **Expiring exceptions:** time-boxed waivers live exclusively in [.github/security-exceptions.json](../.github/security-exceptions.json). Every entry requires `id`, `ecosystem`, `package`, `severity`, `reason`, `owner`, an `https://` `trackingUrl`, and an ISO `expiresOn` date (`YYYY-MM-DD`). Wildcards (`*`) and expired entries automatically fail CI. No blanket ignores or permanent bypasses are permitted.
- **Scanner outages vs clean scans:** [audit-policy.mts](../scripts/ci/audit-policy.mts), [secret-scan.mts](../scripts/ci/secret-scan.mts), [verify-semgrep-rules.mts](../scripts/ci/verify-semgrep-rules.mts), [run-semgrep.mts](../scripts/ci/run-semgrep.mts), and [install-pinned-tool.mts](../scripts/ci/install-pinned-tool.mts) exit with status `2` when a scanner binary is missing, checksum verification fails, or an advisory registry returns malformed/error data. A scanner outage is always a distinct failure and never turns a check green.

### What Metadata Leaves the Runner

| Step | External Endpoint | Data Sent | Private Source or Secrets Sent? |
| --- | --- | --- | --- |
| `cargo-deny check` | RustSec advisory DB (GitHub) | HTTPS fetch of public advisory database | No |
| `pnpm audit --json` | npm registry audit API | Package names and versions from `pnpm-lock.yaml` | No source code or secrets |
| `resolve-ci-paths.mts --tools-only` (`security`) | None (local path calculation only) | None (does not invoke Corepack/npm) | No |
| `install-pinned-tool.mts` | GitHub Releases (`actionlint`, `zizmor`, `gitleaks`) | HTTPS GET for pinned Linux x64 release tarballs | No |
| `uv tool install semgrep==1.190.0` | PyPI | Package install request for `semgrep==1.190.0` and its transitive Python wheels | No |
| `semgrep scan --metrics=off --disable-version-check` | None (local execution only) | None | No |
| `zizmor --offline` / `actionlint` / `gitleaks` | None (local execution only) | None | No |

## PR Security, Cache Isolation, and Diagnostics

- Every job runs with `permissions: { contents: read }` and zero repository secrets.
- Every third-party action is pinned to a reviewed 40-character commit SHA and every `actions/checkout` disables credential persistence (`persist-credentials: false`).
- `pull_request_target` and `workflow_run` triggers are forbidden.
- Dynamic GitHub expressions are passed only via `env:`, never interpolated directly inside `run:` shell commands.
- **Cache write isolation:** On `pull_request`, all caches (`pnpm` store, Playwright Chromium, `Swatinem/rust-cache`, scanner archives, `uv` cache) are **restore-only** (`actions/cache/restore` or `save-if` restricted to `push` on `master`/`main`). Untrusted PR runs cannot poison caches.
- **No PR artifact leakage:** Untrusted PR runs upload zero workflow artifacts (so raw Playwright traces or local paths are never published and PR artifacts cannot feed any privileged job). Concise failure diagnostics and reproduction commands are written to `$GITHUB_STEP_SUMMARY`.

## Aggregate Gate, Branch-Protection Migration, Cold-Cache Check, and Rollback

### Aggregate Gate (`CI required`)

`ci-required` (`name: CI required`) declares `if: always()` and `needs: [ci-scope, fast-checks, verify, dependencies, security]`. [evaluate-required-gate.mts](../scripts/ci/evaluate-required-gate.mts) passes **only** when all five upstream jobs are present and explicitly report `success`, `CI_MODE` is valid (`full` or `docs-skills`), and `docs-skills` is paired exclusively with `pull_request`. Any `failure`, `skipped`, `cancelled`, missing job, invalid scope, or non-PR scoped run fails `CI required`.

### Owner-Controlled Branch-Protection Migration (Settings Outside This Repo)

The active master ruleset now requires the GitHub Actions check `CI required` alongside all four original checks. Retain those checks until a separate owner decision. For a future migration follow these steps.

1. Keep existing required checks (`verify (ubuntu-24.04)`, `verify (windows-2025)`, `verify (macos-26)`, `dependencies`) enabled while merging this PR.
2. Observe at least two green default-branch + PR runs confirming exact GitHub check names (`Fast Checks (Linux)`, `verify (ubuntu-24.04)`, `verify (windows-2025)`, `verify (macos-26)`, `dependencies`, `Security Scanning (Linux)`, `CI required`).
3. Add `CI required` alongside existing required checks in repository branch protection / rulesets.
4. Once `CI required` is verified on both a passing PR and a failing PR, optionally replace the four individual required checks with `CI required` alone.

### Cold-Cache Check and Rollback

- **Cold-cache check:** Run `CI Nightly` (`cold-cache-verify`), which restores zero caches and proves clean-machine setup, Playwright installation, `just verify`, and synthetic UI fixture captures pass from scratch.
- **Rollback.** Revert only the failing cache or scanner change in a reviewed PR. Preserve the `pull_request` and `merge_group` triggers, the aggregate job and all its dependencies. Restoring the entire workflow from `366e42c` would omit both the merge queue trigger and the aggregate check, leaving required results missing.
- **Verify the rollback.** Compare the live master ruleset with the proposed workflow. Confirm GitHub Actions reports `verify (ubuntu-24.04)`, `verify (windows-2025)`, `verify (macos-26)`, `dependencies` and `CI required` on the PR and merge group. Stop if any required job is missing. Changes to rules or protection require a separate owner decision.

## Host Coverage Boundaries

| Execution Path | Covered by Hosted CI? | Notes |
| --- | --- | --- |
| Native Linux (`ubuntu-24.04`) | Yes (`verify (ubuntu-24.04)`) | Rust, Clippy, Tauri debug build, Vitest, headless Playwright Chromium |
| Native Windows (`windows-2025`) | Yes (`verify (windows-2025)`) | Rust, Clippy, Tauri debug build, Vitest, headless Playwright Chromium |
| Native macOS (`macos-26`) | Yes (`verify (macos-26)`) | Rust, Clippy, Tauri debug build, Vitest, headless Playwright Chromium |
| Windows desktop + WSL2 execution host | **No** | Must be verified on a real Windows + WSL2 host separately |
| Native WebView2 / WKWebView / WebKitGTK GUI, DPI, IME, focus transfer | **No** | Headless Chromium specs do not prove native webview engines; use `just smoke-windows` and native desktop runs |

## Offline Validation Matrix

Run the complete offline validation suite locally:

```sh
node --import tsx --test scripts/ci/audit-policy.test.mts scripts/ci/ci-scope.test.mts scripts/ci/evaluate-required-gate.test.mts scripts/ci/install-pinned-tool.test.mts scripts/ci/quality-guard.test.mts scripts/ci/resolve-ci-paths.test.mts scripts/ci/run-verify-ci.test.mts scripts/ci/secret-scan.test.mts scripts/ci/verify-leg-outcome.test.mts scripts/ci/verify-semgrep-rules.test.mts scripts/ci/workflow-execution.test.mts scripts/ci/workflow-policy.test.mts
```

| Scenario | Test / Probe | Expected Outcome |
| --- | --- | --- |
| Unpinned third-party action (`actions/checkout@v7`) | `scripts/ci/workflow-policy.test.mts` | Fails (`pin-action-sha`) |
| Excessive permissions (`contents: write`, job `security-events: write`, missing block) | `scripts/ci/workflow-policy.test.mts` | Fails (`read-only-permissions`) |
| Missing `persist-credentials: false`, `pull_request_target`, unsafe `${{ }}` in `run:`, PR secret, unisolated PR cache write | `scripts/ci/workflow-policy.test.mts` | Fails respective policy rules |
| Synthetic secret token (`ghp_...`, `lin_api_...`) | `scripts/ci/secret-scan.test.mts` + `secret-scan.mts --verify-policy` | Fails detection cleanly with `<redacted>` output (zero secret echo) |
| Known vulnerable synthetic `pnpm audit` high/critical report + expired waiver | `scripts/ci/audit-policy.test.mts` | Fails (`policy_violation`, exit `1`) |
| Broken verification / zero-test Vitest or Playwright output | `scripts/ci/run-verify-ci.test.mts` | Fails with exact command & reproduction hint |
| Missing scanner binary or registry/parse outage (`gitleaks`, `semgrep`, `pnpm audit`) | `secret-scan.test.mts`, `verify-semgrep-rules.test.mts`, `audit-policy.test.mts` | Fails distinctly (`scanner_error` / exit `2`, never clean) |
| Aggregate gate (`success`, `failure`, `skipped`, `cancelled`, absent job, malformed JSON) | `scripts/ci/evaluate-required-gate.test.mts` | Passes **only** on complete `success` set |
| Clean repository workflow + policies + quality guard | `node --import tsx scripts/ci/workflow-policy.mts`, `node --import tsx scripts/ci/quality-guard.mts`, `just agent verify` | Passes cleanly (`exit 0`) |
