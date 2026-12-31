# Machina skill catalog

These skills live in the checkout under [`.agents/skills`](../.agents/skills/). Use `just skills` to see all groups, then `just skills <group>` to list entry paths. Read an individual SKILL.md and the relevant references. No global installation is required.

| Group       | Choose by task                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| workflow    | `manger` coordinates Orca workers. `machina-plan`, `machina-implement`, `machina-diagnose`, `machina-fire-pr` and `machina-fix-pr` cover preparation through review.                                                                                                                                                                                                                                                       |
| planning    | Use `grill-with-docs` for requested design interviews, `grilling` for questions and `domain-modeling` for terms and decisions. Use `to-spec`, `to-tickets` and `triage` for local drafts.                                                                                                                                                                                                                |
| engineering | `codebase-design` covers module interfaces. `tdd` and `diagnosing-bugs` cover failing examples and regression tests. `principle-boundary-discipline` and `principle-type-system-discipline` guide validation and types.                                                                                                                                                                                  |
| rust        | `rust-skills` includes all 268 rules. For example, start with [cancellation safety](../.agents/skills/rust-skills/rules/async-cancel-safety.md) when a stream loses a partial read.                                                                                                                                                                                                                      |
| acp         | `agent-client-protocol` includes lifecycle and capability references. Verify version-sensitive guidance against the negotiated protocol, actual dependencies and adapter tests. The upstream notes are an October 2026 snapshot.                                                                                                                                                                         |
| tauri       | `tauri-ipc`, `tauri-security` and `tauri-window` cover the native shell. Check the pinned Tauri version and local capability list first. Examples include placeholder plugin names.                                                                                                                                                                                                                      |
| security    | `tauri-security` and `principle-boundary-discipline` cover permissions and input validation.                                                                                                                                                                                                                                                                                                             |
| frontend    | `typescript-best-practices`, `vercel-react-best-practices`, `vercel-composition-patterns`, `frontend-design-review` and `diffs`. Use client-side React rules for this Vite app. Pierre documentation does not install the diff library.                                                                                                                                                                  |
| design      | `emil-design-eng`, `improve-animations`, `choreograph`, `animation-vocabulary`, `pick-ui-library`, `ui-research`, `prototype`, `break-ui`, `fix-layout-shift`, `learn-taste`, `ask-emil` and `ask-sonner` (from `emilkowalski/skills`; mobile, gesture, Apple-specific, and Swift skills omitted). Keep Machina's `radix-ui`, `SecuritySurface`, and [styleguide.md](styleguide.md) rules authoritative. |
| mcp         | `mcp-builder` applies when building an MCP server. For passing server configuration to an agent, start with ACP.                                                                                                                                                                                                                                                                                         |
| review      | `coderabbit-autofix` triages existing CodeRabbit PR threads with Machina's overrides (see `machina-fix-pr` and [GitHub untrusted-input rules](github-untrusted-input.md)).                                                                                                                                                                                                                                   |

## Choosing a workflow

Use [Machina Manager](../.agents/skills/manger/SKILL.md) in an Orca chat in this checkout. Try `/manger Work through the ready issues in M1` to delegate implementation in separate worktrees, or `/manger What is blocked in M1?` for a read-only update. Codex also accepts `$manger`. Worker dispatch requires Orca's `orchestration` skill. The skill includes its Noodle-inspired scheduling rules locally and keeps private run checkpoints under `.local/manger/`. Scheduling requires no Noodle installation or web lookup.

The Manager [investigates before dispatch](../.agents/skills/manger/SKILL.md#prepare-work-before-dispatch). A small change can use a known example and a focused check. For a migration or shared design change, the Manager uses one local implementation brief, tests the assumptions and reviews a representative path before expanding. Publication needs separate authorization.

The Manager [selects worker models](../.agents/skills/manger/SKILL.md#worker-model-selection) per assignment. Top covers hard problems and design proposals, mid covers independent implementation, and low follows a proven pattern with explicit commands and stop conditions. The Manager retains design and acceptance responsibility on every tier.

| Request | New workers |
| --- | --- |
| `/manger implement feature A` | Choose a preset for each assignment automatically |
| `/manger implement feature A --tier mid` | Choose between `neon-med` and `neon-orch` |
| `/manger implement feature A Neon` | Pin Gemini Neon High, also available as `--worker neon` |
| `/manger implement feature A using deepseek, review with astra` | DeepSeek V4.1 Flash 1214 High implements, then GPT-6.3 Astra High reviews |

Quote a literal name, as in `/manger implement theme "Neon"`. Use the [preset table](../.agents/skills/manger/SKILL.md#worker-model-selection) for all seven aliases and exact effort levels.

The [planning workflow](../.agents/skills/machina-plan/SKILL.md) owns brief output. Use imported tracker skills for vetted intake and drafting. Reserve interviews for requested design work or unresolved owner decisions.

Skills with `allow_implicit_invocation: false` in `agents/openai.yaml` require explicit selection in Codex. In particular, request `ask-emil`, `prototype`, `pick-ui-library` and `learn-taste` only when needed. Use `ask-sonner` only for explicit Sonner evaluation or use. The [desktop rules](../apps/desktop/AGENTS.md) govern all UI reviews.

## Trust and maintenance

The [manifest](../.agents/skills.lock.json) pins 35 imports. Local workflows are editable. `just skills-check` checks entry names, descriptions and imported directory hashes offline. The same check runs during normal verification.

The tracker skills use local drafts by default. Keep external actions within the user's authorization. The optional bug reproduction script is a shell template. Microsoft's optional Python evaluator can launch processes, use network endpoints and call a model service. Installation does not provision these dependencies, start servers or enable hooks.

Local adaptations include explicit invocation policies, vetted tracker intake, shared brief and ADR formats, CodeRabbit permissions, desktop constraints, test selection and version cautions. Rust repository build scripts and CI were omitted. See [notices](../THIRD_PARTY_NOTICES.md).

When updating, inspect the pinned source and any changed scripts, reapply local edits and check licenses before changing the manifest. To calculate each directory hash, sort its slash-separated relative file paths, then hash the concatenation of each path, a NUL byte, the lowercase SHA-256 hex digest of its UTF-8 contents with LF line endings and a newline. Review the diff and run `just agent check-diff` before committing.
