# `machina-worktree`

Read-only Git worktree discovery and local change inspection for Machina (Issue #12). Zero external dependencies (`std` only).

## Runnable Example

Run the self-cleaning synthetic demo (default when no path is given):

```sh
cargo run -p machina-worktree --example inspect_worktree -- --demo
```

Inspect an existing local repository path without modifying it:

```sh
cargo run -p machina-worktree --example inspect_worktree -- /absolute/path/to/repo
```

On Windows PowerShell:

```powershell
cargo run -p machina-worktree --example inspect_worktree -- C:\path\to\repo
```

## Manual Walkthrough (Disposable Repo)

1. Create a temporary repository with a staged edit, an unstaged edit, a rename, and a detached linked worktree:

   ```sh
   TMP="$(mktemp -d)"
   git -C "$TMP" init -b main primary
   printf 'base\n' > "$TMP/primary/shared.txt"
   printf 'distinct rename content 1234567890\n' > "$TMP/primary/old.txt"
   git -C "$TMP/primary" add .
   git -C "$TMP/primary" commit -m "initial"
   git -C "$TMP/primary" worktree add --detach "$TMP/detached"
   printf 'staged\n' > "$TMP/primary/shared.txt"
   git -C "$TMP/primary" add shared.txt
   printf 'unstaged\n' > "$TMP/primary/shared.txt"
   git -C "$TMP/primary" mv old.txt new.txt
   ```

2. Run `cargo run -p machina-worktree --example inspect_worktree -- "$TMP/primary"` and compare against the known state:
   - `worktrees (2)`: `primary` (`attached:refs/heads/main`, `flags=primary`) and `detached` (`detached`).
   - `counts: staged=2 unstaged=1 untracked=0 conflicted=0`.
   - `shared.txt : tracked(staged=Some(Modified), unstaged=Some(Modified))`.
   - `new.txt <- old.txt : tracked(staged=Some(Renamed), unstaged=None)`.
   - `git -C "$TMP/primary" status --short` and `.git/index` remain unchanged.

3. Remove `"$TMP"` when finished.

## Security & Read-Only Guarantees

- **Read-only Git invocations only**: discovery runs `rev-parse` and `worktree list --porcelain -z`; status runs `status --porcelain=v2 --branch -z` with NUL-delimited parsing and optional lock disabled.
- **No helper/hook execution**: subprocess execution isolates untrusted repository config (`core.fsmonitor`, `core.pager`, `diff.external`, `credential.helper`, `core.hooksPath`), uses bounded output capture, timeouts, and cooperative cancellation.
- **Lossless identity**: `HostPath` and `RepoRelativePath` preserve exact raw bytes (WTF-8 on Windows, raw OS bytes on Unix) behind collision-free `identity_key` values and escape control characters in `sanitized_display()`.
- **No stale cross-workspace leakage**: `RequestIdentity` flows through both `InspectionOutcome` and `InspectionFailure`, and `ResponseGuard` discards out-of-order or mismatched responses.

## Verification & Host Coverage

- Run all tests: `cargo test --locked -p machina-worktree --all-targets`.
- Host status for Stage 3 verification: native Windows (`WIN`) exercised directly. WSL, macOS (`MAC`), and Linux (`LNX`) require native CI or host runs; `#[cfg(unix)]` filename tests (tabs/newlines) compile on Unix hosts.
