# `machina-persistence`

Host-local SQLite journal storage, versioned migrations and crash-safe recovery for Machina agent sessions.

## Ownership and boundaries

- Owned by `machina-persistence` with `rusqlite` (`default-features = false, features = ["bundled"]`).
- Depends only on `machina-domain`, `rusqlite`, `serde` and `serde_json`. Never imports `machina-ipc-protocol`, `machina-daemon` or `tauri`.
- The daemon bridge lives in `apps/daemon/src/session_journal/` and implements `SessionJournal` without modifying shared contracts or `apps/daemon/src/lib.rs`.
- All durable rows are private to persistence. `Debug` and `Display` implementations redact message bodies, drafts, tool outputs, diffs, prompts, choices, answers, `binding_key` and `display_alias`.

## Storage pragmas and transaction semantics

- Every file-backed database enables `journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON`, `temp_store = MEMORY`, and `busy_timeout`.
- On open, `PRAGMA quick_check(1)` verifies integrity before running migrations or accepting writes.
- Every write runs inside `BEGIN IMMEDIATE` so concurrent writers serialize deterministically.
- `IntentReceipt` has no public constructor and is returned only after `tx.commit()` succeeds. A failed transaction never yields a dispatchable receipt.

## Schema and migrations

Current schema version: `2` (`STRICT` tables).

- **V0 → V1**: creates `store_metadata`, `conversations`, `conversation_attempts`, `journal_records` (unique partial index on `(conversation_id, attempt_id, event_sequence)`), `submissions`, and `pending_requests`.
- **V1 → V2** (non-destructive): creates `schema_migrations`, `profile_bindings`, and `conversation_drafts`, then backfills `conversation_drafts` from existing `saveDraft` intent records in ascending offset order.
- Future schema versions (`user_version > 2`) fail with `UnsupportedSchemaVersion` without mutating the file. Failed migrations roll back cleanly inside their transaction.
- Corrupt or non-SQLite files fail without truncation. `max_database_bytes` maps to `PRAGMA max_page_count` and surfaces `DiskFull` while preserving prior committed data.

## Writer ownership and isolation

- Conversations are keyed structurally by `(host_kind, host_distro, worktree_id, provider_id, profile_id, session_id)`. Case-sensitive separators (`Oak/a`, `oak/a`, `Oak\a`) and identical session IDs across hosts stay completely isolated.
- `claim_exclusive` fails with `WriterConflict` if an active writer exists. `claim_takeover` increments `writer_generation`, marks the prior attempt `superseded`, and expires all pending approvals for that conversation. The daemon bridge defaults `open`, `open_for_host`, and `open_with_config` to exclusive claims; explicit recovery takeover runs through `RecoverableJournal::claim_recovery`.
- Reusing a retired `AttemptId` fails with `StaleAttempt`. Stale leases fail `commit_intent`, `append_event`, and `release` with `StaleGeneration` without affecting the current owner.
- Optional `StoreConfig::for_host(host)` pins `store_metadata` to one execution host and rejects conflicting hosts with `HostBindingConflict`. `bind_profile` rejects rebinding `(host, provider, profile_id)` to a different `BindingKey` with `ProfileBindingConflict`.
- A `SendMode::Queue` intent starts with `delivery_state = 'queued'` and allows exactly one atomic promotion to `SendMode::Send` (`delivery_state = 'unconfirmed'`) when `turn_id`, `submission_id`, `text`, and `attachments` match the original stored `Queue` intent and `terminal_kind IS NULL`. All other duplicates, changed payloads, second promotions, and mismatched `turn_id` values fail with `DuplicateSubmission`.
- A `SendMode::Send` intent marked `delivery_state = 'not_sent'` with `terminal_kind IS NULL` may atomically retry to `delivery_state = 'unconfirmed'` only when `turn_id`, `submission_id`, `text`, and `attachments` match the original stored `Send` intent; tampered payloads or terminal submissions fail with `DuplicateSubmission`.

## Resume cursor and bounded pagination

- `JournalOffset` counts every stored record (both intents and events) starting at `1` per conversation; `JournalOffset(0)` reads from the beginning.
- Live `EventOrder` sequences start at `1` per `(conversation, attempt)` and are strictly monotonic. Duplicates return `DuplicateEvent`; gaps return `OutOfOrderEvent`.
- `read_page(conversation, after, limit)` caps `limit` at `StoreConfig::max_page_size` (clamped to `1..=1000`), returning `JournalPage { records, next_offset, has_more }`. `limit = 0` reports `has_more` with zero rows.

## Recovery table

| Interruption point | Durable state on reopen | Recovered state | Automatic action |
| --- | --- | --- | --- |
| Before `claim` commits | No attempt row or prior attempt unchanged | Previous state intact | None |
| During schema migration | Transaction rolled back; `user_version` unchanged | Prior schema data intact | Fail closed with `MigrationFailed` / `DiskFull` / `ReadOnly` |
| Before `commit_intent` commits (disk full, read-only, stale lease, duplicate) | Transaction rolled back; no `IntentReceipt` returned | Prior offset unchanged; submission absent | Do not dispatch |
| After `Submit` intent commit, before dispatch | Intent at `offset`; `submissions.delivery_state = 'unconfirmed'` | `DeliveryState::Unconfirmed`, `TurnOutcome::Incomplete` | Never resend automatically |
| Explicit pre-send failure (`Delivery::NotSent`) | `submissions.delivery_state = 'not_sent'` | `DeliveryState::NotSent`, `TurnOutcome::Incomplete` | Proven not sent; user decides |
| After dispatch, before acknowledgement (disconnect / `Failed(Interrupted)`) | `delivery_state` remains `'unconfirmed'`; `terminal_kind` may be `'failed'` | `DeliveryState::Unconfirmed`, `TurnOutcome::Failed(Interrupted)` or `Incomplete` | Preserve ambiguity; never resend |
| Queued follow-up (`Delivery::Queued`) | `submissions.delivery_state = 'queued'` | `DeliveryState::Queued`, `TurnOutcome::Incomplete` | Visible as queued; no auto-replay |
| After `Delivery::Acknowledged` or provider progress, before `Completed` | `delivery_state = 'acknowledged'`, `terminal_kind IS NULL` | `DeliveryState::Acknowledged`, partial output, `TurnOutcome::Incomplete` | Show partial turn; no false completion |
| After `Completed(reason)` | `delivery_state = 'acknowledged'`, `terminal_kind = 'completed'` | `DeliveryState::Acknowledged`, `TurnOutcome::Completed(reason)` | Final historical turn |
| After `Permission` / `Input` intent commit, before `*Resolved` | Request row stays `'pending'` with `decision_intent_offset` set; expired on takeover/release | `RequestResolution::UnconfirmedPermission` / `UnconfirmedInput` (non-actionable) | Never resend decision |
| Pending request from crashed/released/superseded attempt | Request row marked `'expired'` on takeover/release | `RequestResolution::Expired`; `has_actionable_pending() == false` | Reject late replies with `ExpiredApproval` |
| Duplicate or out-of-order event after reopen | Rejected by `last_event_seq` check and partial unique index; pure replay skips `seq <= max_seen` | Single copy of text and decision receipts | Return `DuplicateEvent` / `OutOfOrderEvent` |

## Reconstructing original submissions and drafts

A newly attached client reconstructs history using bounded `SessionJournal::read` calls starting at `JournalOffset(0)`:

```rust
let state = machina_daemon::session_journal::reconstruct_conversation(
    &journal,
    &conversation,
    64,
)
.await?;
```

- `state.submissions` preserves every original `Submit` intent (`turn`, `attempt`, `intent_offset`, `mode`, `text`, `attachments`) alongside merged provider output (`text_output`, `tools`, `diffs`, `plan`, `context`, `child_work`), `delivery`, non-actionable `requests`, and `outcome`.
- `state.draft` holds the latest `SaveDraft` text (matching `SessionJournalStore::current_draft`).
- `state.unconfirmed_submissions()` and `state.queued_submissions()` surface items needing operator visibility without resending anything.
- `state.has_actionable_pending()` is always `false`; historical records never restore approval authority.
