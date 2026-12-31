import {
  evaluatePullRequestAccess,
  fetchSanitizedPrReviews,
  formatPrReviewsReport,
  nextPage,
} from "./github-trust.mjs";
import { formatUntrustedLine as line, wrapUntrustedBlock } from "./untrusted-github.mjs";

const annotations = `totalCount pageInfo { hasNextPage endCursor }
  nodes { annotationLevel path title message location { start { line } end { line } } }`;
const identity =
  "number headRefOid state isCrossRepository author { login } headRepositoryOwner { login }";
const checksQuery = `query($owner:String!, $repo:String!, $pr:Int!, $cursor:String){
 repository(owner:$owner,name:$repo){pullRequest(number:$pr){
  ${identity}
  commits(last:1){ nodes { commit { oid statusCheckRollup {
   contexts(first:25,after:$cursor){totalCount pageInfo{hasNextPage endCursor} nodes{
    __typename
    ... on CheckRun { id name url status conclusion isRequired(pullRequestNumber:$pr)
      checkSuite { app {slug} workflowRun { workflow {name} } }
      annotations(first:10){${annotations}} }
    ... on StatusContext { id context state targetUrl isRequired(pullRequestNumber:$pr) }
   }}
  }}}}
 }}
}`;
const refreshQuery = `query($owner:String!, $repo:String!, $pr:Int!){
 repository(owner:$owner,name:$repo){pullRequest(number:$pr){${identity}}}
}`;
const moreQuery = `query($id:ID!,$cursor:String!){
 node(id:$id){... on CheckRun {id annotations(first:100,after:$cursor){${annotations}}}}
}`;

function requireData(condition) {
  if (!condition) {
    throw new Error("PR or check data missing or changed. Feedback coverage is incomplete.");
  }
}
function query(ghJson, document, variables) {
  const args = ["api", "graphql", "-f", `query=${document}`];
  for (const [key, value] of Object.entries(variables)) {
    if (value != null) args.push(key === "pr" ? "-F" : "-f", `${key}=${value}`);
  }
  const result = ghJson(args);
  requireData(result?.data && !result.errors?.length);
  return result.data;
}

function pages(fetchPage, convert) {
  const seen = new Set();
  const items = [];
  let cursor = null;
  let total;
  do {
    const page = fetchPage(cursor);
    cursor = nextPage(page, seen);
    total ??= page.totalCount;
    requireData(page.totalCount === total && page.nodes.every(Boolean));
    for (const node of page.nodes) items.push(convert(node));
  } while (cursor);
  requireData(total === items.length);
  return items;
}

function readAnnotations(check, ghJson) {
  return pages(
    (cursor) => {
      if (!cursor) return check.annotations;
      const { node } = query(ghJson, moreQuery, { id: check.id, cursor });
      requireData(node?.id === check.id);
      return node.annotations;
    },
    (a) => {
      requireData(
        ["NOTICE", "WARNING", "FAILURE"].includes(a.annotationLevel) &&
          a.path &&
          typeof a.message === "string" &&
          a.location?.start?.line != null,
      );
      return {
        level: a.annotationLevel,
        path: line(a.path),
        start: a.location.start.line,
        end: a.location.end?.line,
        title: line(a.title),
        message: wrapUntrustedBlock("CI_ANNOTATION", a.message),
      };
    },
  );
}

function readCheck(node, ghJson) {
  requireData(node.id && typeof node.isRequired === "boolean");
  const base = { id: node.id, required: node.isRequired };
  if (node.__typename === "StatusContext") {
    requireData(node.context && node.state);
    return {
      ...base,
      name: line(node.context),
      result: node.state,
      url: line(node.targetUrl),
      annotations: [],
    };
  }
  requireData(
    node.__typename === "CheckRun" &&
      node.name &&
      node.status &&
      (node.status !== "COMPLETED" || node.conclusion),
  );
  return {
    ...base,
    name: line(node.name),
    app: line(node.checkSuite?.app?.slug),
    workflow: line(node.checkSuite?.workflowRun?.workflow?.name),
    result: node.conclusion ?? node.status,
    url: line(node.url),
    annotations: readAnnotations(node, ghJson),
  };
}

const failures = new Set([
  "FAILURE",
  "ERROR",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);
function selectChecks(checks, mode) {
  if (mode === "pr-feedback") return checks;
  const level = mode === "pr-warnings" ? "WARNING" : "FAILURE";
  return checks
    .map((c) => ({ ...c, annotations: c.annotations.filter((a) => a.level === level) }))
    .filter((c) => c.annotations.length || (level === "FAILURE" && failures.has(c.result)));
}

export function collectFeedback(options, mode) {
  const { slug, prNumber, ghJson, trusted } = options;
  const [owner, repo] = slug.split("/");
  const reviews = mode === "pr-feedback" ? fetchSanitizedPrReviews(options) : null;
  let head = reviews?.pr.headRefOid;
  function readPr(document, cursor) {
    const pr = query(ghJson, document, { owner, repo, pr: prNumber, cursor }).repository
      ?.pullRequest;
    requireData(pr?.number === prNumber && pr.headRefOid);
    if (!evaluatePullRequestAccess(pr, trusted, { repoOwner: owner }).allowed) {
      throw new Error("Refusing untrusted PR.");
    }
    head ??= pr.headRefOid;
    requireData(pr.headRefOid === head);
    return pr;
  }
  const checks = pages(
    (cursor) => {
      const pr = readPr(checksQuery, cursor);
      const commit = pr.commits?.nodes?.[0]?.commit;
      requireData(commit?.oid === head);
      if (commit.statusCheckRollup === null && !cursor) {
        return { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } };
      }
      return commit.statusCheckRollup?.contexts;
    },
    (node) => readCheck(node, ghJson),
  );
  requireData(new Set(checks.map((c) => c.id)).size === checks.length);
  const latest = readPr(refreshQuery);
  const pending = checks.filter(
    (c) => !failures.has(c.result) && !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.result),
  ).length;
  return {
    pr: prNumber,
    head,
    state: latest.state,
    mode,
    total: checks.length,
    pending,
    checks: selectChecks(checks, mode),
    reviews: reviews
      ? { unresolved: reviews.unresolved, report: formatPrReviewsReport(reviews) }
      : undefined,
  };
}

export function formatFeedback(report) {
  const lines = [
    `PR #${report.pr} (${report.state}, head ${report.head}) | ${report.total} checks, ${report.pending} pending`,
  ];
  if (!report.total) lines.push("No checks reported. Coverage unknown.");
  else if (!report.checks.length) lines.push("No matching feedback in this snapshot.");
  for (const c of report.checks) {
    const source = [c.app, c.workflow, c.name].filter(Boolean).join(" / ");
    lines.push(`${c.result} | ${c.required ? "required" : "optional"} | ${source} ${c.url}`);
    for (const a of c.annotations) {
      lines.push(`  ${a.level} ${a.path}:${a.start} ${a.title}`, a.message);
    }
  }
  if (report.reviews) lines.push("", report.reviews.report);
  return lines.join("\n");
}
