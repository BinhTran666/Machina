set windows-shell := ["powershell.exe", "-NoProfile", "-Command"]
node_loader := shell("node -e \"process.stdout.write(process.features.typescript ? '' : '--import tsx')\"")

default:
    @just --list

# Report tool versions and verify native prerequisites manually if a build fails.
doctor:
    node --version
    rustc --version
    cargo --version
    corepack pnpm --version
    just --version

# Install JavaScript packages from the lockfile.
setup:
    corepack pnpm install --frozen-lockfile

# Launch the Tauri shell with the Vite development server.
dev:
    corepack pnpm dev

# Launch the dev-only component fixture explorer in a browser.
fixtures-dev:
    corepack pnpm --filter @machina/desktop exec vite --config vite.fixtures.config.ts

# List all component fixture IDs (*.fixture.tsx).
fixtures-list:
    @node {{node_loader}} scripts/fixtures/fixtures-shot.mts --list

# Render component fixtures headlessly to .local/fixtures/actual/.
fixtures-shot $target $theme="dark" $scale="1":
    @node -e "const { spawnSync } = require('node:child_process'); const a = process.features.typescript ? [] : ['--import', 'tsx']; process.exit(spawnSync(process.execPath, [...a, 'scripts/fixtures/fixtures-shot.mts', process.env.target, '--theme', process.env.theme, '--scale', process.env.scale], { stdio: 'inherit' }).status ?? 1)"

# Render a fixture and stitch it side-by-side against a local reference PNG or id.
fixtures-compare $machina_id $reference $theme="dark" $scale="1" $ref_label="Reference":
    @node -e "const { spawnSync } = require('node:child_process'); const a = process.features.typescript ? [] : ['--import', 'tsx']; process.exit(spawnSync(process.execPath, [...a, 'scripts/fixtures/fixtures-compare.mts', process.env.machina_id, process.env.reference, '--theme', process.env.theme, '--scale', process.env.scale, '--ref-label', process.env.ref_label], { stdio: 'inherit' }).status ?? 1)"

# Run desktop typecheck, Vitest unit tests and Playwright headless browser specs.
test-desktop:
    corepack pnpm --filter @machina/desktop test

# Run desktop Vitest unit tests (use pnpm --filter @machina/desktop run test:unit <path> for focused runs).
test-desktop-unit:
    corepack pnpm --filter @machina/desktop run test:unit

# Run desktop Playwright headless browser specs (use pnpm --filter @machina/desktop run test:e2e <path> for focused runs).
test-desktop-e2e:
    corepack pnpm --filter @machina/desktop run test:e2e

# Install the pinned Playwright Chromium browser for local desktop E2E runs.
test-desktop-browsers:
    corepack pnpm --filter @machina/desktop exec playwright install chromium

# Check architecture, lint, tests and generated files.
check:
    @node {{node_loader}} scripts/tasks.mts check

# Fast inner-loop clippy (--no-deps) and tests for one Rust workspace crate.
check-crate package:
    @node {{node_loader}} scripts/tasks.mts check-crate {{package}}

# Check the affected workspace areas, including new files.
check-diff:
    @node {{node_loader}} scripts/tasks.mts check-diff

# Run all checks, the Clippy rejection fixture and native debug build.
verify:
    @node {{node_loader}} scripts/tasks.mts verify

# Show a concise result and retain the full local log.
[arg("task", pattern="check|check-diff|verify")]
agent task="check":
    @node {{node_loader}} scripts/tasks.mts {{task}} --summary

# List Markdown headings or read a named section.
docs $file="README.md" $heading="":
    @node {{node_loader}} scripts/docs.mts

codegen:
    @node {{node_loader}} scripts/bindings.mts

check-codegen:
    @node {{node_loader}} scripts/bindings.mts --check

# List skill groups or show the entry points for one topic.
[arg("topic", pattern="[a-z-]+")]
skills topic="all":
    @node {{node_loader}} scripts/skills.mts {{topic}}

# Check the project skill catalog and pinned dependency hashes.
skills-check:
    @node {{node_loader}} scripts/skills.mts --check

# Read-only GitHub milestone and workflow state summary.
backlog:
    @node {{node_loader}} scripts/issues.mts backlog

# List executable, unblocked state:ready GitHub issues.
next:
    @node {{node_loader}} scripts/issues.mts next

# Fetch a structured dispatch summary for one GitHub issue.
[arg("number", pattern="[1-9][0-9]*")]
issue number:
    @node {{node_loader}} scripts/issues.mts issue {{number}}

# Validate an implementation brief from a GitHub issue number or local Markdown file.
[arg("flags", pattern="--strict-sha")]
spec-check $target *flags:
    @node {{node_loader}} scripts/issues.mts spec-check-env {{flags}}

# List open issues waiting on an owner decision.
decisions:
    @node {{node_loader}} scripts/issues.mts decisions

# Inspect pull requests, CI checks and AC coverage for an issue.
[arg("number", pattern="[1-9][0-9]*")]
review number:
    @node {{node_loader}} scripts/issues.mts review {{number}}

# Fetch sanitized, unresolved CodeRabbit review threads for an allowlisted PR.
[arg("number", pattern="[1-9][0-9]*")]
pr-reviews number:
    @node {{node_loader}} scripts/issues.mts pr-reviews {{number}}

# Show current CI checks, annotations and sanitized review feedback.
[arg("number", pattern="[1-9][0-9]*")]
[arg("flags", pattern="--json")]
pr-feedback number *flags:
    @node {{node_loader}} scripts/issues.mts pr-feedback {{number}} {{flags}}

# Show warning annotations for the current PR head.
[arg("number", pattern="[1-9][0-9]*")]
[arg("flags", pattern="--json")]
pr-warnings number *flags:
    @node {{node_loader}} scripts/issues.mts pr-warnings {{number}} {{flags}}

# Show failed checks and failure annotations for the current PR head.
[arg("number", pattern="[1-9][0-9]*")]
[arg("flags", pattern="--json")]
pr-failures number *flags:
    @node {{node_loader}} scripts/issues.mts pr-failures {{number}} {{flags}}

# Preview or apply (.github/tracker-config.json) GitHub labels and milestones (pass --apply to write).
[arg("flags", pattern="--apply")]
tracker-sync *flags:
    @node {{node_loader}} scripts/issues.mts sync-config {{flags}}

# Dependency policy and advisory audit. Requires cargo-deny.
audit:
    cargo deny check --hide-inclusion-graph

# Exercise the embedded Windows shell after verify in an interactive desktop session.
[windows]
smoke-windows:
    pwsh.exe -NoProfile -File scripts/smoke-windows.ps1
