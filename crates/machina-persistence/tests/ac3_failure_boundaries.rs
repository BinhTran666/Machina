//! AC3: Exercise failures before intent commit, after commit, after dispatch,
//! and after acknowledgement. Distinguish proven failure, acknowledged work,
//! and ambiguity. A failed transaction must never yield a dispatchable receipt.

use machina_domain::session::{
    AttemptId, Conversation, EventOrder, ExecutionHost, ProfileId, ProviderId, RequestId,
    SessionId, SessionScope, SubmissionId, ToolCallId, Turn, TurnId, WorktreeId,
};
use machina_persistence::{
    DeliveryState, FailureCode, JournalEvent, JournalIntent, PermissionDecision, PersistenceError,
    RequestResolution, SendMode, SessionJournalStore, StopReason, StoreConfig, TurnOutcome,
    TurnUpdate,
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
            host: ExecutionHost::Windows,
            worktree: WorktreeId::new("Oak/a").map_err(|_| "bad worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
            profile: ProfileId(NonZeroU32::MIN),
            session: SessionId::new("s").map_err(|_| "bad session")?,
        },
        attempt: AttemptId::new(attempt).map_err(|_| "bad attempt")?,
    })
}

fn turn(t: &str, s: &str) -> Result<Turn, Box<dyn std::error::Error>> {
    Ok(Turn {
        turn: TurnId::new(t).map_err(|_| "bad turn")?,
        submission: SubmissionId::new(s).map_err(|_| "bad submission")?,
    })
}

#[test]
fn failed_intent_commit_yields_no_receipt_and_persists_nothing() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("before-commit.sqlite3");
    let s1 = scope("a1")?;
    let t1 = turn("t1", "s1")?;
    let valid_lease = {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s1)?;
        // Release invalidates lease before intent commit.
        let stale = lease.clone();
        store.release(lease)?;
        assert_eq!(
            store.commit_intent(
                &stale,
                &s1,
                &JournalIntent::Submit {
                    turn: t1.clone(),
                    mode: SendMode::Send,
                    text: "Should fail".to_owned(),
                    attachments: Vec::new(),
                },
            ),
            Err(PersistenceError::StaleGeneration)
        );
        stale
    };

    // Read-only store also refuses intent commits without producing a receipt.
    let ro = SessionJournalStore::open(&db, StoreConfig::read_only())?;
    assert_eq!(
        ro.commit_intent(
            &valid_lease,
            &s1,
            &JournalIntent::Submit {
                turn: t1,
                mode: SendMode::Send,
                text: "Read-only fail".to_owned(),
                attachments: Vec::new(),
            },
        ),
        Err(PersistenceError::ReadOnly)
    );
    let recovered = ro.recover_conversation(&s1.conversation)?;
    assert!(recovered.submissions.is_empty());
    assert_eq!(recovered.last_offset.0, 0);
    Ok(())
}

fn submit(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    t: &Turn,
    text: &str,
) -> TestResult {
    let receipt = store.commit_intent(
        lease,
        s,
        &JournalIntent::Submit {
            turn: t.clone(),
            mode: SendMode::Send,
            text: text.to_owned(),
            attachments: Vec::new(),
        },
    )?;
    assert!(receipt.offset().0 > 0);
    Ok(())
}

fn seed_boundary_submissions(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
) -> TestResult {
    let not_sent = turn("t1", "sub-not-sent")?;
    submit(store, lease, s, &not_sent, "not sent")?;
    store.append_event(
        lease,
        s,
        seq(1)?,
        &JournalEvent::Turn {
            turn: not_sent,
            update: TurnUpdate::Delivery {
                state: DeliveryState::NotSent,
            },
        },
    )?;

    let ambiguous = turn("t2", "sub-ambiguous")?;
    submit(store, lease, s, &ambiguous, "ambiguous")?;
    store.append_event(
        lease,
        s,
        seq(2)?,
        &JournalEvent::Turn {
            turn: ambiguous.clone(),
            update: TurnUpdate::Delivery {
                state: DeliveryState::Unconfirmed,
            },
        },
    )?;
    store.append_event(
        lease,
        s,
        seq(3)?,
        &JournalEvent::Turn {
            turn: ambiguous,
            update: TurnUpdate::Failed {
                error: FailureCode::Interrupted,
            },
        },
    )?;

    let acked = turn("t3", "sub-acked-partial")?;
    submit(store, lease, s, &acked, "partial")?;
    store.append_event(
        lease,
        s,
        seq(4)?,
        &JournalEvent::Turn {
            turn: acked.clone(),
            update: TurnUpdate::Delivery {
                state: DeliveryState::Acknowledged,
            },
        },
    )?;
    store.append_event(
        lease,
        s,
        seq(5)?,
        &JournalEvent::Turn {
            turn: acked,
            update: TurnUpdate::Text {
                delta: "half".to_owned(),
            },
        },
    )?;

    let completed = turn("t4", "sub-done")?;
    submit(store, lease, s, &completed, "done")?;
    store.append_event(
        lease,
        s,
        seq(6)?,
        &JournalEvent::Turn {
            turn: completed,
            update: TurnUpdate::Completed {
                reason: StopReason::EndTurn,
            },
        },
    )?;

    let pre_dispatch = turn("t5", "sub-pre-dispatch")?;
    submit(store, lease, s, &pre_dispatch, "crashed before dispatch")
}

#[test]
fn distinguishes_proven_not_sent_unconfirmed_acknowledged_and_completed() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("boundaries.sqlite3");
    let s = scope("a1")?;
    {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s)?;
        seed_boundary_submissions(&store, &lease, &s)?;
    }

    let reopened = SessionJournalStore::open(&db, StoreConfig::default())?;
    let recovered = reopened.recover_conversation(&s.conversation)?;
    assert_eq!(recovered.submissions.len(), 5);
    assert_eq!(recovered.submissions[0].delivery, DeliveryState::NotSent);
    assert_eq!(recovered.submissions[0].outcome, TurnOutcome::Incomplete);

    assert_eq!(
        recovered.submissions[1].delivery,
        DeliveryState::Unconfirmed
    );
    assert_eq!(
        recovered.submissions[1].outcome,
        TurnOutcome::Failed(FailureCode::Interrupted)
    );

    assert_eq!(
        recovered.submissions[2].delivery,
        DeliveryState::Acknowledged
    );
    assert_eq!(recovered.submissions[2].text_output, "half");
    assert_eq!(recovered.submissions[2].outcome, TurnOutcome::Incomplete);

    assert_eq!(
        recovered.submissions[3].delivery,
        DeliveryState::Acknowledged
    );
    assert_eq!(
        recovered.submissions[3].outcome,
        TurnOutcome::Completed(StopReason::EndTurn)
    );

    assert_eq!(
        recovered.submissions[4].delivery,
        DeliveryState::Unconfirmed
    );
    assert_eq!(recovered.submissions[4].outcome, TurnOutcome::Incomplete);
    Ok(())
}

#[test]
fn decision_intent_crash_before_receipt_recovers_unconfirmed_decision() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("decision-crash.sqlite3");
    let s = scope("a1")?;
    let t1 = turn("t1", "s1")?;
    let r1 = RequestId::new("r1").map_err(|_| "bad req")?;
    let r2 = RequestId::new("r2").map_err(|_| "bad req")?;
    let tool1 = ToolCallId::new("tool1").map_err(|_| "bad tool")?;

    {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s)?;
        submit(&store, &lease, &s, &t1, "run")?;
        store.append_event(
            &lease,
            &s,
            seq(1)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update: TurnUpdate::PermissionRequested {
                    request_id: r1.clone(),
                    tool_call_id: tool1,
                    action: "edit".to_owned(),
                    target: "file.txt".to_owned(),
                },
            },
        )?;
        let perm_receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Permission {
                turn: t1.clone(),
                request_id: r1,
                decision: PermissionDecision::AllowOnce,
            },
        )?;
        assert!(perm_receipt.offset().0 > 0);
        store.append_event(
            &lease,
            &s,
            seq(2)?,
            &JournalEvent::Turn {
                turn: t1.clone(),
                update: TurnUpdate::InputRequested {
                    request_id: r2.clone(),
                    prompt: "Proceed?".to_owned(),
                    choices: vec!["yes".to_owned(), "no".to_owned()],
                },
            },
        )?;
        let input_receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Input {
                turn: t1,
                request_id: r2,
                answer: "yes".to_owned(),
            },
        )?;
        assert!(input_receipt.offset().0 > 0);
    }

    let reopened = SessionJournalStore::open(&db, StoreConfig::default())?;
    let recovered = reopened.recover_conversation(&s.conversation)?;
    assert!(!recovered.has_actionable_pending());
    assert_eq!(
        recovered.submissions[0].requests[0].resolution,
        RequestResolution::UnconfirmedPermission {
            decision: PermissionDecision::AllowOnce
        }
    );
    assert_eq!(
        recovered.submissions[0].requests[1].resolution,
        RequestResolution::UnconfirmedInput {
            answer: "yes".to_owned()
        }
    );
    Ok(())
}
