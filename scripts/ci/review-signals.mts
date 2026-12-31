import { posix as path } from "node:path";
import {
  parseSync,
  visitorKeys,
  Visitor,
  type Expression,
  type FunctionBody,
  type Program,
} from "oxc-parser";
import { parse } from "smol-toml";

type DependencyManifest = {
  dependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  target?: Record<string, { dependencies?: Record<string, unknown> }>;
};

type AstAccess = {
  type?: string;
  name?: string;
  start: number;
  end: number;
  object?: AstAccess;
  property?: AstAccess;
  callee?: AstAccess;
  tag?: AstAccess;
  body?: AstAccess | AstAccess[];
  id?: AstAccess;
  declarations?: AstAccess[];
  exported?: AstAccess;
};

export function productionDeps(file: string, source: string) {
  if (!source) return [];
  const manifest: DependencyManifest = file.endsWith(".toml") ? parse(source) : JSON.parse(source);
  const groups = [
    manifest.dependencies,
    manifest.optionalDependencies,
    ...Object.values(manifest.target ?? {}).map((target) => target.dependencies),
  ];
  return [...new Set(groups.flatMap((group) => Object.keys(group ?? {})))];
}

const decisions = new Set([
  "IfStatement",
  "ConditionalExpression",
  "SwitchStatement",
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
  "CatchClause",
]);
const functions = new Set(["FunctionDeclaration", "ArrowFunctionExpression", "FunctionExpression"]);

// Nesting increases the cost of decisions. Each nested function has its own budget.
function complexity(node, depth = 0) {
  if (!node || functions.has(node.type)) return 0;
  const decision = decisions.has(node.type);
  let score = decision ? 1 + depth : 0;
  for (const key of visitorKeys[node.type] ?? []) {
    const value = node[key];
    const next =
      depth + Number(decision && !(key === "alternate" && value?.type === "IfStatement"));
    for (const child of Array.isArray(value) ? value : [value]) {
      score += complexity(child, next);
    }
  }
  return score;
}

function hasObservation(body: FunctionBody | Expression) {
  let observed = false;
  const program: Program = {
    type: "Program",
    sourceType: "module",
    hashbang: null,
    start: body.start,
    end: body.end,
    body:
      body.type === "BlockStatement"
        ? body.body
        : [{ type: "ExpressionStatement", expression: body, start: body.start, end: body.end }],
  };
  new Visitor({
    CallExpression(node) {
      const target = node.callee as AstAccess;
      const propertyName = target.property?.name ?? "";
      if (target.name === "assert" || target.object?.name === "assert" || target.name === "fail") {
        observed = true;
      }
      if (
        target.object?.callee?.name === "expect" &&
        !["toBeDefined", "toBeTruthy"].includes(propertyName)
      ) {
        observed = true;
      }
      if (
        ["expect", "expectTypeOf"].includes(target.object?.object?.callee?.name ?? "") ||
        target.object?.callee?.name === "expectTypeOf" ||
        target.object?.callee?.object?.name === "expect"
      ) {
        observed = true;
      }
    },
  }).visit(program);
  return observed;
}

function resolveImport(file, request, paths) {
  const stem = path.join(path.dirname(file), request);
  const source = stem.replace(/\.jsx?$/, "");
  const candidates = [`${source}.ts`, `${source}.tsx`, stem];
  if (!path.extname(stem)) candidates.push(`${stem}/index.ts`, `${stem}/index.tsx`);
  return candidates.find((candidate) => paths.has(candidate));
}

function testFactory(callee: AstAccess) {
  const factory = callee.type === "CallExpression" ? callee.callee : callee.tag;
  if (factory?.property?.name === "each") return factory.object?.name ?? "";
  return callee.name ?? "";
}

function indexImports(file, module, paths, uses) {
  for (const statement of [...module.staticImports, ...module.staticExports]) {
    for (const entry of statement.entries) {
      const request = (entry.moduleRequest ?? statement.moduleRequest)?.value;
      if (!request?.startsWith(".")) continue;
      const target = resolveImport(file, request, paths);
      if (target) uses.add(`${target}#${entry.importName.name ?? "*"}`);
    }
  }
}

// Formatting and unrelated edits can move a function without changing its syntax.
function syntaxKey(node) {
  return JSON.stringify(node, (name, value) =>
    ["start", "end", "raw"].includes(name)
      ? undefined
      : typeof value === "bigint"
        ? String(value)
        : value,
  );
}

// Consume each existing occurrence once so a second copy still earns a warning.
export function newWarnings(before, after) {
  const key = ({ file, rule, syntax, message }) => JSON.stringify([file, rule, syntax ?? message]);
  const remaining = new Map();
  for (const warning of before) {
    const id = key(warning);
    remaining.set(id, (remaining.get(id) ?? 0) + 1);
  }
  return after.filter((warning) => {
    const id = key(warning);
    const count = remaining.get(id) ?? 0;
    if (!count) return true;
    remaining.set(id, count - 1);
    return false;
  });
}

export function review(files) {
  const warnings = [];
  const blocks = new Map();
  const paths = new Set(files.map(([file]) => file));
  const testUses = new Set();
  const productionUses = new Set();
  const exports = [];
  for (const [file, source] of files) {
    const { program, comments, module } = parseSync(file, source);
    const test = /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(file);
    const uses = test || file.startsWith("apps/desktop/tests/") ? testUses : productionUses;
    // Only attribute statically resolved relative imports. Namespace consumers
    // and production re-exports can use any symbol from the target module.
    indexImports(file, module, paths, uses);
    function warn(node: { start: number }, rule: string, message: string) {
      const line = source.slice(0, node.start).split("\n").length;
      warnings.push({
        file,
        line,
        rule,
        message,
        syntax: rule === "suppression-density" ? undefined : syntaxKey(node),
      });
    }
    const suppressions = comments.filter((c) =>
      /(?:\b(?:(?:oxlint|eslint)-disable|nosemgrep)|(?:^|\s)@ts-expect-error)\b/.test(c.value),
    );
    if (suppressions.length >= 3) {
      warn(
        suppressions[2],
        "suppression-density",
        `${suppressions.length} suppressions in one file`,
      );
    }
    if (test) {
      new Visitor({
        CallExpression(node) {
          if (!["test", "it"].includes(testFactory(node.callee as AstAccess))) return;
          const callback = node.arguments.at(-1);
          if (
            callback &&
            (callback.type === "ArrowFunctionExpression" ||
              callback.type === "FunctionExpression") &&
            callback.body &&
            !hasObservation(callback.body)
          ) {
            warn(
              node,
              "weak-test",
              "Check for an independent outcome assertion or assertion helper",
            );
          }
        },
      }).visit(program);
      continue;
    }
    function checkFunction(node) {
      const score = complexity(node.body);
      if (score > 20) warn(node, "complexity", `Nested decision score ${score} exceeds 20`);
    }
    new Visitor({
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      ArrowFunctionExpression: checkFunction,
      BlockStatement(node) {
        if (node.body.length < 4 || node.end - node.start < 250) return;
        const key = syntaxKey(node.body);
        const first = blocks.get(key);
        if (first) warn(node, "duplicate-block", `Repeated block also found in ${first}`);
        else blocks.set(key, `${file}:${source.slice(0, node.start).split("\n").length}`);
      },
      ExportNamedDeclaration(node) {
        const decl = node.declaration as AstAccess | null;
        const names: Array<AstAccess | undefined> = [
          decl?.id,
          ...(decl?.declarations ?? []).map((d) => d.id),
          ...node.specifiers.map((s) => s.exported as AstAccess),
        ];
        for (const id of names) {
          if (id?.name && file.startsWith("apps/desktop/src/") && !node.source) {
            exports.push({
              file,
              name: id.name,
              line: source.slice(0, node.start).split("\n").length,
            });
          }
        }
      },
    }).visit(program);
  }
  for (const { file, line, name } of exports) {
    const key = `${file}#${name}`;
    if (testUses.has(key) && !productionUses.has(key) && !productionUses.has(`${file}#*`)) {
      warnings.push({
        file,
        line,
        rule: "test-api",
        message: `Only tests import ${name} directly. Review its public visibility`,
      });
    }
  }
  return warnings;
}
