//! AC2: Persist ordered turns, incremental tools, requests, resolved receipts,
//! drafts, queued work and terminal outcomes; reject or deduplicate duplicate
//! and out-of-order events without duplicating text or decisions.

use machina_domain::session::{
    AttachmentId, AttemptId, Conversation, DistroId, EventOrder, ExecutionHost, ModelId, ProfileId,
    ProviderId, RequestId, ServerId, SessionId, SessionScope, SubmissionId, ToolCallId, Turn,
    TurnId, WorktreeId,
};
use machina_persistence::{
    Capabilities, ContextUsage, DeliveryState, JournalEvent, JournalIntent, JournalOffset,
    ModelSelection, PermissionDecision, PersistenceError, RecordPayload, RecoveredChildWork,
    RecoveredConversation, RecoveredDiff, RecoveredRequest, RecoveredSubmission, RecoveredTool,
    RequestKind, RequestResolution, SendMode, SessionJournalStore, StopReason, StoreConfig,
    StoredRecord, ToolStatus, TurnOutcome, TurnUpdate, recover_records,
};
use std::num::NonZeroU32;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn seq(n: u32) -> Result<EventOrder, Box<dyn std::error::Error>> {
    NonZeroU32::new(n)
        .map(EventOrder)
        .ok_or_else(|| "sequence must be nonzero".into())
}

fn scope(attempt: &str) -> Result<SessionScope, Box<dyn std::error::Error>> {
    Ok(SessionScope {
        conversation: Conversation {
            host: ExecutionHost::Wsl(DistroId::new("Ubuntu").map_err(|_| "bad distro")?),
            worktree: WorktreeId::new("Oak/a").map_err(|_| "bad worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
            profile: ProfileId(NonZeroU32::new(7).ok_or("bad profile")?),
            session: SessionId::new("main").map_err(|_| "bad session")?,
        },
        attempt: AttemptId::new(attempt).map_err(|_| "bad attempt")?,
    })
}

fn turn(turn_id: &str, sub_id: &str) -> Result<Turn, Box<dyn std::error::Error>> {
    Ok(Turn {
        turn: TurnId::new(turn_id).map_err(|_| "bad turn")?,
        submission: SubmissionId::new(sub_id).map_err(|_| "bad submission")?,
    })
}

fn model(id: &str, effort: &str) -> Result<ModelSelection, Box<dyn std::error::Error>> {
    Ok(ModelSelection {
        model_id: ModelId::new(id).map_err(|_| "bad model")?,
        effort: Some(effort.to_owned()),
    })
}

fn all_caps() -> Capabilities {
    Capabilities {
        resume: true,
        queue: true,
        steer: true,
        permissions: true,
        input: true,
        attachments: true,
        mcp: true,
        model_selection: true,
        effort: true,
        plans: true,
        context: true,
        child_work: true,
    }
}

fn commit(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    intent: &JournalIntent,
) -> Result<JournalOffset, Box<dyn std::error::Error>> {
    let receipt = store.commit_intent(lease, s, intent)?;
    assert!(receipt.offset().0 > 0);
    Ok(receipt.offset())
}

fn record_turn_one(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
) -> TestResult {
    let t1 = turn("t1", "s1")?;
    let tool1 = ToolCallId::new("tool1").map_err(|_| "bad tool")?;
    let child1 = ToolCallId::new("child-1").map_err(|_| "bad child")?;
    let r1 = RequestId::new("r1").map_err(|_| "bad req")?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::Start {
            model: Some(model("local", "low")?),
            mcp_servers: vec![ServerId::new("docs").map_err(|_| "bad server")?],
        },
    )?;
    store.append_event(
        lease,
        s,
        seq(1)?,
        &JournalEvent::Ready {
            capabilities: all_caps(),
            model: Some(model("local", "low")?),
        },
    )?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "Inspect the note".to_owned(),
            attachments: vec![AttachmentId::new("note").map_err(|_| "bad attachment")?],
        },
    )?;
    record_turn_one_updates(store, lease, s, &t1, &tool1, child1, &r1)?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::Permission {
            turn: t1.clone(),
            request_id: r1.clone(),
            decision: PermissionDecision::Deny,
        },
    )?;
    record_turn_one_resolution(store, lease, s, &t1, tool1, r1)
}

fn record_turn_one_updates(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    t1: &Turn,
    tool1: &ToolCallId,
    child1: ToolCallId,
    r1: &RequestId,
) -> TestResult {
    let updates = [
        (
            2,
            TurnUpdate::Delivery {
                state: DeliveryState::Acknowledged,
            },
        ),
        (
            3,
            TurnUpdate::Plan {
                steps: vec!["Read".to_owned(), "Propose edit".to_owned()],
            },
        ),
        (
            4,
            TurnUpdate::Tool {
                tool_call_id: tool1.clone(),
                title: "Edit".to_owned(),
                status: ToolStatus::Pending,
                output: String::new(),
            },
        ),
        (
            5,
            TurnUpdate::Diff {
                tool_call_id: tool1.clone(),
                path: "note.txt".to_owned(),
                patch: "-before\n+after".to_owned(),
            },
        ),
        (
            6,
            TurnUpdate::Context {
                used: 10,
                limit: 100,
            },
        ),
        (
            7,
            TurnUpdate::ChildWork {
                task_id: child1,
                title: "Inspect".to_owned(),
                status: ToolStatus::Running,
            },
        ),
        (
            8,
            TurnUpdate::PermissionRequested {
                request_id: r1.clone(),
                tool_call_id: tool1.clone(),
                action: "edit".to_owned(),
                target: "note.txt".to_owned(),
            },
        ),
    ];
    for (n, update) in updates {
        store.append_event(
            lease,
            s,
            seq(n)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update,
            },
        )?;
    }
    Ok(())
}

fn record_turn_one_resolution(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    t1: &Turn,
    tool1: ToolCallId,
    r1: RequestId,
) -> TestResult {
    let resolved = [
        (
            9,
            TurnUpdate::PermissionResolved {
                request_id: r1,
                decision: PermissionDecision::Deny,
            },
        ),
        (
            10,
            TurnUpdate::Tool {
                tool_call_id: tool1,
                title: "Edit".to_owned(),
                status: ToolStatus::Denied,
                output: "Skipped".to_owned(),
            },
        ),
        (
            11,
            TurnUpdate::Text {
                delta: "Unchanged.".to_owned(),
            },
        ),
        (
            12,
            TurnUpdate::Completed {
                reason: StopReason::EndTurn,
            },
        ),
    ];
    for (n, update) in resolved {
        store.append_event(
            lease,
            s,
            seq(n)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update,
            },
        )?;
    }
    Ok(())
}

fn record_turn_two_and_followups(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
) -> TestResult {
    let t2 = turn("t2", "s2")?;
    let t3 = turn("t3", "s3")?;
    let r2 = RequestId::new("r2").map_err(|_| "bad req")?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::SelectModel {
            model: model("local", "high")?,
        },
    )?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::Submit {
            turn: t2.clone(),
            mode: SendMode::Send,
            text: "Explain".to_owned(),
            attachments: Vec::new(),
        },
    )?;
    store.append_event(
        lease,
        s,
        seq(13)?,
        &JournalEvent::Turn {
            turn: t2.clone(),
            update: TurnUpdate::InputRequested {
                request_id: r2.clone(),
                prompt: "Length?".to_owned(),
                choices: vec!["Short".to_owned(), "Long".to_owned()],
            },
        },
    )?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::Input {
            turn: t2.clone(),
            request_id: r2.clone(),
            answer: "Short".to_owned(),
        },
    )?;
    for (n, update) in [
        (14, TurnUpdate::InputResolved { request_id: r2 }),
        (
            15,
            TurnUpdate::Text {
                delta: "Edit ".to_owned(),
            },
        ),
        (
            16,
            TurnUpdate::Text {
                delta: "denied.".to_owned(),
            },
        ),
        (
            17,
            TurnUpdate::Completed {
                reason: StopReason::EndTurn,
            },
        ),
    ] {
        store.append_event(
            lease,
            s,
            seq(n)?,
            &JournalEvent::Turn {
                turn: t2.clone(),
                update,
            },
        )?;
    }
    record_queued_and_drafts(store, lease, s, t3)
}

fn record_queued_and_drafts(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    t3: Turn,
) -> TestResult {
    commit(
        store,
        lease,
        s,
        &JournalIntent::Submit {
            turn: t3.clone(),
            mode: SendMode::Queue,
            text: "Next".to_owned(),
            attachments: Vec::new(),
        },
    )?;
    store.append_event(
        lease,
        s,
        seq(18)?,
        &JournalEvent::Turn {
            turn: t3,
            update: TurnUpdate::Delivery {
                state: DeliveryState::Queued,
            },
        },
    )?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::SaveDraft {
            text: "First draft".to_owned(),
        },
    )?;
    commit(
        store,
        lease,
        s,
        &JournalIntent::SaveDraft {
            text: "Later".to_owned(),
        },
    )?;
    Ok(())
}

fn expected_timeline(
    s: &SessionScope,
) -> Result<RecoveredConversation, Box<dyn std::error::Error>> {
    Ok(RecoveredConversation {
        conversation: s.conversation.clone(),
        model: Some(model("local", "high")?),
        capabilities: all_caps(),
        draft: "Later".to_owned(),
        submissions: vec![
            RecoveredSubmission {
                turn: turn("t1", "s1")?,
                attempt: s.attempt.clone(),
                intent_offset: JournalOffset(3),
                mode: SendMode::Send,
                text: "Inspect the note".to_owned(),
                attachments: vec![AttachmentId::new("note").map_err(|_| "bad att")?],
                delivery: DeliveryState::Acknowledged,
                text_output: "Unchanged.".to_owned(),
                tools: vec![RecoveredTool {
                    tool_call_id: ToolCallId::new("tool1").map_err(|_| "bad tool")?,
                    title: "Edit".to_owned(),
                    status: ToolStatus::Denied,
                    output: "Skipped".to_owned(),
                    diffs: vec![RecoveredDiff {
                        path: "note.txt".to_owned(),
                        patch: "-before\n+after".to_owned(),
                    }],
                }],
                plan: vec!["Read".to_owned(), "Propose edit".to_owned()],
                context: Some(ContextUsage {
                    used: 10,
                    limit: 100,
                }),
                child_work: vec![RecoveredChildWork {
                    task_id: ToolCallId::new("child-1").map_err(|_| "bad child")?,
                    title: "Inspect".to_owned(),
                    status: ToolStatus::Running,
                }],
                requests: vec![RecoveredRequest {
                    request_id: RequestId::new("r1").map_err(|_| "bad req")?,
                    attempt: s.attempt.clone(),
                    kind: RequestKind::Permission {
                        tool_call_id: ToolCallId::new("tool1").map_err(|_| "bad tool")?,
                        action: "edit".to_owned(),
                        target: "note.txt".to_owned(),
                    },
                    resolution: RequestResolution::ResolvedPermission {
                        decision: PermissionDecision::Deny,
                    },
                }],
                outcome: TurnOutcome::Completed(StopReason::EndTurn),
            },
            RecoveredSubmission {
                turn: turn("t2", "s2")?,
                attempt: s.attempt.clone(),
                intent_offset: JournalOffset(17),
                mode: SendMode::Send,
                text: "Explain".to_owned(),
                attachments: Vec::new(),
                delivery: DeliveryState::Acknowledged,
                text_output: "Edit denied.".to_owned(),
                tools: Vec::new(),
                plan: Vec::new(),
                context: None,
                child_work: Vec::new(),
                requests: vec![RecoveredRequest {
                    request_id: RequestId::new("r2").map_err(|_| "bad req")?,
                    attempt: s.attempt.clone(),
                    kind: RequestKind::Input {
                        prompt: "Length?".to_owned(),
                        choices: vec!["Short".to_owned(), "Long".to_owned()],
                    },
                    resolution: RequestResolution::ResolvedInput {
                        answer: Some("Short".to_owned()),
                    },
                }],
                outcome: TurnOutcome::Completed(StopReason::EndTurn),
            },
            RecoveredSubmission {
                turn: turn("t3", "s3")?,
                attempt: s.attempt.clone(),
                intent_offset: JournalOffset(24),
                mode: SendMode::Queue,
                text: "Next".to_owned(),
                attachments: Vec::new(),
                delivery: DeliveryState::Queued,
                text_output: String::new(),
                tools: Vec::new(),
                plan: Vec::new(),
                context: None,
                child_work: Vec::new(),
                requests: Vec::new(),
                outcome: TurnOutcome::Incomplete,
            },
        ],
        session_errors: Vec::new(),
        last_offset: JournalOffset(27),
        last_attempt: Some(s.attempt.clone()),
        last_event_sequence: Some(seq(18)?),
    })
}

#[test]
fn full_timeline_round_trips_and_matches_hand_authored_expectation() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("timeline.sqlite3");
    let s = scope("a1")?;
    {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s)?;
        record_turn_one(&store, &lease, &s)?;
        record_turn_two_and_followups(&store, &lease, &s)?;
        store.release(lease)?;
    }

    let reopened = SessionJournalStore::open(&db, StoreConfig::default())?;
    let actual = reopened.recover_conversation(&s.conversation)?;
    assert_eq!(reopened.current_draft(&s.conversation)?, "Later");
    assert_eq!(actual.queued_submissions().len(), 1);
    assert_eq!(actual.unconfirmed_submissions().len(), 0);
    assert!(!actual.has_actionable_pending());
    assert_eq!(actual, expected_timeline(&s)?);
    Ok(())
}

#[test]
fn duplicate_and_out_of_order_events_are_rejected_and_deduplicated() -> TestResult {
    let store = SessionJournalStore::open_in_memory(StoreConfig::default())?;
    let s = scope("a1")?;
    let lease = store.claim_exclusive(&s)?;
    let t1 = turn("t1", "s1")?;
    let r1 = RequestId::new("r1").map_err(|_| "bad req")?;
    let tool1 = ToolCallId::new("tool1").map_err(|_| "bad tool")?;
    commit(
        &store,
        &lease,
        &s,
        &JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "Hello".to_owned(),
            attachments: Vec::new(),
        },
    )?;
    assert_eq!(
        store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Submit {
                turn: t1.clone(),
                mode: SendMode::Send,
                text: "Dup".to_owned(),
                attachments: Vec::new(),
            },
        ),
        Err(PersistenceError::DuplicateSubmission)
    );
    store.append_event(
        &lease,
        &s,
        seq(1)?,
        &JournalEvent::Turn {
            turn: t1.clone(),
            update: TurnUpdate::Text {
                delta: "Hi ".to_owned(),
            },
        },
    )?;
    assert_eq!(
        store.append_event(
            &lease,
            &s,
            seq(1)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update: TurnUpdate::Text {
                    delta: "DUP".to_owned()
                },
            },
        ),
        Err(PersistenceError::DuplicateEvent {
            expected: 2,
            got: 1
        })
    );
    assert_eq!(
        store.append_event(
            &lease,
            &s,
            seq(3)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update: TurnUpdate::Text {
                    delta: "GAP".to_owned()
                },
            },
        ),
        Err(PersistenceError::OutOfOrderEvent {
            expected: 2,
            got: 3
        })
    );
    assert_duplicate_decision_rejected(&store, &lease, &s, &t1, r1, tool1)?;
    let recovered = store.recover_conversation(&s.conversation)?;
    assert_eq!(recovered.submissions.len(), 1);
    assert_eq!(recovered.submissions[0].text_output, "Hi ");
    assert_eq!(
        recovered.submissions[0].requests[0].resolution,
        RequestResolution::ResolvedPermission {
            decision: PermissionDecision::Deny
        }
    );
    assert_pure_replay_deduplicates(s, t1)
}

fn assert_duplicate_decision_rejected(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    t1: &Turn,
    r1: RequestId,
    tool1: ToolCallId,
) -> TestResult {
    store.append_event(
        lease,
        s,
        seq(2)?,
        &JournalEvent::Turn {
            turn: t1.clone(),
            update: TurnUpdate::PermissionRequested {
                request_id: r1.clone(),
                tool_call_id: tool1,
                action: "edit".to_owned(),
                target: "a.txt".to_owned(),
            },
        },
    )?;
    store.append_event(
        lease,
        s,
        seq(3)?,
        &JournalEvent::Turn {
            turn: t1.clone(),
            update: TurnUpdate::PermissionResolved {
                request_id: r1.clone(),
                decision: PermissionDecision::Deny,
            },
        },
    )?;
    assert_eq!(
        store.append_event(
            lease,
            s,
            seq(4)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update: TurnUpdate::PermissionResolved {
                    request_id: r1,
                    decision: PermissionDecision::AllowOnce,
                },
            },
        ),
        Err(PersistenceError::DuplicateDecision)
    );
    Ok(())
}

fn assert_pure_replay_deduplicates(s: SessionScope, t1: Turn) -> TestResult {
    let raw = vec![
        StoredRecord {
            offset: JournalOffset(1),
            scope: s.clone(),
            payload: RecordPayload::Intent(JournalIntent::Submit {
                turn: t1.clone(),
                mode: SendMode::Send,
                text: "Hello".to_owned(),
                attachments: Vec::new(),
            }),
        },
        StoredRecord {
            offset: JournalOffset(2),
            scope: s.clone(),
            payload: RecordPayload::Event {
                sequence: seq(1)?,
                event: JournalEvent::Turn {
                    turn: t1.clone(),
                    update: TurnUpdate::Text {
                        delta: "Once".to_owned(),
                    },
                },
            },
        },
        StoredRecord {
            offset: JournalOffset(3),
            scope: s.clone(),
            payload: RecordPayload::Event {
                sequence: seq(1)?,
                event: JournalEvent::Turn {
                    turn: t1,
                    update: TurnUpdate::Text {
                        delta: "Twice".to_owned(),
                    },
                },
            },
        },
    ];
    let replayed = recover_records(s.conversation, &raw);
    assert_eq!(replayed.submissions[0].text_output, "Once");
    Ok(())
}

#[test]
fn queue_promotion_updates_single_submission_and_rejects_mismatched_or_repeat_promotion()
-> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("queue-promote.sqlite3");
    let s1 = scope("a1")?;
    let s2 = scope("a2")?;
    let t2 = turn("t2", "s2")?;
    let wrong_turn = turn("t99", "s2")?;
    let att = vec![AttachmentId::new("spec.md").map_err(|_| "bad att")?];

    let (stale_lease, _) = {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s1)?;
        let queued_intent = JournalIntent::Submit {
            turn: t2.clone(),
            mode: SendMode::Queue,
            text: "Follow-up".to_owned(),
            attachments: att.clone(),
        };
        commit(&store, &lease, &s1, &queued_intent)?;
        let before = store.recover_conversation(&s1.conversation)?;
        assert_eq!(before.submissions.len(), 1);
        assert_eq!(before.submissions[0].mode, SendMode::Queue);
        assert_eq!(before.submissions[0].delivery, DeliveryState::Queued);
        (lease, queued_intent)
    };

    let reopened = SessionJournalStore::open(&db, StoreConfig::default())?;
    let active_lease = reopened.claim_takeover(&s2)?;
    let ctx = PromotionCheck {
        store: &reopened,
        active_lease: &active_lease,
        stale_lease: &stale_lease,
        s1: &s1,
        s2: &s2,
        t2: &t2,
        wrong_turn: &wrong_turn,
        att: &att,
    };
    assert_queue_promotion_rejections(&ctx)?;

    let promote = JournalIntent::Submit {
        turn: t2.clone(),
        mode: SendMode::Send,
        text: "Follow-up".to_owned(),
        attachments: att.clone(),
    };
    commit(&reopened, &active_lease, &s2, &promote)?;
    assert_eq!(
        reopened.commit_intent(&active_lease, &s2, &promote),
        Err(PersistenceError::DuplicateSubmission)
    );
    reopened.release(active_lease)?;

    let after = SessionJournalStore::open(&db, StoreConfig::default())?
        .recover_conversation(&s1.conversation)?;
    assert_eq!(after.submissions.len(), 1);
    assert_eq!(after.submissions[0].mode, SendMode::Send);
    assert_eq!(after.submissions[0].delivery, DeliveryState::Unconfirmed);
    assert_eq!(after.submissions[0].text, "Follow-up");
    assert_eq!(after.submissions[0].attachments, att);
    Ok(())
}

struct PromotionCheck<'a> {
    store: &'a SessionJournalStore,
    active_lease: &'a machina_persistence::WriterLease,
    stale_lease: &'a machina_persistence::WriterLease,
    s1: &'a SessionScope,
    s2: &'a SessionScope,
    t2: &'a Turn,
    wrong_turn: &'a Turn,
    att: &'a [AttachmentId],
}

fn assert_queue_promotion_rejections(ctx: &PromotionCheck<'_>) -> TestResult {
    let promote = JournalIntent::Submit {
        turn: ctx.t2.clone(),
        mode: SendMode::Send,
        text: "Follow-up".to_owned(),
        attachments: ctx.att.to_vec(),
    };
    assert_eq!(
        ctx.store.commit_intent(ctx.stale_lease, ctx.s1, &promote),
        Err(PersistenceError::StaleGeneration)
    );
    for bad in [
        JournalIntent::Submit {
            turn: ctx.t2.clone(),
            mode: SendMode::Send,
            text: "Tampered".to_owned(),
            attachments: ctx.att.to_vec(),
        },
        JournalIntent::Submit {
            turn: ctx.t2.clone(),
            mode: SendMode::Send,
            text: "Follow-up".to_owned(),
            attachments: Vec::new(),
        },
        JournalIntent::Submit {
            turn: ctx.wrong_turn.clone(),
            mode: SendMode::Send,
            text: "Follow-up".to_owned(),
            attachments: ctx.att.to_vec(),
        },
        JournalIntent::Submit {
            turn: ctx.t2.clone(),
            mode: SendMode::Queue,
            text: "Follow-up".to_owned(),
            attachments: ctx.att.to_vec(),
        },
    ] {
        assert_eq!(
            ctx.store.commit_intent(ctx.active_lease, ctx.s2, &bad),
            Err(PersistenceError::DuplicateSubmission)
        );
    }
    Ok(())
}

#[test]
fn not_sent_retry_requires_exact_original_payload_and_preserves_single_submission() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("not-sent-retry.sqlite3");
    let s1 = scope("a1")?;
    let s2 = scope("a2")?;
    let t1 = turn("t1", "s1")?;
    let att = vec![AttachmentId::new("patch.diff").map_err(|_| "bad att")?];
    let original = JournalIntent::Submit {
        turn: t1.clone(),
        mode: SendMode::Send,
        text: "Apply patch".to_owned(),
        attachments: att.clone(),
    };

    {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s1)?;
        commit(&store, &lease, &s1, &original)?;
        store.append_event(
            &lease,
            &s1,
            seq(1)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update: TurnUpdate::Delivery {
                    state: DeliveryState::NotSent,
                },
            },
        )?;
        store.release(lease)?;
    }

    let reopened = SessionJournalStore::open(&db, StoreConfig::default())?;
    let lease = reopened.claim_exclusive(&s2)?;
    for tampered in [
        JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "Different text".to_owned(),
            attachments: att.clone(),
        },
        JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "Apply patch".to_owned(),
            attachments: Vec::new(),
        },
    ] {
        assert_eq!(
            reopened.commit_intent(&lease, &s2, &tampered),
            Err(PersistenceError::DuplicateSubmission)
        );
    }
    commit(&reopened, &lease, &s2, &original)?;
    assert_eq!(
        reopened.commit_intent(&lease, &s2, &original),
        Err(PersistenceError::DuplicateSubmission)
    );
    reopened.release(lease)?;

    let recovered = reopened.recover_conversation(&s1.conversation)?;
    assert_eq!(recovered.submissions.len(), 1);
    assert_eq!(
        recovered.submissions[0].delivery,
        DeliveryState::Unconfirmed
    );
    assert_eq!(recovered.submissions[0].text, "Apply patch");
    assert_eq!(recovered.submissions[0].attachments, att);
    Ok(())
}
