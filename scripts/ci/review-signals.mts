import { posix as path } from "node:path";
import {
  parseSync,
  visitorKeys,
  Visitor,
  type BlockStatement,
  type CallExpression,
  type Comment,
  type EcmaScriptModule,
  type Expression,
  type Node,
  type Program,
} from "oxc-parser";
import { parse } from "smol-toml";

type DependencyGroup = Record<string, unknown>;

type DependencyManifest = {
  dependencies?: DependencyGroup;
  optionalDependencies?: DependencyGroup;
  target?: Record<string, { dependencies?: DependencyGroup }>;
};

type ReviewWarning = {
  file: string;
  line: number;
  rule: string;
  message: string;
  syntax?: string;
};

function memberName(node: Node | null | undefined): string | undefined {
  if (node?.type !== "MemberExpression") return undefined;
  if (node.computed) {
    return node.property.type === "Literal" && typeof node.property.value === "string"
      ? node.property.value
      : undefined;
  }
  return node.property.type === "Identifier" ? node.property.name : undefined;
}

function isNamed(node: Node | null | undefined, name: string): boolean {
  return node?.type === "Identifier" && node.name === name;
}

export function productionDeps(file: string, source: string): string[] {
  if (!source) return [];
  const manifest = (
    file.endsWith(".toml") ? parse(source) : JSON.parse(source)
  ) as DependencyManifest;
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
function complexity(node: Node | null | undefined, depth = 0): number {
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

function hasObservation(body: Expression | BlockStatement): boolean {
  let observed = false;
  new Visitor({
    CallExpression(node: CallExpression) {
      const target = node.callee;
      const targetObject = target.type === "MemberExpression" ? target.object : undefined;
      const targetProperty = memberName(target);
      const targetObjectCallee =
        targetObject?.type === "CallExpression" ? targetObject.callee : undefined;
      const targetObjectCalleeObject =
        targetObjectCallee?.type === "MemberExpression" ? targetObjectCallee.object : undefined;
      const targetObjectObject =
        targetObject?.type === "MemberExpression" ? targetObject.object : undefined;
      const targetObjectObjectCallee =
        targetObjectObject?.type === "CallExpression" ? targetObjectObject.callee : undefined;
      if (isNamed(target, "assert") || isNamed(targetObject, "assert") || isNamed(target, "fail")) {
        observed = true;
      }
      if (
        isNamed(targetObjectCallee, "expect") &&
        !["toBeDefined", "toBeTruthy"].includes(targetProperty ?? "")
      ) {
        observed = true;
      }
      if (
        isNamed(targetObjectObjectCallee, "expect") ||
        isNamed(targetObjectObjectCallee, "expectTypeOf") ||
        isNamed(targetObjectCallee, "expectTypeOf") ||
        isNamed(targetObjectCalleeObject, "expect")
      ) {
        observed = true;
      }
    },
  }).visit({
    type: "Program",
    sourceType: "module",
    hashbang: null,
    start: 0,
    end: 0,
    body:
      body.type === "BlockStatement"
        ? body.body
        : [
            {
              type: "ExpressionStatement",
              start: body.start,
              end: body.end,
              expression: body,
            },
          ],
  } satisfies Program);
  return observed;
}

function resolveImport(file: string, request: string, paths: Set<string>): string | undefined {
  const stem = path.join(path.dirname(file), request);
  const source = stem.replace(/\.jsx?$/, "");
  const candidates = [`${source}.ts`, `${source}.tsx`, stem];
  if (!path.extname(stem)) candidates.push(`${stem}/index.ts`, `${stem}/index.tsx`);
  return candidates.find((candidate) => paths.has(candidate));
}

function testFactory(callee: Expression): string | undefined {
  const factory =
    callee.type === "CallExpression"
      ? callee.callee
      : callee.type === "TaggedTemplateExpression"
        ? callee.tag
        : undefined;
  if (factory?.type === "MemberExpression" && memberName(factory) === "each") {
    return factory.object.type === "Identifier" ? factory.object.name : undefined;
  }
  return callee.type === "Identifier" ? callee.name : undefined;
}

function indexImports(
  file: string,
  module: EcmaScriptModule,
  paths: Set<string>,
  uses: Set<string>,
) {
  for (const statement of [...module.staticImports, ...module.staticExports]) {
    const statementRequest =
      "moduleRequest" in statement ? statement.moduleRequest.value : undefined;
    for (const entry of statement.entries) {
      const entryRequest = "moduleRequest" in entry ? entry.moduleRequest?.value : undefined;
      const request = entryRequest ?? statementRequest;
      if (!request?.startsWith(".")) continue;
      const target = resolveImport(file, request, paths);
      if (target) uses.add(`${target}#${entry.importName.name ?? "*"}`);
    }
  }
}

// Formatting and unrelated edits can move a function without changing its syntax.
function syntaxKey(node: Node | Node[] | Comment): string | undefined {
  return JSON.stringify(node, (name, value) =>
    ["start", "end", "raw"].includes(name)
      ? undefined
      : typeof value === "bigint"
        ? String(value)
        : value,
  );
}

// Consume each existing occurrence once so a second copy still earns a warning.
export function newWarnings(before: ReviewWarning[], after: ReviewWarning[]): ReviewWarning[] {
  const key = ({ file, rule, syntax, message }: ReviewWarning) =>
    JSON.stringify([file, rule, syntax ?? message]);
  const remaining = new Map<string, number>();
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

export function review(files: Array<[string, string]>): ReviewWarning[] {
  const warnings: ReviewWarning[] = [];
  const blocks = new Map<string, string>();
  const paths = new Set(files.map(([file]) => file));
  const testUses = new Set<string>();
  const productionUses = new Set<string>();
  const exports: Array<{ file: string; name: string; line: number }> = [];
  for (const [file, source] of files) {
    const { program, comments, module } = parseSync(file, source);
    const test = /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(file);
    const uses = test || file.startsWith("apps/desktop/tests/") ? testUses : productionUses;
    // Only attribute statically resolved relative imports. Namespace consumers
    // and production re-exports can use any symbol from the target module.
    indexImports(file, module, paths, uses);
    function warn(node: Node | Comment, rule: string, message: string) {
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
        CallExpression(node: CallExpression) {
          if (!["test", "it"].includes(testFactory(node.callee) ?? "")) return;
          const callback = node.arguments.at(-1);
          if (
            (callback?.type === "ArrowFunctionExpression" ||
              callback?.type === "FunctionExpression") &&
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
    function checkFunction(node: Node) {
      if (!("body" in node) || !node.body) return;
      const body = node.body as Expression | BlockStatement;
      const score = complexity(body);
      if (score > 20) warn(node, "complexity", `Nested decision score ${score} exceeds 20`);
    }
    new Visitor({
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      ArrowFunctionExpression: checkFunction,
      BlockStatement(node: BlockStatement) {
        if (node.body.length < 4 || node.end - node.start < 250) return;
        const key = syntaxKey(node.body);
        if (key === undefined) return;
        const first = blocks.get(key);
        if (first) warn(node, "duplicate-block", `Repeated block also found in ${first}`);
        else blocks.set(key, `${file}:${source.slice(0, node.start).split("\n").length}`);
      },
      ExportNamedDeclaration(node) {
        const decl = node.declaration;
        const names: string[] = [];
        if (decl) {
          if (decl.type === "VariableDeclaration") {
            for (const declarator of decl.declarations) {
              if (declarator.id.type === "Identifier") names.push(declarator.id.name);
            }
          } else if ("id" in decl && decl.id?.type === "Identifier") {
            names.push(decl.id.name);
          }
        }
        for (const specifier of node.specifiers) {
          const exported = specifier.exported;
          if (exported.type === "Identifier") names.push(exported.name);
          else if (exported.type === "Literal") names.push(String(exported.value));
        }
        for (const name of names) {
          if (name && file.startsWith("apps/desktop/src/") && !node.source) {
            exports.push({
              file,
              name,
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
