import { readFileSync } from "node:fs";
import {
  createBoundaryNonce,
  formatUntrustedLine,
  wrapUntrustedBlock,
} from "./untrusted-github.mts";

export const DEFAULT_TRUSTED_AUTHORS_PATH = ".github/trusted-authors.json";
export const BLOCKED_INITIAL_STATES = new Set(["state:backlog", "state:inbox"]);
export const VETTED_STATES = new Set([
  "state:waiting",
  "state:decision",
  "state:ready",
  "state:active",
  "state:review",
]);

export function loadTrustedAuthors(filePath = DEFAULT_TRUSTED_AUTHORS_PATH) {
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  if (!Array.isArray(raw?.maintainers) || !Array.isArray(raw?.reviewBots)) {
    throw new Error(`Invalid trusted-authors config: ${filePath}`);
  }
  return {
    maintainers: new Set(raw.maintainers.map((login) => String(login).toLowerCase())),
    reviewBots: new Set(raw.reviewBots.map((login) => String(login).toLowerCase())),
  };
}

export function extractStateLabels(labels) {
  return (labels ?? [])
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter((name) => typeof name === "string" && name.startsWith("state:"));
}

export function isTrustedAuthor(login, trusted) {
  return typeof login === "string" && trusted.maintainers.has(login.toLowerCase());
}

export function isTrustedReviewBot(author, trusted) {
  if (!author || typeof author.login !== "string") return false;
  return author.__typename === "Bot" && trusted.reviewBots.has(author.login.toLowerCase());
}

export function evaluateIssueAccess(issue, trusted) {
  const stateLabels = extractStateLabels(issue.labels);
  if (stateLabels.length === 0) {
    return { allowed: false, reason: "missing state:* label (treated as backlog)" };
  }
  if (stateLabels.some((label) => BLOCKED_INITIAL_STATES.has(label))) {
    return { allowed: false, reason: "initial backlog state" };
  }
  if (stateLabels.length !== 1 || !VETTED_STATES.has(stateLabels[0])) {
    return { allowed: false, reason: "ambiguous or unrecognized state label" };
  }
  const author = issue.author?.login;
  if (!isTrustedAuthor(author, trusted)) {
    return { allowed: false, reason: `issue author "${author ?? "unknown"}" is not allowlisted` };
  }
  return { allowed: true, stateLabels };
}

type PullRequestAccessOptions = { repoOwner?: string };

export function evaluatePullRequestAccess(
  pr,
  trusted,
  { repoOwner }: PullRequestAccessOptions = {},
) {
  const author = pr.author?.login;
  if (!isTrustedAuthor(author, trusted)) {
    return { allowed: false, reason: `PR author "${author ?? "unknown"}" is not allowlisted` };
  }
  const headOwner = pr.headRepositoryOwner?.login;
  const expectedOwner = typeof repoOwner === "string" ? repoOwner.trim().toLowerCase() : "";
  const headMatchesOwner =
    typeof headOwner === "string" &&
    (repoOwner === undefined
      ? isTrustedAuthor(headOwner, trusted)
      : expectedOwner.length > 0 && headOwner.toLowerCase() === expectedOwner);
  if (pr.isCrossRepository !== false || !headMatchesOwner) {
    return {
      allowed: false,
      reason: "external fork or unverified head repository owner",
    };
  }
  return { allowed: true };
}

export function filterTrustedComments(comments, trusted) {
  const kept = [];
  let skipped = 0;
  for (const comment of comments ?? []) {
    if (isTrustedAuthor(comment.author?.login, trusted)) kept.push(comment);
    else skipped += 1;
  }
  return { kept, skipped };
}

export function selectTrustedCodeRabbitThreads(threads, trusted) {
  const selected = [];
  let skippedNonBotThreads = 0;
  let skippedResolvedOrOutdated = 0;
  let skippedNonBotReplies = 0;
  const unresolved = [];

  for (const thread of threads ?? []) {
    if (!thread.isResolved) {
      const first = thread.comments?.nodes?.[0];
      unresolved.push({
        id: thread.id,
        outdated: thread.isOutdated,
        botCommentId: isTrustedReviewBot(first?.author, trusted) ? first.databaseId : null,
      });
    }
    if (thread.isResolved || thread.isOutdated) {
      skippedResolvedOrOutdated += 1;
      continue;
    }
    const comments = thread.comments?.nodes ?? [];
    const root = comments[0];
    if (!root || !isTrustedReviewBot(root.author, trusted)) {
      skippedNonBotThreads += 1;
      continue;
    }
    const replies = [];
    for (const reply of comments.slice(1)) {
      if (
        isTrustedReviewBot(reply.author, trusted) ||
        (reply.author?.__typename === "User" && isTrustedAuthor(reply.author.login, trusted))
      ) {
        replies.push(reply);
      } else {
        skippedNonBotReplies += 1;
      }
    }
    selected.push({
      threadId: thread.id,
      root,
      replies,
    });
  }

  return {
    selected,
    unresolved,
    skippedNonBotThreads,
    skippedResolvedOrOutdated,
    skippedNonBotReplies,
  };
}

const COMMENT_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    databaseId url body path line startLine originalLine
    author { __typename login }
  }`;

const REPLIES_QUERY = `query($id:ID!, $cursor:String!) {
  node(id:$id) {
    ... on PullRequestReviewThread {
      id
      pullRequest { number headRefOid }
      comments(first:50, after:$cursor) { ${COMMENT_FIELDS} }
    }
  }
}`;

const REVIEW_THREADS_QUERY = `query($owner:String!, $repo:String!, $pr:Int!, $cursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$pr) {
      number
      title
      state
      url
      headRefOid
      isCrossRepository
      author { login }
      headRepositoryOwner { login }
      reviewThreads(first:25, after:$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          comments(first:10) { ${COMMENT_FIELDS} }
        }
      }
    }
  }
}`;

export function nextPage(connection, seen) {
  if (!Array.isArray(connection?.nodes) || typeof connection.pageInfo?.hasNextPage !== "boolean") {
    throw new Error("Invalid or partial GraphQL response; coverage is incomplete.");
  }
  if (!connection.pageInfo.hasNextPage) return null;
  const cursor = connection.pageInfo.endCursor;
  if (!cursor || seen.has(cursor)) {
    throw new Error("Missing or repeated pagination cursor; coverage is incomplete.");
  }
  seen.add(cursor);
  return cursor;
}

function readThread(thread, pr, ghJson, trusted) {
  if (
    !thread?.id ||
    typeof thread.isResolved !== "boolean" ||
    typeof thread.isOutdated !== "boolean"
  ) {
    throw new Error("Missing thread state; coverage is incomplete.");
  }
  if (thread.isResolved || thread.isOutdated) return thread;
  const seen = new Set();
  let cursor = nextPage(thread.comments, seen);
  const nodes = [...thread.comments.nodes];
  if (!nodes[0]) throw new Error("Missing review root; coverage is incomplete.");
  if (!isTrustedReviewBot(nodes[0].author, trusted)) return thread;
  while (cursor) {
    const response = ghJson([
      "api",
      "graphql",
      "-f",
      `id=${thread.id}`,
      "-f",
      `cursor=${cursor}`,
      "-f",
      `query=${REPLIES_QUERY}`,
    ]);
    const page = response?.data?.node;
    if (
      response?.errors?.length ||
      page?.id !== thread.id ||
      page.pullRequest?.number !== pr.number ||
      page.pullRequest.headRefOid !== pr.headRefOid
    ) {
      throw new Error("Reply retrieval failed or PR head changed; coverage is incomplete.");
    }
    cursor = nextPage(page.comments, seen);
    nodes.push(...page.comments.nodes);
  }
  if (nodes.some((comment) => !comment?.databaseId || typeof comment.body !== "string")) {
    throw new Error("Missing review comment data; coverage is incomplete.");
  }
  return { ...thread, comments: { nodes } };
}

export function fetchSanitizedPrReviews({ slug, prNumber, ghJson, trusted }) {
  const [owner, repo] = slug.split("/");
  if (!owner || !repo) throw new Error(`Invalid repository slug: ${slug}`);
  const seenCursors = new Set();
  const allThreads = [];
  let cursor = null;
  let prMeta = null;

  while (true) {
    const args = [
      "api",
      "graphql",
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${repo}`,
      "-F",
      `pr=${prNumber}`,
    ];
    if (cursor) args.push("-f", `cursor=${cursor}`);
    args.push("-f", `query=${REVIEW_THREADS_QUERY}`);
    const response = ghJson(args);
    if (Array.isArray(response?.errors) && response.errors.length > 0) {
      throw new Error("GraphQL review retrieval failed; coverage is incomplete.");
    }
    const pr = response?.data?.repository?.pullRequest;
    cursor = nextPage(pr?.reviewThreads, seenCursors);
    const access = evaluatePullRequestAccess(pr, trusted, { repoOwner: owner });
    if (!access.allowed) {
      throw new Error(`Refusing PR #${prNumber}: ${access.reason}`);
    }
    if (
      pr.number !== prNumber ||
      !pr.headRefOid ||
      (prMeta && prMeta.headRefOid !== pr.headRefOid)
    ) {
      throw new Error("PR identity or head changed; coverage is incomplete.");
    }
    if (!prMeta) {
      prMeta = {
        number: pr.number,
        title: pr.title,
        state: pr.state,
        url: pr.url,
        headRefOid: pr.headRefOid,
        author: pr.author?.login ?? "unknown",
      };
    }
    for (const thread of pr.reviewThreads.nodes) {
      allThreads.push(readThread(thread, pr, ghJson, trusted));
    }
    if (!cursor) break;
  }

  return { pr: prMeta, ...selectTrustedCodeRabbitThreads(allThreads, trusted) };
}

export function formatPrReviewsReport(report, { nonce = createBoundaryNonce() } = {}) {
  const lines = [
    `PR #${report.pr.number} (${report.pr.state}, head ${report.pr.headRefOid}): ${formatUntrustedLine(report.pr.title)}`,
    `Author: ${formatUntrustedLine(report.pr.author)} | URL: ${report.pr.url}`,
    `Unresolved conversations: ${report.unresolved.length} (all authors, including outdated threads)`,
    ...report.unresolved.map(
      ({ id, outdated, botCommentId }) =>
        `  ${id} | ${outdated ? "outdated" : "current"} | ${botCommentId ? `CodeRabbit comment ${botCommentId}` : "other"}`,
    ),
    `Unresolved CodeRabbit threads: ${report.selected.length} (skipped: ${report.skippedResolvedOrOutdated} resolved/outdated, ${report.skippedNonBotThreads} non-bot thread(s), ${report.skippedNonBotReplies} non-allowlisted reply/replies)`,
  ];
  if (report.selected.length === 0) {
    lines.push("No unresolved current CodeRabbit review threads found.");
    return lines.join("\n");
  }
  for (const item of report.selected) {
    const loc = `${item.root.path ?? "?"}:${item.root.line ?? item.root.originalLine ?? "?"}`;
    lines.push(
      "",
      `Thread ${item.threadId} | comment ${item.root.databaseId} | ${formatUntrustedLine(loc)} | ${item.root.url ?? ""}`,
      wrapUntrustedBlock(`REVIEW_COMMENT_${item.root.databaseId}`, item.root.body ?? "", { nonce }),
    );
    for (const reply of item.replies) {
      lines.push(
        `Reply (${formatUntrustedLine(reply.author?.login ?? "unknown")}):`,
        wrapUntrustedBlock(`REVIEW_REPLY_${reply.databaseId}`, reply.body ?? "", { nonce }),
      );
    }
  }
  return lines.join("\n");
}
