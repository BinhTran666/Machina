set windows-shell := ["powershell.exe", "-NoProfile", "-Command"]

default:
    @just --list

# Report tool versions and verify native prerequisites manually if a build fails.
doctor:
    @node scripts/tasks.mjs doctor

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
    @node scripts/fixtures/fixtures-shot.mjs --list

# Render component fixtures headlessly to .local/fixtures/actual/.
fixtures-shot target theme="dark" scale="1":
    @node scripts/fixtures/fixtures-shot.mjs {{target}} --theme {{theme}} --scale {{scale}}

# Render a fixture and stitch it side-by-side against a local reference PNG or id.
fixtures-compare machina_id reference theme="dark" scale="1" ref_label="Reference":
    @node scripts/fixtures/fixtures-compare.mjs {{machina_id}} {{reference}} --theme {{theme}} --scale {{scale}} --ref-label {{ref_label}}

# Check architecture, lint, tests and generated files.
check:
    @node scripts/tasks.mjs check

# Check the affected workspace areas, including new files.
check-diff:
    @node scripts/tasks.mjs check-diff

# Run all checks, the Clippy rejection fixture and native debug build.
verify:
    @node scripts/tasks.mjs verify

# Show a concise result and retain the full local log.
[arg("task", pattern="check|check-diff|verify")]
agent task="check":
    @node scripts/tasks.mjs {{task}} --summary

# List Markdown headings or read a named section.
docs $file="README.md" $heading="":
    @node scripts/docs.mjs

codegen:
    @node scripts/bindings.mjs

check-codegen:
    @node scripts/bindings.mjs --check

# List skill groups or show the entry points for one topic.
[arg("topic", pattern="[a-z-]+")]
skills topic="all":
    @node scripts/skills.mjs {{topic}}

# Check the project skill catalog and pinned dependency hashes.
skills-check:
    @node scripts/skills.mjs --check

# Dependency policy and advisory audit. Requires cargo-deny.
audit:
    cargo deny check --hide-inclusion-graph

# Exercise the embedded Windows shell after verify in an interactive desktop session.
[windows]
smoke-windows:
    pwsh.exe -NoProfile -File scripts/smoke-windows.ps1
