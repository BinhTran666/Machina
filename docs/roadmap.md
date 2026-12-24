# Release plan

## M0 — Workspace and feasibility

The initial bootstrap covers workspace structure, the typed shell diagnostic, contract generation, lint policy and native build automation. Native CI results and the following experiments are still open.

| Change | Depends on | Exit evidence |
| --- | --- | --- |
| Local transport | Workspace | A native shell authenticates an independent daemon, rejects an unauthorized client and reattaches after the UI is killed |
| WSL relay | Local transport | The Windows client reconnects to the right distro after relay loss without restarting the agent |
| Preview feasibility | Desktop shell | A known element is cropped correctly across scales on all three engines. A preview cannot invoke a shell command. |
| Agent compatibility | Workspace | An offline stdio fixture and a real supported adapter exercise initialization, denial, cancellation and replay on each execution host |

## M1 through M5

1. Git worktrees, supervised ACP sessions, persistence and recovery.
2. Chat, approvals, session continuation and MCP configuration.
3. Tab registry, shared drafts, Git diffs and Markdown review.
4. Embedded preview and element picker with native isolation.
5. Providers, customization, signed releases and clean-machine upgrade checks.

Every milestone retains native Windows, Windows with WSL2, macOS and Linux as release targets.
