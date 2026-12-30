//! Authoritative state transition table for daemon session supervision.

/// One documented transition in the session supervisor state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateTransition {
    pub id: &'static str,
    pub from_state: &'static str,
    pub trigger: &'static str,
    pub guard: &'static str,
    pub to_state: &'static str,
    pub side_effects: &'static str,
}

/// Complete transition matrix enforced by [`super::AgentSessionService`].
pub const STATE_TRANSITION_TABLE: &[StateTransition] = &[
    StateTransition {
        id: "T01",
        from_state: "Absent/Closed/Disconnected",
        trigger: "Start",
        guard: "Host, worktree, catalog, model, and capability checks pass",
        to_state: "Starting",
        side_effects: "Claim writer, append Intent(Start), dispatch Start",
    },
    StateTransition {
        id: "T02",
        from_state: "Starting/Resuming/Ready",
        trigger: "Start or Resume (competing writer)",
        guard: "Active writer already owns conversation",
        to_state: "Unchanged",
        side_effects: "Refuse with Conflict; zero journal writes and zero driver calls",
    },
    StateTransition {
        id: "T03",
        from_state: "Starting/Resuming",
        trigger: "Event(Ready)",
        guard: "Exact current scope and next live sequence",
        to_state: "Ready",
        side_effects: "Intersect effective capabilities with peer; retain pinned profile",
    },
    StateTransition {
        id: "T04",
        from_state: "Ready(Idle)",
        trigger: "Submit(Send)",
        guard: "Valid scope, capabilities, and unseen or NotSent turn",
        to_state: "PersistingIntent -> Dispatching -> AwaitingAck",
        side_effects: "Append Intent(Send), mark Unconfirmed, dispatch Send",
    },
    StateTransition {
        id: "T05",
        from_state: "Ready(Idle)",
        trigger: "Submit(Send)",
        guard: "Pre-dispatch journal append fails",
        to_state: "Ready(Idle)",
        side_effects: "Mark NotSent, unlock retry, zero driver calls",
    },
    StateTransition {
        id: "T06",
        from_state: "Ready(non-Idle)",
        trigger: "Submit(Send)",
        guard: "Active turn busy or submission already recorded",
        to_state: "Unchanged",
        side_effects: "Refuse with Conflict; zero journal writes and zero driver calls",
    },
    StateTransition {
        id: "T07",
        from_state: "AwaitingAck",
        trigger: "Event(Delivery(Acknowledged) or progress)",
        guard: "Exact current scope and turn",
        to_state: "Running",
        side_effects: "Mark submission Acknowledged and record turn update",
    },
    StateTransition {
        id: "T08",
        from_state: "Dispatching",
        trigger: "Driver dispatch returns Err",
        guard: "Dispatch may have reached peer",
        to_state: "Ready(Idle, Paused)",
        side_effects: "Keep Unconfirmed, pause queue, append Delivery(Unconfirmed)",
    },
    StateTransition {
        id: "T09",
        from_state: "AwaitingAck",
        trigger: "Host or driver loss",
        guard: "No acknowledgement received prior to disconnect",
        to_state: "Disconnected(Paused)",
        side_effects: "Keep Unconfirmed, expire pending, release writer lease",
    },
    StateTransition {
        id: "T10",
        from_state: "Disconnected/Absent",
        trigger: "recover_session",
        guard: "Writer claim succeeds and journal is readable",
        to_state: "Recovered(Paused)",
        side_effects: "Restore history, draft, unconfirmed turns; pending=None; zero driver calls",
    },
    StateTransition {
        id: "T11",
        from_state: "Recovered/Ready",
        trigger: "Submit(Send) for Unconfirmed turn",
        guard: "Non-delivery not affirmatively confirmed",
        to_state: "Unchanged",
        side_effects: "Refuse with Conflict; zero journal writes and zero driver calls",
    },
    StateTransition {
        id: "T12",
        from_state: "Recovered/Ready",
        trigger: "reconcile(Inconclusive or ConfirmedDelivered)",
        guard: "Submission is Unconfirmed",
        to_state: "Unchanged(Unconfirmed) or Acknowledged",
        side_effects: "Keep retry locked; append Delivery event on affirmative delivery",
    },
    StateTransition {
        id: "T13",
        from_state: "Recovered/Ready",
        trigger: "reconcile(ConfirmedNotDelivered)",
        guard: "Submission is Unconfirmed",
        to_state: "Recovered/Ready(NotSent)",
        side_effects: "Append Delivery(NotSent) and unlock explicit retry",
    },
    StateTransition {
        id: "T14",
        from_state: "AwaitingAck/Running",
        trigger: "Event(PermissionRequested or InputRequested)",
        guard: "No actionable pending request already active",
        to_state: "Running(Pending)",
        side_effects: "Mark submission Acknowledged and install single-use pending request",
    },
    StateTransition {
        id: "T15",
        from_state: "Running(Pending)",
        trigger: "Permission or Input reply",
        guard: "Exact scope, turn, requestId, request kind, and capability",
        to_state: "Running(no pending)",
        side_effects: "Consume pending atomically, append Intent, dispatch reply",
    },
    StateTransition {
        id: "T16",
        from_state: "Any",
        trigger: "Duplicate, stale, wrong-kind, or wrong-host decision",
        guard: "Scope, turn, requestId, kind, or capability mismatch",
        to_state: "Unchanged",
        side_effects: "Refuse with Stale or Unsupported; zero journal and zero driver calls",
    },
    StateTransition {
        id: "T17",
        from_state: "Ready",
        trigger: "Submit(Queue)",
        guard: "cap.queue enabled and queue below max depth",
        to_state: "Queued or promoted to Send",
        side_effects: "Append Intent(Queue) and Delivery(Queued); promote if Idle and Active",
    },
    StateTransition {
        id: "T18",
        from_state: "Ready(Running)",
        trigger: "Submit(Steer)",
        guard: "cap.steer enabled, matching turnId, unseen submissionId",
        to_state: "Running",
        side_effects: "Reserve submission, append Intent(Steer), dispatch Steer",
    },
    StateTransition {
        id: "T19",
        from_state: "Ready(AwaitingAck/Running)",
        trigger: "Stop",
        guard: "Active turn matches command turn",
        to_state: "Cancelling(deadline)",
        side_effects: "Move pending to unsettled, append Intent(Stop), dispatch Stop",
    },
    StateTransition {
        id: "T20",
        from_state: "Cancelling",
        trigger: "Event(Completed(Cancelled))",
        guard: "Exact current scope and turn",
        to_state: "Ready(Idle, Paused)",
        side_effects: "Settle unsettled request as dismissed/resolved and pause queue",
    },
    StateTransition {
        id: "T21",
        from_state: "Cancelling",
        trigger: "check_timeouts",
        guard: "clock.now() >= deadline",
        to_state: "Disconnected(Paused)",
        side_effects: "Settle unsettled, append Failed(Timeout), release writer lease",
    },
    StateTransition {
        id: "T22",
        from_state: "Ready(Running)",
        trigger: "Event(Completed(EndTurn))",
        guard: "Queue Active and non-empty",
        to_state: "Ready(Idle -> next queued turn)",
        side_effects: "Settle open pending if any and promote next queued follow-up",
    },
    StateTransition {
        id: "T23",
        from_state: "Ready(Active)",
        trigger: "Event(Failed or non-EndTurn completion)",
        guard: "Exact current scope and turn",
        to_state: "Ready(Idle, Paused)",
        side_effects: "Settle open pending if any and pause queue",
    },
    StateTransition {
        id: "T24",
        from_state: "Ready(Idle, Paused)",
        trigger: "resume_queue",
        guard: "Exact current scope and Idle turn",
        to_state: "Ready(Idle or next queued turn)",
        side_effects: "Mark queue Active and promote queued head if present",
    },
    StateTransition {
        id: "T25",
        from_state: "Ready(Attached)",
        trigger: "SelectModel",
        guard: "cap.model_selection, catalog member, valid effort",
        to_state: "Ready",
        side_effects: "Append Intent(SelectModel), dispatch, update active model",
    },
    StateTransition {
        id: "T26",
        from_state: "Ready/Recovered",
        trigger: "SaveDraft",
        guard: "Exact current scope",
        to_state: "Unchanged lifecycle",
        side_effects: "Append Intent(SaveDraft) and update draft; zero driver calls",
    },
    StateTransition {
        id: "T27",
        from_state: "Any",
        trigger: "discover",
        guard: "Host and worktree match and reply.query == query",
        to_state: "Unchanged active sessions",
        side_effects: "Update catalog cache for new sessions; active profiles stay pinned",
    },
    StateTransition {
        id: "T28",
        from_state: "Starting/Resuming/Ready",
        trigger: "disconnect_desktop",
        guard: "Execution host remains alive",
        to_state: "Same lifecycle(Detached)",
        side_effects: "Move pending to unsettled; preserve running turn and writer lease",
    },
    StateTransition {
        id: "T29",
        from_state: "Starting/Resuming/Ready",
        trigger: "reattach_desktop(new_scope)",
        guard: "Fresh attemptId on same conversation",
        to_state: "Same lifecycle(Attached)",
        side_effects: "Rotate lease, expire pending/unsettled into expired_requests, keep retained turn/driver origin; zero driver calls",
    },
    StateTransition {
        id: "T30",
        from_state: "Starting/Resuming/Ready",
        trigger: "disconnect_host or disconnect_session",
        guard: "Execution host or driver attempt lost",
        to_state: "Disconnected(Paused)",
        side_effects: "Expire pending, unacked->Unconfirmed, acked->Interrupted, release lease",
    },
    StateTransition {
        id: "T31",
        from_state: "Any",
        trigger: "Late or foreign driver event",
        guard: "origin mismatches retained driver/turn/stop scope or request expired",
        to_state: "Unchanged",
        side_effects: "Drop event without journaling or mutating state",
    },
    StateTransition {
        id: "T32",
        from_state: "Any",
        trigger: "next(after) with duplicate, gap, or evicted cursor",
        guard: "after < delivered_cursor, after > next_sequence, or buffer evicted",
        to_state: "Unchanged",
        side_effects: "Return Stale on duplicate or Interrupted on gap/overflow",
    },
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn transition_table_ids_are_unique_and_complete() {
        let mut ids = HashSet::new();
        for row in STATE_TRANSITION_TABLE {
            assert!(ids.insert(row.id), "duplicate transition id {}", row.id);
            assert!(!row.from_state.is_empty());
            assert!(!row.trigger.is_empty());
            assert!(!row.guard.is_empty());
            assert!(!row.to_state.is_empty());
            assert!(!row.side_effects.is_empty());
        }
        assert_eq!(STATE_TRANSITION_TABLE.len(), 32);
    }
}
