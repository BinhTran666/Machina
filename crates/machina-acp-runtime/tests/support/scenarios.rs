use super::{BUDGET, Fixture, turn};
use machina_acp_runtime::{AGY, Agent, CLAUDE, CODEX, Failure, Help, OPENCODE, Tools, session::*};
use machina_domain::session::{AttemptId, ExecutionHost, ModelId, SessionId};
use std::time::Duration;

static FIFTH: Agent = Agent::builtin(
    "fifth",
    &["example"],
    "example login",
    &["--stdio"],
    Help {
        args: &["--help"],
        marker: "--stdio",
    },
);

impl Fixture {
    fn tools(&self) -> Tools {
        Tools {
            cli: self.path.clone(),
            adapter: Some(self.path.clone()),
            adapter_script: None,
        }
    }

    async fn connect(&self) -> Result<Connection, Failure> {
        Connection::connect(self.agent, &self.tools(), self.scope()?, BUDGET).await
    }

    async fn session(&self) -> Result<Session, Failure> {
        self.connect()
            .await?
            .open(self.dir.path(), Open::New, &[])
            .await
    }

    async fn first(&self) -> Result<Session, Failure> {
        let mut session = self.session().await?;
        session
            .prompt(turn("first")?, Prompt::text("first"))
            .await?;
        Ok(session)
    }
}

async fn two_turns(agent: &'static Agent) -> Result<(), Failure> {
    let fixture = Fixture::new(agent, "live")?;
    let mut session = fixture.session().await?;
    assert_eq!(session.provider_session().as_str(), "peer-7");
    assert!(session.models().available.is_empty());
    for (prompt, expected) in [("first", "one"), ("second", "two")] {
        session.prompt(turn(prompt)?, Prompt::text(prompt)).await?;
        let event = session.next().await?;
        assert_eq!(event.scope, fixture.scope()?);
        assert_eq!(event.turn, turn(prompt)?);
        assert!(matches!(event.update,Update::Text(ref s) if s==expected));
        assert!(matches!(
            session.next().await?.update,
            Update::Completed(StopReason::EndTurn)
        ));
    }
    println!("{} completed two turns on one ACP session", agent.id);
    Ok(())
}

async fn check_questions(session: &mut Session) -> Result<(), Failure> {
    let Update::Question {
        request, choices, ..
    } = session.next().await?.update
    else {
        return Err(Failure::Malformed);
    };
    assert_eq!(choices, ["short", "long"]);
    assert_eq!(
        session.answer(&request, Answer::Input("other")).await,
        Err(Failure::Unsupported)
    );
    session.answer(&request, Answer::Input("short")).await?;
    let Update::Question {
        request: declined,
        choices: freeform,
        ..
    } = session.next().await?.update
    else {
        return Err(Failure::Malformed);
    };
    assert!(freeform.is_empty());
    session.answer(&declined, Answer::Deny).await?;
    assert_eq!(
        session.answer(&declined, Answer::Cancel).await,
        Err(Failure::StaleRequest)
    );
    Ok(())
}

async fn interactions() -> Result<(), Failure> {
    let fixture = Fixture::new(OPENCODE, "live-tools")?;
    let mut session = fixture.first().await?;
    assert!(matches!(
        session.next().await?.update,
        Update::ModelsChanged
    ));
    assert_eq!(
        session.models().current.as_ref().map(ModelId::as_str),
        Some("large")
    );
    assert_eq!(session.models().available.len(), 1);
    assert_eq!(
        session.models().available.first().map(ModelId::as_str),
        Some("large")
    );
    assert!(matches!(session.next().await?.update,Update::Plan(ref steps) if steps==&["Check"]));
    let Update::Tool(tool) = session.next().await?.update else {
        return Err(Failure::Malformed);
    };
    assert_eq!(tool.status, Some(ToolStatus::InProgress));
    let Some(tool_items) = tool.content else {
        return Err(Failure::Malformed);
    };
    assert!(tool_items.diffs[0].path.ends_with("note.txt"));
    assert_eq!(tool_items.diffs[0].after, "hello");
    let Update::Permission {
        request,
        can_allow_once: true,
        ..
    } = session.next().await?.update
    else {
        return Err(Failure::Malformed);
    };
    let mut stale = request.clone();
    stale.scope.attempt = AttemptId::new("old").map_err(|_| Failure::Malformed)?;
    assert_eq!(
        session.answer(&stale, Answer::AllowOnce).await,
        Err(Failure::StaleRequest)
    );
    session.answer(&request, Answer::Deny).await?;
    assert_eq!(
        session.answer(&request, Answer::AllowOnce).await,
        Err(Failure::StaleRequest)
    );
    let Update::Tool(done) = session.next().await?.update else {
        return Err(Failure::Malformed);
    };
    assert_eq!(tool.id, done.id);
    let Some(done_items) = done.content else {
        return Err(Failure::Malformed);
    };
    assert_eq!(done_items.output, ["Skipped"]);
    let Update::Tool(retained) = session.next().await?.update else {
        return Err(Failure::Malformed);
    };
    assert_eq!(tool.id, retained.id);
    assert_eq!(retained.status, Some(ToolStatus::InProgress));
    assert!(retained.content.is_none());
    let Update::Tool(cleared) = session.next().await?.update else {
        return Err(Failure::Malformed);
    };
    assert_eq!(tool.id, cleared.id);
    assert_eq!(cleared.status, Some(ToolStatus::Completed));
    let Some(cleared_items) = cleared.content else {
        return Err(Failure::Malformed);
    };
    assert!(cleared_items.output.is_empty());
    assert!(cleared_items.diffs.is_empty());
    check_questions(&mut session).await?;
    assert!(matches!(
        session.next().await?.update,
        Update::Completed(StopReason::EndTurn)
    ));
    Ok(())
}

async fn options() -> Result<(), Failure> {
    let fixture = Fixture::new(AGY, "live-rich")?;
    let connection = fixture.connect().await?;
    assert!(connection.support().images);
    assert!(connection.support().http_mcp);
    assert!(connection.supports_authentication("existing"));
    assert!(!connection.supports_authentication("terminal"));
    assert!(!connection.supports_authentication("unknown"));
    let servers = [HttpServer {
        name: "tools",
        url: "https://tools.invalid",
    }];
    let connection = connection.authenticate("existing").await?;
    let mut session = connection
        .open(fixture.dir.path(), Open::New, &servers)
        .await?;
    let model = ModelId::new("large").map_err(|_| Failure::Malformed)?;
    let unlisted = ModelId::new("retired").map_err(|_| Failure::Malformed)?;
    assert_eq!(
        session.select_model(&unlisted).await,
        Err(Failure::Unsupported)
    );
    session.select_model(&model).await?;
    assert_eq!(session.models().current.as_ref(), Some(&model));
    let attachments = [
        Attachment::Image {
            mime_type: "image/png",
            base64: "AQID",
        },
        Attachment::Text {
            uri: "file:///note",
            text: "hello",
        },
    ];
    let prompt = Prompt {
        text: "$(do-nothing) & | ;\nsecond line",
        attachments: &attachments,
    };
    session.prompt(turn("first")?, prompt).await?;
    assert!(matches!(
        session.next().await?.update,
        Update::Completed(StopReason::MaxTokens)
    ));

    let basic = Fixture::new(&FIFTH, "live")?;
    assert!(!basic.connect().await?.support().steering);
    assert!(matches!(
        basic.connect().await?.authenticate("terminal").await,
        Err(Failure::Unsupported)
    ));
    assert!(matches!(
        basic
            .connect()
            .await?
            .open(basic.dir.path(), Open::New, &servers)
            .await,
        Err(Failure::Unsupported)
    ));
    let mut session = basic.session().await?;
    assert_eq!(
        session.select_model(&model).await,
        Err(Failure::Unsupported)
    );
    assert_eq!(
        session
            .prompt(
                turn("first")?,
                Prompt {
                    text: "test",
                    attachments: &attachments
                }
            )
            .await,
        Err(Failure::Unsupported)
    );
    oversized_prompts_keep_session_healthy(&mut session).await?;
    model_edge_cases(&model).await
}

async fn oversized_prompts_keep_session_healthy(session: &mut Session) -> Result<(), Failure> {
    assert_eq!(
        session
            .prompt(turn("first")?, Prompt::text(&"x".repeat(262145)))
            .await,
        Err(Failure::Oversized)
    );
    // Envelope and JSON escaping can push an accepted raw length over MAX_FRAME.
    // Both rejections must happen before any write and leave the session healthy.
    assert_eq!(
        session
            .prompt(turn("first")?, Prompt::text(&"x".repeat(262144)))
            .await,
        Err(Failure::Oversized)
    );
    assert_eq!(
        session
            .prompt(turn("first")?, Prompt::text(&"\"".repeat(150_000)))
            .await,
        Err(Failure::Oversized)
    );
    session
        .prompt(turn("first")?, Prompt::text("first"))
        .await?;
    assert_eq!(
        session
            .prompt(turn("steer")?, Prompt::text("unwanted"))
            .await,
        Err(Failure::Busy)
    );
    assert!(matches!(session.next().await?.update, Update::Text(ref s) if s == "one"));
    assert!(matches!(
        session.next().await?.update,
        Update::Completed(StopReason::EndTurn)
    ));
    Ok(())
}

async fn model_edge_cases(model: &ModelId) -> Result<(), Failure> {
    // Multiple distinct category="model" selectors are valid in ACP v1; keep the first.
    let multi = Fixture::new(OPENCODE, "live-multi-model")?;
    let mut multi_session = multi.session().await?;
    assert_eq!(
        multi_session.models().current.as_ref().map(ModelId::as_str),
        Some("small")
    );
    assert_eq!(
        multi_session
            .models()
            .available
            .iter()
            .map(ModelId::as_str)
            .collect::<Vec<_>>(),
        ["small", "large"]
    );
    multi_session.select_model(model).await?;
    assert_eq!(multi_session.models().current.as_ref(), Some(model));

    // Dropping select_model after its request write must retire the peer.
    let slow = Fixture::new(CODEX, "live-slow-model")?;
    let mut slow_session = slow.session().await?;
    let marker = slow.dir.path().join("model-received");
    tokio::select! {
        _ = slow_session.select_model(model) => {
            return Err(Failure::Malformed);
        }
        () = async {
            while !marker.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        } => {}
    }
    assert_eq!(
        slow_session
            .prompt(turn("after-drop")?, Prompt::text("after-drop"))
            .await,
        Err(Failure::Exited)
    );
    Ok(())
}

async fn reconnect(stale: &Request, id: SessionId) -> Result<(), Failure> {
    let replacement = Fixture::new(CODEX, "live-reconnect")?;
    let mut scope = replacement.scope()?;
    scope.attempt = AttemptId::new("two").map_err(|_| Failure::Malformed)?;
    let connection = Connection::connect(CODEX, &replacement.tools(), scope, BUDGET).await?;
    let mut session = connection
        .open(replacement.dir.path(), Open::Resume(id), &[])
        .await?;
    session
        .prompt(turn("first")?, Prompt::text("new work"))
        .await?;
    let Update::Permission { request, .. } = session.next().await?.update else {
        return Err(Failure::Malformed);
    };
    assert_eq!(request.id, stale.id);
    assert_eq!(
        session.answer(stale, Answer::AllowOnce).await,
        Err(Failure::StaleRequest)
    );
    session.answer(&request, Answer::AllowOnce).await?;
    assert!(matches!(
        session.next().await?.update,
        Update::Completed(StopReason::EndTurn)
    ));
    Ok(())
}

async fn recovery() -> Result<(), Failure> {
    let id = SessionId::new("peer-7").map_err(|_| Failure::Malformed)?;
    for (name, open) in [
        ("live-load", Open::Load(id.clone())),
        ("live-resume", Open::Resume(id.clone())),
    ] {
        let fixture = Fixture::new(CLAUDE, name)?;
        let mut session = fixture
            .connect()
            .await?
            .open(fixture.dir.path(), open, &[])
            .await?;
        assert_eq!(session.provider_session(), &id);
        let history = session.take_history();
        if name == "live-load" {
            assert!(matches!(history.as_slice(),[Update::UserText(text)] if text=="old"));
        } else {
            assert!(history.is_empty());
        }
    }
    let basic = Fixture::new(CODEX, "live")?;
    for mode in [Open::Load(id.clone()), Open::Resume(id)] {
        assert!(matches!(
            basic
                .connect()
                .await?
                .open(basic.dir.path(), mode, &[])
                .await,
            Err(Failure::Unsupported)
        ));
    }
    for (name, expected) in [
        ("live-cancel", Ok(())),
        ("live-late", Err(Failure::Malformed)),
        ("live-stall", Err(Failure::Timeout)),
    ] {
        let fixture = Fixture::new(CODEX, name)?;
        let mut session = fixture.first().await?;
        let Update::Permission { request, .. } = session.next().await?.update else {
            return Err(Failure::Malformed);
        };
        assert_eq!(
            session.cancel(&turn("wrong")?, BUDGET).await,
            Err(Failure::StaleRequest)
        );
        let grace = if name == "live-stall" {
            Duration::from_millis(500)
        } else {
            BUDGET
        };
        assert_eq!(session.cancel(&turn("first")?, grace).await, expected);
        assert_eq!(
            session.answer(&request, Answer::AllowOnce).await,
            Err(Failure::StaleRequest)
        );
        if expected.is_err() {
            assert_eq!(
                session
                    .prompt(turn("second")?, Prompt::text("second"))
                    .await,
                Err(Failure::Exited)
            );
        }
        if name == "live-late" {
            reconnect(&request, session.provider_session().clone()).await?;
        }
    }
    Ok(())
}

async fn errors() -> Result<(), Failure> {
    let wrong_start = Fixture::new(CODEX, "live-wrong-start")?;
    assert_eq!(
        wrong_start.session().await.err(),
        Some(Failure::WrongSession)
    );
    for (mode, expected) in [
        ("live-malformed", Failure::Malformed),
        ("live-bad-tag", Failure::Malformed),
        ("live-bad-chunk", Failure::Malformed),
        ("live-bad-options", Failure::Malformed),
        ("live-exit", Failure::Exited),
        ("live-bad-stop", Failure::Malformed),
        ("live-bad-id", Failure::UnmatchedResponse),
        ("live-bad-session", Failure::WrongSession),
    ] {
        let fixture = Fixture::new(CODEX, mode)?;
        let mut session = fixture.first().await?;
        assert_eq!(session.next().await.err(), Some(expected), "{mode}");
    }
    for (mode, expected) in [
        ("live-refusal", StopReason::Refusal),
        ("live-max", StopReason::MaxTurnRequests),
    ] {
        let fixture = Fixture::new(CODEX, mode)?;
        let mut session = fixture.first().await?;
        assert!(
            matches!(session.next().await?.update,Update::Completed(reason) if reason==expected)
        );
    }
    let fixture = Fixture::new(CODEX, "live-auth")?;
    std::fs::write(fixture.path.with_extension("signed-in"), b"synthetic")?;
    let mut checks = machina_acp_runtime::Diagnostics::default();
    let result = fixture.inspect(&mut checks).await?;
    assert_eq!(result.account, Ok(machina_acp_runtime::Account::SignedIn));
    result.handshake?;
    assert_eq!(
        fixture.session().await.err(),
        Some(Failure::AuthenticationRequired)
    );
    let mut scope = fixture.scope()?;
    scope.conversation.host = if cfg!(windows) {
        ExecutionHost::Linux
    } else {
        ExecutionHost::Windows
    };
    assert_eq!(
        Connection::connect(CODEX, &fixture.tools(), scope, BUDGET)
            .await
            .err(),
        Some(Failure::WrongHost)
    );
    Ok(())
}

pub(super) async fn run() -> Result<(), Failure> {
    for agent in [CODEX, CLAUDE, AGY, OPENCODE, &FIFTH] {
        two_turns(agent).await?;
    }
    interactions().await?;
    println!(
        "tool updates, diffs, permission denial, questions and client method rejection passed"
    );
    options().await?;
    println!("model, auth, attachment and MCP negotiation passed");
    let healthy = Fixture::new(CODEX, "live")?;
    let mut session = healthy.first().await?;
    recovery().await?;
    println!("load, resume, cancellation and reconnect without replay passed");
    assert!(matches!(session.next().await?.update,Update::Text(s) if s=="one"));
    errors().await?;
    println!("session isolation, independent authentication and error handling passed");
    Ok(())
}
