# Return authoritative live active-turn state via a read-only `agent_host_snapshot` command

Status: Accepted
Related brief and prior decisions: PR #51 (`integration/live-agent-alpha`), CodeRabbit `PRRT_kwDOWf2xK87LEqdk`, Refs `#11`, `#48`, `#49`, `#27`, `#18`.

## Context

When a desktop webview reloads during an active agent turn and the provider produces no new events after `Resume`, the desktop starts with a clean in-memory controller and only a cached journal snapshot. Because historical snapshots intentionally clear `activeTurn` and expire pending requests, the reloaded desktop cannot tell whether the previously submitted turn is still awaiting acknowledgement, actively running, already cancelling, or already completed on the execution host.

Without authoritative state from the execution host, `Stop` and `Steer` remain hidden until another provider event arrives, even though the daemon supervisor still holds the live turn tracker across WIN, WSL, macOS, and Linux hosts. The UI host must never infer active ownership from local history or replay a turn on reconnect.

## Decision

The daemon owns authoritative live active-turn state. Add a read-only `RpcOperation::Snapshot` RPC and shell-only Tauri command `agent_host_snapshot(scope)` returning `HostSessionSnapshot`:

- `protocolVersion`: exact protocol version (`1`).
- `scope`: exact `SessionScope` of the attached live attempt.
- `sequence`: current stream `next_sequence` captured atomically under the supervisor lock alongside `activeTurn`.
- `capabilities`: effective intersected capabilities for the live session.
- `model`: current selected model, if any (ignoring descriptive additions).
- `activeTurn`: `Option<{ turn: TurnRef, state: "awaitingAck" | "running" | "cancelling" }>`.

The snapshot endpoint performs zero mutations, zero journal writes, zero driver calls, and never returns pending approvals, historical frames, or replay payloads. It rejects disconnected, closed, cold-recovered, unattached, wrong-host, wrong-worktree, and superseded attempts with `SessionError::Stale` (and does not consume `pending_error`).

On the desktop, `applyHostSnapshot` validates exact scope match, rejects snapshots older than `lastEventSequence` or `lastHostSnapshotSequence` (defending against completion races), rejects already-sealed terminal turns, and never advances `lastEventSequence` (which tracks delivered `EventFrame` records only).

- `running` restores `activeTurn`, enables `Stop` and `Steer` targeting that exact `turn`, and clears any matching `uncertain_delivery` notice.
- `awaitingAck` restores `activeTurn`, enables `Stop` targeting that exact `turn`, disables `Steer`, and keeps `uncertain_delivery` / `unconfirmed` delivery truthful until live confirmation arrives.
- `cancelling` restores `activeTurn` with `stopPending: true` and disables both duplicate `Stop` and `Steer` until completion settles.
- `None` leaves `activeTurn` unset and never infers ownership.

Cold desktop restarts after daemon/provider exit, history pagination, and restoring actionable approvals remain outside this decision.

## Alternatives considered

- **Inferring active ownership on the desktop from cached intents/events.** Rejected because a turn may have completed or failed while detached, producing false `Stop`/`Steer` actions against stale turns.
- **Emitting a synthetic `Ready` or active-turn event on `Resume`.** Rejected because `Resume` resets the per-attempt event sequence starting at `1`; injecting synthetic events would break monotonic live event sequence contracts and pollute replay buffers.
- **Changing `agent_host_submit` to return active-turn state for `Resume`.** Rejected because keeping `submit` uniformly returning `()` preserves the existing mutation contract and avoids mixing read-only state queries with write commands.

## Consequences and verification

This adds one read-only RPC variant (`RpcOperation::Snapshot`), one shell-scoped Tauri permission (`allow-agent-host-snapshot`), generated TypeScript bindings, and independent compatibility fixtures in `tests/compatibility/agent-sessions-v1.json`. The WSL relay validates only the envelope version and distro, staying blind to turn semantics.

Verified by:

- `crates/machina-ipc-protocol/tests/sessions.rs` (`host_session_snapshots_round_trip_strip_descriptive_fields_and_reject_invalid`)
- `apps/wsl-relay/tests/relay_ac.rs` (`relay_forwards_snapshot_for_bound_distro_and_rejects_mismatched_host_or_version`)
- `apps/daemon/tests/managed_acp_regressions.rs` (`quiet_reload_cancel`)
- `apps/desktop/src-tauri/tests/command_acl.rs` (preview/remote/bad-key denial, authorized shell snapshot, mismatched-scope rejection)
- `apps/desktop/tests/unit/features/chat/session-wire.test.ts` and `host-client.test.ts`
- `apps/desktop/tests/unit/features/chat/interaction/live-host-snapshot.test.ts` (quiet running/awaitingAck/cancelling/idle, completion race, sealed turn, wrong scope, superseded attempt, host errors)
- `apps/desktop/tests/e2e/app/production-chat.spec.ts` (quiet reload with zero new provider frames restoring `Stop`/`Steer` and cancelling exact `t1` with no replay)
