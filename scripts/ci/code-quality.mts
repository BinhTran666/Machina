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
function unwrap(node) {
  while (node?.type === "ParenthesizedExpression") node = node.expression;
  return node;
}

function silent(expression) {
  const body = unwrap(expression);
  if (!body) return false;
  if (body.type === "ExpressionStatement") return silent(body.expression);
  if (body.type === "UnaryExpression" && body.operator === "void") {
    const value = unwrap(body.argument);
    return constant(value) || value.type === "Identifier" || silent(value);
  }
  if (body.type === "BlockStatement") {
    return body.body.length === 0 || (body.body.length === 1 && silent(body.body[0]));
  }
  if (body.type === "ReturnStatement") return !body.argument || silent(body.argument);
  return body.name === "undefined" || (body.type === "Literal" && body.value === null);
}
function constant(node) {
  return node?.type === "Literal" || (node?.type === "TemplateLiteral" && !node.expressions.length);
}
function isAssertion(node) {
  const factory = unwrap(node?.callee);
  return (
    factory?.name === "expect" ||
    factory?.name === "assert" ||
    (factory?.object?.name === "expect" && property(factory) === "soft")
  );
}

function redundantEquality(node, method) {
  const target = node.callee.object;
  let [left, right] = node.arguments.map(unwrap);
  if (
    target?.name === "assert" &&
    ["equal", "strictEqual", "deepEqual", "deepStrictEqual"].includes(method)
  ) {
    if (constant(left) && constant(right)) return true;
  } else if (isAssertion(target) && ["toBe", "toEqual", "toStrictEqual"].includes(method)) {
    right = unwrap(target.arguments[0]);
  } else return false;
  return left?.type === "Identifier" && left.name === right?.name;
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
    const via = unwrap(node.expression);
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
      const callee = node.callee as { name?: string; object?: { name?: string } };
      const method = property(callee);
      const [first, second] = node.arguments;
      if (method === "catch" || method === "then") {
        const handler = unwrap(method === "catch" ? first : second);
        if (handler?.body) rejection(handler, handler.body);
      }
      if (!inTests) return;
      const name = method ?? callee.name;
      const timer =
        name === "setTimeout" &&
        (!method || ["window", "globalThis", "timers"].includes(callee.object?.name ?? ""));
      if (name === "waitForTimeout" || timer || name === "sleep") {
        report(node, "test-sleep", "Wait for a signal or advance a fake clock");
      }
      if (isAssertion(node)) {
        if (constant(unwrap(first))) {
          report(node, "vacuous-assertion", "Assert an observed result instead of a constant");
        }
        if (first?.type === "AwaitExpression") {
          const read = first.argument as { callee?: unknown };
          if (browser && reads.has(property(read.callee))) {
            report(
              node,
              "web-first",
              "Use a retrying locator assertion, expect.poll, or capture an intentional snapshot separately",
            );
          }
        }
      }
      if (redundantEquality(node, method)) {
        report(node, "vacuous-assertion", "Compare the result to an independent expectation");
      }
    },
  }).visit(program);
}
