import test from "node:test";
import assert from "node:assert/strict";
import { collectFeedback, formatFeedback } from "./pr-feedback.mjs";

const trusted = { maintainers: new Set(["owner"]), reviewBots: new Set() };
const page = (nodes, endCursor = null, totalCount = nodes.length) => ({
  nodes,
  totalCount,
  pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
});
const pr = {
  number: 43,
  headRefOid: "a".repeat(40),
  author: { login: "owner" },
  headRepositoryOwner: { login: "org" },
  isCrossRepository: false,
  state: "OPEN",
  title: "test",
  url: "https://github.com/org/repo/pull/43",
};
const response = (data) => ({ data: { repository: { pullRequest: { ...pr, ...data } } } });
const contexts = (data) =>
  response({
    commits: { nodes: [{ commit: { oid: pr.headRefOid, statusCheckRollup: { contexts: data } } }] },
  });
const annotation = (annotationLevel) => ({
  annotationLevel,
  title: "complexity",
  message: "untrusted\n\u001b[31mspoof",
  path: "a.ts",
  location: { start: { line: 4 }, end: { line: 6 } },
});
const check = {
  __typename: "CheckRun",
  id: "job",
  name: "Fast checks",
  isRequired: true,
  status: "COMPLETED",
  conclusion: "SUCCESS",
  annotations: page([]),
  url: "https://github.com/org/repo/runs/1",
  checkSuite: { app: { slug: "github-actions" }, workflowRun: { workflow: { name: "CI" } } },
};
function run(mode, ...responses) {
  return collectFeedback(
    { slug: "org/repo", prNumber: 43, trusted, ghJson: () => responses.shift() },
    mode,
  );
}

test("paginated CI and reviews keep job conclusions separate from untrusted annotations", () => {
  const report = run(
    "pr-feedback",
    response({ reviewThreads: page([]) }),
    contexts(
      page([{ ...check, annotations: page([annotation("WARNING")], "more", 2) }], "next", 2),
    ),
    { data: { node: { id: "job", annotations: page([annotation("FAILURE")], null, 2) } } },
    contexts(
      page(
        [
          {
            __typename: "StatusContext",
            id: "status",
            context: "build",
            state: "PENDING",
            isRequired: false,
          },
        ],
        null,
        2,
      ),
    ),
    response({}),
  );
  assert.equal(report.checks.length, 2);
  assert.equal(report.checks[0].result, "SUCCESS");
  assert.equal(report.checks[0].annotations.length, 2);
  const text = formatFeedback(report);
  assert.match(text, /UNTRUSTED_GITHUB/);
  assert.equal(text.includes("\u001b"), false);
  assert.match(text, /PENDING/);
  assert.match(text, /Unresolved conversations: 0/);
});

test("failures include failed jobs without annotations and failure annotations on green jobs", () => {
  const data = contexts(
    page([
      { ...check, annotations: page([annotation("WARNING"), annotation("FAILURE")]) },
      { ...check, id: "second", conclusion: "FAILURE" },
    ]),
  );
  const errors = run("pr-failures", data, response({}));
  assert.equal(errors.checks.length, 2);
  assert.deepEqual(
    errors.checks[0].annotations.map((a) => a.level),
    ["FAILURE"],
  );
  const warnings = run("pr-warnings", data, response({}));
  assert.equal(warnings.checks.length, 1);
  assert.equal(warnings.checks[0].annotations[0].level, "WARNING");
});

test("refuse stale, untrusted, partial or looping snapshots", () => {
  const one = contexts(page([check]));
  for (const responses of [
    [one, response({ headRefOid: "b".repeat(40) })],
    [one, response({ isCrossRepository: true })],
    [contexts(page([check], null, 2))],
    [contexts(page([], "x")), contexts(page([], "x"))],
    [{ errors: [{}] }],
  ]) {
    assert.throws(() => run("pr-warnings", ...responses), /incomplete|refus/i);
  }
});

test("missing rollup is unknown coverage, never a green verdict", () => {
  const data = response({
    commits: { nodes: [{ commit: { oid: pr.headRefOid, statusCheckRollup: null } }] },
  });
  assert.match(formatFeedback(run("pr-warnings", data, response({}))), /Coverage unknown/);
});
