# Machina skill catalog

These skills live in the checkout under [`.agents/skills`](../.agents/skills/). Use `just skills` to see all groups, then `just skills <group>` to list entry paths. Read an individual SKILL.md and the relevant references. No global installation is required.

| Group | Choose by task |
| --- | --- |
| workflow | `machina-plan`, `machina-implement`, `machina-diagnose` and `machina-pr` are the original repository workflows. |
| planning | Use `grill-with-docs` for requested design interviews, `grilling` for questions and `domain-modeling` for terms and decisions. Use `to-spec`, `to-tickets` and `triage` for local drafts. |
| engineering | `codebase-design` covers module interfaces. `tdd` and `diagnosing-bugs` cover failing examples and regression tests. `principle-boundary-discipline` and `principle-type-system-discipline` guide validation and types. |
| rust | `rust-skills` includes all 268 rules. For example, start with [cancellation safety](../.agents/skills/rust-skills/rules/async-cancel-safety.md) when a stream loses a partial read. |
| acp | `agent-client-protocol` includes lifecycle and capability references. Verify version-sensitive guidance against the negotiated protocol, actual dependencies and adapter tests. The upstream notes are an October 2026 snapshot. |
| tauri | `tauri-ipc`, `tauri-security` and `tauri-window` cover the native shell. Check the pinned Tauri version and local capability list first. Examples include placeholder plugin names. |
| security | `tauri-security` and `principle-boundary-discipline` cover permissions and input validation. |
| frontend | `typescript-best-practices`, `vercel-react-best-practices`, `vercel-composition-patterns`, `frontend-design-review` and `diffs`. Use client-side React rules for this Vite app. Pierre documentation does not install the diff library. |
| mcp | `mcp-builder` applies when building an MCP server. For passing server configuration to an agent, start with ACP. |
| review | `coderabbit-autofix` triages existing CodeRabbit PR threads with Machina's overrides (see `machina-pr` and [GitHub untrusted-input rules](github-untrusted-input.md)). |

## Trust and maintenance

The [manifest](../.agents/skills.lock.json) pins 23 imports. The four local workflows are editable. `just skills-check` checks entry names, descriptions and imported directory hashes offline. The same check runs during normal verification.

The tracker skills use local drafts by default. Keep external actions within the user's authorization. The optional bug reproduction script is a shell template. Microsoft's optional Python evaluator can launch processes, use network endpoints and call a model service. Installation does not provision these dependencies, start servers or enable hooks.

The imports preserve upstream reference material. Local edits cover client-compatible metadata, explicit invocation policies in agents/openai.yaml, draft-first tracker behavior, test selection, version cautions and reference links. Rust repository build scripts and CI were omitted. See [notices](../THIRD_PARTY_NOTICES.md).

When updating, inspect the pinned source and any changed scripts, reapply local edits and check licenses before changing the manifest. To calculate each directory hash, sort its slash-separated relative file paths, then hash the concatenation of each path, a NUL byte, the lowercase SHA-256 hex digest of its UTF-8 contents with LF line endings and a newline. Review the diff and run `just agent verify`.
