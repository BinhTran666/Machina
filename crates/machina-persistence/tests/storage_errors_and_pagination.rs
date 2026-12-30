//! Corrupt/invalid paths, disk-full and read-only safety, and bounded history pagination.

use machina_domain::session::{
    AttemptId, Conversation, ExecutionHost, ProfileId, ProviderId, SessionId, SessionScope,
    WorktreeId,
};
use machina_persistence::{
    JournalIntent, JournalOffset, PersistenceError, SessionJournalStore, StoreConfig,
};
use std::{fs, num::NonZeroU32};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn windows_scope(attempt: &str) -> Result<SessionScope, Box<dyn std::error::Error>> {
    Ok(SessionScope {
        conversation: Conversation {
            host: ExecutionHost::Windows,
            worktree: WorktreeId::new("Oak/a").map_err(|_| "bad worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
            profile: ProfileId(NonZeroU32::MIN),
            session: SessionId::new("main").map_err(|_| "bad session")?,
        },
        attempt: AttemptId::new(attempt).map_err(|_| "bad attempt")?,
    })
}

#[test]
fn rejects_corrupt_and_invalid_paths_without_truncating_data() -> TestResult {
    let dir = tempfile::tempdir()?;
    assert!(matches!(
        SessionJournalStore::open(dir.path(), StoreConfig::default()).err(),
        Some(PersistenceError::InitializationFailed { .. })
    ));
    let not_a_dir = dir.path().join("plain-file");
    let sentinel = b"NOT-A-SQLITE-FILE-PRESERVE-ME";
    fs::write(&not_a_dir, sentinel)?;
    let nested = not_a_dir.join("db.sqlite3");
    assert!(matches!(
        SessionJournalStore::open(&nested, StoreConfig::default()).err(),
        Some(PersistenceError::InitializationFailed { .. })
    ));
    let err = SessionJournalStore::open(&not_a_dir, StoreConfig::default()).err();
    assert!(matches!(
        err,
        Some(PersistenceError::Corruption { .. } | PersistenceError::InitializationFailed { .. })
    ));
    assert_eq!(fs::read(&not_a_dir)?, sentinel);
    Ok(())
}

#[test]
fn enforces_disk_full_and_read_only_without_losing_committed_data() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("limits.sqlite3");
    let s = windows_scope("a1")?;
    let initial_bytes = {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s)?;
        let receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::SaveDraft {
                text: "keep-safe".to_owned(),
            },
        )?;
        assert_eq!(receipt.offset(), JournalOffset(1));
        fs::metadata(&db)?.len()
    };

    let limited_cfg = StoreConfig {
        max_database_bytes: Some(initial_bytes.max(4096)),
        ..StoreConfig::default()
    };
    {
        let store = SessionJournalStore::open(&db, limited_cfg)?;
        let lease = store.claim_takeover(&windows_scope("a2")?)?;
        let large_text = "x".repeat(256 * 1024);
        assert_eq!(
            store.commit_intent(
                &lease,
                &windows_scope("a2")?,
                &JournalIntent::SaveDraft { text: large_text },
            ),
            Err(PersistenceError::DiskFull)
        );
    }

    let ro = SessionJournalStore::open(&db, StoreConfig::read_only())?;
    assert_eq!(ro.current_draft(&s.conversation)?, "keep-safe");
    assert_eq!(
        ro.read_page(&s.conversation, JournalOffset(0), 20)?
            .records
            .len(),
        1
    );
    assert_eq!(
        ro.claim_takeover(&windows_scope("a3")?).err(),
        Some(PersistenceError::ReadOnly)
    );
    drop(ro);

    // OS-level read-only file attribute test (restored writable before tempdir cleanup).
    let mut perms = fs::metadata(&db)?.permissions();
    perms.set_readonly(true);
    fs::set_permissions(&db, perms)?;
    let os_ro_result = (|| -> TestResult {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        assert_eq!(store.current_draft(&s.conversation)?, "keep-safe");
        assert_eq!(
            store.claim_takeover(&windows_scope("a4")?).err(),
            Some(PersistenceError::ReadOnly)
        );
        Ok(())
    })();
    let mut restore = fs::metadata(&db)?.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        restore.set_mode(0o644);
    }
    #[cfg(not(unix))]
    #[expect(
        clippy::permissions_set_readonly_false,
        reason = "restore temporary fixture file writability on non-Unix hosts before cleanup"
    )]
    restore.set_readonly(false);
    fs::set_permissions(&db, restore)?;
    os_ro_result?;
    Ok(())
}

#[test]
fn paginates_history_with_bounded_limits() -> TestResult {
    let config = StoreConfig {
        max_page_size: 10,
        ..StoreConfig::default()
    };
    let store = SessionJournalStore::open_in_memory(config)?;
    let s = windows_scope("a1")?;
    let lease = store.claim_exclusive(&s)?;
    for i in 1..=65_u32 {
        let receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::SaveDraft {
                text: format!("draft-{i}"),
            },
        )?;
        assert_eq!(receipt.offset(), JournalOffset(u64::from(i)));
    }

    let zero_page = store.read_page(&s.conversation, JournalOffset(0), 0)?;
    assert!(zero_page.records.is_empty());
    assert!(zero_page.has_more);
    assert_eq!(zero_page.next_offset, JournalOffset(0));

    let capped = store.read_page(&s.conversation, JournalOffset(0), u32::MAX)?;
    assert_eq!(capped.records.len(), 10);
    assert!(capped.has_more);
    assert_eq!(capped.next_offset, JournalOffset(10));

    let mut cursor = JournalOffset(0);
    let mut seen = Vec::new();
    loop {
        let page = store.read_page(&s.conversation, cursor, 7)?;
        assert!(page.records.len() <= 7);
        seen.extend(page.records.iter().map(|r| r.offset.0));
        cursor = page.next_offset;
        if !page.has_more {
            break;
        }
    }
    let expected: Vec<u64> = (1..=65).collect();
    assert_eq!(seen, expected);
    Ok(())
}
