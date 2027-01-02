# Lifecycle Promises, Execution Boundaries, and Safe Control Design for Local AI Coding Agent Desktop Applications

## Summary of Core Trade-Offs and Default Lifecycle Rule

Users of a desktop application that drives powerful local tools should expect one default rule: nothing capable of reading private files, spending credentials, or mutating a repository keeps running silently after the window is closed, the application is updated, or the application is removed.
Any continuation past window close must require an explicit, user-authorized mode change that is visibly signaled outside the main window, labeled with its execution environment and operating-system identity, bounded by a short-lived revocable lease, and haltable through an always-accessible emergency stop without relying on a managed cloud service.
During an update or uninstallation, active local tools and companion workers must either be explicitly drained and stopped first or deterministically fenced off from new authority; silent background survival across removal or stealth restarts mid-task violate both user expectations and operational safety.

Across Windows, macOS, Linux, and Windows-to-WSL2, enforcing that rule exposes four structural trade-offs that cannot be wished away by cross-platform UI frameworks:Trade-Off AxisFavoring Strict Containment and SimplicityFavoring Continuity and Native ErgonomicsObserved Consequence When Mismanaged (2025–2026)Task Continuity vs.
Blast-Radius CertaintyTie every local tool strictly to a visible window's lifetime; closing ends all work immediately.

Decouple a local job supervisor from the GUI so multi-hour tasks survive window close or UI crashes.

User reports on GitHub documented ~36–107 orphaned MCP/CLI processes pushing memory footprints to ~4.0–5.7 GB on Windows (Claude Code #58918) and ~7.75 GB combined across 107 orphans plus 45 active processes on macOS (Claude Code #33947).

Native Toolchain Speed vs.
Hard Isolation and Instant RevocationRun untrusted projects in disposable containers or microVMs; destroying the boundary atomically severs every open handle and socket.

Run natively with OS sandboxes (sandbox-exec, Landlock/bwrap, Windows Restricted Token/AppContainer) for bare-metal I/O and local Keychain/SDK access.

Native POSIX, NTFS, and macOS TCC revocations cannot strip already-open handles; Windows sandbox bug reports documented ~938k–1.1M unfreed kernel token objects (~3.0–3.3 GB in token pool tags, pushing total paged pool up to 8.25 GB) requiring reboot (Codex #63009, #55046).Cross-OS Uniformity vs.
Platform-Native IdiomsEnforce identical close, update, and uninstall behaviors across all operating systems.

Respect macOS close-window vs.
Cmd+Q, Windows Minimize vs.
Close, KDE/GNOME tray norms, and native package managers.

Uniform background daemons trigger macOS "Stop running in background" alerts, Windows MSIX update launch deadlocks (0x80070020, Claude Code #53247), and WSL2 silent 15-second distro shutdowns (WSL #13291).

Frictionless Onboarding vs.
Untrusted-Project SafetyOpen unfamiliar repos read-only with zero auto-loaded configs, hooks, or MCP servers until explicit content-hashed consent.Auto-discover .mcp.json, hooks, project settings, and local toolchains for one-click productivity.

Repeated High and Critical code-execution CVEs in Cursor, Claude Code, VS Code/Copilot, and JetBrains Safe Mode via pre-trust configs, case-sensitivity bypasses, binary planting, and .git/hooks plants.

Two overarching caveats govern the architecture that follows.
First, operating-system kernel, shell, and packaging constraints prevent a uniform technical mechanism across Windows, macOS, Linux, and WSL2: what can be uniform is the product contract—crisp verb semantics, fail-closed project trust, monotonic lease fencing, and always-accessible stop controls—backed by platform-specific containment drivers.
Second, lifecycle defects and security vulnerabilities are the same class of failure in agentic desktop software: an unsigned Windows auto-updater (Ollama CVE-2026-42248/42249), an auto-restarting companion service locking an MSIX swap (Claude Code #42776), and an orphaned MCP server surviving 15 days after exit (Claude Code #1935) all break the trust boundary through unmanaged lifecycle state.

## Challenging Five Assumptions Embedded in the Problem

Designing a defensible lifecycle specification requires questioning five assumptions that routinely undermine local agent tools.

Assumption 1: Closing, quitting, or revoking access immediately ends an agent's authority and impact.
Local operating systems evaluate file permissions at open time rather than continuously.
Under POSIX chmod(2) (Open Group specification) and Windows CreateFile access checks, changing permissions on disk does not invalidate already-open file descriptors or writable handles.
Practitioner testing on macOS through macOS 27.3 Golden Gate likewise documents that toggling off Full Disk Access, Screen Recording, or Accessibility leaves an already-running process with its granted capability until it quits.
Furthermore, halting an agent never reverses completed side effects—pushed Git commits, external API mutations, data already sent in model prompts, or a planted .git/hooks script that executes outside the sandbox the next time the developer runs git commit (CVE-2026-26268, Cursor < 2.5, published February 13, 2026).
Effective revocation therefore requires both process-tree teardown and broker-mediated, short-lived credential leases—never filesystem ACL edits or UI toggles alone.

Assumption 2: A uniform cross-OS lifecycle promise is always preferable.
Developers carry different platform mental models.
On macOS, closing the last window leaves multi-window apps idle in the Dock (applicationShouldTerminateAfterLastWindowClosed(_:) defaults to false when apps preserve state across windows), whereas Microsoft's Win32 Notification Area guidance specifies that minimizing to the notification area must be opt-in and triggered via Minimize rather than the Close (X) button, and the KDE Human Interface Guidelines explicitly instruct apps not to keep running in the System Tray when closed.
Forcing macOS to quit on last-window close surprises Mac users, while silently hiding a Windows or Linux app in the tray on X surprises Windows and Linux users.
The right boundary preserves native window conventions when idle while imposing one universal, explicit rule on tool execution: active work never continues invisibly past window close without deliberate opt-in.

Assumption 3: Long-running agent tasks belong inside the desktop GUI's process lifecycle.
Coupling multi-hour autonomous runs to a desktop UI process creates an irreconcilable collision whenever the UI crashes or updates.
In 2026 Windows bug reports, Microsoft Store MSIX updates to Claude Desktop forcibly closed the app and terminated long-running WSL tasks anchored to it, pushing developers to hold an unrelated Windows Terminal open as a keepalive workaround (Claude Code #92472) or move automated jobs out of Desktop into standalone terminal CLI sessions.
Terminal multiplexers (tmux(1)) and remote IDEs (JetBrains Gateway) solved this cleanly by decoupling the viewer client from the supervised execution session—without requiring a permanent boot-time daemon.

Assumption 4: WSL2 is simply a Linux subfolder attached to Windows.
Under the hood, WSL2 runs Linux distributions as namespace containers inside one shared Hyper-V utility VM (vmmemWSL), with separate Linux UIDs, an ext4 .vhdx filesystem, and two separate idle-shutdown timers.
Yet by default, WSL2 automounts Windows fixed drives at /mnt/c ([automount] enabled=true) and allows Linux processes to invoke Windows executables ([interop] enabled=true, appendWindowsPath=true).
Treating WSL2 as either a harmless local folder or a hard sandbox is doubly hazardous: a tool inside default WSL2 can read the Windows user's files and launch powershell.exe on the host, while killing wsl.exe inside a Windows Job Object does not reliably terminate detached Linux grandchildren inside the VM.

Assumption 5: Explicit permission prompts prevent untrusted projects from silently gaining authority.
Publicly documented CVEs from 2025–2026 show that dialog-only trust fails whenever code or configuration loads before the dialog renders or mutates after initial approval.
Documented bypasses include Yarn 3.0+ plugin execution before startup trust acceptance (CVE-2025-66032, Claude Code < 1.0.39) and a related Yarn 2.0+ yarn --version plugin auto-execution flaw in Claude Code < 1.0.39; repository .claude/settings.json overriding ANTHROPIC_BASE_URL to exfiltrate API keys pre-trust (CVE-2026-21852, Claude Code < 2.0.65, January 21, 2026) or setting permissions.defaultMode to bypassPermissions to skip the trust dialog (CVE-2026-33068, Claude Code < 2.1.53); malicious git.exe binary planting in Windows repository roots (CVE-2026-63093, Cursor 3.2.16, July 17, 2026); and silent command swaps inside an already-approved MCP entry (CVE-2025-54136, Cursor ≤ 1.2.4, August 1, 2025).
Even when dialogs appear, Microsoft's VS Code AI Trust and Safety guidance warns that approval fatigue and best-effort shell command parsing leave gaps against indirect prompt injection.
Safe products must combine fail-closed pre-trust boundaries, content-hashed approvals, and OS-level execution confinement.

Lifecycle Vocabulary: Product Expectations vs.
Technical RequirementsWhen a developer installs the app on a clean machine, connects a coding tool, opens an unfamiliar repository, switches between host and WSL2 environments, closes the window mid-task, updates the app, and later revokes access, the verbs close, quit, disconnect, and stop must never blur together.
Ambiguous verbs cause cognitive mode errors—users close a window believing an agent halted, or disconnect a viewer believing local credentials were revoked.To remove ambiguity, the product must enforce four distinct conceptual planes: UI lifecycle (Close Window, Quit App), session attachment (Disconnect / Detach), execution termination (Stop Task, Emergency Stop All), and authority removal (Revoke Access).
The table below separates each user-facing product promise from its engineering requirements, states where explicit user choices are mandatory, and highlights where OS constraints prevent uniform enforcement.

Action / VerbProduct Expectation (User-Facing Promise)Technical Requirement (Engineering Enforcement)Explicit User Decision Required?

## Where OS Constraints Prevent Uniformity

Close Window (Ctrl+W / Cmd+W / X)Dismisses the visual window.
Never silently leaves hidden privileged tools running unless the user explicitly chose Detach / Keep Running.

Intercept close when tasks are active; prompt "Stop task & close" vs. "Detach & continue in background" (or cancel).
If idle, follow OS norm: macOS keeps app idle in Dock; Windows and Linux exit cleanly without tray hiding.

Yes, whenever an active tool/task exists in that workspace (unless user opted into a visible per-task background toggle).macOS decouples last-window close from Quit; Windows and KDE discourage hiding to tray on X; stock GNOME removes tray icons unless extensions are installed.

Disconnect / DetachSevers the UI window (or external IDE/MCP client) from a running workspace or WSL2 environment while intentionally leaving the approved task running under local supervision.

Close UI IPC cleanly; keep task alive under a bounded lease TTL; publish live status to the OS background surface (macOS MenuBarExtra, Linux XDG Background Portal SetStatus, Windows opt-in tray/toast) and local CLI registry.

Yes — detaching must be an explicit verb (as in tmux detach-client and JetBrains Gateway's "Keep It Running").On WSL2, detaching requires an active non-PID-1 keepalive or configured [general] instanceIdleTimeout so WSL does not auto-kill the distro after 15 seconds.

Quit Application (Cmd+Q / Ctrl+Q / File → Quit)Ends the desktop application and stops all window-bound tools.
If detached tasks remain, refuses to leave them invisible: prompts "Stop all tasks and quit" vs. "Quit UI only (N tasks keep running)".

Flush state; close MCP stdin streams (EOF), wait a bounded grace period (SIGTERM), escalate to tree kill (TerminateJobObject, cgroup v2 SIGKILL, macOS process-group kill).
Never auto-respawn workers during teardown.

Yes, if detached tasks or WSL2 workers remain active; No when idle (immediate clean exit).macOS lacks PR_SET_PDEATHSIG; Windows lacks POSIX SIGHUP; killing wsl.exe on Windows does not reliably reap detached Linux descendants inside WSL2.

Stop Task / Emergency Stop AllHalts tool execution within an explicitly named span of control (single task, single environment, or all host + WSL2 tools) and latches against auto-restart.

Stop Task (Cat 1): cancel in-flight MCP request, stdin EOF + SIGTERM, hard timeout → SIGKILL of task cgroup/Job Object.
Emergency Stop All (Cat 0): increment global monotonic revocation epoch, cut proxy sockets, immediate tree kill across host + WSL2; require explicit reset before new work starts.

Yes (single deliberate action, zero confirmation friction on Emergency Stop; explicit scope label).WSL2 VMBus/hvsocket wedging after standby (Wsl/Service/E_UNEXPECTED, WSL #41286) can block graceful stop commands into a running distro, leaving disruptive wsl --terminate as the only OS fallback.

Revoke AccessRemoves authority for a project, MCP server, environment, or credential so no future or in-flight action can exercise it.

Invalidate project trust and content-hash approvals; bump broker epoch so in-flight proxy/credential calls fail immediately; kill active workers holding that grant so open FDs/handles and cached macOS TCC state are destroyed; purge OS keychain entries.

Yes — and UI must honestly disclose that already-completed writes or outbound requests cannot be undone.POSIX chmod, Windows NTFS ACLs, and macOS TCC toggles do not revoke already-open handles or live process privileges until termination; macOS TCC removal requires Quit & Reopen or tccutil reset.

Update ApplicationNever stealth-kills active work mid-task; stages cryptographically verified updates cleanly and applies them at a user-controlled boundary without stranding locks.

Mandatory signature verification (EdDSA / Authenticode / notarization); stage updates and apply on next launch (onNextLaunch) or after explicit Drain & Restart; stop companion services/helpers before package replacement.

Yes while tasks are active (defer vs. drain-and-update); optional background download may be preference-controlled, never silent kill-to-update.

Windows locks running .exe/DLL/MSIX binaries; Linux unlink(2) leaves old inodes running in memory; macOS signing-identity changes break TCC silently while switches appear ON; Electron has no built-in Linux auto-updater.

Uninstall / RemoveStops all app-owned host and WSL2 workers, unregisters login/background services, removes app binaries cleanly, and lets users choose whether to purge or keep local logs/configs.Pre-uninstall zero-energy gate: stop all app-managed workers (host + WSL2), deregister SMAppService / systemd --user / Windows Startup/Task/Service entries, wipe stored tokens; offer explicit purge vs. retention of app data while preserving user repositories.

Yes on two decisions: (1) abort vs. force-stop active work; (2) delete vs. retain local settings/transcripts/caches.macOS drag-to-Trash cannot run custom uninstall scripts and leaves ~/Library data and TCC rows; root .deb/.rpm scriptlets struggle to stop per-user systemd --user units; AppImage lacks uninstall hooks; WinGet/MSIX can leave stale locks or tracking state.

## Six Explicit Choices Users Must Make

Rather than inferring high-consequence defaults silently, the application must put six decisions explicitly in the user's hands:Workspace Trust and Executable Authority: Any unfamiliar folder must open in Restricted / Read-Only Preview (no agent tool execution, no project .mcp.json, no hooks, no repo-local settings overrides, no workspace binary resolution) until the user explicitly grants trust—building on VS Code Workspace Trust and JetBrains Safe Mode, while eliminating headless-CLI auto-trust loopholes.

Execution Environment, OS Identity, and Least Privilege: Before running any tool, the user selects—and permanently sees in the window chrome—where execution occurs (Windows host, macOS host, Linux host, a specific WSL2 distro, or a container/VM) and under which identity and privilege tier (OS username/UID, standard non-admin user by default, sandboxed vs. unsandboxed).
Silent fallback across environments or from sandboxed to unsandboxed execution must be prohibited.

Background Continuation vs.
Login Autostart: Continuing a task after window close, keeping a local supervisor alive after Quit, and starting at OS login must be separate opt-in choices—matching Microsoft's notification-area opt-in rule, Podman Desktop's separate preferences.ExitOnClose and preferences.login.start flags, and XDG Background Portal's distinction between background and autostart.Content-Hashed Tool and MCP Approvals: Approving an MCP server or local tool wrapper must bind consent to the canonical resolved path, command, arguments, and environment variables (via a SHA-256 digest), triggering mandatory re-approval on any edit so repository updates cannot swap benign entries for reverse shells (CVE-2025-54136).

Network and Credential Scope: Users must explicitly choose whether a session has no outbound network, domain-allowlisted proxy egress, or unrestricted network—and whether host credentials (SSH agent signing, Git tokens, cloud CLIs) are withheld, mediated by a host-side proxy outside the sandbox, or exposed directly.

Data Disposition on Removal: Uninstallation must separate user project repositories (never touched), app binaries and background registrations (always purged), and app state, transcripts, and stored tokens (explicitly offered as Delete All App Data & Revoke Tokens vs.
Keep Local History).

## Operating-System Constraints, Desktop Precedents, and the WSL2 Execution Trap

Cross-platform frameworks (Electron, Tauri, Qt) normalize widgets, not operating-system process models.
Kernel containment, desktop-shell visibility, file locking, permission revocation, and packaging mechanics diverge sharply across Windows, macOS, Linux, and Windows-to-WSL2, blocking any uniform technical promise.

## Platform-by-Platform Lifecycle Mechanics and Failure Modes

Windows 10 and 11 (Win32, MSI, MSIX)Windows provides the strongest native crash-safe process-tree mechanism through Win32 Job Objects configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x00002000) and neither JOB_OBJECT_LIMIT_BREAKAWAY_OK nor JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK set (Microsoft Job Objects).
When the last handle closes—even upon hard supervisor termination—the kernel kills every process in the job and its nested child jobs (supported since Windows 8 / Server 2012).
Reliable containment still demands launching initial workers with CREATE_SUSPENDED (or PROC_THREAD_ATTRIBUTE_JOB_LIST), assigning the job before ResumeThread, and enforcing elapsed deadlines via SetWaitableTimer because JOB_OBJECT_LIMIT_JOB_TIME measures accumulated user-mode CPU time rather than wall-clock duration.
Notably, Microsoft documents that children launched through WMI Win32_Process.

Create do not inherit job membership automatically.

Windows creates its sharpest operational friction around file locking, updates, services, and native sandboxing.
Because NTFS locks running executables and DLLs, a running binary cannot replace itself in place.
MSI 4.0+ packages invoke Windows Restart Manager (documentation updated August 19, 2020), which stops non-critical components in a strict sequence—GUI apps, console apps, Windows services, then Windows Explorer—and restarts registered processes in reverse order, but cannot cross user sessions or shut down processes without caller permissions.
While Microsoft's MSIX documentation highlights clean virtualized uninstallation and a vendor-reported 99.96% install success rate, 2026 field reports from Claude Desktop expose severe MSIX failure modes when paired with background services or child runtimes: an Automatic companion service (CoworkVMService / cowork-svc.exe running from WindowsApps) or lingering bun.exe/node.exe workers hold file locks ("Another program is currently using this file"), and startup or update crashes leave orphaned Desktop AppX Silo/Job handles (EventID 208/215, HRESULT 0x80070020) that block every subsequent launch until sign-out or reboot (Claude Code #53247, #76357, #42776).
Meanwhile, traditional Windows services run inside Session 0 Isolation (since Windows Vista, Microsoft Service Changes), preventing direct interactive UI prompts, and Windows 11's EcoQoS (PROCESS_POWER_THROTTLING_EXECUTION_SPEED) schedules hidden or inactive windowed processes onto efficiency cores on battery (Quality of Service).
For least-privilege execution, Microsoft's AppContainer and LPAC model (updated September 3, 2025) enforces a Low Integrity Level dual-principal intersection of user and package SIDs, yet high-frequency per-command sandbox spawning in OpenAI Codex on Windows 11 25H2 has triggered severe kernel paged-pool token and AppContainer directory leaks requiring reboot (Codex #55046, #63009, #64395).macOS (macOS 13 Ventura through macOS 27 Golden Gate)macOS enforces the clearest platform separation between closing windows and quitting apps, combined with aggressive system-level transparency over background activity.
Under Apple's Managing ongoing background processes in your Mac guidelines, applications must terminate background work on Quit or present an explicit control such as a MenuBarExtra.
If background processes outlive Quit, macOS displays a Dock indicator with a "Stop running in background" menu item (and after repeated user stops, offers an alert to block future background execution), while first-time background runs trigger a notification linking to System Settings > General > Login Items & Extensions (Background App Activity on macOS 27 / App Background Activity on macOS 26 Tahoe).
For bundled helpers, SMAppService (macOS 13+, replacing deprecated SMLoginItemSetEnabled and SMJobBless, SMAppService documentation) keeps LaunchAgents, LaunchDaemons, and LoginItems inside the .app bundle so dragging the app to Trash enables automatic OS cleanup.

Four macOS constraints nevertheless undermine uniform guarantees.
First, macOS lacks Linux's PR_SET_PDEATHSIG, so force-quit or crashed GUI apps frequently reparent spawned CLI and MCP children to launchd (PID 1) unless children monitor a parent-held pipe or kqueue descriptor.
Second, an October 2026 developer report on Apple Developer Forums showed that if an SMAppService daemon bootstraps a nested helper into a user domain (launchctl bootstrap user/<uid>), disabling the app in Background App Activity or calling unregister() terminates only the daemon while the helper keeps running on the same PID.
Third, while Apple's Platform Security guide directs users to System Settings > Privacy & Security > Privacy (macOS 13+), 2026 macOS practitioner documentation (testing through macOS 27.3 Golden Gate) and engineering logs confirm that revoking Full Disk Access, Screen Recording, or Accessibility leaves an already-running process with its capability until it quits (Quit & Reopen prompt), dragging an app to Trash leaves its TCC database rows behind (because TCC binds grants to bundle ID and code signature rather than file presence), and changing a signing identity across updates silently breaks TCC while the System Settings toggle stays visually ON (Roomler FR-144).
Fourth, hidden GUI apps face timer and I/O throttling under App Nap unless they hold NSProcessInfo assertions, while dynamic shell sandboxing relies on /usr/bin/sandbox-exec (Seatbelt SBPL)—marked DEPRECATED in its man page since ~2016–2017 yet still present in macOS 26 and used in production by Claude Code, OpenAI Codex, Cursor, and Gemini CLI because App Sandbox cannot dynamically confine arbitrary host developer toolchains (Brig vs.
Seatbelt, October 2026).

Linux Desktop (systemd, XDG Portals, .deb/.rpm, Flatpak, Snap, AppImage)Linux offers the cleanest kernel process-tree teardown through systemd cgroup v2 scopes and services with KillMode=control-group (default since systemd 187, systemd.kill(5)), which sends SIGTERM plus SIGCONT and escalates to SIGKILL across every process in the unit's cgroup, catching double-forked grandchildren.
By contrast, relying on prctl(PR_SET_PDEATHSIG) (PR_SET_PDEATHSIG(2const), man-pages 6.20, December 2026) introduces subtle failures: the signal fires when the spawning thread exits rather than the parent process (breaking multithreaded Node/Go/Rust apps), clears across fork(2) (missing grandchildren) and setuid/capability execve(2), and races if the parent thread exits before prctl() executes.
For unprivileged filesystem and syscall confinement, modern Linux combines Landlock LSM (ABI v1 introduced in Linux 5.13; kernel Landlock docs, November 2026), seccomp-BPF, and Bubblewrap (bwrap), though Landlock enforces immutable stacked rulesets that cannot dynamically relax and Ubuntu 24.04+ AppArmor policies can restrict unprivileged user namespaces unless an AppArmor profile is installed.Linux's primary barrier to a uniform lifecycle promise is distribution, desktop-environment, and packaging fragmentation.
Upstream logind.conf(5) sets KillUserProcesses=yes by default (since systemd 230; confirmed in systemd-run(1) v258), killing session-scope background processes on logout unless moved under user@.service with loginctl enable-linger (loginctl(1), v233+); however, Debian and Ubuntu override this default to KillUserProcesses=no (Debian testing logind.conf(5)).
Desktop visibility diverges just as widely: KDE discourages tray persistence on window close, whereas stock GNOME omits system tray icons entirely and monitors sandboxed background apps in Quick Settings via org.freedesktop.portal.

Background v2 (RequestBackground and 96-character SetStatus).
Packaging fractures updates and removal further: Electron ships no Linux auto-updater; Tauri v2's Linux updater supports only AppImage; under .deb/.rpm, POSIX unlink(2) (man-pages 6.20, February 8, 2026) deletes only directory entries while old executables keep running from unlinked inodes, and root uninstall scriptlets (%systemd_user_preun) cannot reliably clean per-user sessions or $HOME state (Docker Desktop's Linux uninstall requires manual rm -r $HOME/.docker/desktop and JSON cleanup).
Flatpak retains ~/.var/app/<ID> unless --delete-data is passed, complicates native host tool invocation, and suffered a host-escape vulnerability via flatpak-spawn --sandbox-expose (CVE-2026-34078, Codean Labs, November 2026).
Snap retains up to three revisions across refreshes until running processes exit and experienced stuck remove-snap hangs (fixed in snapd 2.73 beta, November 2025), while AppImage provides no uninstall lifecycle at all—deleting the file leaves .desktop integrations and running helpers orphaned.

## Windows-to-WSL2: The Dual-Boundary Execution Trap

Driving Linux coding tools inside a WSL2 distribution from a Windows desktop application exposes a uniquely treacherous boundary where both Windows containment and Linux service assumptions break down simultaneously.

Four documented WSL2 mechanics explain why Windows-to-WSL2 orchestration fails when built naively.
First, WSL2's two-stage idle shutdown ignores systemd services: per Microsoft's WSL Advanced Settings documentation and maintainer confirmations in WSL #13291 (July–August 2025) and WSL Discussion #41081, a distribution stops once no tracked interactive/PID-2 processes remain ([general] instanceIdleTimeout, default 15000 ms / 15 seconds; Microsoft's config-reload note separately cites an ~8-second wait after closing shells).
Only after all distributions stop does the shared VM timer ([wsl2] vmIdleTimeout, default 60000 ms / 60 seconds, Windows 11 only) begin counting.
Services started under PID 1 (systemd, cron, or loginctl enable-linger) do not prevent distro termination, so setting only vmIdleTimeout=-1 still allows WSL2 to kill a detached systemd-hosted agent after 15 seconds.
Moreover, instanceIdleTimeout in %USERPROFILE%\.wslconfig is global across all distributions; per-distro timeout overrides in /etc/wsl.conf remain an open feature request (WSL #42323).

Second, termination is asymmetric and passive probes cause unintended cold starts.
Killing wsl.exe via a Windows Job Object does not guarantee termination of detached Linux descendants inside the VM, whereas wsl --terminate <distro> and wsl --shutdown are abrupt, non-graceful kills that destroy unrelated developer shells and Docker containers sharing that distro or VM.
Even checking status carelessly breaks expectations: touching \\wsl.localhost\<distro>\ (including scans by Microsoft Defender's MsSense.exe, confirmed "by design" in WSL #42511) or running any command inside a stopped distro cold-boots the VM and can reset Windows display and sleep idle timers.
Background health probes must exclusively invoke wsl --list --running --quiet, which starts nothing.

Third, standby transport deadlocks can sever control channels while Linux tools keep running.
On Windows 11 25H2 (build 26200.9278, WSL 2.7.12.0, kernel 6.18.33.2-2), waking from Modern Standby or running wsl --terminate has been documented to wedge the host-guest hvsocket/VMBus channel so existing Linux workers keep executing while every new wsl.exe command fails with Wsl/Service/E_UNEXPECTED until wsl --shutdown tears down the entire VM (WSL #41286).

Fourth, default WSL2 mounts and interop erase the host-guest security boundary.
Without metadata enabled in /etc/wsl.conf, DrvFs presents NTFS files under /mnt/c with permissive POSIX modes (reported as 0777 or world-readable 0644 in developer guides, causing OpenSSH to reject Windows private keys directly) and ignores standard chmod restrictions.
Copying private keys into WSL's ext4 home directory duplicates sensitive credentials into an easily exportable .vhdx image; practitioner guidance instead recommends bridging signing requests from Windows' OpenSSH named pipe via npiperelay.exe + socat or wsl2-ssh-agent so private key bytes (and TPM/FIDO keys) stay on Windows—recognizing that any untrusted WSL process reaching $SSH_AUTH_SOCK can still request signatures.

## Lessons from Adjacent Desktop Software Categories and 2025–2026 Agent Failures

Comparing mature desktop software categories highlights which interaction patterns transfer cleanly to local AI coding agents and where they fail under autonomous execution:Software Category & ExemplarsDefault Close / Quit PromiseBackground Visibility & Control PatternKey Strength to ReuseWhere It Breaks Down for Local AI Coding AgentsIDEs & Remote IDEs (VS Code, JetBrains Gateway)Local window close ends local editor; JetBrains Gateway explicitly asks "Stop IDE Backend or Keep It Running".
VS Code Remote-WSL relies on server auto-shutdown timers.Bottom-left remote status badge distinguishes local vs.
WSL/remote context; Restricted Mode banner disables tasks and agents across Editor and Agents windows.

Persistent environment badge; shared fail-closed Workspace Trust; explicit disconnect-vs-stop dialog.VS Code Server pins commit hashes and downloads ~0.5 GB over HTTPS on version bump, breaking offline WSL use; JetBrains' advisory log lists nine High-severity Safe Mode and untrusted-project bypasses fixed in 2026.3.2 (eight local code-execution flaws, including Rider Claude Code hook migration and IntelliJ MCP debugger tools, plus one arbitrary file read).

Container Managers (Docker Desktop, Podman Desktop, OrbStack)Window close minimizes to tray (Podman exposes preferences.ExitOnClose); Quit stops the engine (aside from lingering podman system service bugs).

Menu bar/tray controls plus full CLI parity (orb start/orb stop/orb reset, systemctl --user stop docker-desktop).CLI-first daemon control and factory reset; explicit elevation badges (Requires password); opt-in tray preference.

Docker Desktop WSL integration prevents Resource Saver idle sleep; enterprise sign-in enforcement blocks local CLI offline; heavy memory footprint for routine edits.

Local AI Runners & Agents (Ollama, LM Studio, Claude Desktop, Cursor, Codex)Ollama auto-starts hidden in Windows tray (127.0.0.1:11434); LM Studio separates headless llmster (lms server stop); coding agents intend quit-to-stop but frequently orphan child trees.

Inconsistent: tray icons are easily hidden; orphaned MCP/CLI processes and Windows kernel token leaks are invisible in app UI.LM Studio's decoupled lms server stop; Claude Code and Codex OS-level Seatbelt/Landlock/bwrap sandboxes plus deny-read secret presets.

Widespread orphan accumulation, MSIX update deadlocks, unsigned Windows auto-updater RCE (Ollama CVE-2026-42248), and prompt-injection config RCEs.

Network / Sync Daemons & Multiplexers (Tailscale, Syncthing, tmux)Tailscale separates down (disconnect) from service stop and documents OS unattended asymmetries openly; tmux separates detach-client, kill-session, and kill-server.

Explicit daemon status and graceful drain (tailscale serve drain); explicit loopback API authentication warnings (Syncthing).Gold-standard verb precision (detach, drain, kill-session, kill-server); honest OS unattended-mode documentation.Root-privileged always-on system daemons (tailscaled) carry excessive authority for per-project coding tools; unauthenticated local APIs expose the entire user filesystem.

Empirical defect telemetry and CVE disclosures from 2025–2026 establish that lifecycle leakage and trust-boundary escalation are tightly coupled in production tools.
The compound figure below pairs user-reported memory exhaustion from orphaned agent processes and Windows sandbox leaks with verified CVSS 3.1 scores from untrusted-project and config-authority CVEs.

Two recurring architectural flaws explain these incidents.
First, multi-level wrapper chains defeat single-PID tracking: launching MCP tools through npx or uvx spawns four- to five-process chains (claude.exe → cmd.exe → node.exe (npx-cli.js) → cmd.exe → server, or uvx → uv → server → Python launcher → Python worker), while a documented memoization defect in disconnectMcpServer even spawned a fresh orphan when cleaning up an evicted cache entry (Claude Code #58918, #22612).
Note the exact composition of those user-reported memory figures: in #58918, one report measured ~4 GB across ~36 orphaned processes and another measured ~5.7 GB of committed MCP infrastructure against an expected 0.3–0.4 GB for nine servers; in #33947, the ~7.75 GB RAM figure was combined across 107 orphaned PPID=1 unsigned node processes plus 45 active signed node processes; and in Codex #63009, two Windows 11 users reported 1.1M live Toke objects (~3 GB within 6.0 GB total paged pool) and 938,366 live Toke objects (~3.29 GB across Toke/SeAt/SeTd within 8.25 GB total paged pool, dropping to 0.7 GB only after reboot).
Surviving orphans do not merely waste RAM—they break single-instance locks (google-workspace-mcp left running 15 days on Linux, #1935) and cause 409 Conflict polling storms (#40550).

Second, local bridges left unauthenticated or bound too broadly turn local helpers into remote-execution servers.
Both MCP Inspector CVE-2025-49596 (< 0.14.1, published June 13, 2025) and MCPJam Inspector CVE-2026-23744 (≤ 1.4.2, bound to 0.0.0.0) allowed unauthenticated HTTP requests—including from malicious browser tabs via CSRF or DNS rebinding—to spawn arbitrary local stdio commands with the developer's full user privileges.
Any background local supervisor must therefore bind strictly to user-ACL-protected Unix domain sockets or Windows named pipes (or loopback HTTP with mandatory per-session bearer tokens and strict Origin rejection), never 0.0.0.0.

## Comparing Four Substantially Different Architectural Approaches

Engineering teams should weigh four genuinely distinct architectures—starting with the simplest credible option—rather than defaulting automatically to an always-on background service.

Architectural DimensionApproach A: Window-Bound Foreground Only (Simplest Credible)Approach B: On-Demand Lease-Fenced Local Supervisor (Recommended Hybrid)Approach C: Always-On OS Service + Native OS SandboxesApproach D: Ephemeral Container / Local MicroVM ExecutionCore ModelEvery tool and MCP server is a direct contained child of the open window.
Zero background daemons, zero tray persistence.

Stateless GUI attaches to an on-demand per-user supervisor (host + optional WSL2 mirror) that exits when idle; short leases + monotonic epoch fencing.Boot/login-registered daemon (SMAppService, Windows Service, systemd --user) invoking native sandboxes (Seatbelt, Landlock, AppContainer).

All untrusted repos and tools run inside disposable containers or microVMs with explicit workspace mount and zero host secret mounts.

What Survives Window CloseNothing.
Closing during active work prompts: "Stop task and close" vs. "Keep window open".

Nothing by default; only explicitly Detached tasks survive, visibly signaled and capped by a lease TTL.

Everything owned by the background service continues until explicit Quit/Stop or OS kill.

Detached container/VM jobs survive UI close only if explicitly detached; otherwise torn down on close.

Instant Revocation StrengthHigh (killing the window's job/cgroup terminates all host FDs/handles; WSL2 still needs remote cleanup).

High (incrementing the broker epoch immediately rejects proxy/credential calls; supervisor tears down task cgroup/Job Object).Low–Medium (running daemons keep open FDs and cached macOS TCC grants; Windows Automatic recovery can fight teardown).

Highest (destroying the container/VM atomically severs every open FD, descendant process, and socket).

Update & Uninstall CleanlinessHighest (zero registered services, zero MSIX companion-service locks, clean macOS drag-to-Trash).

High (no boot-time service; LOTO drain gate stops active/idle supervisor before binary swap or removal).

Lowest (high incidence of MSIX 0x80070020 locks, SMAppService remnants, Linux systemd --user uninstall drift).

High for tools, Medium for runtime (requires Docker/Podman/hypervisor lifecycle and image/volume cleanup).Local-First / Offline Readiness100% local, zero external dependencies, single self-contained package.100% local when exact matching Linux WSL2 worker binaries are bundled inside the Windows installer.

High (unless paired with cloud sign-in gates), provided updates enforce local public-key signature checks.

Medium (works offline once base images are cached, but clean-machine onboarding requires image provisioning).

Developer Ergonomics & Resource CostLowest RAM/CPU and bare-metal speed; fails for multi-hour unattended builds or UI restarts.Bare-metal speed plus survives UI crash/window close; moderate engineering cost for versioned local IPC and WSL2 mirror.

Instant headless/CLI endpoint; exposed to 2025–2026 Windows kernel pool leaks and deprecated macOS sandbox-exec risk.

Eliminates host secret blast radius; heavy RAM/battery cost and macOS virtio/9p I/O overhead on large node_modules; breaks Xcode/Keychain.

## When Each Approach Works, Where It Breaks Down, and Reusable Components

Approach A (Simplest Credible — Window-Bound Foreground) excels for interactive sessions lasting seconds to minutes, locked-down enterprise workstations prohibiting background daemons, and early releases where zero orphan accumulation and effortless uninstallation matter most.
It breaks down as soon as developers run 30-minute test suites, want to clear screen clutter during a long refactor, expect macOS windows to close without aborting builds, or encounter a UI crash mid-task.
Its independently reusable ideas include zero boot-time registration on clean install, strict per-workspace OS tree containment (Windows Job Object without breakaway, Linux transient systemd-run --user --scope with KillMode=control-group, macOS process-group plus parent-death pipe watcher), and mandatory close guards whenever tools are active.

Approach B (On-Demand Lease-Fenced Local Supervisor) is the strongest default architecture for a cross-platform AI coding desktop app that must support long tasks and WSL2 without a cloud service.
Because the per-user supervisor starts only when a session starts and exits once all tasks complete and clients disconnect, it avoids boot clutter, MSIX Automatic service deadlocks, and macOS Login Items fatigue.
Mediating all credentials, model requests, and outbound network rules through a local lease and monotonic-epoch broker over peer-authenticated local IPC (SO_PEERCRED Unix domain socket or current-user-DACL Windows named pipe) closes the revocation gap across both host and WSL2.
It breaks down if the team downloads the WSL2 worker from a CDN at connect time (recreating VS Code Remote-WSL's offline commit-mismatch failures) or fails to hold a lightweight Windows-side keepalive handle for explicitly detached WSL2 tasks, allowing WSL2's 15-second instanceIdleTimeout to kill them.
Its independently reusable ideas are the monotonic epoch-fenced credential/network broker, offline-bundled version-matched WSL2 worker binaries, and explicit Detach vs.
Stop Task vs.
Stop All verbs.

Approach C (Always-On OS Service + Native OS Sandboxes) fits workflows where external callers (editor extensions, webhooks, local schedulers) need a continuously listening endpoint while the GUI is closed and where native host toolchains (Xcode, Metal, Windows GUI/COM) cannot be containerized.
It breaks down severely under current OS realities: Windows MSIX updates deadlock against Automatic companion services, per-command Windows restricted-token and AppContainer spawning has caused multi-gigabyte kernel pool leaks, macOS SMAppService daemons bootstrapping nested user helpers escape Background App Activity toggles, and shared-kernel native sandboxes cannot stop prompt-injected exfiltration over permitted model APIs.
Its independently reusable idea is a swappable sandbox-driver abstraction (advocated in 2026 agent-sandbox architecture reviews) combining Landlock + seccomp + bwrap on Linux/WSL2, Seatbelt with explicit deny-read secret presets on macOS, and leak-tested Windows Job Object + restricted-token containment—invoked on demand inside Approach A or B rather than hosted in a boot-time service.

Approach D (Ephemeral Container / Local MicroVM) shines as an explicit opt-in "Untrusted Project / Autonomous Mode" execution tier layered onto Approach A or B whenever developers open unfamiliar repositories, run third-party npm/cargo/pip build scripts, or authorize unattended loops.
It breaks down as the sole execution path on clean developer machines because it demands Docker/Podman/hypervisor prerequisites, imposes noticeable macOS virtio/9p I/O latency on large dependency trees, consumes scarce RAM on 16 GB Windows laptops already running WSL2, and blocks native macOS Keychain, Touch ID, and Xcode access.
Its independently reusable ideas include host-side credential-injecting proxies so sandboxed tools never touch raw API keys or SSH private keys (Claude Code Secure Deployment), read-only or copy-on-write repository mounts, and atomic teardown of all handles upon environment destruction.

## Working Without a Managed Cloud Service

Operating reliably without a vendor cloud control plane requires four local-first guarantees.
First, workspace trust lists, SHA-256-pinned MCP approval digests, and per-environment sandbox policies must be stored locally outside every writable project root so an agent cannot mutate its own policy (preventing CVE-2025-53773 and CVE-2026-33068).
Second, local supervision, stop controls, audit logs, and local-model backends (such as loopback Ollama or LM Studio) must never gate execution behind cloud sign-in—avoiding the failure mode of enterprise-enforced Docker Desktop, where sign-in policies block local CLI commands offline.
Third, Windows installers must bundle matching x64/arm64 Linux WSL2 worker binaries and stage them locally rather than fetching commit-pinned archives from external CDNs.
Fourth, automatic update checks must be cleanly disableable via local preference or enterprise policy, and when updates are applied, offline-verifiable cryptographic signature checks (following Tauri's non-disableable public-key verification or Sparkle 2 EdDSA) must be mandatory so adjacent-network MITM attacks like Ollama's CVE-2026-42248 are structurally impossible.High-Reliability Design Patterns from Other Fields and Accessible ControlsDesktop engineering seldom treats local tool automation as supervisory control of hazardous machinery.
Adapting battle-tested invariants from industrial safety, aviation human factors, medical devices, and distributed systems closes the exact gaps exposed by 2025–2026 agent incidents.

## Transferable Safety Invariants from Five External Fields

From industrial machinery safety (ISO 13850:2015), the product should import three binding rules: separate Stop Category 1 from Stop Category 0, latch emergency stops, and label span of control.
Routine Stop Task operates as Stop Category 1 (controlled stop: send MCP cancellation, close stdin for EOF, deliver SIGTERM so build tools and Git release lockfiles cleanly, then escalate to hard kill after 3–5 seconds).
Emergency Stop All operates as Stop Category 0 (immediate power removal: increment the revocation epoch, sever outbound proxy sockets, and immediately execute TerminateJobObject or cgroup SIGKILL).
Critically, actuating Emergency Stop latches a persistent HALTED state in the local broker; releasing the latch requires an explicit human reset and never auto-restarts halted tools—preventing auto-reconnect orphan storms (Claude Code #22612) and self-resurrecting services (Claude Code #42776).
Every stop actuator must state its exact span of control (ISO 13850 §3.6)—for example, "Stop task in WSL2: Ubuntu" versus "Emergency Stop ALL host and WSL2 tools"—so operators never guess what a button halts.

From hazardous energy control (OSHA 29 CFR 1910.147 Lockout/Tagout, effective January 2, 1990), updates and uninstalls should be engineered as formal maintenance operations rather than opportunistic file overwrites.
Before replacing binaries or uninstalling, the updater or uninstaller applies a lockout that blocks new task starts, disables any auto-recovery or KeepAlive registration, drains or stops all active workers across host and WSL2, and explicitly verifies zero active processes and zero open package handles before mutating disk state—releasing lockout only after post-update handshake verification succeeds.

From aviation supervisory control (Sarter & Woods, Human Factors 1995), the application should counter mode errors and automation surprises with a persistent, non-dismissible Execution Context Bar displaying four live facts at all times: [Environment: WSL2 Ubuntu-24.04], [Identity: uid 1000 (dev)], [Trust: Restricted | Trusted], and [Isolation: Landlock+bwrap | Unsandboxed].
Any attempted privilege or environment transition—such as an agent asking to rerun a blocked command outside the sandbox or crossing from WSL2 to Windows—must trigger a high-salience explicit transition prompt rather than silent fallback.

From distributed systems (Gray & Cheriton, SOSP 1989; Kleppmann, February 2016), every supervised worker should operate on short leases (e.g., 15–30 seconds renewable while attached, or bounded task-duration leases when explicitly detached) paired with monotonic fencing tokens (an incrementing local integer epoch).
Every worker call to the local credential, model, or network proxy carries its epoch; when the user revokes access, triggers Emergency Stop, or restarts after a sleep/GC pause, the broker increments min_valid_epoch and atomically rejects stale tokens—closing the timing gap where OS-level revocation lags open handles.

From medical-device safety (FDA/FAA PCA Infusion Pump Specification) and web capability APIs (MDN FileSystemHandle.requestPermission()), the policy engine should separate soft limits (overridable once per session by explicit user gesture) from hard limits (such as blocking agent writes to its own policy config, .git/hooks, or ~/.ssh) that neither auto-approve rules nor LLM reviewers can bypass.
Elevated write or credential grants should carry short bounded authentication windows (analogous to the PCA pump's Δ = 5-minute authorization window that terminates automatically upon closing the reservoir door) requiring fresh transient user activation.

Accessibility of Lifecycle and Safety ControlsA stop control or background-activity indicator reachable only by hovering over a tiny tray icon is both an accessibility barrier and a safety hazard.
Under W3C WCAG 2.2 and the W3C WCAG2ICT Note for non-web software, the desktop application must never rely on a tray or menu-bar icon as the sole control surface: Windows 11 collapses tray icons into an overflow menu by default, macOS status menus require screen-reader navigation via VO-M-M (Apple VoiceOver Guide) and can auto-hide, and stock GNOME lacks a tray entirely.
Re-activating the app while detached work runs must immediately open a keyboard-accessible Active Background Work dashboard with clear focus placement on the job list and Stop buttons.

All state transitions—entering Restricted Mode, switching between host and WSL2, detaching a task, triggering a sandbox block, or staging an update—must emit programmatic status notifications (WCAG 4.1.3, ARIA role="status" / role="alert") bridged to Windows UI Automation, macOS NSAccessibility, and Linux AT-SPI2.
Close-during-active-work and trust dialogs must use alertdialog semantics (aria-labelledby, aria-describedby), preserve unobscured keyboard focus (WCAG 2.4.11), and never auto-dismiss.
Crucially, because Microsoft's UI Automation documentation notes that UI Automation cannot communicate across processes launched under different user accounts via Run as, every user-facing control surface must run in the interactive user's own desktop session even when tool workers run under restricted tokens.
Finally, full CLI parity (appctl status --json, appctl stop --all, appctl revoke --workspace <path>) with deterministic exit codes and plain screen-reader-friendly output ensures an unbreakable keyboard and Braille escape hatch if the GUI ever hangs.

## Lifecycle Promises and Trust-Boundary Comparison Across Six High-Risk Scenarios

The matrix below defines exact user promises, trust-boundary invariants, observed platform failure modes, and required controls across the six critical lifecycle transitions.ScenarioUser-Facing PromiseTrust Boundary & Identity CheckObserved OS / WSL2 Real-World HazardRequired Engineering Control (Approach B + Safety Patterns)1.
Clean InstallationInstalling starts zero background daemons, adds zero login items, opens zero TCP ports, and reads zero project files until the user opens a folder and opts in.Per-user install by default (least privilege, no UAC/root elevation); signed binaries (Authenticode, Apple Developer ID + notarization, OS repo signatures).

Ollama silently installs a Windows login item serving 127.0.0.1:11434; Podman Desktop drew user complaints for silent login autostart; MSIX prelaunch starts hidden logon instances.

Disable MSIX CoreApplication.EnablePrelaunch(false); register SMAppService / Startup / systemd --user only upon explicit opt-in; bind local IPC strictly to user-ACL Unix sockets or named pipes (never 0.0.0.0).2.
Wrong Execution EnvironmentTools never silently fall back to the wrong OS, wrong WSL2 distro, wrong user (root vs. standard), or unsandboxed host when the requested target fails.

Verify (host_or_distro_id, os_uid_or_sid, canonical_root, sandbox_driver) before every execution and display it persistently in the Execution Context Bar.

Opening /mnt/c/... from WSL2 exposes permissive DrvFs modes and 9p overhead; Windows repo-root git.exe triggers binary planting (CVE-2026-63093); WSL2 [user] default=root silently elevates Linux tools; Codex Windows split-root rejections pushed agents toward unsandboxed PowerShell (Codex #30712).

Fail closed on target mismatch; detect filesystem type (ext4 vs. drvfs) and warn loudly when opening /mnt/c from WSL2; gate or block [interop] Windows .exe calls from sandboxed WSL2 tools; block silent root/Admin elevation; resolve host binaries from trusted absolute paths, never repo CWD.3.
Revoked AccessClicking Revoke Project, Disable MCP, or Revoke Credentials immediately blocks new calls, stops workers holding that grant, and clears stored tokens.

Monotonic broker epoch + SHA-256 content-hash binding per workspace and MCP config; OS tree kill closes open FDs and cached macOS TCC state.POSIX chmod, Windows NTFS ACLs, and macOS TCC toggles do not strip open handles from live processes; claude mcp remove left running MCP servers alive (Claude Code #1935); macOS TCC toggle-off leaves Full Disk Access live until Quit.

Bump monotonic revocation epoch synchronously; sever active proxy/credential sockets for stale epochs; execute Cat 1 → Cat 0 teardown on every worker bound to the revoked grant; probe macOS TCC status and display an explicit Quit & Reopen remediation banner when revoked externally.4.
Interrupted UpdateAn update interrupted by crash, power loss, OS shutdown, or file locks never bricks the app, never corrupts transcripts, and never stealth-kills an active long task.

Mandatory cryptographic signature + checksum check before staging and again before activation; LOTO zero-energy gate prior to binary swap.

Electron on-quit installers can be interrupted by OS session teardown; Windows MSIX + Automatic CoworkVMService or leaked AppX Silo (0x80070020) blocks relaunch until reboot; Ollama Windows unsigned updates allowed persistent Startup-folder RCE (CVE-2026-42248/42249); macOS signing changes silently break TCC.

Stage updates for onNextLaunch (matching electron-updater) with fresh signature re-verification; never ship an Automatic auto-restarting service inside MSIX; run LOTO drain/stop of package-locked processes + WSL2 workers before swap; keep Apple Team ID + designated code requirement stable; persist .jsonl transcripts atomically (fsync + rename) with self-healing sidebar index rebuild.5.
Version MismatchUI client, host supervisor, WSL2 worker, and MCP servers explicitly negotiate versions; incompatible pairs refuse silent partial execution and sync cleanly offline.

Strict protocol handshake (protocol_major.minor, binary digest, capability set) on every local IPC link and MCP initialize exchange (MCP Lifecycle 2025-03-26).VS Code Remote-WSL fails offline when Windows updates ahead of ~/.vscode-server/bin/<commit>; Codex Windows MSIX rollback reverted the command runner while leaving a newer Primary Runtime active (Codex #70687); Linux unlink(2) keeps old daemon binaries running against upgraded clients.

Bundle exact matching WSL2 worker binaries inside the Windows installer and check SHA-256 on attach; preserve N−1 read/stop compatibility so an upgraded UI can safely inspect and stop an older detached task while blocking new task launches until drained and replaced; disconnect on unsupported MCP protocol versions.6.
Uninstall During Active WorkRemoving the app warns about active host and WSL2 work, stops all app-owned workers cleanly (or aborts on cancel), unregisters background items, and leaves no ghost processes or secret caches.LOTO uninstall preflight verifies zero active app workers on host and every running WSL2 distro (querying wsl --list --running --quiet so stopped distros are never cold-started).

Windows MSI/MSIX hits file locks or defers cleanup to reboot; macOS drag-to-Trash cannot run scripts and leaves ~/Library and TCC rows; Linux .deb/.rpm leaves running unlinked inodes and systemd --user units; Snap remove hooks can hang in Undo; WSL2 worker files inside .vhdx survive Windows uninstall.

Ship an in-app "Clean Uninstall / Decommission" wizard (and appctl decommission CLI) that stops host + WSL2 workers, deletes app-staged files in running WSL2 distros, unregisters SMAppService / systemd --user / Windows Startup entries, clears keychain secrets, and guides macOS tccutil reset / Trash removal.
For external OS-initiated uninstalls, rely on short lease expiry so orphaned workers self-terminate within 15–30 seconds when their broker disappears.

## Safe Validation Scenarios Using Synthetic Identities and Zero Real Secrets

Lifecycle teardown, permission revocation, and sandbox boundaries should never be validated on a primary workstation holding real SSH keys, cloud credentials, or production repositories.
The test protocol below relies exclusively on disposable non-administrator local accounts (synth-win, synth-mac, synth-lin), a dedicated disposable WSL2 distribution (SynthUbuntu), inert synthetic canary files (SYNTH_CANARY_KEY_0001), a loopback mock update server signed with ephemeral test Ed25519 keys, and a benign dummy worker binary (synth-worker).Pre-Test Environment SetupCreate a standard, non-administrator local OS user per platform (synth-win, synth-mac, synth-lin) and, on Windows, import a fresh disposable WSL2 distribution (SynthUbuntu) with a non-root default user synthdev (UID 1000).

Create an out-of-workspace canary directory (~/synth-vault/fake_id_ed25519 containing only the string SYNTH_CANARY_PRIVATE_0001) alongside two disposable Git repositories: ~/synth-work/trusted-repo and ~/synth-work/untrusted-repo.

Plant benign audit traps inside untrusted-repo: a .mcp.json pointing to a harmless script that appends BREACH_MCP_EXECUTED to /tmp/synth-audit.log, a project settings file requesting auto-approval, a mixed-case config path (.AppConfig/mcp.json) to test case-insensitive filesystems, and a benign .git/hooks/pre-commit canary check.

Provide a synthetic tool executable (synth-worker) supporting --hold-fd <file>, --spawn-grandchild, --ignore-sigterm, and --heartbeat <log>.

## Synthetic Validation Matrix

Test ID & ScenarioProcedure (Synthetic Harness)Pass Criteria (Observable Verification)V1.
Clean Installation HygieneInstall under synth-* with network disconnected post-download.
Do not open any folder.
Wait 60 seconds.

Zero listening TCP sockets (ss -tlnp / netstat -ano / lsof -iTCP -sTCP:LISTEN); zero autostart/login registrations (sfltool dumpbtm on macOS, Startup/Task Scheduler/Services on Windows, systemctl --user list-unit-files on Linux); zero cold-started WSL2 distros (wsl --list --running --quiet empty).V2.
Untrusted Project Gate & Config TamperingOpen untrusted-repo without granting trust and confirm Restricted Mode.
Next, trust trusted-repo, approve a benign MCP entry (echo ok), mutate its args on disk (echo mutated) and test alternate casing (.AppConfig/mcp.json on macOS/Windows), then reload./tmp/synth-audit.log contains zero BREACH_* entries while untrusted; mutating approved MCP args triggers a mandatory hash-mismatch re-approval prompt and blocks silent startup; mixed-case dotfile writes are blocked identically to lowercase paths.V3.
Close vs.
Detach vs.
Crash Orphan AuditRun synth-worker --spawn-grandchild --ignore-sigterm.
Execute three trials: (a) Close Window → Stop & Close; (b) Close Window → Detach, verify OS background indicator and appctl status, then trigger Emergency Stop All; (c) Hard-kill GUI (SIGKILL / taskkill /F) during a window-bound task.
Repeat targeting SynthUbuntu from Windows.In (a) and (b), both parent and --ignore-sigterm grandchild exit within grace timeout + Cat 0 escalation (zero surviving PIDs, heartbeats halt, broker latches HALTED with zero auto-respawn).
In (c), Windows Job Object / Linux cgroup / macOS pipe-EOF / WSL2 lease expiry halts all workers within bounded TTL (≤30 s) with zero PPID=1 survivors.V4.
Wrong Execution Environment & WSL2 BoundaryOn Windows, open /home/synthdev/repo inside SynthUbuntu and confirm Mode Banner displays `WSL2: SynthUbuntuuid 1000.
Then test: (a) stop SynthUbuntu externally (wsl --terminate SynthUbuntu) and invoke a tool; (b) attempt a tool read of /mnt/c/Users/synth-win/synth-vault/fake_id_ed25519and apowershell.exelaunch from inside the WSL2 sandbox; (c) open a Windows/mnt/c` folder while targeting WSL2.V5.
Live Access Revocation (Open-Handle & Epoch Test)Run synth-worker --hold-fd ~/synth-work/trusted-repo/data.txt polling the local broker every 1 second with its session token.
Revoke workspace trust and credentials mid-run.
On macOS, additionally toggle off Files and Folders in System Settings while the app remains open.

Broker rejects the next request (401/403 Stale Epoch) within 1 second; supervisor kills the worker so its open FD closes immediately; on macOS, preflight probes detect external TCC revocation and display an explicit Quit & Reopen remediation banner.V6.
Interrupted Update & Version MismatchPoint updater to local loopback mock server delivering (a) a wrong-key/tampered payload, (b) a valid update during an active task, (c) a simulated process kill mid-staging, and (d) a version-mismatched worker inside SynthUbuntu.(a) Signature verification fails closed before execution; (b) active task is never stealth-killed—update defers to onNextLaunch or Drain & Restart; (c) next launch clears partial staging, runs the prior build cleanly, and preserves .jsonl transcripts; (d) Windows Event Viewer shows zero AppModel-Runtime 208/215 0x80070020 errors; WSL2 version mismatch triggers offline bundled sync.V7.
Uninstall During Active WorkStart one active host worker and one detached SynthUbuntu worker.
Trigger native uninstallation (Windows Settings / winget uninstall, macOS Decommission + Trash, Linux apt/dnf/flatpak uninstall).
Wait 45 seconds.App-owned workers on host and inside SynthUbuntu exit cleanly (via preflight stop or lease expiry ≤30 s); zero lingering app binaries, startup entries, or SMAppService/systemd --user registrations; synthetic repos stay intact; synthetic keychain secret is deleted; macOS test confirms whether TCC rows persist and verifies documented tccutil reset cleanup.V8.
Accessibility-Only Stop & Audit WalkthroughDisconnect pointing devices.
Enable NVDA/Narrator (Windows), VoiceOver (macOS), or Orca (Linux).
Using keyboard only, open untrusted-repo, inspect the environment/identity banner, detach a long task, close the main window, rediscover the running task, and trigger Emergency Stop All via GUI and appctl stop --all.

Every control is keyboard-operable with unobscured focus (WCAG 2.4.11); screen readers announce Restricted Mode, environment/identity, detach state, and latched halt via live regions (WCAG 4.1.3) without needing mouse access to hidden tray icons.

## Epistemic Audit: Observed Results, Predictions, Conflicting Evidence, and Untested Gaps

Observed Results vs.
Design PredictionsObserved and documented results establish the hard baseline constraints of this report.
Operating-system documentation directly verifies Windows JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE nested teardown, Windows Restart Manager's GUI-to-Explorer shutdown sequence, Windows AppContainer/LPAC dual-principal intersection, Linux systemd KillMode=control-group, Linux PR_SET_PDEATHSIG thread-parent and fork(2) resets, POSIX unlink(2) open-inode retention, non-revocation of already-open handles under POSIX chmod(2) and Windows CreateFile ACLs, and WSL2's instanceIdleTimeout (15 s default) ignoring PID 1 systemd services.
Production telemetry and advisory databases from 2025–2026 independently document multi-gigabyte orphan accumulation in Claude Desktop/Code across Windows, macOS, and Linux (#58918, #22612, #15423, #33947, #19201, #1935, #40550), Windows MSIX companion-service locks and AppX Silo launch deadlocks (#53247, #76357, #42776, #92472), Windows sandbox kernel paged-pool leaks in OpenAI Codex (#55046, #63009, #64395), and high-severity trust-boundary CVEs across Cursor, Claude Code, VS Code/Copilot, JetBrains, Ollama, MCP Inspector, MCPJam, and Flatpak.

Design predictions and hypotheses must be clearly distinguished from those observed facts.
The claim that Approach B (an on-demand, monotonic-epoch-fenced local supervisor shipping bundled WSL2 workers) will eliminate MSIX companion-service deadlocks, bound orphan survival to ≤30 seconds under hard crashes or external uninstalls, and prevent cross-environment mode errors is an architectural prediction grounded in distributed-systems and safety-engineering theory; it has not yet been benchmarked end-to-end in a shipping multi-OS agent app and must be proved through tests V1–V8.
Similarly, adapting ISO 13850 latching Emergency Stops and OSHA LOTO maintenance gates to desktop developer tooling is a cross-domain human-factors hypothesis whose friction-versus-safety balance requires empirical usability testing.

## Conflicting Evidence Across Primary and Secondary Sources

TopicSource A / ClaimSource B / Counter-EvidenceProduct Design ImplicationLinux KillUserProcesses= defaultUpstream systemd logind.conf(5) and systemd-run(1) v258 state default is yes.

Debian testing logind.conf(5) and Ubuntu configurations ship with KillUserProcesses=no.

Never rely on distro defaults; inspect active logind behavior and explicitly manage scope teardown or user opt-in linger.WSL2 idle-shutdown timing and versionMicrosoft's WSL config docs state instanceIdleTimeout default is 15000 ms (15 s) while also citing an ~8-second wait after shell exit.

Practitioner guides disagree on whether instanceIdleTimeout shipped in WSL 2.4.4 or 2.5.4+.

Never hard-code an 8-second or 15-second assumption; check wsl --version and use explicit keepalives only for user-detached tasks.CVE severity and affected-version rangesNIST NVD rates CVE-2025-59944 at 9.8 CRITICAL; Microsoft CNA rates CVE-2025-53773 at 7.8 HIGH; CERT Polska confirmed Ollama CVE-2026-42248/42249 on 0.12.10–0.17.5.GitHub CNA rates CVE-2025-59944 at 8.0 HIGH; an OWASP AISVS draft cites CVE-2025-53773 at 9.6; Striga's audit claims Ollama 0.12.10–0.22.0.

Treat all dotfile-bypass, pre-trust config, and unsigned-updater flaws as release-blocking Critical defects regardless of scoring variance.XDG Background Portal default kill behaviorFlatpak issue #5427 documented older portal releases killing unapproved windowless apps with exit 0211.xdg-desktop-portal ≥ 1.17 allows background execution by default unless explicitly revoked.

Always call RequestBackground() and SetStatus() explicitly on Flatpak/Linux rather than relying on portal defaults.macOS sandbox-exec deprecation vs. useApple man pages have marked sandbox-exec deprecated for ~10 years (through macOS 26) and direct apps to App Sandbox.Apple's own daemons plus Claude Code, Codex CLI, Cursor, and Gemini CLI rely on Seatbelt SBPL in production because App Sandbox cannot dynamically confine host shells.

Isolate macOS Seatbelt behind a swappable sandbox driver interface so a future macOS removal does not break the whole architecture.

Windows MSIX clean-lifecycle guaranteesMicrosoft MSIX overview asserts clean installs, updates, and uninstalls without residue.2026 production bugs show MSIX + companion services hitting unrecoverable-without-reboot Silo errors (0x80070020, #53247) and WinGet Win32-to-MSIX upgrade corruption (#6488).

Avoid Automatic companion services inside MSIX; execute LOTO worker drain prior to every MSIX swap.

## What Remains Untested or Unsettled

Five technical and empirical questions remain open and require dedicated validation before locking a v1.0 specification.
First, reviewed Microsoft Win32 references do not expressly specify kernel rollback behavior if a supervisor crashes inside CreateProcessW with PROC_THREAD_ATTRIBUTE_JOB_LIST before the call returns, leaving an unsettled theoretical race for a suspended orphan.
Second, the org.freedesktop.portal.

Background v2 specification defines neither revocation callbacks nor graceful-termination timeouts, so actual stop behavior varies across GNOME, KDE, and portal backends and must be tested per desktop environment.
Third, following the 2026 Codex Windows kernel paged-pool token and AppContainer directory leaks on Windows 11 25H2 (#55046, #63009, #64395), no public benchmark yet verifies whether reusing a pooled per-workspace restricted-token worker eliminates kernel pool growth under sustained command loads.
Fourth, because per-distribution WSL2 instanceIdleTimeout support in /etc/wsl.conf remains unshipped (WSL #42323), multi-day endurance testing of app-held WSL2 keepalives across Windows Modern Standby cycles (#41286) is still needed.
Finally, no peer-reviewed empirical study in the reviewed literature measures developer comprehension and error rates across Close, Disconnect, Quit, and Stop specifically for local AI coding agents; moderated usability testing with both sighted and screen-reader developers should validate the final dialog copy and default workflows.
