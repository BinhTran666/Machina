import {
  Visitor,
  type CallExpression,
  type Comment,
  type Node,
  type Program,
  type TSAsExpression,
  type TSTypeAssertion,
} from "oxc-parser";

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
function property(node: Node | null | undefined): string | undefined {
  if (node?.type !== "MemberExpression") return undefined;
  if (node.computed) {
    return node.property.type === "Literal" && typeof node.property.value === "string"
      ? node.property.value
      : undefined;
  }
  return node.property.type === "Identifier" ? node.property.name : undefined;
}
function unwrap(node: Node | null | undefined): Node | null | undefined {
  while (node?.type === "ParenthesizedExpression") node = node.expression;
  return node;
}

function silent(expression: Node | null | undefined): boolean {
  const body = unwrap(expression);
  if (!body) return false;
  if (body.type === "ExpressionStatement") return silent(body.expression);
  if (body.type === "UnaryExpression" && body.operator === "void") {
    const value = unwrap(body.argument);
    return constant(value) || value?.type === "Identifier" || silent(value);
  }
  if (body.type === "BlockStatement") {
    return body.body.length === 0 || (body.body.length === 1 && silent(body.body[0]));
  }
  if (body.type === "ReturnStatement") return !body.argument || silent(body.argument);
  return (
    (body.type === "Identifier" && body.name === "undefined") ||
    (body.type === "Literal" && body.value === null)
  );
}
function constant(node: Node | null | undefined): boolean {
  return node?.type === "Literal" || (node?.type === "TemplateLiteral" && !node.expressions.length);
}
function isAssertion(node: Node | null | undefined): boolean {
  if (node?.type !== "CallExpression") return false;
  const factory = unwrap(node.callee);
  return (
    (factory?.type === "Identifier" && (factory.name === "expect" || factory.name === "assert")) ||
    (factory?.type === "MemberExpression" &&
      factory.object.type === "Identifier" &&
      factory.object.name === "expect" &&
      property(factory) === "soft")
  );
}

function redundantEquality(node: CallExpression, method: string | undefined): boolean {
  const target = node.callee.type === "MemberExpression" ? node.callee.object : undefined;
  let [left, right] = node.arguments.map((argument) => unwrap(argument));
  if (
    target?.type === "Identifier" &&
    target.name === "assert" &&
    method !== undefined &&
    ["equal", "strictEqual", "deepEqual", "deepStrictEqual"].includes(method)
  ) {
    if (constant(left) && constant(right)) return true;
  } else if (
    isAssertion(target) &&
    method !== undefined &&
    ["toBe", "toEqual", "toStrictEqual"].includes(method)
  ) {
    right = unwrap(target?.type === "CallExpression" ? target.arguments[0] : undefined);
  } else return false;
  return left?.type === "Identifier" && right?.type === "Identifier" && left.name === right.name;
}

type CheckCodeOptions = {
  inTests: boolean;
  browser: boolean;
  report: (node: Node, rule: string, message: string) => void;
};

export function checkCode(program: Program, comments: Comment[], options: CheckCodeOptions) {
  const { inTests, browser, report } = options;
  function rejection(node: Node, body: Node | null | undefined) {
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
  function cast(node: TSAsExpression | TSTypeAssertion) {
    const via = unwrap(node.expression);
    if (via?.type === "TSAsExpression" || via?.type === "TSTypeAssertion") {
      const annotation = via.typeAnnotation;
      if (annotation.type === "TSUnknownKeyword" || annotation.type === "TSAnyKeyword") {
        report(node, "double-cast", "Validate the value instead of casting through unknown or any");
      }
    }
  }
  new Visitor({
    TSAsExpression: cast,
    TSTypeAssertion: cast,
    CatchClause(node) {
      rejection(node, node.body);
    },
    CallExpression(node) {
      const callee = unwrap(node.callee);
      const method = property(callee);
      const [first, second] = node.arguments;
      if (method === "catch" || method === "then") {
        const handler = unwrap(method === "catch" ? first : second);
        if (
          handler &&
          (handler.type === "ArrowFunctionExpression" || handler.type === "FunctionExpression")
        ) {
          rejection(handler, handler.body);
        }
      }
      if (!inTests) return;
      const name = method ?? (callee?.type === "Identifier" ? callee.name : undefined);
      const timer =
        name === "setTimeout" &&
        (!method ||
          (callee?.type === "MemberExpression" &&
            callee.object.type === "Identifier" &&
            ["window", "globalThis", "timers"].includes(callee.object.name)));
      if (name === "waitForTimeout" || timer || name === "sleep") {
        report(node, "test-sleep", "Wait for a signal or advance a fake clock");
      }
      if (isAssertion(node)) {
        if (constant(unwrap(first))) {
          report(node, "vacuous-assertion", "Assert an observed result instead of a constant");
        }
        const read = first?.type === "AwaitExpression" ? first.argument : undefined;
        const readMethod = read?.type === "CallExpression" ? property(read.callee) : undefined;
        if (browser && readMethod !== undefined && reads.has(readMethod)) {
          report(
            node,
            "web-first",
            "Use a retrying locator assertion, expect.poll, or capture an intentional snapshot separately",
          );
        }
      }
      if (redundantEquality(node, method)) {
        report(node, "vacuous-assertion", "Compare the result to an independent expectation");
      }
    },
  }).visit(program);
}
