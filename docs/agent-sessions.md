# Agent session contract

The [daemon library](../apps/daemon/src/lib.rs) and [desktop chat contract](../apps/desktop/src/features/chat/session-contract.ts) can run against scripted peers. The daemon binary and workbench do not open a live agent connection yet. No provider SDK, SQLite installation or credential is required to exercise the contract.

## Where to implement a provider

| Issue | Owner | Interface and isolated check |
| --- | --- | --- |
| #20 | ACP runtime | Implement provider launch and protocol interpretation inside the runtime. [SessionDriver](../apps/daemon/src/session_driver.rs) is the daemon-side interface. Exercise it with a recording driver and an offline peer. |
| #21 | Catalog and profile selector | Implement [AgentCatalog](../apps/daemon/src/agent_catalog.rs). Return a row for each provider and host-local profile. Test the picker with a delayed catalog reply and inject the selected `AgentSelection`. |
| #22 | Persistence | Store intents and events with a single current writer. Test crash recovery independently in persistence. The daemon-side [SessionJournal](../apps/daemon/src/session_journal.rs) converts to the storage format. |
| #23 | Local transport and WSL | Connect [HostChannel](../apps/daemon/src/transport.rs) to `AgentHostClient`. Authenticate and bind the owning host before accepting commands. Use an injected service for denial and disconnect tests. |
| #24 | Session supervision | Implement the service in [agent_sessions](../apps/daemon/src/agent_sessions.rs) with injected catalog, driver and journal. Check writer ownership, capability narrowing and request lifetime before dispatch. |
| #25 | Transcript components | Consume `ChatView`, including ordered `LiveTurn` updates and the pending question. Emit a scoped `ChatReply`. Exercise both fixture profiles. |
| #26 | Chat controller | Implement the controller with an injected `AgentHostClient`. Test event ordering, drafts, follow-ups and delivery evidence. Keep simulator-specific types out of the wire path. |
| #27 | Production integration | Connect the implementations at the daemon and desktop composition roots. Verify real providers and host loss independently from offline tests. |

The daemon owns the adapters between its interfaces and the runtime and persistence crates. The latter two depend on [domain identities](../crates/machina-domain/src/session.rs) and keep their own internal representations. They never import the daemon or IPC. Each daemon module already has a library entry point. Add nested implementation files under the owning module without editing the library root. The [chat entry point](../apps/desktop/src/features/chat/index.ts) exports the shared interfaces for other desktop features.

## Identity and authority

- A conversation belongs to one execution host, worktree, provider, profile and session. Native hosts are local to this installation. A WSL host includes the distribution. IDs are opaque and case-sensitive. Preserve separators and reject empty IDs, controls, surrounding whitespace and strings longer than 256 UTF-8 bytes.
- Use a stable, nonzero profile handle scoped to that host and provider, including the system default. Never reuse a handle for a different identity. Expose a safe display alias. Keep credentials, provider account IDs and account directories on the execution host.
- Use `Conversation` and `toConversationKey` for history. A fresh connection adds a unique attempt ID to form `SessionScope`. Use the full scope for live events and decisions. The legacy two-field key is reserved for the simulator.
- Match discovery replies to the entire outstanding query, including its attempt. A signed-in CLI, available model and authenticated adapter are independent observations. Intersect supported, advertised and policy-permitted capabilities. An omitted flag is false.
- Match a reply to the current scope, turn, submission, request ID and request kind. `matchesPendingReply` is a desktop guard. The host builds `Admission` from trusted state, checks model and profile membership, and consumes the pending request exactly once. Rebuild admission after any state change. Decoding a frame alone grants no authority.
- Persist intent before dispatch. A channel acknowledgement only confirms receipt by the host. Preserve `unconfirmed` after ambiguous delivery. Never replay a mutation on reconnect. Steering uses a fresh submission ID on the running turn.
- A live event sequence starts at one. A cursor of zero requests the beginning. Accept only the next sequence on the current attempt. Request resynchronization on gaps or overflow. Historical replay can include older attempts and must never restore an actionable decision. `JournalOffset` counts all stored records, including intents, independently of event sequence.

## Examples and compatibility

The [hand-authored traces](../tests/compatibility/agent-sessions-v1.json) factor out the scope and version. To construct a command, combine the fixture version, trace scope and step command. To construct an event, combine the same version and scope with the step's sequence and event. For example, the rich trace denies an edit in its first turn.

```json
{
  "protocolVersion": 1,
  "scope": {
    "host": { "kind": "wsl", "distro": "Ubuntu" },
    "worktreeId": "Oak/a", "providerId": "sample", "profileId": 7,
    "sessionId": "main", "attemptId": "a1"
  },
  "command": {
    "kind": "permission", "turn": { "turnId": "t1", "submissionId": "s1" },
    "requestId": "r1", "decision": "deny"
  }
}
```

The corresponding receipt carries the same scope. The tool subsequently reports `denied`.

```json
{
  "protocolVersion": 1,
  "scope": {
    "host": { "kind": "wsl", "distro": "Ubuntu" },
    "worktreeId": "Oak/a", "providerId": "sample", "profileId": 7,
    "sessionId": "main", "attemptId": "a1"
  },
  "sequence": 7,
  "event": {
    "kind": "turn", "turn": { "turnId": "t1", "submissionId": "s1" },
    "update": { "kind": "permissionResolved", "requestId": "r1", "decision": "deny" }
  }
}
```

The minimal trace uses an unknown provider with no recognized optional capabilities. The rich trace has five commands and fifteen events across two turns. Its second turn asks for input and ends with two text chunks. Additional cases exercise queueing, steering, stopping, resumption, error reporting and read-only `HostSessionSnapshot` responses (`agent_host_snapshot`, see [decision 0001](decisions/0001-read-only-host-session-snapshot.md)).

The [Rust protocol](../crates/machina-ipc-protocol/src/lib.rs) owns the wire types. Reject incompatible versions, unknown commands, extra mutation fields and invalid identities. Ignore unrecognized descriptive event fields and capability names. Unknown event kinds require explicit handling before use. Project incoming JSON through the [desktop decoders](../apps/desktop/src/features/chat/session-frames.ts) before it reaches the controller. Report closed error codes without logging raw frames or decoder inputs.

Run `just codegen` after wire edits and `just check-codegen` to detect drift. Preserve the [shell v1 fixture](../tests/compatibility/shell-info-v1.json). Review compatibility examples independently from generated types. Run `cargo test -p machina-domain -p machina-ipc-protocol -p machina-daemon` for the identity, protocol and [injected exchange](../apps/daemon/tests/session_ports.rs) tests. Run `just test-desktop` for the typed trace consumers and existing headless simulator tests.
