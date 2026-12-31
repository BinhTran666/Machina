# Parallel worktree pilot (V3)

Use this when multiple issues share a decision, recovery path or external effect. For an isolated change use the ordinary [implementation brief](github-issues-pilot.md). GitHub owns scope and dependencies. The handoffs below supply execution evidence.

## Before dispatch

1. **Outcome.** Name what the developer must observe and the failure they would refuse to ship.
2. **Domain, architecture and examples.** At the checked commit, trace a real operation through caller, enforcement and nearest test. Identify who creates each durable ID, who may mutate it, what commits together and what survives interruption. Record success, interruption and a case where both sides could pass locally but fail together. Give exact state and forbidden calls.
3. **Slice by behavior.** Assign one owner per unresolved rule. Record code anchors, test targets, dependencies and one merge owner per shared file. A manifest overlap alone rarely warrants serialization.
4. **Challenge the split.** Use a fresh read-only session with the [planning prompt](parallel-planning-check.md), briefs and pinned code. Omit planner commentary and logs. Require a concrete trace before combining or sequencing for a conflict. Mark essential missing evidence separately. Do not dispatch affected work until the missing proof or decision arrives.

For example, a supervisor's fake journal accepts promotion of queued B while persistence rejects every second intent for B. Each suite passes. With SQLite only A reaches the driver. Give one owner both sides of promotion until the real path proves one dispatch per prompt, rejection of duplicate promotions and no replay after ambiguous delivery. A single owner can use sequential sessions on one branch.

## Wave 0

Reuse a tested baseline if both sides can exercise the agreed expectation. Otherwise one owner seeds a small local integration commit with dedicated, read-only inputs, expected observations and an executable check. The check must accept a correct reference and reject a deliberately broken one for the intended reason. Keep default verification green. A test name alone does not exclude it from workspace discovery.

Workers add separate tests against their component. The integration owner supplies the real combined path. Never skip a test or change a protected assertion to make a branch pass. If the components cannot produce meaningful independent observations, prove the thin real path together before splitting.

## Wave 1

Record each worker's full starting SHA, protected paths, exact test target, allowed actions and host. Verify HEAD before editing. Isolate database files, ports, pipes, sockets and temporary state per run. Check Cargo target directories and record unavoidable serialized waits. Unrelated work may start before Wave 0 finishes.

If code contradicts the rule, pause affected edits and send the smallest trace with anchors. The manager distinguishes a defect from a contract change. Escalate changed authority or product intent to the human. For an approved update, one owner revises the example and brief. Affected workers checkpoint scoped changes, merge the new seed or use a fresh branch from it and merge saved work. Never rebase. Update their recorded baselines and rerun affected checks. Unaffected workers retain the earlier baseline.

## Integration

Follow the [handoff templates](worktree-handoffs.md). Compare each candidate to its own baseline. Start the combined worktree at the latest approved seed. Record actual merge bases, merge in dependency order and test the riskiest interaction as soon as both sides exist. Compare the final tree against the latest protected files. Workers supply [scoped checks](development.md#choosing-checks). The integration owner runs the combined tests once at the final SHA, including `just agent verify` for cross-cutting work. A local integration merge grants no publication or default-branch authority.

## Coordinator recovery

When direction, ownership or an external action changes, update a short local checkpoint with the governing decision and reason, active dispatch, branch and SHA, pending auto-resume, uncertain effects, receipt links and next safe action. Keep private details out of Git. Treat exploration as advisory. Before takeover, stop the previous writer and scheduled continuation, check the worktree and preserve outstanding edits. Check Git, the orchestrator and the remote service before acting on a stale report. Never retry an uncertain mutation on the strength of a missing completion message.

## Evaluate after two multi-worker plans

Log holds when placed with affected work, baseline, original reason (contradiction, evidence or developer decision), unlock condition and eventual outcome. Track planning and challenge time and tokens as shares of total active elapsed time and measured tokens through combined review. Count concurrent elapsed time once. Separate quota and lock waits, seed work, contract changes, rereads and rework. Record missing telemetry as unknown.

Trial targets are at most 20% planning overhead on each measure, zero shared-rule defects first discovered in final PR review or later, and fewer than one in three resolved holds shown unnecessary on the original baseline. Report raw counts by reason. With fewer than three resolved holds or missing telemetry, defer judgment on that metric. Keep checks that improve decisions and simplify costly ones. These targets do not gate CI.
