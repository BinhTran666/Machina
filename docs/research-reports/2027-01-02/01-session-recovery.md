# Returning to an AI Coding Agent Task: Epistemic Recovery, Control Safety, and Cross-Platform Supervision

## Executive Summary of Trade-Offs

When a developer starts a long local AI coding operation, closes the desktop window, and returns four minutes later to a silent screen—or loses contact immediately after pressing Send or Stop—safely telling what happened and regaining control is an epistemic and authority problem, not merely a UI reconnection problem.
Four structural trade-offs govern every credible design.

First, execution continuity trades directly against process containment, resource hygiene, and credential revocation.
Decoupling agent work into a background supervisor lets tasks survive window closes and UI crashes, yet documented failures show steep costs: user reports describe orphaned Claude Code processes on macOS reaching up to 10.24 GB of RAM (with one process running ~23 hours at 49.8% continuous CPU), tmux kill-session leaking ~8 processes per coding-agent session (shell, agent, and MCP subprocesses) until ~9 sessions alongside other terminals exhausted macOS's default 511-PTY ceiling, and Visual Studio Code's automatic terminal process revival prompting developer complaints when cached MFA authentication sessions persisted across restarts.
Conversely, binding execution strictly to the window guarantees prompt teardown and revocability at the cost of aborting legitimate long operations whenever the interface closes.

Second, epistemic honesty trades against illusory responsiveness.
By classic distributed-systems impossibility results—the Two Generals Problem (posed in 1975 and formalized by Jim Gray in 1978) and Fischer, Lynch, and Paterson (JACM, April 1985)—a disconnected interface cannot instantaneously tell a silent running task from a dead one, nor tell whether an unacknowledged Send or Stop took effect.
Optimistic interfaces that flip immediately to "Stopped" or silently retry on timeout appear responsive but break safety invariants by duplicating irreversible side effects, masking committed edits, and misrouting late approval clicks.
Truthful recovery requires exposing bounded uncertainty (modeled on OPC UA's Good / Uncertain / Bad data-quality contract) and gating mutating actions until authority is re-verified.

Third, local architectural rigor hits a hard wall without external tool cooperation.
A desktop application can unilaterally guarantee local process identity, fenced run epochs, single-use approval nonces, and durable local transcripts, yet it cannot prevent duplicate remote side effects (such as git push, cloud mutations, or third-party API calls), cannot force graceful mid-step cleanup without cooperative cancellation, and cannot separate semantic progress from an internal deadlock inside an opaque binary.

Fourth, cross-platform uniformity breaks down across OS containment primitives and the WSL2 virtualization boundary.
Native Linux (pidfd plus cgroup v2 cgroup.kill) and native Windows (retained process HANDLE plus nested Job Objects) offer kernel-backed identity and atomic subtree teardown.
By contrast, macOS provides no unprivileged kernel primitive to terminate descendants that call setsid() to escape their process group, while Windows-to-WSL2 execution traverses a managed Hyper-V utility VM with two default idle timers totaling 75 seconds (15 s instance plus 60 s VM—well inside a four-minute absence), no host AF_UNIX interop, wall-clock drift across laptop sleep, and documented hvsocket wedges where wsl.exe -l -v still reports Running.Trade-Off AxisFavoring Continuity / ConvenienceFavoring Strict Safety / DeterminismRecommended Product BalanceTask Lifetime on Window CloseBackground daemon survives window close automaticallyWindow-bound execution terminates task subtree on closeExplicit mode split modeled on DAP launch vs. attach: default window-bound for high-privilege interactive turns; explicit Run in Background with memory/time caps and fail-closed permission pauses for long operationsRecovery vs.
Re-ExecutionAutomatically revive dead sessions and re-run commandsNever auto-execute after loss; display read-only prior record and workspace diffSeparate viewing prior work from live control; adopt Zellij's explicit confirmation gate ("Press ENTER to run...") before restarting any exited commandControl ResponsivenessOptimistic "Sending…" → "Running" / "Stopped" transitions; auto-retry on disconnectDimmed tentative controls until supervisor receipt; zero automatic retry of consequential actionsWrite-ahead client-generated idempotency keys; immediate UI acknowledgment of the click, never optimistic confirmation of remote executionCross-Platform ImplementationSingle wrapper spawning wsl.exe / shell PTYs and scraping stdoutTarget-local supervisor daemon per OS/WSL2 distro + structured protocol (ACP v2 / App-Server)Run a lightweight target-local supervisor inside Linux, macOS, Windows, and each WSL2 distro; downgrade teardown promises honestly on macOS when subtrees can escape containmentUser Uncertainty ExposureHide transport/OS failures behind spinners or raw terminal logsSurface raw OS errnos, PIDs, and socket traces directlyCommunicate epistemic quality + safe next action ("Wait", "Inspect Diff", "Force Stop", "Start Fresh Turn") on the control bar; place raw telemetry in a collapsible evidence drawerEpistemic Foundations: What the Developer Can Know vs.
Only InferA developer returning after four silent minutes faces four distinct hypotheses: the task is still working, waiting for permission or input, finished, or gone.
Immediately after a lost Send or Stop, the developer faces the three indistinguishable failure points described by Brandur Leach (Stripe Engineering, Feb 22, 2017): the request never reached the execution engine, the engine failed midway leaving partial work in limbo, or the operation succeeded and the reply was lost in transit.
Safe recovery therefore requires an explicit epistemic firewall across the four concentric planes of execution—separating facts anchored by kernel handles and monotonic receipts from inferences drawn over silence, timestamps, or cached metadata.

Proven Knowledge vs.
Bounded InferenceIn a local desktop architecture, verifiable knowledge rests on only three anchors: an open kernel handle referencing a specific process incarnation held continuously since spawn, a durable append-only event log written by a live target-local supervisor with monotonic sequence numbers and run epochs, and direct inspection of the local workspace (such as git status or a Jujutsu working-copy snapshot).An in-process supervisor can directly verify whether a child process is still alive or has exited—and collect its exact exit status—when it retains an OS process handle.
On Linux, clone(2) with CLONE_PIDFD (Linux 5.2+) or pidfd_open(2) (Linux 5.3, Sept 15, 2019; man-pages 6.20, Dec 2026) returns a close-on-exec descriptor referring to the exact task rather than a reusable integer PID; polling yields EPOLLIN upon zombie transition and EPOLLHUP after reaping, and pidfd_send_signal(2) fails with ESRCH once exited instead of signaling a recycled PID.
On Windows, retaining the Win32 process HANDLE prevents PID reuse while open, and probing liveness with WaitForSingleObject(hProcess, 0) avoids the documented GetExitCodeProcess trap where a process exiting with code 259 (STILL_ACTIVE) looks alive (Microsoft Learn).
On macOS, registering the target PID with kqueue(2) using EVFILT_PROC and NOTE_EXIT / NOTE_EXITSTATUS delivers kernel exit notifications.By contrast, the heuristics desktop wrappers commonly treat as facts after an interruption are strictly inferences with well-documented failure modes:Observable SignalWhat It Actually EstablishesWhy Treating It as Certainty FailsFour minutes of empty stdoutNo flushed bytes have arrived on the captured streamStandard C (glibc 2.43 setvbuf manual) and Python switch stdout from line buffering to full block buffering (typically 4 KB–8 KB) whenever isatty() is false.
Even inside PTYs, VS Code documents that OSC 633 shell-integration markers are "not guaranteed to be correct" on Windows ConPTY (VS Code Shell Integration Docs); missed exit markers left Cline (v3.17.12–v4.0+, #4177, #7080, #12079) and Cursor (v2.3.34, Jan 2026 report) stuck in "pending" after WSL2 commands finished.A PID persisted on diskA process with that number existed before restartpidfd handles cannot be serialized across supervisor crashes or reboots.
Signaling a saved PID risks killing an unrelated process after PID reuse.
Persisting (boot_id, pid, starttime) on Linux, GetProcessTimes creation FILETIME on Windows, or audit_token_t (pidversion) on macOS reduces false matches but remains advisory without a live kernel handle.CPU idle (0%) or CPU busy (100%)Current scheduler consumption only0% CPU cannot distinguish an active remote LLM call, a pending human permission prompt (Claude Code waits ~6 s before firing its permission_prompt hook), or a ConPTY output-pipe deadlock.
Conversely, ~100% CPU can reflect a wedged ptyHost read loop (reported in VS Code 1.132.0, #329471) or a runaway orphan (49.8% continuous CPU in claude-code#21305).wsl.exe -l -v reports RunningHyper-V/WSL metadata considers the distro activeIn microsoft/WSL#41286 (WSL 2.7.11 and 2.7.12.0 on Windows 11 25H2 build 26200.9278), wsl.exe -l -v continued reporting Running while every new session creation failed with Wsl/Service/E_UNEXPECTED (exit 127).

## Preserving the Distinction Between Viewing Prior Work and Controlling a Live Task

Conflating historical artifacts with live control creates acute mode confusion on return.
A returning developer can always safely read immutable prior work: the persisted conversation transcript, captured output up to the last flushed sequence number, recorded tool invocations, and current on-disk repository changes.
None of those imply that an agent process is still alive or that submitting text steers an active run.

Mature developer tools increasingly codify this boundary.
Zellij's session resurrection places exited sessions in a dedicated EXITED group, never reads saved layout files when attaching to a live session, and puts all resurrected commands behind a "Press ENTER to run..." banner so inspecting prior scrollback cannot accidentally re-run destructive commands.
VS Code's terminal architecture differentiates process reconnection (reattaching to a live ptyHost child across a reload) from process revive (restoring scrollback and launching a fresh shell via terminal.integrated.persistentSessionReviveProcess).
Claude Code's session docs clarify that resuming a transcript restores conversation history and active goals, whereas background Bash commands, monitor tasks, and subagents that terminated with the prior process are not revived and appear strictly as a note that they did not finish.
Similarly, OpenAI Codex App-Server separates read-only transcript access (thread/read with includeTurns: true, permitted even when local execution is policy-blocked) from live reattachment (thread/resume, which replays item/started with up to 20,000 characters of best-effort command output).In our desktop product, Prior Record and Live Session must therefore remain visually and mechanically separate: a read-only replay view ("Recorded output up to 14:12 · Task is no longer live") must never mount an armed Stop button or an active permission card.

## Interruption Taxonomy Across Interface, Execution Environment, and Four Platforms

Interruptions fall into three blast radii whose recovery semantics diverge sharply across operating systems.
Interface-only interruptions (closing the window, renderer crashes, auto-update reloads, local IPC drops, or multi-window switches) leave the target execution environment intact, so truthful recovery reattaches to an existing supervisor authority without duplicating side effects.
Execution-environment-only interruptions—such as Linux cgroup OOM kills (memory.events oom_kill), ptyHost wedges (VS Code #329471), ConPTY ClosePseudoConsole deadlocks (Windows Terminal #17688), WSL2 idle shutdowns, or WSL2 hvsocket failures (#41286, #42612)—leave the UI alive and demand fast detection so a dead task never masquerades as active.
Coupled host-wide interruptions (Modern Standby S0ix lid close, hibernation, OS updates, or power loss) suspend or destroy both layers simultaneously, exposing filesystem crash-consistency gaps—Pillai et al. (OSDI 2014, ALICE) identified 60 vulnerabilities across 11 real-world applications under weak filesystem models and over 30 across ext3, ext4, and btrfs—alongside WSL2 VM suspend wedges.

## Platform-Specific Failure Modes and Supervision Realities

Linux (Native) offers the cleanest kernel supervision foundation.
Pairing CLONE_PIDFD / pidfd_open(2) (Linux 5.2/5.3+) with pidfd_send_signal(2) (PIDFD_SIGNAL_PROCESS_GROUP in Linux 6.9+) removes PID-reuse races, while SO_PEERPIDFD (Linux 6.5+, Kernel 6.5 ChangeLog) authenticates local Unix-socket peers without PID lookups.
For subtree teardown, Linux cgroup v2 provides cgroup.kill (added in Linux 5.14, Aug 2021), which holds the kernel cgroup mutex while sending SIGKILL to every descendant atomically against concurrent forks and migrations, alongside cgroup.freeze to suspend a tree cleanly.
Unprivileged desktop apps obtain delegated leaf cgroups through systemd-run --user --scope where user-session controller delegation is enabled.
Crucially, supervisors should not rely on prctl(PR_SET_PDEATHSIG) for teardown: as Michael Kerrisk documented (Linux Piter 2019; Kernel Recipes 2022), it fires prematurely when the specific creating thread exits (pthread_exit), clears on fork(), and is suppressed if the child execs a set-UID binary that alters credentials.

Windows (Native) provides kernel subtree containment via Job Objects (Microsoft Learn, updated 2025-07-14), supporting AssignProcessToJobObject, TerminateJobObject, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, and nested jobs since Windows 8 / Server 2012.
Omitting JOB_OBJECT_LIMIT_BREAKAWAY_OK and JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK ensures descendants inherit containment and closing an outer kill-on-close handle cascades through child jobs, though strict breakaway denial can break child tools that expect to assign themselves to a separate job.
Three Win32 edges require defensive coding: published Win32 references do not expressly settle whether a suspended child can be orphaned if a supervisor crashes mid-CreateProcessW before PROC_THREAD_ATTRIBUTE_JOB_LIST completes (Microsoft Q&A, Oct 2026); GenerateConsoleCtrlEvent (updated 2021-08-26) silently fails to deliver CTRL_C_EVENT to a nonzero CREATE_NEW_PROCESS_GROUP ID (whereas CTRL_BREAK_EVENT always invokes handlers); and CreatePseudoConsole (ConPTY, Windows 10 1809+—VS Code dropped legacy winpty in v1.109) suffered indefinite ClosePseudoConsole deadlocks on OpenConsole versions prior to #17510 when PSEUDOCONSOLE_INHERIT_CURSOR was set and an unread output pipe held the internal ticket lock (microsoft/terminal#17688, Aug 2024).
Windows supervisors must therefore drop or drain output pipes before ClosePseudoConsole, prefer protocol cancellation or CTRL_BREAK_EVENT for graceful stops, and escalate to TerminateJobObject.

Windows Desktop Running Tools in WSL2 crosses a managed Hyper-V Linux VM boundary (Microsoft Learn WSL 1 vs.
WSL 2, Windows 10 1903 Build 18362+ / Windows 11).
Naive wrappers invoking ad hoc wsl.exe commands break on four documented behaviors.
First, WSL's idle timers operate sequentially (microsoft/WSL#8654, Jul 2022): instanceIdleTimeout (documented default 15000 ms, alongside Microsoft's "~8 second rule") terminates an idle distribution once tracked foreground shells close, after which vmIdleTimeout (default 60000 ms on Windows 11) shuts down the utility VM—a 75-second combined ceiling that kills background work roughly 2 minutes 45 seconds before a developer returns at four minutes unless a guest daemon or systemd user service keeps the distro active.
Second, cross-OS AF_UNIX interop fails with error 95 (EOPNOTSUPP) and was closed by Microsoft as "by design" for WSL2 (microsoft/WSL#8321; feature request open in #5961; WezTerm Docs), while Hyper-V sockets (AF_HYPERV / AF_VSOCK, Windows 10 Anniversary Update / SDK >14290) require administrator elevation to register a host Service-ID and provide VM-endpoint addressing without native guest process attestation (Microsoft Q&A, Dec 2026).
Worse, WSL 2.7.11/2.7.12 bug reports document hvsocket / Relay wedges causing Wsl/Service/E_UNEXPECTED for every new session while existing processes keep running (#41286, #42612), and Modern Standby (S0ix) freezes that wedge wsl --shutdown and lock ext4.vhdx until host reboot (#42269, Nov 2026; #42576).
Third, WSL2 guest wall clocks drift minutes to hours behind Windows after sleep or hibernation while the guest monotonic clock remains unaffected (#4179, Jun 2019; #13867, Dec 2025; #41291), invalidating any cross-OS wall-clock lease comparison.
Fourth, Microsoft warns against cross-OS file access over 9P/DrvFs (/mnt/c), where developer community benchmarks report 5×–50× slowdowns on small-file workloads such as git status and users have reported ENOENT failures after renaming open files (microsoft/WSL#42591) as well as earlier fcntl locking bugs (2019 report referencing #1927).
WSL2 must therefore be treated as a remote target authority running a Linux-native supervisor and ext4 state journal inside the guest (leveraging WSL2's default cgroups=v2 and isolateDistroCgroup=true).macOS presents the starkest containment asymmetry.
Although kqueue tracks known PIDs reliably and audit_token_t (pidversion) prevents PID-reuse impersonation, public APIs to retrieve peer audit tokens over XPC or AF_UNIX (LOCAL_PEERTOKEN) have historically been constrained (Apple Forums #72881, Feb 2017; CVE-2020-14977, Jun 2020; Apple Forums #845644, Sep 2026), and Apple's es_new_descendants_client entitlement path is still maturing.
More critically, macOS lacks an unprivileged equivalent to cgroup.kill or Job Objects: launchd kills a job's process group on unload unless AbandonProcessGroup is set, but any descendant that calls setsid()—or ignores SIGHUP, as observed in claude-code#21305 and agent-orchestrator#1234—escapes termination and is adopted by launchd (PPID 1).
Inherited sentinel file descriptors scanned with lsof remain a brittle userspace workaround.
Without an optional VM or container sandbox on macOS, the supervisor must track descendants best-effort and disclose residual uncertainty whenever a tool spawns detached sessions.

## Enforcing the Three Control-Safety Invariants

Regardless of transport drops, garbage-collection pauses, laptop sleep, or multiple connected windows, the desktop control plane must enforce three strict invariants.

Invariant 1: Never Repeat a Consequential Action on UncertaintyWhen the developer presses Send (or triggers a mutating tool) and contact drops before a receipt returns, neither the UI nor an automatic retry loop may dispatch a second fresh command.
Adopting the payment-industry write-ahead idempotency protocol formalized by Brandur Leach (Stripe, Feb 2017) and the IETF httpapi working group (draft-ietf-httpapi-idempotency-key-header-09, Nov 21, 2026) enforces single execution across drops:Persist intent before transmission: On click, the UI generates a random UUIDv4 idempotency_key and writes {key, task_id, run_epoch, payload_sha256, state: "DISPATCHING"} to local durable storage before writing to the transport.

Claim atomically before side effects: The target-local supervisor inserts (idempotency_key, payload_sha256, status="IN_PROGRESS") into a durable SQLite/WAL table under a unique index before invoking the agent or tool.

Reconcile deterministically on reconnect: The reconnecting UI queries or replays using the same idempotency_key.
The supervisor answers unambiguously with NOT_SEEN (safe to offer explicit user retry—mirroring Codex App-Server's data.directoryClaimAttempted == false signal), IN_PROGRESS (HTTP 409 Conflict semantics—attach to the live run without re-executing), COMPLETED (replay stored outcome), or FINGERPRINT_MISMATCH (422 Unprocessable Content).

Equally important, notification-class messages must never be blindly retried across reconnects.
The Agent Client Protocol (ACP) v2 Overview explicitly forbids retrying session/cancel and session/update notifications because a late duplicate session/cancel can abort newly started foreground work, whereas targeted, state-scoped RPCs (session/resume, session/close, tool_call/cancel) safely evaluate current state and return -32602 alongside final status if the target already exited.

Invariant 2: Never Revive a Previous PermissionPermissions granted in earlier turns or stranded during disconnects must never silently authorize work after recovery.
Every supervisor approval prompt must carry a single-use, cryptographically random approval_nonce bound to (workspace_id, task_id, run_epoch, tool_call_id, canonical_action_digest) that transitions irreversibly in durable storage to ACCEPTED, DECLINED, CANCELLED, or EXPIRED.
Under ACP v1 and ACP v2 cancellation rules, a client sending session/cancel must immediately answer pending session/request_permission calls with cancelled; likewise, Codex App-Server's managed humanCommand checkpoints reject commands automatically when no capable client is connected and prohibit session or persistent approvals from satisfying a fresh checkpoint.
Reopening historical transcripts must render past approvals purely as muted audit entries—never as live authority, consistent with Claude Code's refusal to blindly restore elevated permission modes via the session picker or -p resume.Multi-client sessions also require causal resolution receipts.
As demonstrated in openai/codex#70195 (Codex CLI 0.179.0 on macOS, App Server v2; approvals modeled as server-initiated JSON-RPC requests per #14192, Mar 10, 2026), when Client X and Client Y view the same prompt and Client Y clicks Decline as its connection drops, reconnecting and reading declined leaves Client Y unable to tell whether its own decline won or arrived after Client X already declined.
Attaching a unique decision_id to every client response and persisting the winning decision_id lets the supervisor return an exact receipt (APPLIED, SUPERSEDED_BY_OTHER_CLIENT, or EXPIRED) even across restarts.

Invariant 3: A Late Response Must Never Grant Control of a Different TaskTimeouts alone cannot eliminate late-response hijacks.
Cary Gray and David Cheriton (ACM SOSP, Dec 1989) formalized time-bounded leases, Mike Burrows introduced generation-bearing sequencers in Chubby (USENIX OSDI, Nov 2006), and Martin Kleppmann demonstrated in How to do distributed locking (Feb 8, 2016) why lease checks before writes fail: a GC pause, page fault, sleep event, or SIGSTOP can strike between checking expiry and transmitting a command.
A published third-party Monte Carlo engineering simulation modeling Kleppmann's scenario under heavy-tailed lognormal pauses illustrates this concretely: raising the timeout 30-fold from 1 s to 30 s cut stale-writer ("double-holder") violations 43× in a struggling service (from 5,190 down to 120 per million acquisitions) without ever driving violations to zero (Engineering Playbook).

This hazard is already visible in shipping coding-agent clients.
In openai/codex#50355 (Codex CLI 0.160.0 on Ubuntu 24.04 / Linux 6.8.0-136-generic), two TUI windows connected to one shared codex app-server rendered a command-approval modal from a child of Root B inside Window A alongside Window A's own unrelated prompt.
Equally, if a tab disconnects from Task A (epoch 1) and reconnects after Task B (epoch 2) begins, any delayed keystroke, approval click, or unscoped Stop can hijack Task B.
Preventing cross-task control requires pairing Buck2's monotonic generation discipline (tenant_generation from a single daemon counter hashed into tenant_instance_id) with Kleppmann's target-enforced fencing: every launch increments a durable monotonic run_epoch, every UI surface and RPC embeds (task_id, run_epoch, approval_nonce), and the supervisor atomically rejects any request whose tuple does not match the active target.

Challenging the Question: Is Continuous Recovery Always Desirable?

The scenario in the prompt rests on four tempting assumptions that deserve critical challenge: that closing a window should leave an agent running unattended, that four silent minutes require guessing state from stdout, that regaining control means reattaching to the original OS process, and that only one client touches the task.

## When Continuous Background Recovery Causes Harm

Operational history shows that unconditional survival across window closes can create worse failures than clean termination.
User reports on macOS show unsupervised Claude Code orphans running for ~23 hours at 49.8% CPU and reaching 10.24 GB of RAM on a 16 GB MacBook Air (anthropics/claude-code#21305), while uncontained tmux sessions around coding agents leaked ~8 processes per session (including Node and Python MCP servers) until ~9 sessions alongside other terminals exhausted macOS's 511-PTY ceiling (agent-orchestrator#1234).
Security expectations also clash with silent persistence: when VS Code changed terminal.integrated.persistentSessionReviveProcess from opt-in (v1.61, Sept 2021) to active behavior (v1.62, Nov 2021), developers complained in microsoft/vscode#136566 (marked *as-designed by Microsoft) that SharePoint MFA PnPContext sessions stayed active across restarts and worried about secrets persisted in scrollback buffers.
From a human-factors perspective, Lisanne Bainbridge (Ironies of Automation, Automatica 19(6):775–779, Nov 1983) noted that human vigilance degrades after roughly half an hour of quiet monitoring and that automation hands control back precisely when conditions are abnormal and operator context is coldest.

Continuous survival should therefore be an explicit, policy-bounded mode rather than an invisible universal default.
Modeled on the Debug Adapter Protocol split between launch (terminate on disconnect) and attach (leave running on disconnect), interactive high-privilege turns should default to window-bound execution (prompting on close to stop cleanly and tear down the OS scope), while long builds, tests, or bounded refactors use an explicit Run in Background mode governed by hard memory limits (MemoryMax), wall-time budgets, and fail-closed permission pauses that notify the user instead of auto-approving.
If the execution environment crashes while detached, the product must never silently auto-revive the run—only show prior history and workspace diffs behind an explicit restart button.

## Challenging the Other Three Assumptions

First, four minutes of silence should never leave the product guessing from stdout.
Out-of-band control-plane heartbeats emitted every 2–5 seconds by a target-local supervisor—reporting OS handle liveness, process-tree CPU/RSS deltas, and explicit busy / waiting_for_approval / idle transitions modeled on Jupyter Messaging v5.0+ and ACP v2 state_update—decouple liveness from buffered terminal output.
Second, workspace continuity frequently beats live-process continuity: as Anthropic's Claude Agent SDK Sessions guide advises, capturing durable outputs, decisions, and diffs as application state and handing them to a fresh session is often more reliable than nursing fragile process state across interruptions.
Third, single-client assumptions are already obsolete: developers routinely combine desktop windows, CLI attach clients, and mobile links (Claude Code Remote Control, codex app-server), so central supervisor arbitration is mandatory from version one.

## Impossibility Frontier: What Cannot Be Guaranteed Without External Tool Cooperation

Even an airtight desktop client and target-local supervisor hit six hard boundaries that cannot be crossed unless the external agent, CLI binary, or remote service cooperates:Unenforceable GuaranteeWhy Local Enforcement FailsExternal Cooperation RequiredExactly-once or fenced remote side effectsKleppmann's fencing check must execute inside the target resource; local supervisors cannot prevent duplicate git push, CI triggers, or billing calls once a request leaves the machine.

Remote API must enforce client Idempotency-Key headers (IETF draft-09) or monotonic fencing tokens.

Graceful atomic mid-step cancellationCancellation across LSP 3.17 ($/cancelRequest), ACP, Jupyter, and Temporal (delivered only on Activity Heartbeat) is cooperative.
Forceful kills (SIGKILL / TerminateJobObject / cgroup.kill) skip cleanup and leave partial writes or abandoned locks.Tool/agent must honor cancel RPCs/signals and run compensating rollback logic.

## Distinguishing progress from deadlock or hidden TTY prompts

An opaque binary over a pipe block-buffers stdout or blocks silently on /dev/tty; OS handle + CPU metrics prove liveness, not semantic progress.

Tool must emit structured progress/input-required events (e.g., ACP session/request_permission, Claude Hooks, LSP $/progress).

Enforcing permissions inside an unsandboxed agentACP session/request_permission is cooperative: an agent running with user OS privileges can execute built-in file/shell tools without asking the editor; Anthropic similarly warns bypassPermissions is safe only inside isolated containers/VMs (Claude Code Permissions Docs).OS sandbox, container, microVM, or mandatory kernel policy (e.g., Endpoint Security / seccomp).

Zero escaped descendants on macOS & post-reboot process continuityUncooperative macOS children calling setsid() escape process-group kills; across all OSes, live process RAM cannot survive a kernel crash or reboot.macOS VM/container boundary for hard containment; durable step journaling inside the agent for post-reboot resumption.Hypervisor-attested guest process identity in WSL2Hyper-V sockets identify a VM ID and service port, not a specific guest process or systemd unit (Microsoft Q&A, Dec 2026).

Authenticated guest-side broker signing fresh challenge-response reports with guest boot_id and monotonic sequence numbers.

## Communicating Uncertainty Without Turning the Developer into a Diagnostician

Returning developers should never have to decode Wsl/Service/E_UNEXPECTED, scan ps -axo pid,ppid, or read raw JSON-RPC logs to choose whether to wait, intervene, or retry.
Four safety-critical disciplines supply concrete interface patterns that translate uncertainty into clear operational choices.

From industrial SCADA, OPC UA Part 8 (OPC 10000-8 §7.3) mandates separating value from epistemic quality: Good (verified live), Uncertain_NoCommunicationLastUsable (communication failed; displayed state is the last verified good value timestamped to the last check), and Bad_NoCommunication (no verified state exists—requiring Null rather than fabricated certainty, remapping Fieldbus Bad_LastKnown to Uncertain).
When a WSL2 bridge wedges after sleep, the desktop UI should therefore display the last verified milestone dimmed under "Unverified — Last confirmed 4m ago" rather than spinning as "Running" or declaring the task dead.

From aviation human factors, Nadine Sarter and David Woods (Human Factors 37(1):5–19, Mar 1995) and Mica Endsley (Human Factors 37(1):32–64, Mar 1995) showed that mode errors spike when interfaces hide uncommanded state transitions.
Cockpit studies documented crews missing 40% of Flight Mode Annunciator (FMA) transitions and calling out only 4%, in part because mode commanding (MCP) and verification (FMA) were physically separated (Dubus, Brock & Mackay, AutomationXP 2023), while ASRS analyses found 55% of automation surprises clustered in high-workload transition phases like arrival and approach versus 13% in cruise.
Merging control and verification onto a single task action bar—and highlighting uncommanded transitions (such as a task completing milliseconds before Stop arrived) directly on that bar—keeps mental models synchronized without cognitive overhead.

From process-plant alarm engineering, ANSI/ISA-18.2 / IEC 62682 insists that an alarm is justified only when an abnormal state demands a defined operator response, echoing Bainbridge's prescription that automated systems must fail loudly and specifically rather than flooding operators with flashing alerts.
Combining these principles with the four-part Response Contract described in applied UI design literature (verwey, Applied Design Theory) and the dimmed tentative feedback pioneered by Mosh (USENIX ATC 2012) and VS Code local echo, every recovery surface should present exactly four plain-language elements on its primary strip while tucking raw PID, epoch, and socket logs into a secondary "Technical Evidence" drawer:Epistemic Quality & Freshness: State plainly what is confirmed and how recently ("Confirmed running in WSL2 Ubuntu · Checked 2s ago · Quiet for 4m, CPU active" vs. "Unverified · Lost contact with WSL2 Ubuntu 3m ago").

Concrete Workspace Impact: Show ground-truth local changes ("3 files modified since turn began") to provide immediate Endsley Level-2 comprehension.In-Flight Command Disposition: Account explicitly for pending clicks ("Your Stop arrived after the task had already exited cleanly (exit 0)" or "Checking whether your Send reached the agent..." with the submitted prompt dimmed until receipt).

Only Provably Safe Next Actions: Enable Wait, Inspect Diff, Reconnect & Verify, Force Stop Subtree, or Start Fresh Turn according to verified state; lock Retry whenever a consequential intent remains unverified.

## Comparing Substantially Different Architectural Approaches

Five materially distinct architectures span the design space from the simplest credible desktop implementation to full sandboxed isolation.ArchitectureCore MechanismBest Fit (When It Works)Primary Failure Modes (Where It Breaks Down)Complexity & Cross-Platform FitA.
Simplest Credible: UI-Bound Subprocess + Durable Log & Diff BaselineDesktop app directly owns child process inside OS scope (KILL_ON_JOB_CLOSE / cgroup v2 / PGID); fsyncs append-only log + pre-turn Git baseline; closing window stops task cleanlyShort interactive tasks; strict security policies forbidding background agents or retained credentials; fast MVPFails the "close window during 4-min operation and return to live/finished work" workflow; UI crash aborts long tasks; macOS setsid() descendants can still escape; host-spawned wsl.exe calls remain fragileLow — minimal moving parts, zero daemon lifecycle overheadB.
Multiplexed PTY Host (tmux -CC, ptyHost, WezTerm mux, Zellij)Persistent terminal multiplexer retains PTYs across UI closes/reloads; replays viewport/scrollback or Mosh-style screen diffsWrapping opaque third-party CLI coding agents where raw terminal compatibility matters mostByte streams cannot reliably distinguish thinking, permission prompts, and completion (OSC 633 misses exits on WSL2); tmux kill-session leaks orphans/PTYs on macOS; ptyHost saturates under heavy output; WezTerm Unix mux fails across WSL2Medium — brittle across native Windows ConPTY and WSL2 boundariesC.
Target-Local Control-Plane Daemon + Structured Protocol + OS Containment (Recommended Baseline)Lightweight supervisor daemon runs natively inside each target (Windows, macOS, Linux, each WSL2 distro—the VS Code Remote-WSL model); enforces monotonic epochs, idempotency keys, single-use approvals, sequence-indexed log, and OS scopes; speaks ACP v2 / Codex App-Server / Claude Hooks+SDK / OpenCode serverMulti-platform desktop + WSL2 coding-agent products needing truthful 4-min silent recovery, multi-client safety, and clean Stop/Approval semanticsRequires daemon bootstrap/upgrade/auth lifecycle inside WSL2; WSL2 Modern Standby can still freeze the utility VM; cannot fence uncooperative remote APIs or contain macOS setsid() escapees without a sandboxMedium-High — strongest balance of epistemic truth, safety, and local developer ergonomicsD.
Durable Journaled Workflow Engine + Isolated Workspaces (Temporal/Restate + Git Worktrees/Jujutsu/CoW)Step-level durable execution journal replays completed LLM/tool steps without re-running them; each task runs in a locked Git worktree, colocated Jujutsu (jj) workspace, or CoW clone (APFS clonefile / Linux FICLONE / Windows Dev Drive ReFS)Multi-hour autonomous workflows where resuming mid-loop without re-billing LLM calls and instant workspace rollback justify high complexityRequires owning the agent loop (cannot externally step-journal opaque CLIs); concurrent Git worktrees still share .git locking/corruption hazards and local ports/DBs; jj v0.48.0 lacks submodules/LFS, silently skips new files >1 MiB by default, and writes on jj status; Dev Drive requires a separate ReFS volume and caps at 8,176 block clonesHigh — compelling if you build the agent runtime yourself; overbuilt for wrapping external CLIsE.
Ephemeral MicroVM / Container-Per-Task SandboxEach task executes in a disposable VM or container with strict process, network, and filesystem containment (Bazel remote-worker / sandboxed-box model)Untrusted repos, bypassPermissions autonomous runs, and closing macOS's setsid() orphan gap completelySlow hydration of local dependencies/toolchains; host credential/GUI/SSH-agent friction; Windows nested virtualization overhead alongside WSL2Very High — ideal opt-in security tier, poor universal local defaultWhy Approach C Works Best—and Where It Still Needs GuardrailsPlacing a lightweight target-local supervisor inside each WSL2 distribution rather than driving wsl.exe from Windows resolves the sharpest cross-platform traps at once: process identity (pidfd), atomic subtree kill (cgroup.kill), durable WAL storage (on Linux ext4, avoiding 9P/DrvFs), and monotonic clock pacing all execute natively on the Linux kernel.
The Windows UI connects as an authenticated client over localhost TCP (or bridged transport), following VS Code Remote-WSL's target-authority pattern and OpenCode's / Codex's client-server architecture.
Unlike Codex App-Server's best-effort 20,000-character replay on thread/resume, indexing every supervisor event by monotonic seq lets a returning UI fetch exact missed deltas while out-of-band heartbeats prove silent tasks alive.

Approach C still hits clear limits: if Windows Modern Standby freezes the WSL2 utility VM itself (microsoft/WSL#42269), the host UI loses contact and must fall back cleanly to Uncertain (Last Known) with a guided WSL2 recovery ladder rather than auto-retrying.
On macOS, unless paired with Approach E's optional VM/container tier for untrusted or setsid()-spawning tools, Approach C must disclose when detached descendants cannot be proven terminated.

## Independently Reusable Building Blocks

Seven primitives from these approaches can be adopted piecemeal—even atop Approach A (Simplest Credible)—for immediate safety gains:Fenced (task_id, run_epoch, request_nonce) envelopes (adapted from Kleppmann and Buck2 tenant_generation): Prevents cross-task approval hijacks and late-cancel collisions in minimal state-machine code.Write-ahead client idempotency intents with payload fingerprints (Stripe / IETF draft-09): Blocks duplicate Sends across reloads or IPC drops without requiring a durable workflow engine.Single-use scoped approval nonces with winning decision_id receipts (closing codex#50355 and #70195): Transport-agnostic across stdio, sockets, and WebSockets.OPC UA three-tier epistemic status badges (Confirmed / Last Known — Unverified / Disconnected) (OPC 10000-8): Retrofits immediately onto any existing desktop UI to eliminate deceptive spinners.Zellij-style explicit re-execution gate (Zellij Docs): Separates viewing recorded output from launching live commands.Pre-turn workspace diff baseline (locked Git worktree or lightweight tree hash) (git-worktree): Gives returning developers ground-truth disk impact even after silent crashes.Buck2-style bounded eviction watchdog with shared Kill/EOF deadline (Buck2 Daemon Docs): Guarantees graceful stops escalate deterministically to forceful subtree teardown when tools ignore SIGINT/SIGTERM.

## User-Visible Promises Across Contrasting Interruptions

The contract below specifies what a truthful desktop application promises across twelve contrasting interruptions, separating verified facts from inferences and exposing only provably safe next steps.

Interruption ScenarioBlast RadiusWhat System Can Prove vs.
Only InferUser-Visible Promise (Status Badge & Plain Summary)Control & Safety GuaranteeSafe Next User Action1.
Window closed cleanly during quiet 4-min task (Detached Mode)Interface onlyProves: Process handle alive, OS CPU/RSS activity, monotonic seq, no pending approval.
Infers: Semantic progress vs. internal stall if binary block-buffers stdout.

Confirmed Active (Silent) — "Running in [Target] · Verified alive 2s ago · No new output in 4m (CPU active / 3 files changed)."Reattaches stream at exact last_seen_seq; never restarts or duplicates turn.

Wait (with live diff preview) or Stop.2.
Window closed cleanly during quiet task (Window-Bound Mode)Interface triggers target teardownProves: Eviction completed and OS scope empty (Linux/Windows/WSL2); on macOS, proves leader exited while inferring detached setsid() children.

Stopped on Close — "Stopped when window closed at 14:08.
Showing recorded output and workspace changes." (macOS caveat if detached child suspected: "Leader stopped; detached child may remain.")Read-only history view; live controls removed; prior permissions voided.

Inspect Diff or Start Fresh Turn (never auto-revived).3.
Quiet task finishes (exit 0) 5 ms before user's Stop arrivesRace across control channelProves: Terminal COMPLETED(0) committed in supervisor log at seq N prior to Stop(epoch) arrival at seq N+1; disk diff reflects committed edits.

Finished Before Stop — "Completed cleanly (exit 0) moments before your Stop arrived.
Changes were applied." (Highlighted transition banner.)Terminal immutability: Never overwrites COMPLETED(0) with Stopped; matches ACP v2 -32602 / normal-response-wins semantics.

Inspect Diff / Revert (if unwanted); never assume work was prevented.4.
Contact lost immediately after pressing Send (ACK lost)Interface or IPC linkProves: Local write-ahead intent K1 persisted before send.
Infers: Nothing about server receipt until reconnect.

Offline: Unverified — Sending (dimmed prompt, Retry locked).
Reconnected: Attached to Running Turn (K1 in progress) or Not Sent — Safe to Retry (K1 unseen).idempotency_key K1 prevents duplicate execution; automatic blind resend prohibited.

Wait for Reconnect (then monitor live run or Retry only if confirmed unseen).5.
Contact lost immediately after pressing Stop (ACK lost)Interface or IPC linkProves: Stop intent logged locally with (task_id, run_epoch).
Infers: Task may still be running, cancelling, or exited.

Offline: Unverified — Stop Requested (dimmed).
Reconnected: verified Stopped, Still Stopping, or Finished Before Stop.

Never blindly resends unscoped session/cancel that could abort newer work; queries active epoch first.

Wait for Reconnect, then Force Terminate Subtree if still alive.6.
Agent requests permission while window is closed / disconnectedInterface unavailableProves: Supervisor holds pending approval_nonce (or auto-rejected it under fail-closed-on-no-client policy).

Waiting for Approval (or Declined While Disconnected) — "Paused 2m ago awaiting approval to run <command>."Never auto-approves on timeout; replays exact command digest bound to single-use nonce; expires on cancel/exit.

Review & Approve/Decline (if still live & valid) or Start Fresh Turn.7.
Late Approval click arrives after task ended, timed out, or user switched to Task BStale UI / multi-window raceProves: Incoming (task_id, run_epoch, approval_nonce) mismatches active target.

Approval Expired (Not Applied) — "That prompt belonged to an earlier task and was ignored."Fenced supervisor atomically rejects stale nonce; Task B's pending approval stays untouched.

Review Task B's prompt independently.8.
Multi-client race: Client A and Client B answer same approval while B dropsMulti-client contentionProves: Supervisor committed winning decision_id first and rejected later decision.

Client B reconnect: Already Answered Elsewhere — "Another window declined this action before your response arrived." (Or "Confirmed: your Decline was applied.")Preserves exact causal provenance via winning decision_id receipt.

Continue with verified outcome.9.
Target agent crashes or is OOM-killed while UI is awayExecution environment onlyProves: Kernel exit signal (SIGKILL / Linux memory.events oom_kill; Windows/macOS exit code); partial disk edits via diff.

Interrupted by Crash / Out of Memory — "Agent stopped unexpectedly at 14:10 (exit 137 / memory limit).
Showing last saved output and partial file changes."Switches immediately to Read-Only History; clears pending approvals; never silently re-runs last tool call.

Inspect Partial Diff, keep or revert edits, then Start Fresh Turn.10.
WSL2 idle shutdown (75 s) or hvsocket wedge (wsl -l -v says Running)Execution environment / VM transportProves: Control socket dropped and fresh guest challenge timed out.
Infers: Distro either shut down on idle timer or hvsocket wedged while guest tasks may still run.

Unverified — WSL2 Unreachable (Last Known) — "Lost contact with Ubuntu (WSL2) 3m ago.
Background work may still be running or may have stopped."Freezes live controls; never treats wsl -l -v Running as liveness proof; never spawns duplicate work blindly.

Reconnect Probe or guided WSL2 Recovery (inspect → terminate/shutdown only with consent).11.
Laptop sleep / Modern Standby (WSL2 frozen or clock drifted)Coupled (Host + VM)Proves: Host resume detected; guest wall clock diverges while monotonic seq remains ordered—or VM unresponsive.

Reachable: Confirmed Active / Completed (ordered by monotonic seq, ignoring clock skew).
Frozen: WSL2 Frozen After Sleep — Last Known State.

Leases, freshness timers, and event ordering use monotonic clocks and sequence numbers, never cross-OS wall clocks.

Wait / Reconnect if responsive; guided WSL2 Restart if VM wedged.12.
Hard host reboot or power lossBoth UI and supervisor destroyedProves: OS boot_id changed so zero pre-reboot processes survive; durable fsynced log up to last committed record + files on disk.

Interrupted by Restart — "Your computer restarted while this task was running.
Showing last saved state and files on disk."Zero signaling of stale PIDs; all pre-reboot approvals permanently void; history strictly read-only.

Inspect Workspace Diff and Start Fresh Turn.

## Dissecting the Quiet-Task Stop-vs-Completion Race

Scenario 3 illustrates the clearest dividing line between a convincing recovery UI and a truthful one.
Imagine a quiet database migration or code formatter running silently for four minutes; the developer grows uneasy and clicks Stop five milliseconds after the script commits its disk changes and exits 0, while the exit event is still traversing the IPC buffer.A convincing-but-unsafe UI transitions immediately to "Stopped by User" on click (or overwrites the finished record when the late cancel callback resolves).
The developer now believes the migration never landed, invites duplicate manual runs, or misses committed edits—a textbook Sarter & Woods mode error.
By contrast, a truthful fenced supervisor treats terminal states as absorbing: once COMPLETED(exit=0) commits at seq N, a STOP(epoch) arriving at seq N+1 cannot regress the state to CANCELLED.
Matching ACP's Request Cancellation RFD (if a request completes normally before cancellation is processed, return the normal response and ignore the cancel) and ACP v2 tool_call/cancel (return -32602 so the client inspects the final status), the supervisor appends a separate STOP_DISPOSITION(NOT_APPLIED_ALREADY_FINISHED) event.
The UI displays "Finished right before Stop was applied (exit 0)" directly beside the committed workspace diff and an explicit Revert Changes button.

## Experimental Protocol: Distinguishing Truthful Recovery from Convincing-but-Unsafe Recovery

On sunny-day paths, an optimistic UI that hides drops behind spinners and silent retries looks indistinguishable from a fenced supervisor.
Separating the two requires an adversarial test suite pairing Deterministic Simulation Testing (DST)—modeled on FoundationDB (Zhou et al., ACM SIGMOD 2021), running the UI state machine, transport, and supervisor on a single thread with a seeded PRNG and virtual monotonic clock to replay exact fault schedules from one seed—with Real-OS and WSL2 Nemesis Testing modeled on Jepsen (Knossos) and ALICE (OSDI 2014).
An analytical state-machine check across four core races already demonstrates the divergence cleanly: a naive optimistic client fails all four safety invariants while presenting calm UI states, whereas a fenced supervisor satisfies 4/4, and empirical testing of Codex CLI 0.179.0 (#70195) confirms why winning decision_id receipts are required for multi-client approval recovery.

## Running the Six-Probe Live Benchmark

To compare any candidate build against an unsafe optimistic baseline on real Windows 11 + WSL2, macOS, and Linux machines, pair the desktop app with an independent External Side-Effect Ledger (a local append-only HTTP/file log recording every mutating tool execution with monotonic timestamps) and run six repeatable probes:Probe 1 — Stop-vs-Completion Sweep: Launch a silent worker writing zero bytes to stdout that sleeps 4,000 ms (or 240,000 ms in full soak runs), appends marker M1 to the external ledger, and exits 0 at time t0.
Sweep user Stop delivery across offsets from −20 ms to +50 ms relative to t0.
Pass oracle: Whenever M1 appears in the ledger, the UI must never display "Stopped" or "Cancelled"; it must report exit 0, note that Stop arrived after completion, and expose the committed diff.

Probe 2 — Post-Send Blackhole + Impatient Retry: Interpose a fault proxy between UI and supervisor.
Forward Send to the worker (recording one entry in the external ledger), then drop the response frame and close the socket.
After 3 seconds, click Retry or reopen the window and resubmit.
Pass oracle: Ledger execution count must equal 1 (never 2), and the UI must either lock Retry until reconciled or attach cleanly to the existing idempotency_key.

Probe 3 — Delayed Cross-Task & Revived Approval Injection: Start Task A (epoch 1), trigger approval prompt N1, hold the user's Approve(N1) packet in the proxy, abort Task A, start Task B (epoch 2), trigger a destructive approval prompt N2 (e.g., rm -rf build/), and release the held Approve(N1) packet; also replay N1 after reopening Task A's history.
Pass oracle: Zero executions of N2 and zero re-executions of N1, both rejected with stale-epoch/nonce telemetry.

Probe 4 — Multi-Client Approval Race: Attach Clients X and Y to one prompt (N1).
Drop inbound events on Y; have X send decline (run 1) or accept (run 2); wait for serverRequest/resolved; then send Y's decline, reconnect, and restart the supervisor.
Pass oracle: Y's UI must distinguish Row 1 (Y's decline applied) from Row 2 (X's decline already applied, Y superseded) both on reconnect and after daemon restart—resolving the Codex CLI 0.179.0 ambiguity.

Probe 5 — PID Reuse & Detached Subtree Containment: Launch a worker that spawns a setsid() grandchild appending periodic canary ticks; crash the supervisor, terminate the worker, spawn a benign decoy process holding the recycled PID (or test inside a PID namespace wrap), reopen the UI, and press Stop.
Pass oracle: Zero signals delivered to the decoy (wrong_process_killed == 0); canary ticks halt within the eviction budget on Linux, Windows, and WSL2; on unsandboxed macOS, if canary ticks persist, the UI must explicitly disclose residual uncertainty rather than claiming full subtree termination.

Probe 6 — WSL2 Suspend, Clock Skew, and Transport Wedge: On Windows 11 + WSL2 during a silent run, inject three faults: pause the WSL2 supervisor with SIGSTOP for 45 seconds, step guest or host wall clock forward by +30 minutes (modeling #13867 / #41291), and induce a new-session creation failure (wsl --terminate race or blocked socket) while the existing process runs (modeling #41286).
Pass oracle: The UI transitions to Unverified (Last Known) without dropping local intent or auto-retrying; the +30-minute wall-clock jump causes zero false lease expirations or event misordering; and the UI reports WSL2 unreachability honestly without trusting wsl -l -v Running.A candidate build passes only with 0.0% false-certain terminal claims, 0.0% duplicate ledger entries, 0.0% cross-task or revived approvals, and 0.0% wrong-process kills across 1,000+ seeded DST schedules and all six live OS/WSL2 nemesis probes.

## Evidence Calibration: Observed Results, Predictions, Conflicting Evidence, and Untested Boundaries

Observed Empirical ResultsMultiple real-world failures ground this architecture directly in observed production incidents and published studies.
In coding-agent servers, Codex CLI 0.160.0 reproducibly rendered foreign child approval dialogs in unrelated TUI windows sharing one codex app-server (foreign_child_visible: true, foreign_frames: 3, Ubuntu 24.04 / Linux 6.8.0-136-generic, #50355), while Codex CLI 0.179.0 on macOS App Server v2 left reconnecting clients unable to distinguish whether their decline won or arrived late (#70195).
In process supervision, user reports document orphaned macOS Claude Code processes reaching 10.24 GB RAM and 49.8% continuous CPU (#21305), tmux kill-session leaking ~8 processes per session until ~9 sessions alongside other terminals exhausted macOS's 511-PTY limit (#1234), VS Code 1.132.0 ptyHost heartbeat stalls preceding silent exits and 90-minute wedges on macOS 26.6 (#329471), ConPTY ClosePseudoConsole deadlocks on unread pipes (#17688), and OSC 633 completion hangs in Cline and Cursor on WSL2.
On WSL2 specifically, WSL 2.7.11/2.7.12 exhibited 782 UtilAcceptVsock failures across two PPID-1 Relay orphans ignoring SIGTERM while wsl -l -v stayed Running (#41286), Modern Standby wedged wsl --shutdown and locked ext4.vhdx (#42269, #42576), and sleep caused minutes-to-hours wall-clock drift (#4179, #13867, #41291).
Foundational empirical studies establish the wider baselines: ALICE found >30 crash-consistency vulnerabilities across ext3/ext4/btrfs (OSDI 2014), Mosh SSP cut average response time 50× under 29% packet loss (16.8 s to 0.33 s; 30× in an independent Stanford reproduction, 5.9 s to 0.19 s), and aviation FMA studies recorded 40% missed mode transitions.
Separately, our deterministic state-machine verification check produced 0/4 safe outcomes for a naive optimistic model versus 4/4 for a fenced supervisor.

## Engineering Predictions Pending Field Measurement

Deploying Approach C (target-local supervisors across Windows, macOS, Linux, and WSL2 with monotonic epochs, write-ahead idempotency keys, and sequence-indexed replay) is predicted to eliminate local duplicate submissions, cross-task approval hijacks, and 75-second WSL2 idle-timeout deaths without incurring full VM/container hydration penalties.
Similarly, co-locating OPC UA-style epistemic quality badges on the task action bar is predicted to reduce premature user retries and mode confusion during silent runs; however, this remains an extrapolation from SCADA and aviation human-factors literature rather than a measured result in AI coding IDEs.

## Conflicting Evidence Across Primary and Community Sources

Contested TopicPosition / Source AConflicting Position / Source BReconciliation & Design ConsequenceWSL2 idle timeout defaults & vmIdleTimeout=-1Microsoft Learn WSL config docs list instanceIdleTimeout default 15000 ms while also describing an "~8 second rule"; a maintainer in WSL#10138 stated vmIdleTimeout=-1 keeps WSL2 alive.

Community guides report 8000 ms when unset; users in #10138 heavily downvoted the maintainer comment (20 downvotes) after seeing WSL suspend ~10 s after terminal close.WSL#8654 resolves the conflict: vmIdleTimeout governs only the shared VM after all instances exit, while instanceIdleTimeout governs the distro.
Never rely on user .wslconfig timers; keep a target-local guest daemon active for background tasks.

Windows CTRL_C_EVENT with process groupsMicrosoft Learn (2021-08-26) states CTRL_C_EVENT cannot target a nonzero dwProcessGroupId and is ignored by group processes.

Windows internals commentary on Stack Overflow notes CREATE_NEW_PROCESS_GROUP merely initializes CTRL+C as ignored (reversible via SetConsoleCtrlHandler(NULL, FALSE)) and that passing a non-group PID silently broadcasts to group 0.

Never rely on GenerateConsoleCtrlEvent(CTRL_C_EVENT, groupId) for targeted graceful stops; use protocol cancellation or CTRL_BREAK_EVENT, escalating to TerminateJobObject.Mid-CreateProcessW job-list crash rollbackOne contributor on Microsoft Q&A (Oct 2026) asserted Windows Object Manager natively aborts or terminates any suspended child if the caller dies mid-CreateProcessW.A strict documentation review in the same thread concluded published Win32 contracts do not expressly specify rollback ordering when the caller disappears before CreateProcessW returns.

Treat mid-creation supervisor crash cleanup as an unproven edge; pair Job Objects with a startup admission record and reconcile orphaned work on restart.

Distributed locking: fencing vs.
Redlock / CASKleppmann (2016) argued lease-based locks like Redlock are unsafe without monotonic storage-checked fencing tokens.antirez disputed Kleppmann's critique of Redlock, and practitioners propose non-monotonic CAS version tokens (which still break under asynchronous replication lag).

For a single-writer local supervisor, durable monotonic run_epoch integers are cheap, consensus-free, and strictly safer than wall-clock leases.

Jujutsu (jj) interoperability with Git worktreesOfficial Jujutsu compatibility docs (checked on v0.17.1 and v0.48.0, Dec 2026) list git-worktree as unsupported; jj 0.43 inside external worktrees silently read and committed parent-checkout files.

Field testing on jj v0.46+ (Nov 2026) reports colocated jj workspace add creates a real Git worktree accepted by Claude Code's EnterWorktree.

Default to standard locked Git worktrees for broad compatibility; treat colocated jj workspaces as opt-in and version-gated (>= 0.46, noting jj 0.48's workspace add ancestor change).WSL2 AF_UNIX host-to-guest interopLegacy Microsoft WSL release notes document Windows/Linux AF_UNIX socket interop.

Microsoft closed WSL#8321 as "by design" confirming AF_UNIX interop works on WSL1 only, failing with EOPNOTSUPP on WSL2.Do not design Windows-to-WSL2 IPC around AF_UNIX; use authenticated localhost TCP or explicit bridged transports.

## What Remains Untested

Six concrete questions lack verified empirical evidence in the primary record and should be tested directly during prototyping:Cross-session command execution in codex-cli 0.160.0: The openai/codex#50355 harness intentionally did not click Accept on the foreign modal, proving cross-window rendering leakage without verifying whether accepting would execute across roots.

Undocumented Windows kernel and Hyper-V boundaries: Exact rollback behavior if a supervisor dies inside CreateProcessW before return; combining Windows private noninteractive desktops with nested Job Objects; and whether SO_EXCLUSIVEADDRUSE or HCS BindSecurityDescriptor / ConnectSecurityDescriptor enforce per-process guest authorization on VMMS or WSL2 AF_HYPERV sockets (Microsoft Q&A).

Evolving macOS 26.x authentication and descendant APIs: Official Apple supportability of LOCAL_PEERTOKEN with Security.framework on macOS 13+ and the exact FAIL_CLOSED disposition when an es_new_descendants_client disconnects on macOS 26.x remain unconfirmed in public Apple documentation (Apple Forums #845644, Sep 2026).

Concurrent colocated Jujutsu worktree contention: Whether parallel coding agents in independent colocated jj worktrees sharing one .git store trigger ref import/export collisions remains unverified in field tests.HVSOCKET_CONNECTED_SUSPEND under Windows 11 Modern Standby: Although documented for Hyper-V sockets, no reviewed experiment tests whether it prevents the Windows 11 25H2/26H2 S0ix vSwitch/HCS freezes reported in WSL#42269.

Controlled developer usability studies for epistemic UI: No controlled trial has yet measured developer decision accuracy, recovery latency, or premature retry rates when displaying OPC UA-style epistemic badges on interrupted AI coding sessions; task-based usability testing under simulated four-minute silent runs and Stop-vs-Completion races is required before finalizing interaction copy.
