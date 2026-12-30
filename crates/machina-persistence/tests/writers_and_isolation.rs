//! Race two writers, recover after ownership loss, reject stale
//! generations, conflicting host/profile bindings, expired approvals, and
//! verify isolation across similarly named worktrees and hosts.

use machina_domain::session::{
    AttemptId, Conversation, DistroId, EventOrder, ExecutionHost, ProfileId, ProviderId, RequestId,
    SessionId, SessionScope, SubmissionId, ToolCallId, Turn, TurnId, WorktreeId,
};
use machina_persistence::{
    BindingKey, JournalEvent, JournalIntent, JournalOffset, PermissionDecision, PersistenceError,
    ProfileBinding, RequestResolution, SendMode, SessionJournalStore, StoreConfig, TurnUpdate,
    WriterGeneration,
};
use std::{
    num::NonZeroU32,
    sync::{Arc, Barrier},
    thread,
};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn seq(n: u32) -> Result<EventOrder, Box<dyn std::error::Error>> {
    NonZeroU32::new(n)
        .map(EventOrder)
        .ok_or_else(|| "sequence must be nonzero".into())
}

fn scope(
    host: ExecutionHost,
    worktree: &str,
    profile: u32,
    session: &str,
    attempt: &str,
) -> Result<SessionScope, Box<dyn std::error::Error>> {
    Ok(SessionScope {
        conversation: Conversation {
            host,
            worktree: WorktreeId::new(worktree).map_err(|_| "bad worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
            profile: ProfileId(NonZeroU32::new(profile).ok_or("bad profile")?),
            session: SessionId::new(session).map_err(|_| "bad session")?,
        },
        attempt: AttemptId::new(attempt).map_err(|_| "bad attempt")?,
    })
}

fn turn(t: &str, s: &str) -> Result<Turn, Box<dyn std::error::Error>> {
    Ok(Turn {
        turn: TurnId::new(t).map_err(|_| "bad turn")?,
        submission: SubmissionId::new(s).map_err(|_| "bad sub")?,
    })
}

#[test]
fn deterministic_two_writer_race_allows_only_one_exclusive_owner() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("race.sqlite3");
    let _init = SessionJournalStore::open(&db, StoreConfig::default())?;
    let barrier = Arc::new(Barrier::new(2));

    let s1 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a1")?;
    let s2 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a2")?;
    let db1 = db.clone();
    let db2 = db.clone();
    let b1 = Arc::clone(&barrier);
    let b2 = Arc::clone(&barrier);

    let h1 = thread::spawn(
        move || -> Result<Result<WriterGeneration, PersistenceError>, String> {
            let store = SessionJournalStore::open(&db1, StoreConfig::default())
                .map_err(|err| err.to_string())?;
            b1.wait();
            Ok(store.claim_exclusive(&s1).map(|lease| lease.generation()))
        },
    );
    let h2 = thread::spawn(
        move || -> Result<Result<WriterGeneration, PersistenceError>, String> {
            let store = SessionJournalStore::open(&db2, StoreConfig::default())
                .map_err(|err| err.to_string())?;
            b2.wait();
            Ok(store.claim_exclusive(&s2).map(|lease| lease.generation()))
        },
    );

    let r1 = h1.join().map_err(|_| "thread 1 panicked")??;
    let r2 = h2.join().map_err(|_| "thread 2 panicked")??;
    match (r1, r2) {
        (Ok(g), Err(PersistenceError::WriterConflict))
        | (Err(PersistenceError::WriterConflict), Ok(g)) => {
            assert_eq!(g, WriterGeneration(1));
        }
        other => return Err(format!("unexpected race outcome: {other:?}").into()),
    }
    Ok(())
}

fn seed_pending_approvals(
    store_a: &SessionJournalStore,
    lease_a: &machina_persistence::WriterLease,
    s1: &SessionScope,
    t1: &Turn,
    r1: &RequestId,
    r2: &RequestId,
) -> TestResult {
    let tool1 = ToolCallId::new("tool1").map_err(|_| "bad tool")?;
    let receipt = store_a.commit_intent(
        lease_a,
        s1,
        &JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "edit".to_owned(),
            attachments: Vec::new(),
        },
    )?;
    assert_eq!(receipt.offset(), JournalOffset(1));
    store_a.append_event(
        lease_a,
        s1,
        seq(1)?,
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
    store_a.append_event(
        lease_a,
        s1,
        seq(2)?,
        &JournalEvent::Turn {
            turn: t1.clone(),
            update: TurnUpdate::InputRequested {
                request_id: r2.clone(),
                prompt: "Name?".to_owned(),
                choices: Vec::new(),
            },
        },
    )?;
    Ok(())
}

#[test]
fn takeover_fences_stale_writer_and_expires_pending_approvals() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("takeover.sqlite3");
    let store_a = SessionJournalStore::open(&db, StoreConfig::default())?;
    let store_b = SessionJournalStore::open(&db, StoreConfig::default())?;

    let s1 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a1")?;
    let s2 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a2")?;
    let t1 = turn("t1", "s1")?;
    let r1 = RequestId::new("r1").map_err(|_| "bad req")?;
    let r2 = RequestId::new("r2").map_err(|_| "bad req")?;

    let lease_a = store_a.claim_exclusive(&s1)?;
    seed_pending_approvals(&store_a, &lease_a, &s1, &t1, &r1, &r2)?;

    assert_eq!(
        store_b.claim_takeover(&s1),
        Err(PersistenceError::StaleAttempt)
    );
    let lease_b = store_b.claim_takeover(&s2)?;
    assert_eq!(lease_b.generation(), WriterGeneration(2));

    assert_eq!(
        store_a.commit_intent(
            &lease_a,
            &s1,
            &JournalIntent::SaveDraft {
                text: "stale".to_owned()
            }
        ),
        Err(PersistenceError::StaleGeneration)
    );
    assert_eq!(
        store_a.append_event(
            &lease_a,
            &s1,
            seq(3)?,
            &JournalEvent::Error {
                error: machina_persistence::FailureCode::Interrupted
            }
        ),
        Err(PersistenceError::StaleGeneration)
    );
    assert_eq!(
        store_a.release(lease_a),
        Err(PersistenceError::StaleGeneration)
    );

    assert_eq!(
        store_b.commit_intent(
            &lease_b,
            &s2,
            &JournalIntent::Permission {
                turn: t1.clone(),
                request_id: r1,
                decision: PermissionDecision::AllowOnce
            }
        ),
        Err(PersistenceError::ExpiredApproval)
    );
    assert_eq!(
        store_b.commit_intent(
            &lease_b,
            &s2,
            &JournalIntent::Input {
                turn: t1,
                request_id: r2,
                answer: "bob".to_owned()
            }
        ),
        Err(PersistenceError::ExpiredApproval)
    );

    let receipt = store_b.commit_intent(
        &lease_b,
        &s2,
        &JournalIntent::SaveDraft {
            text: "fresh".to_owned(),
        },
    )?;
    assert_eq!(receipt.offset(), JournalOffset(4));
    store_b.release(lease_b)?;

    let recovered = store_b.recover_conversation(&s2.conversation)?;
    assert_eq!(recovered.draft, "fresh");
    assert!(!recovered.has_actionable_pending());
    assert_eq!(
        recovered.submissions[0].requests[0].resolution,
        RequestResolution::Expired
    );
    assert_eq!(
        recovered.submissions[0].requests[1].resolution,
        RequestResolution::Expired
    );
    Ok(())
}

#[test]
fn rejects_host_and_profile_binding_conflicts() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("pinned.sqlite3");
    let ubuntu = ExecutionHost::Wsl(DistroId::new("Ubuntu").map_err(|_| "bad distro")?);
    let debian = ExecutionHost::Wsl(DistroId::new("Debian").map_err(|_| "bad distro")?);

    let store = SessionJournalStore::open(&db, StoreConfig::for_host(ubuntu.clone()))?;
    assert_eq!(
        SessionJournalStore::open(&db, StoreConfig::for_host(debian.clone())).err(),
        Some(PersistenceError::HostBindingConflict)
    );
    assert_eq!(
        SessionJournalStore::open(&db, StoreConfig::for_host(ExecutionHost::Windows)).err(),
        Some(PersistenceError::HostBindingConflict)
    );

    let s_ubuntu = scope(ubuntu.clone(), "Oak/a", 7, "main", "a1")?;
    let s_debian = scope(debian, "Oak/a", 7, "main", "a1")?;
    let s_other_profile = scope(ubuntu.clone(), "Oak/a", 8, "main", "a1")?;
    assert_eq!(
        store.claim_exclusive(&s_debian),
        Err(PersistenceError::HostBindingConflict)
    );
    let lease = store.claim_exclusive(&s_ubuntu)?;
    assert_eq!(
        store.commit_intent(
            &lease,
            &s_other_profile,
            &JournalIntent::SaveDraft {
                text: "nope".to_owned()
            }
        ),
        Err(PersistenceError::ProfileBindingConflict)
    );

    let binding_a = ProfileBinding {
        host: ubuntu.clone(),
        provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
        profile: ProfileId(NonZeroU32::new(7).ok_or("bad profile")?),
        binding_key: BindingKey::new("acct-key-1").map_err(|_| "bad key")?,
        display_alias: "Work".to_owned(),
    };
    store.bind_profile(&binding_a)?;
    let mut alias_update = binding_a.clone();
    alias_update.display_alias = "Work Renamed".to_owned();
    store.bind_profile(&alias_update)?;

    let mut conflict = binding_a;
    conflict.binding_key = BindingKey::new("acct-key-2").map_err(|_| "bad key")?;
    assert_eq!(
        store.bind_profile(&conflict),
        Err(PersistenceError::ProfileBindingConflict)
    );

    // Same profile ID on another provider is allowed.
    let other_provider = ProfileBinding {
        host: ubuntu,
        provider: ProviderId::new("other").map_err(|_| "bad provider")?,
        profile: ProfileId(NonZeroU32::new(7).ok_or("bad profile")?),
        binding_key: BindingKey::new("acct-key-2").map_err(|_| "bad key")?,
        display_alias: "Other".to_owned(),
    };
    store.bind_profile(&other_provider)?;
    Ok(())
}

#[test]
fn isolates_similar_worktrees_and_same_session_id_across_hosts() -> TestResult {
    let store = SessionJournalStore::open_in_memory(StoreConfig::default())?;
    let cases = [
        (ExecutionHost::Windows, "Oak/a", "win-Oak/a"),
        (ExecutionHost::Windows, "oak/a", "win-oak/a"),
        (ExecutionHost::Windows, "Oak/a/nested", "win-nested"),
        (ExecutionHost::Windows, "Oak\\a", "win-backslash"),
        (
            ExecutionHost::Wsl(DistroId::new("Ubuntu").map_err(|_| "bad distro")?),
            "Oak/a",
            "ubuntu",
        ),
        (
            ExecutionHost::Wsl(DistroId::new("Debian").map_err(|_| "bad distro")?),
            "Oak/a",
            "debian",
        ),
        (ExecutionHost::MacOS, "Oak/a", "macos"),
        (ExecutionHost::Linux, "Oak/a", "linux"),
    ];

    for (host, worktree, draft) in &cases {
        let s = scope(host.clone(), worktree, 1, "shared-session-id", "a1")?;
        let lease = store.claim_exclusive(&s)?;
        let receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::SaveDraft {
                text: (*draft).to_owned(),
            },
        )?;
        assert_eq!(receipt.offset(), JournalOffset(1));
        assert_eq!(lease.generation(), WriterGeneration(1));
    }

    for (host, worktree, expected_draft) in &cases {
        let s = scope(host.clone(), worktree, 1, "shared-session-id", "a1")?;
        assert_eq!(store.current_draft(&s.conversation)?, *expected_draft);
        let recovered = store.recover_conversation(&s.conversation)?;
        assert_eq!(recovered.last_offset, JournalOffset(1));
        assert_eq!(recovered.draft, *expected_draft);
    }
    Ok(())
}

#[test]
fn rejects_unmatched_turn_kind_unknown_request_and_duplicate_decision_intent() -> TestResult {
    let store = SessionJournalStore::open_in_memory(StoreConfig::default())?;
    let s = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a1")?;
    let lease = store.claim_exclusive(&s)?;
    let t1 = turn("t1", "s1")?;
    let t2 = turn("t2", "s2")?;
    let r1 = RequestId::new("r1").map_err(|_| "bad req")?;
    let unknown = RequestId::new("missing").map_err(|_| "bad req")?;
    let tool1 = ToolCallId::new("tool1").map_err(|_| "bad tool")?;
    seed_pending_approvals(
        &store,
        &lease,
        &s,
        &t1,
        &r1,
        &RequestId::new("r2").map_err(|_| "bad req")?,
    )?;
    let _ = tool1;

    assert_eq!(
        store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Permission {
                turn: t2,
                request_id: r1.clone(),
                decision: PermissionDecision::Deny,
            },
        ),
        Err(PersistenceError::ExpiredApproval)
    );
    assert_eq!(
        store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Input {
                turn: t1.clone(),
                request_id: r1.clone(),
                answer: "wrong kind".to_owned(),
            },
        ),
        Err(PersistenceError::ExpiredApproval)
    );
    assert_eq!(
        store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Permission {
                turn: t1.clone(),
                request_id: unknown,
                decision: PermissionDecision::Deny,
            },
        ),
        Err(PersistenceError::ExpiredApproval)
    );
    let receipt = store.commit_intent(
        &lease,
        &s,
        &JournalIntent::Permission {
            turn: t1.clone(),
            request_id: r1.clone(),
            decision: PermissionDecision::Deny,
        },
    )?;
    assert_eq!(receipt.offset(), JournalOffset(4));
    assert_eq!(
        store.commit_intent(
            &lease,
            &s,
            &JournalIntent::Permission {
                turn: t1,
                request_id: r1,
                decision: PermissionDecision::AllowOnce,
            },
        ),
        Err(PersistenceError::DuplicateDecision)
    );
    Ok(())
}

#[test]
fn concurrent_writer_loss_preserves_contiguous_journal() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("writer-loss.sqlite3");
    let s1 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a1")?;
    let s2 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a2")?;
    let store_a = SessionJournalStore::open(&db, StoreConfig::default())?;
    let lease_a = store_a.claim_exclusive(&s1)?;
    let barrier = Arc::new(Barrier::new(2));

    let b1 = Arc::clone(&barrier);
    let b2 = Arc::clone(&barrier);
    let db_b = db.clone();
    let s1_a = s1.clone();
    let s2_b = s2.clone();
    let (taken_over, takeover) = std::sync::mpsc::channel();
    let (checked, stale_check) = std::sync::mpsc::channel();

    let writer_a = thread::spawn(move || -> Result<u64, String> {
        let mut committed = 0_u64;
        b1.wait();
        for i in 0..40_u32 {
            match store_a.commit_intent(
                &lease_a,
                &s1_a,
                &JournalIntent::SaveDraft {
                    text: format!("a-{i}"),
                },
            ) {
                Ok(receipt) => {
                    assert!(receipt.offset().0 > 0);
                    committed += 1;
                }
                Err(PersistenceError::StaleGeneration) => break,
                Err(err) => return Err(format!("unexpected writer A error: {err}")),
            }
        }
        // A may finish every write before B runs. Always probe the old lease after takeover.
        takeover.recv().map_err(|e| e.to_string())?;
        assert_eq!(
            store_a.commit_intent(
                &lease_a,
                &s1_a,
                &JournalIntent::SaveDraft {
                    text: "stale".to_owned()
                },
            ),
            Err(PersistenceError::StaleGeneration)
        );
        checked.send(()).map_err(|e| e.to_string())?;
        Ok(committed)
    });

    let writer_b = thread::spawn(move || -> Result<u64, String> {
        let store_b =
            SessionJournalStore::open(&db_b, StoreConfig::default()).map_err(|e| e.to_string())?;
        b2.wait();
        let lease_b = store_b.claim_takeover(&s2_b).map_err(|e| e.to_string())?;
        taken_over.send(()).map_err(|e| e.to_string())?;
        for i in 0..20_u32 {
            let receipt = store_b
                .commit_intent(
                    &lease_b,
                    &s2_b,
                    &JournalIntent::SaveDraft {
                        text: format!("b-{i}"),
                    },
                )
                .map_err(|e| e.to_string())?;
            assert!(receipt.offset().0 > 0);
        }
        // Keep B active until A has checked the stale lease.
        stale_check.recv().map_err(|e| e.to_string())?;
        store_b.release(lease_b).map_err(|e| e.to_string())?;
        Ok(20)
    });

    let a_committed = writer_a.join().map_err(|_| "writer A panicked")??;
    let b_committed = writer_b.join().map_err(|_| "writer B panicked")??;
    assert_eq!(b_committed, 20);

    let reopened = SessionJournalStore::open(&db, StoreConfig::default())?;
    let page = reopened.read_page(&s1.conversation, JournalOffset(0), 200)?;
    let total = a_committed + b_committed;
    let offsets: Vec<u64> = page.records.iter().map(|r| r.offset.0).collect();
    let expected: Vec<u64> = (1..=total).collect();
    assert_eq!(offsets, expected);
    assert_eq!(reopened.current_draft(&s1.conversation)?, "b-19");
    Ok(())
}

#[test]
fn rotate_lease_rejects_stale_attempt_without_releasing_active_lease() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("rotate-lease.sqlite3");
    let s1 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a1")?;
    let s2 = scope(ExecutionHost::Windows, "Oak/a", 1, "main", "a2")?;
    let other_conv = scope(ExecutionHost::Windows, "Oak/b", 1, "main", "a3")?;
    let other_profile = scope(ExecutionHost::Windows, "Oak/a", 2, "main", "a3")?;
    let foreign_host = scope(ExecutionHost::Linux, "Oak/a", 1, "main", "a3")?;
    let store = SessionJournalStore::open(&db, StoreConfig::default())?;

    let lease_a1 = store.claim_exclusive(&s1)?;
    let t1 = Turn {
        turn: TurnId::new("t1").map_err(|_| "bad turn")?,
        submission: SubmissionId::new("s1-sub").map_err(|_| "bad sub")?,
    };
    let r1 = RequestId::new("r1").map_err(|_| "bad req")?;
    let _receipt = store.commit_intent(
        &lease_a1,
        &s1,
        &JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "work".to_owned(),
            attachments: vec![],
        },
    )?;
    let _ev = store.append_event(
        &lease_a1,
        &s1,
        seq(1)?,
        &JournalEvent::Turn {
            turn: t1.clone(),
            update: TurnUpdate::PermissionRequested {
                request_id: r1.clone(),
                tool_call_id: ToolCallId::new("tool1").map_err(|_| "bad tool")?,
                action: "edit".to_owned(),
                target: "a.rs".to_owned(),
            },
        },
    )?;

    let lease_a2 = store.rotate_lease(&lease_a1, &s2)?;
    assert_eq!(lease_a2.generation(), WriterGeneration(2));
    assert_eq!(
        store.commit_intent(
            &lease_a1,
            &s1,
            &JournalIntent::SaveDraft {
                text: "stale".to_owned()
            },
        ),
        Err(PersistenceError::StaleGeneration)
    );
    assert_eq!(
        store.commit_intent(
            &lease_a2,
            &s2,
            &JournalIntent::Permission {
                turn: t1,
                request_id: r1,
                decision: PermissionDecision::AllowOnce,
            },
        ),
        Err(PersistenceError::ExpiredApproval)
    );

    // Reusing stale a1 (or mismatched host/profile/conversation) must leave lease_a2 intact.
    assert_eq!(
        store.rotate_lease(&lease_a2, &s1),
        Err(PersistenceError::StaleAttempt)
    );
    assert_eq!(
        store.rotate_lease(&lease_a2, &s2),
        Err(PersistenceError::StaleAttempt)
    );
    assert_eq!(
        store.rotate_lease(&lease_a2, &other_conv),
        Err(PersistenceError::ScopeMismatch)
    );
    assert_eq!(
        store.rotate_lease(&lease_a2, &other_profile),
        Err(PersistenceError::ProfileBindingConflict)
    );
    assert_eq!(
        store.rotate_lease(&lease_a2, &foreign_host),
        Err(PersistenceError::HostBindingConflict)
    );

    let _draft = store.commit_intent(
        &lease_a2,
        &s2,
        &JournalIntent::SaveDraft {
            text: "still-active".to_owned(),
        },
    )?;
    assert_eq!(store.current_draft(&s1.conversation)?, "still-active");
    store.release(lease_a2)?;
    Ok(())
}
