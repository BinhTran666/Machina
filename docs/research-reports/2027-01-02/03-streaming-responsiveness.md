# Keeping Multi-Agent Coding Desktop Applications Responsive Under Bursty Output

A desktop application orchestrating local AI coding agents stays responsive under uneven output bursts by enforcing two architectural separations: decoupling durable capture from visual presentation, and physically isolating a strict-priority control plane (keystrokes, cancellations, pending decisions) from a flow-isolated, pull-based data plane (build logs and terminal streams).
When one agent emits a 50 MB/s compiler log while another awaits a time-sensitive approval, pushing raw stream chunks through a shared FIFO queue onto a UI thread violates human latency thresholds, stalls decisions behind megabytes of log backlog, or risks freezing child processes if UI-driven backpressure wedges.
Moving process ownership, virtual terminal (VT) parsing, and append-only disk spooling into a local native host daemon—paired with a slim in-guest Linux helper over Hyper-V sockets (AF_HYPERV/AF_VSOCK) for WSL2—lets the UI render only the visible ~50 rows on VSync while preserving every raw byte on disk and acknowledging cancellation in under 50 ms via run-epoch fencing.

The core trade-offs across architectural paradigms are summarized first, followed by an analysis of perceptual and system mechanics, reusable cross-domain patterns, five concrete approaches, cross-platform/WSL2 constraints, diagnostic attribution, and a reproducible test and budget-derivation protocol.

Design DimensionNaive Push / Shared LoopUI-Driven Backpressure (pty.pause)Control/Data Split + Disk-Spool Pull (Recommended Core)Pure Native GPU-Immediate UI (e.g., GPUI / C++)Perceived Responsiveness (Tail)Collapses under burst; ^C hung >10 min in observed terminal floods (Hyper, emacs-eshell)Snappy typing if watermark ≤500 KB; vulnerable to pause/resume stall bugs≤16.7 ms p95 / ≤50 ms p99 app input budget; ≤1 frame cancel quiescence via epoch fencingLowest software floor (<10 ms app overhead, 120 Hz capable)Fairness Across Concurrent AgentsStarves urgent events: 10 MB build backlog delays a 1 KB decision by ~500 ms (model)Per-PTY flow control prevents global stall, but shared JS main thread still contendsStrict-priority control plane (0.78 ms model wait) + FQ-CoDel/DRR data plane (4.69 ms)Strong thread fairness via FairMutex lease or yieldToDemand lock handoffCompleteness & Build ThroughputDiscards bytes past cap (xterm.js drops >50 MB) or exhausts heap/IPC limitsPreserves all bytes, but throttles the build to UI parse speed (5–35 MB/s in xterm.js)100% lossless on disk at full pipe speed; skips only unseen intermediate UI framesLossless within scrollback/disk cap; parses at native SIMD/Rust speedsMemory & Battery EfficiencySevere: JS/DOM bloat (>238 MB array to >1 GB DOM on 1M lines) + high idle wakeupsModerate RAM; retains JS parser/GC churn and WebView baseline overhead<5 MB active RAM for 1M spooled lines (model); near-zero idle wakeups via OS eventsMinimal idle RAM; exposed to GPU/VRR driver quirks (e.g., G-SYNC 1 FPS or >1 GB VRAM)WSL2 Fidelity & TeardownBroken SIGINT (SIGHUP), 9P Defender/pool leaks, spinning wsl.exe relaysInherits wsl.exe/ConPTY traps unless paired with an in-WSL daemonNative Linux ext4, cgroup.kill, and AF_VSOCK cut file/scan latency 22–54% (vendor benchmark)Still requires an in-WSL helper daemon; native UI alone does not fix WSL2 9PEngineering Cost & RiskLowest initial effort; highest operational failure riskModerate; custom ACK mismatches can permanently freeze streamsModerate-high; keeps web UI velocity (Electron/Tauri) while isolating core in RustHighest (13–21 week community estimate for a wgpu terminal view alone, plus IME/a11y)Three scope caveats frame these trade-offs.
First, published sources provide empirical baselines (terminal latency, JetBrains WSL2 9P vs. daemon speedups, WebView footprints, wakeup package power), whereas multi-agent queue delays, 1M-line memory scaling, and laptop battery-hour losses presented here are explicitly labeled analytical models that must be verified against your real workload.
Second, human latency thresholds remain contested: classic 100 ms "instantaneous" rules are challenged by modern psychophysics finding 11–65 ms detection limits depending on input modality.
Third, several cross-platform failure modes—including Windows Modern Standby hvsocket wedges, laptop wake WebGL context drops, and cross-WebView tail-latency differences in Tauri—cannot be caught by synthetic throughput benchmarks and require sustained hardware testing.

## Why Average Frame Rate Lies and Where Question Assumptions Break Down

Average frames per second (FPS) is a mean that buries discrete pauses inside hundreds of nominal frames.
When an application renders cleanly for 9.1 seconds and stalls four times for 180–250 ms during IPC deserialization, garbage collection, or DOM layout thrashing, the mean frame rate still looks healthy while keystrokes visibly skip, clicks double-fire, and scroll motion snaps.

Two diagnostic lessons follow from this modeled stall distribution.
First, even p99 frame time can miss intermittent bursts on high-refresh monitors: four stalls out of 1,098 frames on a 120 Hz display represent only 0.36% of frames, leaving p99 untouched at 8.3 ms while p99.9 jumps roughly 27× to 229.0 ms.
Second, higher refresh rates widen the reporting illusion: a 120 Hz screen renders twice as many nominal frames between stalls, lifting average FPS to 109.8 while nudging the Hitch Time Ratio higher (84.7 ms/s vs. 81.4 ms/s on 60 Hz) because every stall exceeds a tighter 8.33 ms deadline. (Apple's official Understanding Hitches documentation defines commit and render hitches and hitch-rate tracking, while the widely referenced <5 ms/s good / 5–10 ms/s warning / >10 ms/s critical hitch-time-ratio bands and >250 ms microhang / >500 ms hang thresholds derive from secondary developer summaries of Apple's WWDC/Instruments tooling.)Empirical measurements show this exact failure mode in real developer tools.
In Dan Luu's July 2017 terminal benchmarks on macOS 10.12.5, Electron-based hyper posted 11 MB/s stdout throughput and 31 ms median loaded latency, yet failed to respond to ^C under a stdout flood, hanging for over 10 minutes (as did emacs-eshell).
Similarly, a field performance audit by Insiteful on Shopify store homepages using Chromium's Long Animation Frames (LoAF) API (shipped Chrome 123) measured a median of 71 long animation frames (>50 ms) against only 48 Long Tasks per homepage, illustrating that JavaScript task timers alone overlook rendering and layout-thrashing stalls.

## Challenging Six Implicit Assumptions in the Problem

Building a resilient multi-agent desktop client requires questioning six assumptions often embedded in how this problem is framed:Handling massive output bursts does not mean pushing every byte into the UI.
Humans cannot read 50 MB/s (~500,000 lines/s at 100 bytes/line).
Streaming raw bursts into a renderer conflates storage completeness (retaining every byte for scrollback, search, and debugging) with visual presentation (painting ~50 visible rows at 15–60 Hz).
Even interactive TUI agents such as Claude Code, Ollama, and Docker CLI waste substantial CPU painting half-erased intermediate screens unless synchronized via DEC Mode 2026 (CSI ? 2026 h / CSI ? 2026 l), as documented in Ghostty's Synchronized Output guide and Rio 0.5.29's November 2026 changelog.

Fairness does not mean equal queue sharing across agents.
Giving a noisy compiler and a quiet agent waiting for a destructive-command approval equal scheduling weight degrades perceived control.
Effective responsiveness demands deliberate priority asymmetry: strict precedence for user input, cancellations, and pending decisions, paired with flow-isolated fairness only among competing data streams.

Fast cancellation feedback does not require waiting for OS process-tree exit.
Killing a busy build tree—especially processes that ignore SIGTERM, fork setsid()-detached grandchildren, or run inside WSL2—can take hundreds of milliseconds to several seconds.
Binding UI state to process exit makes Stop feel broken.
Adopting run-epoch fencing (used in Solo Terminal, March 2026) increments a monotonic epoch immediately on user click, dropping buffered stale output within one frame (≤16.7 ms) and painting "Stopping..." within ≤50 ms while OS teardown and escalation (SIGTERM → SIGKILL / cgroup.kill / TerminateJobObject) finish asynchronously.

Meaningful ordering does not require a globally merged wall-clock log.
Cross-VM wall clocks are unreliable on Windows + WSL2: WSL2's guest CLOCK_REALTIME drifts across sleep/hibernate, and user instrumentation in Docker Desktop issue #761 (Windows 11 build 26200, WSL 2.7.11, Docker Desktop 4.95.0) observed Docker's init stepping the shared WSL2 VM clock backwards by 12.43–16.53 ms roughly every 30 seconds via settimeofday().
Meaningful ordering is per-agent monotonic sequencing ((agent_id, run_epoch, seq)) plus decision-state fencing, never a global merged FIFO or cross-VM wall timestamp.WSL2 support should not rely on per-command wsl.exe wrappers or \\wsl$ file access.
Official Microsoft WSL documentation (updated Nov 2024) notes that cross-OS filesystem access in WSL2 is substantially slower than native ext4.
Benchmarks reinforce the gap: a 2026 developer blog measured 22 MB/s over cross-OS paths vs. 445–460 MB/s on native ext4; a user report in WSL Discussion #9412 saw 90 MB/s reads on WSL2 Ubuntu 24.04 vs. 3.3 GB/s on WSL1; JetBrains (Sept 2026) documented Microsoft Defender on-access scans stretching 9P file reads by tens of seconds; and multi-user traces in WSL Issue #41296 documented 19–46.7 GB Windows kernel paged/nonpaged pool leaks across heavy 9P enumeration reclaimable only by reboot.
Meanwhile, wrapping tools in wsl.exe turns SIGINT into SIGHUP on redirected pipes (WSL Issue #3766) and can leak 100%-CPU spinning threads when interop sockets close (WSL Issue #41173).

Continuous high refresh rates or high-resolution timers harm battery life without helping idle responsiveness.
In a September 2026 user bug report on Qoder Desktop, holding a 0.5 ms Windows timer resolution pinned the CPU near 170% of base clock even while idle at ~1% CPU in the system tray.
On macOS 26.3 (M1 Max), RustDesk 1.4.5 generated ~280 idle wakeups/s across 11 polling threads with zero active sessions, out-consuming VS Code, Slack, Spotify, and GitKraken combined.

## The Four-Way Tension: Responsiveness, Fairness, Resource Use, and Completeness

When a background compiler produces 50–200 MB/s while a JavaScript terminal parser like xterm.js processes 5–35 MB/s, a naive pipeline faces an unforgiving trilemma: buffer, block (backpressure), or drop.
Unbounded buffering drives memory growth, garbage collection pauses, and IPC failures—illustrated in OpenAI Codex Desktop v26.1117–26.1120 (Nov 2026), where a ~459.9 MiB queued payload tripped MessagePortMain's 512 MiB (536,870,912-byte) serialization cap alongside severe typing lag.
Dropping raw stream data compromises auditability and debugging completeness; xterm.js enforces a hardcoded 50 MB write buffer beyond which incoming bytes are silently discarded.
Propagating OS-level backpressure (pty.pause() / pty.resume()) preserves completeness and bounds memory, yet forces the external build tool to block waiting on UI parsing and creates subtle deadlock traps.
In VS Code 1.149.0 (Issue #352720), an off-by-one comparison (> vs. < at 5,000 unacknowledged characters) between AckDataBufferer and TerminalProcess froze the terminal permanently in roughly 1 out of 5,000 pauses, leaving OpenConsole.exe blocked in NtWriteFile for 13 hours even after the tab closed.

The primary way to resolve this four-way tension without slowing builds is storage-presentation decoupling: drain OS pipes continuously into sequential append-only disk files (absorbed by the OS page cache at hundreds of MB/s) while applying lossy visual conflation—skipping intermediate screen frames, never raw log bytes—on the path to the UI.
When the developer scrolls backwards or searches earlier results, the UI maintains a stable logical scroll anchor (disengaging sticky-bottom auto-scroll the moment the user scrolls up) and pages exact historical slices from disk via an in-memory sparse byte-offset index.

Fairness also carries a human-attention dimension that pure CPU scheduling cannot solve.
In a 48-participant lab experiment, Mark, Gudith, and Klocke (CHI 2008) found that interrupted knowledge workers compensated by working faster with no drop in accuracy, but paid a steep cost in stress, frustration, time pressure, and effort.
Field logging by Iqbal and Horvitz (CHI 2007) found workers spent 8–10 minutes on an email or chat alert detour plus 10–15 additional minutes before returning to focused work, with 27% of task suspensions exceeding two hours. (Note that the widely repeated "23 minutes to refocus" claim originates from a 2006 Gallup interview with Gloria Mark describing a 23 min 15 s average—25 min 26 s in her peer-reviewed 2005 field study—until workers returned to an interrupted task after performing roughly two other tasks, not the cognitive time to regain focus.) Consequently, fairness must pair sub-millisecond delivery of genuine approvals with strict attention gating so routine chatter never buries time-sensitive decisions.

## What Work Can Safely Be Avoided

Large fractions of CPU, GPU, IPC, and battery draw come from rendering or allocating work that no human will ever view:Category of Avoidable WorkWhy Naive Apps Pay for ItSafe Elimination MechanismObserved or Modeled PayoffOff-Viewport DOM & LayoutMounting 10k–100k log rows triggers style, layout, and paint on off-screen nodesHeadless viewport virtualization (e.g., TanStack Virtual) mounting only ~20–50 visible rows + small bufferIllustrative React benchmark blog: 100k rows cut from ~15,000 ms+ (500k nodes) to ~50 ms (~500 nodes)Streaming Raw Burst Bytes Over IPCForwarding 50 MB/s build logs across Electron/Tauri IPC to parse on the UI threadParse/spool in host core; deliver conflated 50-row viewport snapshots at 15–60 Hz72.8× (60 Hz) to 291.3× (15 Hz) IPC byte reduction at 50 MB/s burst (analytical model)Hidden-Tab VT & Markdown WorkRendering and syntax-highlighting background agent sessions the user is not viewingAppend raw bytes to disk; parse/render lazily on reveal (adopted in VS Code 1.145, Nov 2026)Opening an all-day session costs the same viewer RAM and load time as a 1-minute session (Solo Terminal)Mid-Redraw TUI FramesPainting intermediate cleared rows emitted by interactive CLI agentsHonor DEC Mode 2026 (BSU/ESU) by holding presentation (1 s timeout) while still parsingEliminates screen flicker and wasted GPU uploads without raw-byte bufferingANSI DOM Span ExplosionDOM renderer builds a fresh <span> on every ANSI color change per dirty rowGPU glyph atlas (@xterm/addon-webgl, 44 B/cell single instanced draw call) with onContextLoss recoveryAvoids DOM layout ceiling (<10 FPS under color floods in VS Code's 2017 evaluation)Per-Line Heap Object ChurnSplitting logs into JS string[] / ModelLine objects (40–60 B overhead/line)Piece Tree chunk buffers or append-only disk spool + sparse 64-bit byte-offset indexCuts 1M-line RAM from 238.4 MB (JS array) or 2.75 GB (24 B/cell grid) to <5 MB active (model)Fixed-Interval Idle PollingsetInterval / thread::sleep loops checking child exit, scroll state, or socketsOS event waits (kqueue EVFILT_PROC, epoll/pidfd, IOCP/Wait handles) + Chromium intensive timer throttlingCuts ~280 wakeups/s to near zero; avoids modeled 9–23% battery loss from 100–1,000 Hz wakeupsCross-OS WSL2 Directory ScansWindows host indexing or watching files across \\wsl$ over 9PRun file watchers, git status, and search inside the in-WSL helper daemon54% faster tree scan and 53% faster file reads in JetBrains' Sept 2026 benchmarksCross-Domain Patterns Worth Borrowing Outside Coding ToolsMultiplexing bursty, asymmetric producers onto tight latency budgets while keeping a human operator in control is a mature discipline across six domains outside developer tools.

Network Routers: CoDel, FQ-CoDel, and Deficit Round-RobinEarly active queue management (e.g., RED) tracked average queue length in bytes, which breaks whenever link bandwidth fluctuates—much like a laptop throttling on battery.
Kathleen Nichols and Van Jacobson's CoDel (ACM Queue, May 2012; RFC 8289, Jan 2018) replaced byte depth with sojourn time (t_dequeue - t_enqueue) monitored via a sliding-window minimum (target = 5 ms, interval = 100 ms).
Short bursts that drain below target within interval are treated as good queues and passed untouched; persistent standing queues (bad queues / bufferbloat) trigger adaptive shedding—which in a coding-agent UI translates to switching that agent's viewer from incremental deltas to coarser conflated snapshots while disk capture remains lossless.To keep one verbose compiler from starving quiet agents, FQ-CoDel (RFC 8290, Jan 2018) combines per-flow CoDel with Deficit Round-Robin (DRR; Shreedhar & Varghese, WUCS-94-17 1994; ACM SIGCOMM 1995; IEEE/ACM Trans.
Netw. 1996).
DRR achieves near-perfect throughput fairness in strictly O(1) work per chunk using a fixed byte quantum (e.g., 16 KiB) per round, while FQ-CoDel routes sparse, low-rate flows (quiet agents, state transitions) through a new_flows queue serviced ahead of backlogged bulk producers on old_flows.Real-Time Audio Engines: Deadline IsolationIn Real-Time Audio Programming 101: Time Waits for Nothing (July 2011), Ross Bencina captured the governing rule for latency-critical UI loops: "If you don't know how long it will take, don't do it".
Algorithms tuned for average-case throughput produce rare tail stalls that ruin perceived continuity.
Audio engines protect 1–5 ms deadlines by forbidding four operations on the deadline thread: blocking mutexes (which risk priority inversion if a lower-priority holder is preempted), dynamic heap allocation or GC triggers, synchronous file/network/OS calls, and unbounded loops.
Cross-thread handoffs use pre-allocated, lock-free SPSC ring buffers and asynchronous command pipes that ship operations to thread-local state rather than sharing locked objects across cores.

Financial Exchanges and Market Data Feeds: Conflation and Disruptor BatchingHigh-throughput trading engines contribute two directly reusable patterns.
First, the LMAX Disruptor (Thompson, Farley, Barker, Gee & Stewart, May 2011) eliminates bounded-queue lock contention—which turned 500M counter increments on a 2.4 GHz Intel Westmere EP from 300 ms single-threaded into 224,000 ms across two lock-contending threads—by pairing a pre-allocated ring buffer with cache-line-padded sequence counters and consumer-driven batching.
When a consumer falls behind during a burst, it drains all accumulated slots in a single batch, reducing per-item overhead precisely when load spikes (delivering ~8× throughput and three orders of magnitude lower mean latency—sub-50 ns—than queue pipelines in LMAX's 2011 benchmarks).
Second, conflated market-data feeds such as CME MDP 3.0 (50 ms conflated TCP), B3 UMDF (300 ms conflated), and Kalshi's WebSocket Orderbook Protocol (opt-in 100 ms or 1,000 ms conflation) collapse all intermediate changes within a window into one net delta per mutated row/level and drop canceling updates.
Crucially, own-order updates and full snapshots bypass the conflation timer, and any receiver detecting a sequence gap recovers via an atomic Snapshot Full Refresh instead of replaying a stale queue.

Industrial Control Rooms: ISA-18.2 and EEMUA 191 Alarm RationalizationSupervising concurrent coding agents reproduces the human-factors problem of industrial control rooms: alarm floods.
Standards ANSI/ISA-18.2 (2009/2016), IEC 62682 (Ed. 2.0, Dec 2022), and EEMUA Publication 191 (Ed. 3 2013; Ed. 4 Nov 2024) reserve the term alarm exclusively for abnormal conditions demanding a timely operator response—excluding routine status updates.
Process-industry benchmarks per operator position target ~1 alarm per 10 minutes (~6/hour; max manageable ~12/hour) in steady state, define >10 alarms in 10 minutes as an alarm flood (target <1% of operating time in flood), cap standing/stale alarms at <5–10, target zero chattering alarms (>3 cycles/min), and aim for a priority mix near 80% low / 15% medium / 5% high (HSE 2000; IChemE Safety Centre 2021).
Four ISA-18.2 controls transfer cleanly to agent UIs: on-delay/off-delay debouncing to filter transient sub-second waits, first-up / root-cause grouping to collapse cascading prompts from one failing dependency into a single decision card, timed shelving with an audit log so developers can snooze a noisy agent without silently losing approvals, and state-based suppression muting informational toasts while the developer actively types.

Forensic Log Viewers, Observability Pipelines, SQLite WAL, and Game EnginesLog shippers such as Vector and Fluent Bit isolate fast producers from slow sinks using bounded memory chunks (~2 MB in Fluent Bit) backed by disk buffers with explicit block, drop_newest, or ring-buffer (memrb) overflow policies.
Dedicated gigabyte log viewers (lnav, klogg, Umbrix) keep raw bytes completely off the language heap: they append to disk, build a background sparse 64-bit byte-offset index (storing the offset of every 256th or 1,000th newline), rely on mmap / MapViewOfFile so the OS page cache loads hot scroll pages and discards clean pages instantly under memory pressure without swapping, and scan raw bytes with SIMD regex engines.
For structured agent turns, pending decisions, and search metadata, SQLite WAL mode (journal_mode=WAL, synchronous=NORMAL, busy_timeout=5000) lets unlimited UI snapshot readers run concurrently alongside one serialized background writer—provided the database never lives on a network/9P filesystem (where -shm shared memory fails) and long-running read cursors are closed promptly to prevent checkpoint starvation.
Finally, game-engine frame management contributes thermal headroom discipline: Unity's mobile/laptop optimization guide recommends staying within ~65% of the frame budget (~11 ms at 60 Hz, ~5.4 ms at 120 Hz) to allow silicon cooldown, while Zed's GPUI team (Feb 2024) showed that blocking the CPU on command_buffer.wait_until_completed() or wait_until_scheduled() caps frame rate at 60 FPS even when CPU work takes <4 ms, making asynchronous triple-buffered command pools essential on 120 Hz panels.

Notice the architectural implication of those two modeled gaps: even the most memory-efficient native terminal grids (Ghostty at 8 B/cell uncompacted or ~3.5× cold-compacted; Windows Terminal at ~4 B/cell before RLE attributes) still allocate hundreds of megabytes when retaining 100,000 lines across 10 agents, whereas append-only disk spooling keeps resident memory flat regardless of session duration.
Meanwhile, isolating a strict-priority control plane caps decision queueing to a single 16 KiB non-preemptible chunk (0.78 ms at 20 MB/s), preventing a 10 MB build spike from delaying approvals by half a second.

## Comparing Five Substantially Different Architectures

Because team skills, memory budgets, and cross-platform QA capacity vary widely, five genuinely distinct architectures merit direct comparison.
The schematic below outlines the recommended hybrid core—combining Control/Data Plane Separation (Approach 2) with a Uniform Local + In-WSL2 Host Daemon (Approach 5)—before contrasting all five designs starting with the simplest credible option.

Approach 1 (Simplest Credible Baseline): Electron/WebView + ptyHost + Batching + Watermark Flow ControlModeled on VS Code's ptyHost architecture (introduced v1.54.0) and lightweight multi-pane tools like Splitnest, this design spawns child PTYs inside an isolated Electron utilityProcess that batches output (e.g., 4 ms or 64 KiB) before forwarding it to the renderer.
The renderer uses xterm.js with @xterm/addon-webgl (falling back to DOM) for terminal tabs, a headless virtualizer (TanStack Virtual) for structured logs, and watermark backpressure (pause() above 512 KB unacknowledged, resume() below 128 KB).

This approach works well for 1–4 concurrent agents with moderate bursts (<10 MB/s) and JavaScript/TypeScript-only teams needing identical Chromium rendering across all three OSes.
It breaks down under sustained multi-agent bursts for four concrete reasons.
First, pty.pause() throttles the underlying compiler to xterm.js's 5–35 MB/s parser speed, and custom ACK accounting is fragile—as shown by VS Code 1.149.0's permanent freeze bug and xterm.js's flow-control guide warning that mismatched ACK conditions stall streams indefinitely.
Second, switching between long-lived sessions forces escape-sequence serialization and replay into xterm.js, causing flashing and memory bloat—the exact bottleneck that led Solo Terminal (March 2026) to replace xterm.js with a Rust core (cutting 5,303 lines in its vendor write-up).
Third, laptop sleep/wake events can trigger WebGL onContextLoss, silently reverting xterm.js 6.0 (which removed the 2D canvas addon) to its DOM renderer where ANSI-colored agent logs cause span explosion.
Fourth, without an in-WSL daemon, it inherits wsl.exe signal distortion and 9P bottlenecks.

Approach 2: Strict Control/Data Plane Split + Disk-Spool Pull Core (Thin Electron or Tauri UI)A native Rust core—running either inside a Tauri v2 backend via raw-byte tauri::ipc::Channel or as a sidecar daemon under Electron over binary sockets / MessagePortMain—owns all PTYs, subprocess trees, headless VT state, and append-only disk spools.
Drawing from Solo Terminal's Rust core (March 2026), Kalshi's conflated protocol, and forensic log viewers, the core never blocks on UI rendering.
Raw output drains continuously to disk (with a sparse 256-line byte index) and updates headless VT grids in the core.
A strict-priority Control Plane handles typing, approvals, and epoch-fenced cancellations, while a credit-bounded, conflated Data Plane (e.g., max 8 messages or 1 MiB in flight per viewer, coalesced to 15–60 Hz) drops lagged intermediate patches and sends one fresh viewport snapshot instead.

This design scales comfortably to 5–50+ concurrent sessions and multi-gigabyte build logs with O(1) tab switching (new viewers receive only a ~400-line tail and page older lines on demand), deterministic <50 ms cancellation acknowledgement, and <5 MB modeled active RAM for 1M spooled lines.
Its trade-off is maintaining a dual-language seam (Rust core + web UI) and protocol versioning.
Choosing Tauri v2 minimizes footprint—a July 2025 single-run MacBook Pro comparison by Hopp measured 172 MB RAM / 8.6 MiB bundle for six Tauri windows vs. 409 MB RAM / 244 MiB bundle for Electron (though Linux AppImages expand to 70 MB+)—but requires continuous QA across WebView2 (Windows), WKWebView (macOS), and WebKitGTK (Linux), which diverge on CSS (backdrop-filter, scrollbars), JS APIs (Intl.Segmenter), and Linux GPU behavior.
Pairing the Rust core with Electron eliminates cross-engine UI divergence in exchange for ~150–250 MB higher baseline idle RAM.

Approach 3: Pure Native GPU-Immediate UI (Rust/GPUI or C++/Qt Scene Graph)Removing the browser engine and IPC boundary completely—as in Zed's GPUI (moved to a standalone Apache 2.0 repository in December 2026), Ghostty, or a C++/Qt Quick scene-graph app—places input handling, state snapshots, and GPU glyph-atlas rendering in one native binary.
PTY-vs-renderer contention is mitigated via Ghostty's io-gather + io-reader calling yieldToDemand() (yielding up to 1 ms at 64 KiB batch boundaries while copying only dirty raw cells under lock), Alacritty's FairMutex lease, or Windows Terminal's til::ticket_lock.

This approach excels when sub-10 ms typing feel and 120 Hz scrolling are primary product differentiators and the team already builds native Rust/C++ UIs.
It breaks down on engineering velocity and graphics-driver surface area: an open-source engineering feasibility assessment (2code issue #145) estimated 13–21 weeks simply to achieve parity on a native wgpu terminal widget (rendering, IME, selection, clipboard, multi-tab)—before building rich diff viewers, Markdown/Mermaid previews, and screen-reader accessibility.
Native GPU engines also encounter raw driver defects: Windows Terminal's AtlasEngine hit an NVIDIA G-SYNC bug dropping the entire desktop to 1 FPS when idle (Issue #12349), climbed past 1 GB of Shared GPU memory across 7–12 tabs on Intel UHD730/Iris Xe (Issue #9999), and hit 40–80% CPU on GPU-less RDP VMs until a Direct2D fallback was implemented (Issue #13079).
Equally important, native UI does not eliminate the need for an in-WSL daemon.

Approach 4: Per-Agent Process-Isolated Micro-Frontends + FQ-CoDel BrokerAssigning each agent workspace a dedicated renderer or utilityProcess connected via MessagePortMain maximizes crash and parser fault isolation when handling untrusted extensions or pathological output.
However, it scales poorly in RAM and battery on ordinary 16 GB laptops: Chromium renderers carry heavy per-process overhead, multiple independent loops multiply idle wakeups, and lifecycle bugs become severe—as seen in Cursor 3.17.21 (April 2026), where closed multi-root windows stranded orphaned extension hosts at 100% CPU holding up to 4.2 GB heap each, pushing a 24 GB MacBook to 22.8 GB of swap.

Approach 5: Uniform Local/WSL2 Multiplexer Daemon + Thin Client ("Remote-First Local")Modeled on VS Code Remote - WSL, WezTerm's wezterm-mux-server, and JetBrains' IJent (2026.2+), every execution target—native Windows, macOS, Linux, and each WSL2 distro—runs the same lightweight native daemon speaking one binary protocol over Unix domain sockets, Windows Named Pipes, or Hyper-V sockets (AF_VSOCK).
This removes WSL2 special-casing, lets long-running agents survive UI crashes or reloads without losing state, and supports multi-window inspection seamlessly.
Its operational cost lies in daemon lifecycle management: handling version skew during auto-updates, per-user socket authentication, clean shutdown of idle daemons, and automatic recovery from WSL2 hvsocket wedges after Windows Modern Standby.

## Recommended Synthesis and Independently Reusable Building Blocks

For most teams shipping a cross-platform AI coding-agent app, combining Approach 2 (Control/Data Split + Disk-Spool Pull Core) with Approach 5 (Uniform Local + In-WSL2 Rust Daemon) delivers the strongest balance of tail responsiveness, WSL2 fidelity, and UI iteration speed.
Keeping the frontend (Electron for guaranteed Chromium predictability, or Tauri v2 if <120 MB idle RAM is mandatory and multi-WebView QA is staffed) as a thin projection over the Rust daemon also preserves the option to swap in a native GPU shell later without rewriting scheduling, storage, or process supervision.

Even a team starting with Approach 1 (Simplest Credible Baseline) can adopt seven mechanisms independently from Day 1:Run-epoch fencing: Increment an epoch on Stop to drop stale queued output within one frame and paint "Stopping..." in <50 ms while OS cleanup runs asynchronously.

Physical Control vs.
Data IPC split: Route user keystrokes, cancellations, and pending decisions over a separate channel/port that never queues behind bulk logs.Append-only disk spool + 256-line sparse offset index: Replace in-memory line arrays and huge scrollback buffers with off-heap disk files and sticky-bottom/anchored scroll math.FQ-CoDel sparse-flow scheduling + 16 KiB DRR quantum: Isolate quiet agents from bursty builders in O(1) work per chunk.DEC Mode 2026 synchronized output (1 s timeout): Hold visual presentation during TUI redraws without halting byte parsing.ISA-18.2 decision rationalization: Separate status notifications from approvals, debounce transients, group root-cause cascades, and track >10/10 min flood rates.Zero-polling event-driven idle: Replace background polling timers with OS event waits and honor OS QoS (EcoQoS, Apple QoS/App Nap, NSSupportsAutomaticGraphicsSwitching).Cross-Platform Execution, WSL2, Process Teardown, and Battery RealitiesA multi-agent desktop client sits directly on OS kernel boundaries—pipes, process trees, Hyper-V sockets, and power schedulers—that diverge sharply across Windows, WSL2, macOS, and Linux.

Continuous Off-Thread Pipe DrainingOS pipe and PTY buffers fill in fractions of a frame under build floods.
Linux pipes default to 16 pages (64 KiB, expandable via fcntl(F_SETPIPE_SZ) up to 1 MiB unprivileged within pipe-user-pages-soft = 16384); macOS XNU pipes start at 16 KiB (PIPE_SIZE) and expand to 64 KiB (BIG_PIPE_SIZE); Windows CreatePipe hints default near 4 KiB unless a larger buffer (e.g., 256 KiB) is requested.
Analytical fill-time calculations demonstrate why UI-thread reads stall child tools:OS Pipe / PTY Buffer SizeTime to Fill at 1 MB/sTime to Fill at 10 MB/sTime to Fill at 50 MB/sTime to Fill at 200 MB/sPOSIX PTY / Windows Default Pipe (4 KiB)3.91 ms0.39 ms0.08 ms0.02 msmacOS XNU Default Pipe (16 KiB)15.62 ms1.56 ms0.31 ms0.08 msLinux Default / macOS BIG_PIPE_SIZE (64 KiB)62.50 ms6.25 ms1.25 ms0.31 msTuned ConPTY Pipe (256 KiB)250.00 ms25.00 ms5.00 ms1.25 msLinux F_SETPIPE_SZ Unprivileged Max (1 MiB)1,000.00 ms100.00 ms20.00 ms5.00 msAt 50 MB/s, a 64 KiB Linux or macOS pipe fills in 1.25 ms.
Dedicated non-blocking I/O drainer threads reading 64 KiB blocks directly into bounded ring buffers and append-only spool files ensure child processes run at native speed even when the UI is busy or minimized.

## Cross-Platform Process-Tree Cancellation Without Orphans or Deadlocks

Stopping a busy coding operation reliably—without stranding orphaned grandchildren from npm, cargo, or pytest or deadlocking the host—requires platform-specific kernel primitives while accounting for macOS's weaker process-tree containment:PlatformGraceful Stop SignalHard Process-Tree TerminationCritical Platform Traps & MitigationsWindows (Native)GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, pgid) on CREATE_NEW_PROCESS_GROUPJob Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE + TerminateJobObject, nestable since Win 8)(1) CTRL_C_EVENT ignores nonzero pgid—use CTRL_BREAK_EVENT or write 0x03 into ConPTY. (2) Before Win11 24H2 (build 26100), calling ClosePseudoConsole on the output-reader thread deadlocks unless the output pipe is closed first or drained on another thread. (3) Sideload NuGet Microsoft.Windows.Console.ConPTY 1.22+ (conpty.dll + OpenConsole.exe) because Microsoft does not service inbox Win10/11 ConPTY with passthrough/perf fixes.

Linux (Native & Inside WSL2)killpg(-pgid, SIGTERM) + race-free pidfd_send_signalcgroup v2 cgroup.kill (Linux 5.14+, May 2021) + PR_SET_CHILD_SUBREAPER (Linux 3.4+)(1) Grandchildren calling setsid() escape killpg(); per-task cgroup v2 cgroup.kill closes this escape. (2) Fatal trap: PR_SET_PDEATHSIG tracks the spawning OS thread, not the parent process—spawning from a short-lived worker thread kills the child within ~10 ms (outage in hermes-webui v0.51.43).
Spawn only from a dedicated persistent supervisor thread.macOSsetsid() + killpg(-pgid, SIGTERM)killpg(-pgid, SIGKILL) + libproc descendant sweep + inherited pipe-EOF watchdogmacOS lacks both cgroup.kill and PR_SET_CHILD_SUBREAPER; descendants calling setsid() escape killpg().
Pass an inherited pipe FD to managed helpers so parent death delivers immediate EOF.WSL2 (from Windows Host)RPC Cancel(task_id) to in-WSL daemon → Linux SIGTERM/killpgIn-WSL daemon executes Linux cgroup.kill / SIGKILLNever rely on killing wsl.exe or Windows Ctrl+C over redirected pipes (sends SIGHUP instead of SIGINT and orphans Linux children).
Use one persistent AF_VSOCK daemon per active distro.

## WSL2 Transport and Battery Power: Empirical Pitfalls

Two platform failure modes routinely degrade real-world developer laptops even when synthetic desktop benchmarks look clean: cross-OS WSL2 9P/networking friction and invisible background timer wakeups.

Two caveats sharpen interpretation of these datasets.
In JetBrains' vendor benchmark (IntelliJ IDEA 263.SNAPSHOT, spring-framework with 8,191 files), small repositories with few files showed no measurable speed difference between 9P and IJent—meaning the in-WSL daemon pays off dramatically on real multi-package workspaces and symlink-heavy trees (pnpm, Python venvs), where 9P breaks symlink traversal and triggers Defender delays.
In the battery projection, the underlying package-power deltas originate from Nicholas Nethercote's August 2015 Mozilla study on Intel Haswell MacBooks (MacBook Pro i7-4960HQ and MacBook Air i5-4250U, where 1 kHz wakeups added +0.86 W on the low-power Air vs. +2.93 W on the quad-core Pro).
While newer Apple Silicon and modern x86 CPUs have different absolute watt curves, the physical penalty of preventing deep package C-states persists, making the 70 Wh runtime drop an instructive upper-bound illustration that must be re-measured on current target laptops.

For the WSL2 transport layer, avoid AF_UNIX (unsupported across the WSL2 VM boundary) and treat WSL2 mirrored networking (networkingMode=mirrored) only as a fallback.
Although a 2026 developer benchmark reported mirrored loopback reaching ~18–22 Gbps vs. ~8 Gbps under NAT, production bug reports show silent fallbacks to networkingMode=None (0x8007054f) when Windows dynamic TCP port ranges or proxies conflict (WSL Issue #13454), broken host-to-WSL localhost on certain builds, and SRUM attribution proliferation (94,441 IDs stalling Windows Settings at 3.4 GiB RAM in WSL Issue #42540).
Hyper-V sockets (AF_HYPERV / AF_VSOCK) bypass IP/VPN routing and WFP filters, require no administrator rights when locating the VM GUID via wsl.exe -- wslinfo --vm-id, and reached 10.2 Gbit/s in a developer harness (2 GiB / 2 vCPU guest, hyperbutler) when the Linux guest listens and the Windows host dials (versus 2.7 Gbit/s in reverse).
Pair AF_VSOCK with a heartbeat watchdog and reconnect ladder because WSL 2.9.3 exhibited a Modern Standby accept4 (errno 110) wedge (patched in PR #41252 / WSL 2.9.8 pre-release).
Recommend keeping WSL2 repos on native ext4 (~/) and enabling autoMemoryReclaim=gradual in .wslconfig so cached Linux pages return to Windows.To protect battery life and interactive latency on laptops sharing CPU cores with builds, integrate directly with each OS power scheduler rather than fighting it.
On macOS (Apple Silicon AMP), assign explicit Quality of Service (QoS) classes: User Interactive for UI/input, User Initiated for cancellations and tab switches, Utility for stream management, and Background for log indexing and compaction.
Empirical tests by Howard Oakley (May 2025; June 2026) showed macOS strictly confines Background QoS threads to E-cores (never spilling onto idle P-cores) and consumed over 11× less total energy on a file-compression test (38 J at 255 mW over 150 s on 4 E-cores vs. 428 J at 51 W over 8.4 s on 10 P-cores).
Follow Apple's energy guidance by staying at Utility/Background QoS ≥90% of inactive time, releasing power assertions so App Nap engages when occluded, setting NSSupportsAutomaticGraphicsSwitching to true in Info.plist, and selecting an isLowPower MTLDevice inside an autoreleasepool so dual-GPU Intel Macs never wake the discrete GPU.
On Windows 11+, place indexing and idle helper workers into EcoQoS (PROCESS_POWER_THROTTLING_EXECUTION_SPEED via SetProcessInformation) and never hold timeBeginPeriod(1) while idle: although Windows 10 version 2004 (April 2020) narrowed cross-process timer disruption, sub-millisecond timer requests still elevate power and can pin turbo clocks.
On Linux, rely on the EEVDF scheduler (default since Linux 6.6) so short-slice UI threads preempt CPU-bound compilers fairly, constrain agent builds in cgroup v2 (cpu.weight / cpu.max), and register epolled Pressure Stall Information (PSI) triggers (Linux 5.2+, e.g., some 100000 1000000 on cpu.pressure and memory.pressure) to pause discretionary indexing and throttle viewport refresh from 60 Hz to 15–30 Hz whenever host builds saturate CPU or RAM.

## Distinguishing Slow External Tools from Product-Introduced Delays

When a developer reports sluggishness during a heavy build, guessing whether the compiler, WSL2, or the desktop UI is at fault routinely misdirects engineering effort.
Reliable attribution requires decomposing every interaction into five domain-local, monotonic spans—never subtracting timestamps across the Windows/WSL2 VM boundary because of guest clock drift and backward steps:OS Input & Scheduler Dispatch (T_os_sched): Time from event arrival until the UI thread executes on a CPU core, captured via Linux eBPF runqlat, Windows UIforETW / WPA (CPU Usage (Precise) + Win32k MsgCheck Delay), and macOS Instruments System Trace.

Product UI Thread & Render Pipeline (T_app_ui): Event-loop lag, handler time, forced layout, and GPU commit/present delay, captured via Node/Electron monitorEventLoopDelay({ resolution: 20 }) (native C++ libuv timer with negligible JS overhead), Chromium Long Animation Frames (long-animation-frame) exposing blockingDuration, forcedStyleAndLayoutDuration, and script sourceURL, and Apple os_signpost / Hitches intervals.

Product Queue & Parser Sojourn (T_app_queue): Monotonic delta inside the host daemon from OS pipe read (t_read_os) to snapshot/message ready (t_ready_for_ui), mirroring CoDel's sojourn estimator.

Host ↔ WSL2 Transport RTT (T_transport): Periodic synthetic 64-byte Control-Plane echo ping over AF_VSOCK during bursts to measure VM-bridge latency independently of tool workloads.

External Tool Execution & Host Saturation (T_ext_tool): Local monotonic latency from stdin write / spawn to first stdout byte or process exit, combined with Linux eBPF offcputime / off-wake flame graphs and /proc/pressure/{cpu,memory,io} PSI some/full deltas to separate tool I/O waits from host resource exhaustion.

Observed Telemetry SignatureTrue Bottleneck DomainConcrete Diagnostic Confirmation & FixHigh UI latency + modest aggregate CPU% (e.g., 25% on 4 cores) + high monitorEventLoopDelay p99 (>50 ms) or LoAF blockingDurationProduct UI / Main ThreadSynchronous JS stall (JSON parse, regex, large IPC clone, DOM span explosion).
Inspect LoAF scripts[].sourceURL or CPU flame graph.

Normal monitorEventLoopDelay (<10 ms) + high T_app_queue sojourn on Control Plane or quiet agentsProduct IPC / Broker ArchitectureHead-of-line blocking behind burst logs or terminal mutex starvation.
Separate Control Plane and apply DRR / yieldToDemand.

Normal T_app_ui & T_app_queue + high T_os_sched (runqlat / ETW Ready-to-Run) + elevated Linux psi.cpu.some or psi.memory.someHost Machine Contention (Builds / Swap)External compiler saturating cores or triggering swap/thermal throttling.
Demote background helpers via EcoQoS / cgroup cpu.weight / PSI shedding.

Normal T_app_ui + high T_transport RTT or offcputime blocked in vfs_read / 9P + Windows FMfn kernel pool growthWSL2 Boundary / 9P / Microsoft DefenderFile I/O crossing /mnt/c or \\wsl$, or wsl.exe relay contention.
Move repo to native ext4 and route through the in-WSL AF_VSOCK daemon.

Normal T_app_ui, T_app_queue, T_transport, T_os_sched + high T_ext_tool (offcputime in network/LLM wait or single-threaded build)Slow External Tool / LLM APIProduct is healthy.
Surface non-blocking progress feedback (>1 s / >10 s thresholds) and keep Cancel armed.

Lag appears only after laptop sleep/wake + low CPU + WebGL onContextLoss event or accept4 errno 110Platform Power-Transition RegressionSilent WebGL-to-DOM fallback or WSL2 hvsocket wedge.
Reinitialize WebGL on wake and reconnect AF_VSOCK automatically.

## Reproducible Workload, Measurement Method, and Budget Derivation

As vtebench's own README cautions, PTY-read throughput benchmarks alone cannot evaluate interactive responsiveness because they omit frame pacing, input latency, cancellation, and multi-agent contention.
A reproducible evaluation must exercise all four operating regimes—quiet idle, asymmetric bursts, task switching, and sustained contention—across real laptops.

## Test Environment Matrix and Deterministic 8-Agent Cast

Run the 30-minute scripted harness on four baseline targets, repeating laptop runs in two power states (cool AC power, and on battery <30% after 10 minutes of thermal warm-up, reflecting Dan Luu's observation that thermal throttling and low battery push tail latencies into hundreds of milliseconds): (1) Windows 11 native (ordinary 16 GB laptop, 60 Hz; test both 24H2+ and a pre-24H2 control for ClosePseudoConsole); (2) Windows 11 + WSL2 Ubuntu 24.04 on native ext4 (~/) plus a /mnt/c control to verify 9P bottleneck detection; (3) macOS Apple Silicon (base M-series 16 GB laptop, 60 Hz and 120 Hz ProMotion); and (4) Linux (kernel 6.6+ EEVDF, cgroup v2, Wayland/X11) ordinary 16 GB laptop plus a software-GL/VM check.

Replace nondeterministic live LLM calls with a seed-locked synthetic harness driving 8 concurrent agent processes alongside an automated user driver:Synthetic RoleCountDeterministic Behavior & Stress PurposeAgent 1 (Build Flood + TUI Redraw)1Emits 100-byte ANSI-colored lines (6 color transitions/line to stress DOM span creation) in three 5-second bursts at 50 MB/s separated by 15 s lulls, followed by a 60 s 20-row in-place TUI redraw loop at 60 Hz (tested with and without DEC Mode 2026).

Agent 2 (Time-Sensitive Decisions)1Injects 12 approval prompts (5 s synthetic SLA) triggered 500 ms into Agent 1's 50 MB/s bursts, plus one 60 s alarm-flood upset (15 cascading prompts across 5 agents) to validate ISA-18.2 grouping/debouncing.

Agents 3–8 (Quiet Workers)6Emit 5 lines/s (500 B/s each) tagged with monotonic sequence IDs to measure data-plane starvation and ordering preservation.

Automated User Driver1Types continuously into the composer at 10.3 chars/s (matching Dan Luu's & Typometer's cadence), executes smooth backward wheel scrolls across 100k historical lines, switches tabs, and triggers Stop / Ctrl+C.Five-Phase Execution Protocol (30 Minutes)Phase 1 — Quiet Idle Baseline (Min 0–5): Open all 8 agent tabs with zero output (2.5 min focused, 2.5 min minimized/occluded).
Record steady-state RSS, idle wakeups/s, OS timer resolution, dGPU dormancy, and App Nap / EcoQoS activation.

Phase 2 — Asymmetric Bursts + Concurrent Typing & Decisions (Min 5–10): Run Agents 1–8 concurrently while the user driver types continuously into the composer and scrolls backwards through prior output.
Verify zero missed keystrokes, zero scroll-anchor jumps, <100 ms decision surfacing, and ISA-18.2 flood suppression.

Phase 3 — Rapid Task Switching & Cold Reattach (Min 10–15): With 100,000 lines per agent (1M lines total including scrollback), script 100 tab switches (every 3 s), jump to line 50,000, run a full-history regex search, and return to live tail.
Measure switch-to-paint tail latency and memory retention.

Phase 4 — Busy Cancellation & Orphan-Escape Torture (Min 15–20): Mid-50 MB/s flood, trigger 20 Stop / Ctrl+C trials across four target classes: polite SIGTERM handler, SIGTERM-ignoring busy loop, wrapper spawning a setsid()-detached grandchild writing stdout, and a WSL2 nested build tree.
Measure UI ack time, stale-output quiescence, OS tree exit time, and leaked PIDs/handles.

Phase 5 — Sustained Contended Soak & Sleep/Wake (Min 20–30; plus optional 4-hour soak): Run repeating 10 MB/s bursts alongside a real local compiler (cargo build pinned to 50% of cores) for genuine CPU/thermal contention.
Trigger one OS sleep/resume cycle at Minute 25 to surface WebGL context-loss DOM fallback, WSL2 hvsocket wedges, and WSL2 clock drift.

## Metrics, Instrumentation, and Telemetry Blind Spots

Metric CategoryPrimary Quantities (Report Always)Cross-Platform Collection ToolsTelemetry Blind Spots to Guard AgainstTail Latency & Frame PacingKeystroke-to-pixel & click-to-paint p50, p95, p99, p99.9, max; 1% Low FPS; Hitch Time Ratio (ms/s); LoAF count (>50 ms)Typometer / high-speed screen capture or photodiode; Event Timing INP + LoAF API; os_signpost; UIforETWINP excludes scrolling; Long Tasks misses layout/render stalls; software screen-capture misses keyboard scan + LCD panel lag (~30–50 ms).

Memory & Kernel FootprintProcess-tree RSS / Private Working Set; Shared GPU VRAM; vmmemWSL; Windows Kernel Paged/Nonpaged Pool; SQLite -wal bytesOS process stats; Windows PoolMon; macOS vmmap/Instruments; Linux /proc/pid/smaps_rollupTracking only V8 Heap hides native buffers, WebGL atlases, and RSS leaks; ignoring Windows kernel pool misses 9P leaks (19–46.7 GB).CPU, Wakeups & Battery PowerPer-core max CPU%; Idle wakeups/s; OS timer resolution; Package Watts & total battery drain (Wh / %/hr)Linux /sys/class/powercap/intel-rapl (package only) + PSI; Windows powercfg /energy & /srumutil; macOS powermetrics + battery drainAggregate CPU hides single-core saturation; macOS Energy Impact collapses non-monotonically at ≥80 kHz and powermetrics sees only 26–45% of whole-Mac power (vendor study); RAPL double-counts if domains are summed.

Fairness & Missed DecisionsDecision time-to-visible (p99); Missed-SLA decision %; Quiet-agent max staleness (ms); % time in ISA-18.2 alarm flood (>10/10 min)Monotonic sequence logs in host daemon + UI paint timestampsA decision delivered in 5 ms is still missed if scrolled out of view or buried under low-priority toasts.User-Perceived ControlBehavioral: duplicate-click/cancel rate, scroll-anchor jump count, post-Cancel stale frames.
Subjective: perceived control, frustration & effort ratingsAutomated UI telemetry counters + 10-user blinded A/B study (NASA-TLX / UEQ control items)Lab benchmarks without human ratings miss stress/effort inflation (Mark et al. 2008 showed speed held steady while stress jumped).

## Deriving Budgets and Adaptive Concurrency Limits from Evidence

Performance budgets should be derived quantitatively by subtracting the unrecoverable hardware and OS pipeline floor from empirical human perception limits:$$\text{App Budget}_{\text{p99}} = T_{\text{human threshold}} - T_{\text{HW+OS floor}}$$In Dan Luu's December 2017 high-speed camera measurements, modern keyboards added 18–30 ms of scan and debounce delay (100–167 Hz), while OS compositor triple buffering (~2–2.5 frames) and LCD pixel response pushed total keystroke-to-photon baselines to 50–80 ms on high-refresh or tuned desktops and 100–200 ms on ordinary 60 Hz laptops (e.g., 100 ms on a 2014 MacBook Pro, 110–150 ms on an X1 Carbon, 200 ms on a 2017 Windows desktop).
Using conservative representative hardware+OS floors of ~50 ms on an ordinary 60 Hz laptop and ~30 ms on a modern 120 Hz laptop exposes how little internal headroom remains for application code—while warning that older high-lag 60 Hz Windows hardware leaves virtually zero margin for a 60 ms end-to-end target.

Because no concurrency limit has been pre-selected, derive concurrency bounds dynamically along two separate axes rather than picking one static agent cap:Machine-Execution Concurrency (Adaptive Compute Slots): Keep logical agent sessions high (dozens waiting on network/LLM APIs cost <10 MB RAM each once spooled to disk), but gate concurrent local heavy builds/tests dynamically based on available performance cores (e.g., max(1, floor(P_cores * 0.5)) on battery, scaling up on AC) and live OS saturation signals—throttling new build spawns whenever Linux PSI (cpu.some / memory.some), macOS thermal state (serious/critical), or Windows runqlat / Ready-to-Run queues cross stall thresholds.Human-Attention Concurrency (Decision-Rate Cap): Bound the number of concurrent agents permitted to generate unbatched human-approval prompts against ISA-18.2 / EEMUA 191 (>10 prompts per 10 minutes = flood).
For example, if each interactive agent requests approval roughly once every 3 minutes, running more than 3 approval-gated agents simultaneously pushes a single developer into an alarm flood unless additional agents run in auto-approved read-only sandboxes or route prompts into batched review queues.

Combining the subtracted latency budgets, attention thresholds, and laptop power bounds yields an initial validation baseline:Operation / ResourceRecommended App-Internal Budget (Target / Ceiling)Human or System Evidence BasisComposer Typing Echop95 ≤16.7 ms / p99 ≤50 ms (app-internal)Keeps total latency near 60–70 ms p95 (2017 mouse JND study: 54 ms median / 65 ms mean) and <100 ms p99 (Nielsen 1993) on a 60 Hz laptop.

Backward Scroll & Frame PacingFrame work ≤65% of refresh (≤11 ms @ 60 Hz, ≤5.4 ms @ 120 Hz); Hitch Time Ratio <5 ms/s (ceiling <10 ms/s); 0 anchor jumpsUnity thermal headroom guideline; Apple hitch model & secondary WWDC thresholds; TanStack scroll-anchor contract.

Task Switch & Cancel UI Ackp95 ≤50 ms / p99 ≤100 ms / p99.9 ≤200 ms; stale output quiescence ≤1 frame (16.7 ms)Preserves direct feel (100 ms), meets W3C INP Good (≤200 ms), avoids Apple Microhang (>250 ms), enforces epoch fencing.

Pending Decision SurfacingSystem delivery p99 ≤100 ms; 0% missed SLA; <1% time in flood (>10 decisions/10 min)Strict-priority Control Plane (0.78 ms model); ISA-18.2 / EEMUA 191 human overload limit.OS Process-Tree Hard StopSignal dispatch ≤15 ms; graceful window 1.5–3.0 s (plus instant Force Stop); 0 leaked PIDsBounded inside Nielsen's 1–10 s continuity band and Shneiderman (1984) ~2 s expectation.

Idle Battery & Memory (8–10 Open Tabs)<5 idle wakeups/s (ceiling <20); 0 ms timer override; ≥90% Utility/Background QoS when inactive; ≤250 MB RSS (Electron) or ≤120 MB (Tauri) + <10 MB per inactive spooled agentAvoids wakeup-driven battery loss, aligns with Apple Energy Guide, and stays well clear of 16 GB laptop swap pressure.

Evidence Boundaries: Observed Results vs.
Predictions, Conflicting Evidence, and Untested GapsObserved Empirical Findings vs.
Analytical ModelsEverything cited in this report falls strictly into one of two epistemic tiers.
Directly observed empirical findings include Dan Luu's keystroke-to-photon hardware floors (30–200 ms, Dec 2017) and terminal flood/cancellation tests (July 2017); VS Code's Piece Tree memory savings (v1.21), ptyHost flow-control deadlock (v1.149.0), and DOM-to-canvas/WebGL speedup (<10 FPS to 60 FPS); Solo Terminal's 5,303-line reduction removing xterm.js (vendor report, Mar 2026); JetBrains' WSL2 9P vs.
IJent benchmarks (22–54% faster on large repos, vendor report, Sept 2026); WSL2 user/engineering traces of 9P kernel pool leaks (19–46.7 GB), wsl.exe EOF spin, hvsocket Modern Standby wedges (WSL 2.9.3), and Docker Desktop's 30 s backward clock steps; Codex Desktop's 459.9 MiB IPC serialization crash and Cursor 3.17.21's 4.2 GB orphaned host leaks; Hopp's single-run 6-window Tauri vs.
Electron footprint test (172 MB vs 409 MB, July 2025); Mozilla/Nethercote's Haswell MacBook wakeup power curve (2.30–39.31 W, Aug 2015); Howard Oakley's Apple Silicon E-core vs.
P-core energy measurements (38 J vs 428 J, June 2026); and peer-reviewed HCI experiments (MacKenzie & Ware 1993, Mark et al. 2008, Deber et al. 2015, 2017 mouse-JND study, Cattan et al. 2017).By contrast, analytical models and predictions (not yet measured on your application) comprise the 60 Hz / 120 Hz four-stall Hitch Time Ratio calculation (81.4 and 84.7 ms/s); OS pipe fill times across 1–200 MB/s; the 10-agent / 1M-line memory scaling comparison (2.75 GB vs 238.4 MB vs <5 MB); the 72.8×–291.3× IPC reduction from viewport conflation; the 500.0 ms vs. 0.78 ms / 4.69 ms FIFO vs.
Control-Plane/DRR queue wait comparison; and the 70 Wh laptop battery-hour projection extrapolated from 2015 Intel MacBook Pro wakeup power (-9.0% to -60.5%).

## Conflicting Evidence in the Literature

Five active evidentiary tensions require careful calibration rather than picking one number uncritically:Is 100 ms "instantaneous"?
Classic UX rules (Card et al. 1991, Nielsen 1993, Seow 2008 100–200 ms, W3C INP ≤200 ms) conflict with controlled psychophysics (Deber et al. 2015: 11 ms direct / 55 ms indirect drag JND, 69 ms direct / 96 ms indirect tap JND; 2017 mouse-JND study: 54 ms median / 65 ms mean with 34–137 ms individual spread; Dan Luu 2017: 30 ms terminal ping noticeable).
Target ≤50–60 ms end-to-end where hardware permits for continuous typing and scrolling, and reserve 100–200 ms for discrete clicks and workspace transitions.

Does latency variability hurt as much as high mean latency?
One 28-participant FPS study found 50 ms latency variation did not significantly degrade performance compared to high base latency (150 ms vs. 50 ms), whereas tracking/driving studies cited alongside MacKenzie & Ware (1993) found variable lag measurably worse than fixed lag.
Separately, Cattan et al. (CHI 2017) showed multi-day training cut touch-latency motor loss by 54%.
Because burst-driven coding-agent stalls are erratic rather than constant, motor adaptation cannot mask them, making strict p99.9/max ceilings necessary.

Where does human attention break during waits?
Web studies disagree across a 2-second peak (Shneiderman 1984; Nah 2004, 36% abandonment at 2–3 s without feedback), 4-second flattening (Galletta et al. 2002), 10-second attention limit (Miller 1968; Nielsen 1993), and earlier work showing no frustration jump until 30 seconds.
Consistent across studies: immediate progress feedback substantially extends tolerable waiting time.

Tauri vs.
Electron resource claims: Developer guides routinely claim 3–5× lower RAM for Tauri, yet Hopp's widely cited July 2025 benchmark (172 MB vs 409 MB across 6 windows) was a single run on one MacBook Pro, and no independent cross-platform benchmark compares WebKitGTK, WebView2, and WKWebView tail-latency stability under 50 MB/s bursts.

Software power telemetry distortion: macOS Activity Monitor's Energy Impact overweights wakeups and collapses non-monotonically above 80 kHz; a vendor lab study by MacBookBatteryMonitor found powermetrics captured only 26–45% of total MacBook draw; and Windows powercfg /srumutil produces software estimates unless hardware MeasuredPower sensors exist.
Validate battery budgets with real discharge runs or wall/inline power meters.

## What Remains Untested

Four concrete questions lack primary empirical evidence in the current literature and should be measured directly during engineering validation:Coding-Agent Decision-Flood Thresholds: ISA-18.2's >10 alarms / 10 min ceiling was established for industrial control rooms, not developers supervising 5–10 asynchronous AI coding agents; user studies are required to calibrate optimal approval batching, grouping, and snooze intervals for coding workflows.Multi-Day AF_VSOCK Soak Stability Post-WSL 2.9.8: Although PR #41252 / WSL 2.9.8 pre-release addressed the Modern Standby accept4 timeout wedge, sustained multi-day sleep/hibernate reliability alongside Docker Desktop across Windows 11 24H2/25H2/26H1 builds has not been independently benchmarked.Cross-WebView Tail Latency on Linux (WebKitGTK): No published independent benchmark measures WebKitGTK vs.
WebView2 vs.
Chromium tail frame-time stability and WebGL context recovery under colored multi-pane agent floods.

Optimal Conflation Frequency for Perceived Live Control: Whether 15 Hz, 30 Hz, or 60 Hz conflated viewport updates during 50 MB/s builds feel equally responsive and controllable to developers—while maximizing laptop battery savings—must be calibrated directly in Phase 2 and Phase 5 subjective evaluations.
