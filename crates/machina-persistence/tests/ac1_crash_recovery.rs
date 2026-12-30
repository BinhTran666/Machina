//! AC1: Committing a submission intent and crashing before acknowledgement
//! leaves the submission unconfirmed with no automatic resend or false completion.

use machina_domain::session::{
    AttachmentId, AttemptId, Conversation, DistroId, ExecutionHost, ProfileId, ProviderId,
    SessionId, SessionScope, SubmissionId, Turn, TurnId, WorktreeId,
};
use machina_persistence::{
    DeliveryState, JournalIntent, SendMode, SessionJournalStore, StoreConfig, TurnOutcome,
};
use std::num::NonZeroU32;

fn sample_scope(attempt: &str) -> Result<SessionScope, Box<dyn std::error::Error>> {
    Ok(SessionScope {
        conversation: Conversation {
            host: ExecutionHost::Wsl(DistroId::new("Ubuntu").map_err(|_| "invalid distro")?),
            worktree: WorktreeId::new("Oak/a").map_err(|_| "invalid worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "invalid provider")?,
            profile: ProfileId(NonZeroU32::MIN),
            session: SessionId::new("main").map_err(|_| "invalid session")?,
        },
        attempt: AttemptId::new(attempt).map_err(|_| "invalid attempt")?,
    })
}

#[test]
fn crash_after_intent_commit_before_ack_recovers_unconfirmed()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("journal.sqlite3");
    let scope = sample_scope("a1")?;
    let turn = Turn {
        turn: TurnId::new("t1").map_err(|_| "invalid turn")?,
        submission: SubmissionId::new("s1").map_err(|_| "invalid submission")?,
    };
    let attachment = AttachmentId::new("note").map_err(|_| "invalid attachment")?;

    let receipt_offset = {
        let store = SessionJournalStore::open(&db_path, StoreConfig::default())?;
        let lease = store.claim_exclusive(&scope)?;
        let receipt = store.commit_intent(
            &lease,
            &scope,
            &JournalIntent::Submit {
                turn: turn.clone(),
                mode: SendMode::Send,
                text: "Inspect note.txt".to_owned(),
                attachments: vec![attachment.clone()],
            },
        )?;
        assert_eq!(receipt.offset().0, 1);
        assert_eq!(receipt.submission(), Some(&turn));
        // Simulate abrupt process crash: drop store and lease without ack or release.
        receipt.offset()
    };

    let reopened = SessionJournalStore::open(&db_path, StoreConfig::default())?;
    let recovered = reopened.recover_conversation(&scope.conversation)?;
    assert_eq!(recovered.last_offset, receipt_offset);
    assert_eq!(recovered.submissions.len(), 1);
    let submission = &recovered.submissions[0];
    assert_eq!(submission.turn, turn);
    assert_eq!(submission.attempt, scope.attempt);
    assert_eq!(submission.intent_offset, receipt_offset);
    assert_eq!(submission.mode, SendMode::Send);
    assert_eq!(submission.text, "Inspect note.txt");
    assert_eq!(submission.attachments, vec![attachment]);
    assert_eq!(submission.delivery, DeliveryState::Unconfirmed);
    assert_eq!(submission.outcome, TurnOutcome::Incomplete);
    assert_eq!(recovered.unconfirmed_submissions().len(), 1);
    assert!(!recovered.has_actionable_pending());

    // A fresh writer taking over must not resend or falsely complete the old submission.
    let next_scope = sample_scope("a2")?;
    let _next_lease = reopened.claim_takeover(&next_scope)?;
    let after_takeover = reopened.recover_conversation(&scope.conversation)?;
    assert_eq!(after_takeover.submissions.len(), 1);
    assert_eq!(
        after_takeover.submissions[0].delivery,
        DeliveryState::Unconfirmed
    );
    assert_eq!(
        after_takeover.submissions[0].outcome,
        TurnOutcome::Incomplete
    );
    assert_eq!(after_takeover.last_offset, receipt_offset);

    let diag = reopened.diagnostic_summary()?;
    assert_eq!(diag.unconfirmed_submission_count, 1);
    assert_eq!(diag.total_record_count, 1);
    Ok(())
}
