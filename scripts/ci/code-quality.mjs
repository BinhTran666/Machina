import { Visitor } from "oxc-parser";

const reads = new Set([
  "count",
  "isEnabled",
  "isDisabled",
  "isChecked",
  "isVisible",
  "isHidden",
  "isEditable",
  "getAttribute",
  "inputValue",
  "innerText",
  "textContent",
  "allTextContents",
  "allInnerTexts",
]);
function property(node) {
  return node?.computed ? node.property.value : node?.property?.name;
}
function silent(body) {
  if (!body) return false;
  if (body.type === "BlockStatement") {
    if (!body.body.length) return true;
    return (
      body.body.length === 1 &&
      body.body[0].type === "ReturnStatement" &&
      (!body.body[0].argument || silent(body.body[0].argument))
    );
  }
  return body.name === "undefined" || (body.type === "Literal" && body.value === null);
}
function constant(node) {
  return node?.type === "Literal" || (node?.type === "TemplateLiteral" && !node.expressions.length);
}
function redundant(actual, expected) {
  return constant(actual) || (actual?.type === "Identifier" && actual.name === expected?.name);
}
function isAssertion(node) {
  return node?.callee?.name === "expect" || node?.callee?.name === "assert";
}

export function checkCode(program, comments, { inTests, browser, report }) {
  function rejection(node, body) {
    if (!silent(body)) return;
    if (
      comments.some(
        (c) => c.start >= node.start && c.end <= node.end && /^\s*reason:\s*\S.{6,}/i.test(c.value),
      )
    ) {
      return;
    }
    report(
      node,
      "silent-error",
      "Handle the error or give an inline reason: comment inside the handler",
    );
  }
  function cast(node) {
    const via = node.expression;
    if (
      ["TSAsExpression", "TSTypeAssertion"].includes(via.type) &&
      ["TSUnknownKeyword", "TSAnyKeyword"].includes(via.typeAnnotation.type)
    ) {
      report(node, "double-cast", "Validate the value instead of casting through unknown or any");
    }
  }
  new Visitor({
    TSAsExpression: cast,
    TSTypeAssertion: cast,
    CatchClause(node) {
      rejection(node, node.body);
    },
    CallExpression(node) {
      const method = property(node.callee);
      const [first, second] = node.arguments;
      if (method === "catch" || method === "then") {
        const handler = method === "catch" ? first : second;
        if (handler?.body) rejection(handler, handler.body);
      }
      if (!inTests) return;
      const name = method ?? node.callee.name;
      const timer =
        name === "setTimeout" &&
        (!method || ["window", "globalThis", "timers"].includes(node.callee.object.name));
      if (name === "waitForTimeout" || timer || name === "sleep") {
        report(node, "test-sleep", "Wait for a signal or advance a fake clock");
      }
      if (isAssertion(node)) {
        if (redundant(first)) {
          report(node, "vacuous-assertion", "Assert an observed result instead of a constant");
        }
        const read = first?.type === "AwaitExpression" && first.argument;
        if (browser && reads.has(property(read?.callee))) {
          report(
            node,
            "web-first",
            "Use a retrying locator assertion, expect.poll, or capture an intentional snapshot separately",
          );
        }
      }
      if (
        [
          "toBe",
          "toEqual",
          "toStrictEqual",
          "equal",
          "strictEqual",
          "deepEqual",
          "deepStrictEqual",
        ].includes(method)
      ) {
        const target = node.callee.object;
        const actual = isAssertion(target)
          ? target.arguments[0]
          : target?.name === "assert"
            ? first
            : null;
        const expected = isAssertion(target) ? first : second;
        if (
          actual &&
          (!constant(actual) || target.name === "assert") &&
          redundant(actual, expected)
        ) {
          report(node, "vacuous-assertion", "Compare the result to an independent expectation");
        }
      }
    },
  }).visit(program);
}
