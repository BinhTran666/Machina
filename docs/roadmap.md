# Release plan

Machina focuses on one developer's daily work with local coding agents. A developer should be able to start a session, switch tasks, review changes and pick up where they left off. [GitHub milestones](https://github.com/Machina-corp/Machina/milestones) track delivery. Issues own the detailed acceptance criteria and dependencies.

## Milestones

| Milestone | How to demonstrate it |
| --- | --- |
| [M0 — Establish the engineering baseline](https://github.com/Machina-corp/Machina/milestone/1) | Run the desktop tests, CI safeguards and offline session contract checks. Live execution is covered below. |
| [M1 — Start and recover a local agent session](https://github.com/Machina-corp/Machina/milestone/2) | Reject an unauthorized client. Restart the desktop and interrupt the WSL relay. Reattach to the original agent on the correct host without repeating a prompt or reviving an approval. |
| [M2 — Chat, approve and switch without losing work](https://github.com/Machina-corp/Machina/milestone/3) | Switch between two streaming agents. Deny an action and stop one turn while the other continues. Check drafts, scroll position, tool results and delivery receipts against the [live session walkthrough](https://github.com/Machina-corp/Machina/issues/18). |
| [M3 — Review a change and send feedback once](https://github.com/Machina-corp/Machina/milestone/4) | Review a Git diff against the request and check results. Return to a draft after another edit. Flag stale evidence and confirm where feedback will go before sending it once. |
| [M4 — Supervise parallel work from one place](https://github.com/Machina-corp/Machina/milestone/5) | Change one requirement affecting two sessions. Show which workers received it, what remains uncertain and which checks need repeating. Leave unrelated work running. |
| [M5 — Ship a fast, reliable desktop workbench](https://github.com/Machina-corp/Machina/milestone/6) | Install a signed build on a clean machine, run a real conversation, review changes, upgrade and resume. Compare startup, idle resource use, typing and switching against earlier measurements under the same workload. |

## Quality across milestones

Keep native Windows, Windows with WSL2 execution, macOS and Linux in scope throughout. Record the desktop and execution host separately. Use offline fixtures for reproducible failures and real runs for claims of support. Keep skipped checks visible. Follow the [session contract](agent-sessions.md) and [host verification guidance](architecture.md#verification-across-hosts).

Test interruptions, stale replies and duplicate submissions as each workflow lands. Measure responsiveness while agents stream and large diffs are open. Start collecting baselines before the release milestone.

## Scope decisions

For M4, compare direct chats, a shared view and a coordinator prototype with the same workers, task and checks. Record missed instructions, active supervision time, review quality and token use where available. Keep the simplest approach that reliably saves effort. A persistent manager and autonomous execution remain experiments. See the [concurrent activities design](managed-initiative.md) and [pilot issue #39](https://github.com/Machina-corp/Machina/issues/39).

Embedded preview and element picking, additional tracker integrations and broader customization can wait for evidence of a recurring need. Any future preview still requires native isolation, permission checks and accurate capture across engines.
