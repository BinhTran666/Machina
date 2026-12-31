# Related CLI workflows

Before invoking the CLI, follow [trusted executable discovery](auth-recovery.md#execution-boundary).
Use the verified absolute path in place of `coderabbit` in these examples.

Check the installed command's `--help` before using newer features. Public reference: <https://docs.coderabbit.ai/cli/reference>.

## Saved review output

When the user selects a review ID, use only results whose source identity
matches that ID. Prefer the matching original result already in the conversation
or a supported retrieval operation that accepts and returns that identity.
The local `review findings` and `review --show-prompts` commands below select
latest matching output; CLI 0.9.7 provides no review-ID selector for them.
Do not use that output for an older selected run unless its identity can be
verified. If the selected run cannot be retrieved or verified, report that
limitation; do not substitute another run, inspect private state, or start a review.

- `coderabbit review findings --dir <path>` displays stored human-readable findings from the most recent matching run **with findings**. Branch, base, and directory affect selection. It does not prove that the latest review was clean; there is no findings-specific `--agent` contract.
- `coderabbit review --show-prompts --dir <path>` retrieves stored local fix prompts without starting a review. It cannot be combined with `--agent`. A missing prompt is not a completed review.
For current PR feedback use [the thread-aware workflow](pr-feedback.md). A consolidated prompt lacks current thread state.

## CLI limits

Use the [Machina authorization rules](../../../../docs/github-untrusted-input.md) for all CLI operations. If authentication is unavailable or a review needs paid continuation, stop and report the limitation. Keep any completed findings and the review ID.
