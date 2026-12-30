//! AC2 — Validate host, worktree, account, agent, writer, session, and attempt
//! before every mutation. Persist intent before dispatch, refuse competing
//! writers, and keep active sessions pinned across profile changes.

use crate::harness::{
    CallEvent, TestError, TestHarness, TestResult, cmd, decode, full_caps, rich_catalog_entry,
    rich_scope, scope_with, submit_cmd,
};
use machina_daemon::{
    agent_catalog::AgentCatalog,
    agent_sessions::{ClientAttachment, SupervisorConfig},
    transport::HostChannel,
};
use machina_domain::session::{SessionScope as Owner, WorktreeId as DomainWorktreeId};
use machina_ipc_protocol::{
    AccountState, Availability, CatalogQuery, CatalogReply, ProfileId, ProtocolVersion,
    SessionError,
};
use serde_json::json;
use std::{collections::HashSet, num::NonZeroU32};

#[tokio::test(flavor = "current_thread")]
async fn ac2_persists_intent_before_dispatch_and_claims_before_intent() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let owner = Owner::from(&scope);
    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Check ordering")?)
        .await?;

    let events = h.log.snapshot()?;
    let idx_claim = events
        .iter()
        .position(|e| matches!(e, CallEvent::Claim(o) if o == &owner))
        .ok_or_else(|| TestError::msg("missing Claim"))?;
    let idx_start_intent = events
        .iter()
        .position(
            |e| matches!(e, CallEvent::AppendIntent { owner: o, kind: "start" } if o == &owner),
        )
        .ok_or_else(|| TestError::msg("missing Start intent"))?;
    let idx_start_dispatch = events
        .iter()
        .position(|e| matches!(e, CallEvent::Dispatch { scope: s, kind: "start" } if s == &scope))
        .ok_or_else(|| TestError::msg("missing Start dispatch"))?;
    let idx_submit_intent = events
        .iter()
        .position(
            |e| matches!(e, CallEvent::AppendIntent { owner: o, kind: "submit" } if o == &owner),
        )
        .ok_or_else(|| TestError::msg("missing Submit intent"))?;
    let idx_submit_dispatch = events
        .iter()
        .position(|e| matches!(e, CallEvent::Dispatch { scope: s, kind: "submit" } if s == &scope))
        .ok_or_else(|| TestError::msg("missing Submit dispatch"))?;

    assert!(idx_claim < idx_start_intent);
    assert!(idx_start_intent < idx_start_dispatch);
    assert!(idx_submit_intent < idx_submit_dispatch);
    Ok(())
}

async fn refresh_catalog(
    h: &TestHarness,
    scope: &machina_ipc_protocol::SessionScope,
    entries: Vec<machina_ipc_protocol::CatalogEntry>,
    attempt: &str,
) -> TestResult<()> {
    h.catalog.set_entries(entries)?;
    let _reply = h
        .service
        .discover(CatalogQuery {
            protocol_version: ProtocolVersion,
            host: scope.host.clone(),
            worktree_id: scope.worktree_id.clone(),
            attempt_id: decode(json!(attempt))?,
        })
        .await?;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac2_rejects_mismatched_host_worktree_account_model_and_stale_catalog() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let mut cfg = SupervisorConfig::for_host(scope.host.clone());
    let mut allowed = HashSet::new();
    allowed.insert(scope.worktree_id.0.clone());
    cfg.allowed_worktrees = Some(allowed);
    let h = TestHarness::new(cfg, vec![entry.clone()]);

    // Wrong host and wrong WSL distro.
    let mut win_scope = scope.clone();
    win_scope.host = decode(json!({ "kind": "windows" }))?;
    assert_eq!(
        h.service
            .submit(cmd(
                &win_scope,
                json!({ "kind": "start", "model": null, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::Stale)
    );
    let mut debian_scope = scope.clone();
    debian_scope.host = decode(json!({ "kind": "wsl", "distro": "Debian" }))?;
    assert_eq!(
        h.service
            .submit(cmd(
                &debian_scope,
                json!({ "kind": "start", "model": null, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::Stale)
    );

    // Unlisted worktree rejected.
    let mut bad_wt = scope.clone();
    bad_wt.worktree_id = decode(json!("Other/b"))?;
    assert_eq!(
        h.service
            .submit(cmd(
                &bad_wt,
                json!({ "kind": "start", "model": null, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::Invalid)
    );

    // Stale catalog reply attemptId rejected.
    let query = CatalogQuery {
        protocol_version: ProtocolVersion,
        host: scope.host.clone(),
        worktree_id: scope.worktree_id.clone(),
        attempt_id: decode(json!("probe-2"))?,
    };
    let mut stale_query = query.clone();
    stale_query.attempt_id = decode(json!("probe-1"))?;
    h.catalog.set_override_reply(Some(CatalogReply {
        query: stale_query,
        entries: vec![entry],
    }))?;
    assert_eq!(
        h.service.discover(query).await.err(),
        Some(SessionError::Stale)
    );
    assert!(h.driver.calls()?.is_empty());
    assert!(h.journal.records()?.is_empty());
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac2_rejects_unready_account_adapter_and_unknown_model_or_effort() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let h = TestHarness::new(
        SupervisorConfig::for_host(scope.host.clone()),
        vec![entry.clone()],
    );

    let mut signed_out = entry.clone();
    signed_out.account = AccountState::SignedOut;
    refresh_catalog(&h, &scope, vec![signed_out], "probe-3").await?;
    assert_eq!(
        h.service
            .submit(cmd(
                &scope,
                json!({ "kind": "start", "model": null, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::AuthenticationRequired)
    );

    let mut missing_adapter = entry.clone();
    missing_adapter.adapter = Availability::Missing;
    refresh_catalog(&h, &scope, vec![missing_adapter], "probe-4").await?;
    assert_eq!(
        h.service
            .submit(cmd(
                &scope,
                json!({ "kind": "start", "model": null, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::Unavailable)
    );

    refresh_catalog(&h, &scope, vec![entry], "probe-5").await?;
    assert_eq!(
        h.service
            .submit(cmd(
                &scope,
                json!({ "kind": "start", "model": { "modelId": "unknown", "effort": null }, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::Stale)
    );
    assert_eq!(
        h.service
            .submit(cmd(
                &scope,
                json!({ "kind": "start", "model": { "modelId": "local", "effort": "extreme" }, "mcpServers": [] })
            )?)
            .await,
        Err(SessionError::Stale)
    );
    assert!(h.driver.calls()?.is_empty());
    assert!(h.journal.records()?.is_empty());
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac2_refuses_competing_writers_externally_and_in_process() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope_a = rich_scope("a1")?;
    let scope_b = rich_scope("a2")?;
    let owner_a = Owner::from(&scope_a);
    let h = TestHarness::new(
        SupervisorConfig::for_host(scope_a.host.clone()),
        vec![entry.clone()],
    );

    // External writer already owns the conversation.
    h.journal.claim_externally(owner_a)?;
    let err = h
        .service
        .submit(cmd(
            &scope_b,
            json!({ "kind": "start", "model": null, "mcpServers": [] }),
        )?)
        .await;
    assert_eq!(err, Err(SessionError::Conflict));
    assert!(h.driver.calls()?.is_empty());
    assert!(h.journal.records()?.is_empty());

    // Start a fresh conversation and verify a competing Start fails without dispatch.
    let s1 = scope_with("conv-2", 7, "a1")?;
    let s2 = scope_with("conv-2", 7, "a2")?;
    h.start_ready(
        &s1,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    let err = h
        .service
        .submit(cmd(
            &s2,
            json!({ "kind": "start", "model": null, "mcpServers": [] }),
        )?)
        .await;
    assert_eq!(err, Err(SessionError::Conflict));
    assert_eq!(h.driver.calls()?.len(), 1);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac2_keeps_active_session_pinned_across_profile_changes() -> TestResult<()> {
    let p7_entry = rich_catalog_entry()?;
    let mut p8_entry = p7_entry.clone();
    p8_entry.profile_id = ProfileId(NonZeroU32::new(8).ok_or_else(|| TestError::msg("bad id"))?);
    p8_entry.profile_label = "Personal".to_owned();

    let s7 = scope_with("main", 7, "a1")?;
    let s8 = scope_with("second", 8, "b1")?;
    let conv7 = Owner::from(&s7).conversation;
    let conv8 = Owner::from(&s8).conversation;
    let h = TestHarness::new(SupervisorConfig::for_host(s7.host.clone()), vec![p7_entry]);
    h.start_ready(
        &s7,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;

    // Refresh catalog so ONLY profile 8 is now offered.
    h.catalog.set_entries(vec![p8_entry])?;
    let _reply = h
        .service
        .discover(CatalogQuery {
            protocol_version: ProtocolVersion,
            host: s7.host.clone(),
            worktree_id: s7.worktree_id.clone(),
            attempt_id: decode(json!("refresh-1"))?,
        })
        .await?;

    // Profile 7 session stays pinned and never silently adopts profile 8.
    let snap7 = h
        .service
        .session_snapshot(&conv7)
        .ok_or_else(|| TestError::msg("missing profile 7 snapshot"))?;
    assert_eq!(snap7.scope.profile_id.0.get(), 7);
    assert_eq!(snap7.client_attachment, ClientAttachment::Attached);

    let wrong_profile = scope_with("main", 8, "a1")?;
    assert_eq!(
        h.service
            .submit(submit_cmd(&wrong_profile, "t1", "s1", "send", "Hijack")?)
            .await,
        Err(SessionError::Stale)
    );

    // A brand-new session can start cleanly on profile 8 independently.
    h.start_ready(
        &s8,
        full_caps(),
        json!({ "modelId": "local", "effort": "high" }),
    )
    .await?;
    let snap8 = h
        .service
        .session_snapshot(&conv8)
        .ok_or_else(|| TestError::msg("missing profile 8 snapshot"))?;
    assert_eq!(snap8.scope.profile_id.0.get(), 8);
    assert_eq!(
        h.service
            .session_snapshot(&conv7)
            .ok_or_else(|| TestError::msg("missing profile 7 snapshot"))?
            .scope
            .profile_id
            .0
            .get(),
        7
    );
    let _wt_unused: DomainWorktreeId = s7.worktree_id.0;
    Ok(())
}
