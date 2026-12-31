import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseSync, Visitor } from "oxc-parser";
import { parse } from "smol-toml";
import { checkCode } from "./code-quality.mts";

type LintRule = {
  name: string;
  level: unknown;
  priority: number;
};

type LintSpec = string | { level?: unknown; priority?: unknown };

type LintManifest = {
  workspace?: {
    lints?: Record<string, Record<string, LintSpec>>;
  };
};

function lintRules(manifest: string): LintRule[] {
  const rules: LintRule[] = [];
  const parsed = parse(manifest) as LintManifest;
  for (const [tool, entries] of Object.entries(parsed.workspace?.lints ?? {})) {
    for (const [lint, spec] of Object.entries(entries)) {
      const name = (tool === "rust" ? lint : `${tool}::${lint}`).replaceAll("-", "_");
      const level = typeof spec === "string" ? spec : (spec.level ?? spec);
      const priority = typeof spec === "string" ? 0 : (spec.priority ?? 0);
      rules.push({
        name,
        level,
        priority: typeof priority === "number" ? priority : 0,
      });
    }
  }
  return rules;
}

function protectedLevel(level: unknown) {
  return level === "deny" || level === "forbid";
}

let groups: Map<string, string[]> | undefined;
function lintGroups(): Map<string, string[]> {
  if (groups) return groups;
  const help = execFileSync("clippy-driver", ["-W", "help"], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const catalog = new Map();
  for (const line of help.split(/\r?\n/)) {
    const match = /^\s*([\w:-]+)\s{2,}([\w:-]+(?:, [\w:-]+)*)\s*$/.exec(line);
    if (match) {
      catalog.set(match[1].replaceAll("-", "_"), match[2].replaceAll("-", "_").split(", "));
    }
  }
  // The pinned driver reports the clippy::all group under its canonical name.
  const all = catalog.get("clippy::all") ?? catalog.get("clippy::default");
  if (!all?.length) throw new Error("Cannot read Clippy lint groups from the pinned toolchain");
  catalog.set("clippy::all", all);
  groups = catalog;
  return groups;
}

function effectiveLevels(rules: LintRule[]) {
  // Preserve manifest order for diagnostics while applying lower priorities first.
  const levels = new Map<string, unknown>(rules.map(({ name, level }) => [name, level]));
  for (const { name, level } of rules.toSorted((a, b) => a.priority - b.priority)) {
    levels.set(name, level);
    for (const member of lintGroups().get(name) ?? []) levels.set(member, level);
  }
  return levels;
}
export function weakenedLints(before: string, after: string) {
  const oldRules = lintRules(before);
  const newRules = lintRules(after);
  if (JSON.stringify(oldRules) === JSON.stringify(newRules)) return [];
  const current = effectiveLevels(newRules);
  return [...effectiveLevels(oldRules)]
    .filter(
      ([name, level]) =>
        protectedLevel(level) &&
        (!protectedLevel(current.get(name)) ||
          (level === "forbid" && current.get(name) !== "forbid")),
    )
    .map(([name]) => name);
}

const workspaceLints = new Set(
  lintRules(readFileSync(new URL("../../Cargo.toml", import.meta.url), "utf8"))
    .filter((rule) => protectedLevel(rule.level))
    .map((rule) => rule.name),
);

function baseManifest(root: string, revision: string) {
  try {
    return execFileSync("git", ["show", `${revision}:Cargo.toml`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(
      `Cannot read Cargo.toml at REVIEW_BASE ${
        revision
      }. Fetch the base commit before checking workspace lint levels.`,
    );
  }
}

const FORBIDDEN_TS_COMMENT_RE = /(?:^|\n)[/\s*]*@ts-(?:ignore|nocheck)\b/;
const SUPPRESSION_RE =
  /(?:(?:^|\n)[/\s*]*(?:(?:eslint|oxlint)-disable(?:-next-line|-line)?|@ts-expect-error)\b|\bnosemgrep\b)/;
const SUPPRESSION_REASON_RE = /(?:--\s+\S.{6,}|@ts-expect-error\s*:?\s+\S.{6,})/;
const RUST_LINT_ATTR_RE =
  /#!?\[\s*(?:(?:allow|expect)\s*\(([\s\S]*?)\)|cfg_attr\s*\([^,]+,\s*(?:allow|expect)\s*\(([\s\S]*?)\)\s*\))\s*\]/g;
const RUST_BARE_IGNORE_RE = /#\[\s*ignore(?:\s*=\s*"\s*")?\s*\]/g;
const CLIENT_SECRET_ENVS = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "LINEAR_API_KEY",
  "AZURE_DEVOPS_EXT_PAT",
  "AZDO_PAT",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "SEMGREP_APP_TOKEN",
  "VITE_GITHUB_TOKEN",
  "VITE_GH_TOKEN",
  "VITE_LINEAR_API_KEY",
  "VITE_AZURE_DEVOPS_EXT_PAT",
  "VITE_AZDO_PAT",
  "VITE_ANTHROPIC_API_KEY",
  "VITE_OPENAI_API_KEY",
]);
const ALLOWED_SHELL_SHIM_FILES = new Set([
  "scripts/tasks.mts",
  "scripts/ci/audit-policy.mts",
  "scripts/ci/resolve-ci-paths.mts",
]);

function lineAt(source: string, offset: number) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

function isTestFile(file: string) {
  return file.startsWith("apps/desktop/tests/") || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
}

export function checkTrackedFilesHygiene(trackedFiles: string[]) {
  const findings = [];
  for (const rawFile of trackedFiles) {
    const file = rawFile.replaceAll("\\", "/");
    if (/(?:^|\/)\.env(?:\.|$)/.test(file) && !/(?:^|\/)\.env\.(?:example|template)$/.test(file)) {
      findings.push({
        file,
        line: 1,
        rule: "no-tracked-env-or-local",
        message: "Tracked .env file must not be committed; keep credentials outside Git",
      });
    }
    if (file.startsWith(".local/")) {
      findings.push({
        file,
        line: 1,
        rule: "no-tracked-env-or-local",
        message: "Files under .local/ are local scratch/logs and must not be committed",
      });
    }
  }
  return findings;
}

export function checkTauriCsp(tauriConfig) {
  const findings = [];
  const csp = tauriConfig?.app?.security?.csp;
  if (typeof csp !== "string" || !csp.trim()) {
    findings.push({
      file: "apps/desktop/src-tauri/tauri.conf.json",
      line: 1,
      rule: "tauri-csp-hardening",
      message: "Tauri security.csp must be configured and non-empty",
    });
    return findings;
  }

  const directives = new Map();
  for (const rawPart of csp.split(";")) {
    const tokens = rawPart.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    directives.set(
      name,
      tokens.slice(1).map((t) => t.toLowerCase()),
    );
  }

  for (const [dir, values] of directives) {
    if (values.includes("'unsafe-eval'")) {
      findings.push({
        file: "apps/desktop/src-tauri/tauri.conf.json",
        line: 1,
        rule: "tauri-csp-hardening",
        message: `Tauri CSP directive '${dir}' must not allow 'unsafe-eval'`,
      });
    }
  }

  const defaultSrc = directives.get("default-src");
  if (!defaultSrc || defaultSrc.length !== 1 || defaultSrc[0] !== "'self'") {
    findings.push({
      file: "apps/desktop/src-tauri/tauri.conf.json",
      line: 1,
      rule: "tauri-csp-hardening",
      message: "Tauri CSP must pin default-src strictly to 'self'",
    });
  }

  for (const sensitiveDir of ["default-src", "script-src"]) {
    const values = directives.get(sensitiveDir) ?? [];
    if (values.includes("'unsafe-inline'") || values.includes("*")) {
      findings.push({
        file: "apps/desktop/src-tauri/tauri.conf.json",
        line: 1,
        rule: "tauri-csp-hardening",
        message: `Tauri CSP directive '${sensitiveDir}' must not allow 'unsafe-inline' or '*'`,
      });
    }
  }

  const connectSrc = directives.get("connect-src") ?? [];
  if (connectSrc.includes("*")) {
    findings.push({
      file: "apps/desktop/src-tauri/tauri.conf.json",
      line: 1,
      rule: "tauri-csp-hardening",
      message: "Tauri CSP directive 'connect-src' must not grant wildcard '*'",
    });
  }
  return findings;
}

export function checkPlaywrightVersionParity(rootPkg, desktopPkg) {
  const findings = [];
  const rootVer = rootPkg?.devDependencies?.["playwright-core"];
  const desktopVer = desktopPkg?.devDependencies?.["@playwright/test"];
  if (!rootVer || !desktopVer || rootVer !== desktopVer) {
    findings.push({
      file: "package.json",
      line: 1,
      rule: "playwright-version-parity",
      message: `playwright-core (${rootVer ?? "missing"}) must match @playwright/test (${desktopVer ?? "missing"}) so fixture and E2E browser revisions stay pinned together`,
    });
  }
  return findings;
}

function stripRustCommentsPreservingLines(source) {
  let out = "";
  let i = 0;
  let inString = false;
  let blockDepth = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        out += "  ";
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === "\\" && i + 1 < source.length) {
        out += ch + next;
        i += 2;
      } else {
        if (ch === '"') inString = false;
        out += ch;
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
    i += 1;
  }
  return out;
}

export function inspectRustSource(rawFile, source, protectedNames = workspaceLints) {
  const file = rawFile.replaceAll("\\", "/");
  const findings = [];
  const normalized = source.replaceAll("\r\n", "\n");
  const originalLines = normalized.split("\n");
  const codeOnly = stripRustCommentsPreservingLines(normalized);
  const isProdSrc = /^(?:crates|apps)\/[^/]+(?:\/src-tauri)?\/src\//.test(file);

  if (isProdSrc) {
    for (const match of codeOnly.matchAll(RUST_LINT_ATTR_RE)) {
      const inner = match[1] ?? match[2] ?? "";
      const line = lineAt(codeOnly, match.index ?? 0);
      if (inner.split(",").some((part) => protectedNames.has(part.replaceAll(/\s/g, "")))) {
        findings.push({
          file,
          line,
          rule: "no-unexplained-suppression",
          message:
            "Do not bypass workspace safety lints (#[allow/expect(unsafe_code|unused_must_use|clippy::unwrap_used|...)]) in production Rust code",
        });
      } else {
        const prevLine = line >= 2 ? originalLines[line - 2] : "";
        const sameLine = originalLines[line - 1] ?? "";
        if (!/reason\s*=/.test(inner) && !/\/\/\s*reason\s*:/.test(`${prevLine}\n${sameLine}`)) {
          findings.push({
            file,
            line,
            rule: "no-unexplained-suppression",
            message:
              "Explain #[allow(...)] / #[expect(...)] with reason = \"...\" or a preceding '// reason: ...' comment",
          });
        }
      }
    }
  }

  for (const match of codeOnly.matchAll(RUST_BARE_IGNORE_RE)) {
    findings.push({
      file,
      line: lineAt(codeOnly, match.index ?? 0),
      rule: "no-hidden-test-skip",
      message: 'Rust #[ignore] tests must include a reason: #[ignore = "reason and tracking link"]',
    });
  }
  return findings;
}

function memberPropertyName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function isStaticStringExpr(node) {
  if (!node) return false;
  if (node.type === "Literal" && typeof node.value === "string") return true;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return true;
  return false;
}

function isEnvContainer(node) {
  if (!node) return false;
  if (node.type === "ChainExpression") return isEnvContainer(node.expression);
  if (node.type !== "MemberExpression") return false;
  const prop = memberPropertyName(node.property);
  if (prop !== "env") return false;
  return (
    (node.object?.type === "Identifier" && node.object.name === "process") ||
    node.object?.type === "MetaProperty"
  );
}

function collectCalleeChain(node) {
  if (!node) return [];
  if (node.type === "ChainExpression") return collectCalleeChain(node.expression);
  if (node.type === "Identifier") return [node.name];
  if (node.type === "MemberExpression") {
    const prop = memberPropertyName(node.property);
    return [...collectCalleeChain(node.object), ...(prop ? [prop] : [])];
  }
  if (node.type === "CallExpression") {
    return collectCalleeChain(node.callee);
  }
  return [];
}

function collectChildProcessBindings(moduleInfo) {
  const named = new Map();
  const namespaces = new Set();
  for (const imp of moduleInfo.staticImports ?? []) {
    const mod = imp.moduleRequest?.value;
    if (mod !== "node:child_process" && mod !== "child_process") continue;
    for (const entry of imp.entries ?? []) {
      const local = entry.localName?.value;
      const imported = entry.importName?.name;
      const kind = entry.importName?.kind;
      if (kind === "NamespaceObject" || kind === "Default") {
        if (local) namespaces.add(local);
      } else if (local && imported) {
        named.set(local, imported);
      }
    }
  }
  return { named, namespaces };
}

export function inspectJsTsSource(rawFile, source) {
  const file = rawFile.replaceAll("\\", "/");
  const findings = [];
  if (file === "apps/desktop/src/bindings/bindings.ts") return findings;
  const normalized = source.replaceAll("\r\n", "\n");

  const { comments, errors, module: moduleInfo, program } = parseSync(file, normalized);
  if (errors.length > 0) {
    findings.push({
      file,
      line: 1,
      rule: "parse-error",
      message: `Cannot parse ${file}: ${errors[0].message}`,
    });
    return findings;
  }

  for (const comment of comments ?? []) {
    const text = comment.value ?? "";
    if (FORBIDDEN_TS_COMMENT_RE.test(text)) {
      findings.push({
        file,
        line: lineAt(normalized, comment.start),
        rule: "no-unexplained-suppression",
        message:
          "Remove @ts-ignore / @ts-nocheck; fix the type or use a documented @ts-expect-error",
      });
    } else if (SUPPRESSION_RE.test(text) && !SUPPRESSION_REASON_RE.test(text)) {
      findings.push({
        file,
        line: lineAt(normalized, comment.start),
        rule: "no-unexplained-suppression",
        message: "Lint or security suppressions require a concrete explanation after '-- '",
      });
    }
  }

  const inDesktopSrc = file.startsWith("apps/desktop/src/");
  const inScripts = file.startsWith("scripts/") && !isTestFile(file);
  const inTests = isTestFile(file);
  checkCode(program, comments, {
    inTests,
    browser:
      file.startsWith("apps/desktop/tests/e2e/") || file.startsWith("apps/desktop/tests/support/"),
    report(node, rule, message) {
      findings.push({ file, line: lineAt(normalized, node.start), rule, message });
    },
  });
  const cpBindings = inScripts
    ? collectChildProcessBindings(moduleInfo)
    : { named: new Map(), namespaces: new Set() };

  new Visitor({
    JSXAttribute(node) {
      if (inDesktopSrc && node.name?.name === "dangerouslySetInnerHTML") {
        findings.push({
          file,
          line: lineAt(normalized, node.start),
          rule: "no-dangerous-dom-or-eval",
          message: "Avoid dangerouslySetInnerHTML in desktop React components (XSS risk)",
        });
      }
    },
    AssignmentExpression(node) {
      if (inDesktopSrc && node.left?.type === "MemberExpression") {
        const prop = memberPropertyName(node.left.property);
        if (prop === "innerHTML" || prop === "outerHTML") {
          findings.push({
            file,
            line: lineAt(normalized, node.start),
            rule: "no-dangerous-dom-or-eval",
            message: `Avoid assigning .${prop} directly (XSS risk)`,
          });
        }
      }
    },
    NewExpression(node) {
      if (
        (inDesktopSrc || inScripts) &&
        node.callee?.type === "Identifier" &&
        node.callee.name === "Function"
      ) {
        findings.push({
          file,
          line: lineAt(normalized, node.start),
          rule: "no-dangerous-dom-or-eval",
          message: "Avoid dynamic code execution with new Function()",
        });
      }
    },
    VariableDeclarator(node) {
      if (!inDesktopSrc) return;
      if (node.id?.type === "ObjectPattern" && isEnvContainer(node.init)) {
        for (const prop of node.id.properties ?? []) {
          if (!("key" in prop)) continue;
          const envKey = memberPropertyName(prop.key);
          if (envKey && CLIENT_SECRET_ENVS.has(envKey)) {
            findings.push({
              file,
              line: lineAt(normalized, prop.start),
              rule: "no-client-provider-secrets",
              message: `Desktop UI code must not destructure server/provider credential env '${envKey}'`,
            });
          }
        }
      }
    },
    MemberExpression(node) {
      if (!inDesktopSrc) return;
      if (isEnvContainer(node.object)) {
        const envKey = memberPropertyName(node.property);
        if (envKey && CLIENT_SECRET_ENVS.has(envKey)) {
          findings.push({
            file,
            line: lineAt(normalized, node.start),
            rule: "no-client-provider-secrets",
            message: `Desktop UI code must not read server/provider credential env '${envKey}'`,
          });
        }
      }
    },
    CallExpression(node) {
      const callee = node.callee;
      if (inDesktopSrc || inScripts) {
        if (
          callee?.type === "Identifier" &&
          (callee.name === "eval" || callee.name === "Function")
        ) {
          findings.push({
            file,
            line: lineAt(normalized, node.start),
            rule: "no-dangerous-dom-or-eval",
            message: `Avoid ${callee.name}() dynamic code execution`,
          });
        }
        if (callee?.type === "MemberExpression") {
          const prop = memberPropertyName(callee.property);
          if (
            prop === "eval" &&
            callee.object?.type === "Identifier" &&
            (callee.object.name === "globalThis" || callee.object.name === "window")
          ) {
            findings.push({
              file,
              line: lineAt(normalized, node.start),
              rule: "no-dangerous-dom-or-eval",
              message: `Avoid ${callee.object.name}.eval() dynamic code execution`,
            });
          }
          if (
            inDesktopSrc &&
            (prop === "insertAdjacentHTML" ||
              ((prop === "write" || prop === "writeln") &&
                callee.object?.type === "Identifier" &&
                callee.object.name === "document"))
          ) {
            findings.push({
              file,
              line: lineAt(normalized, node.start),
              rule: "no-dangerous-dom-or-eval",
              message: `Avoid DOM HTML injection via ${prop}()`,
            });
          }
        }
      }

      if (inScripts) {
        let cpFn = null;
        if (callee?.type === "Identifier" && cpBindings.named.has(callee.name)) {
          cpFn = cpBindings.named.get(callee.name);
        } else if (
          callee?.type === "MemberExpression" &&
          callee.object?.type === "Identifier" &&
          cpBindings.namespaces.has(callee.object.name)
        ) {
          cpFn = memberPropertyName(callee.property);
        }

        if ((cpFn === "exec" || cpFn === "execSync") && !isStaticStringExpr(node.arguments[0])) {
          findings.push({
            file,
            line: lineAt(normalized, node.start),
            rule: "no-unsafe-script-shell",
            message: `Use execFileSync/spawnSync with an argv array instead of dynamic ${cpFn}()`,
          });
        }
        if (
          (cpFn === "spawn" ||
            cpFn === "spawnSync" ||
            cpFn === "execFile" ||
            cpFn === "execFileSync") &&
          !ALLOWED_SHELL_SHIM_FILES.has(file)
        ) {
          for (const arg of node.arguments) {
            if (arg?.type !== "ObjectExpression") continue;
            for (const prop of arg.properties) {
              if (prop.type === "Property" && memberPropertyName(prop.key) === "shell") {
                const isExplicitFalse =
                  prop.value?.type === "Literal" && prop.value.value === false;
                if (!isExplicitFalse) {
                  findings.push({
                    file,
                    line: lineAt(normalized, prop.start),
                    rule: "no-unsafe-script-shell",
                    message:
                      "Avoid shell execution options in scripts; invoke binaries directly with argv arrays",
                  });
                }
              }
            }
          }
        }
      }

      if (inTests) {
        if (
          callee?.type === "Identifier" &&
          ["fit", "fdescribe", "xit", "xdescribe"].includes(callee.name)
        ) {
          findings.push({
            file,
            line: lineAt(normalized, node.start),
            rule: "no-hidden-test-skip",
            message: `Remove focused or disabled test call '${callee.name}()'`,
          });
        }

        const chain = collectCalleeChain(callee);
        const rootName = chain[0];
        if (["test", "it", "describe", "suite"].includes(rootName ?? "")) {
          const modifiers = chain.slice(1);
          if (modifiers.includes("only")) {
            findings.push({
              file,
              line: lineAt(normalized, node.start),
              rule: "no-hidden-test-skip",
              message: `Remove focused test '${chain.join(".")}()'`,
            });
          }
          if (modifiers.includes("skip") || modifiers.includes("fixme")) {
            const firstArg = node.arguments[0];
            const isUnconditional =
              !firstArg ||
              firstArg.type === "TemplateLiteral" ||
              (firstArg.type === "Literal" &&
                (typeof firstArg.value === "string" || firstArg.value === true));
            if (isUnconditional) {
              findings.push({
                file,
                line: lineAt(normalized, node.start),
                rule: "no-hidden-test-skip",
                message: `Remove unconditional '${chain.join(".")}()'`,
              });
            }
          }
          // Catch node:test options object: test("name", { skip: true | "msg", only: true }, fn)
          for (const arg of node.arguments) {
            if (arg?.type !== "ObjectExpression") continue;
            for (const prop of arg.properties) {
              if (prop.type !== "Property") continue;
              const optName = memberPropertyName(prop.key);
              if (optName !== "skip" && optName !== "only") continue;
              const isTrueOrString =
                prop.value?.type === "TemplateLiteral" ||
                (prop.value?.type === "Literal" &&
                  (prop.value.value === true || typeof prop.value.value === "string"));
              if (isTrueOrString) {
                findings.push({
                  file,
                  line: lineAt(normalized, prop.start),
                  rule: "no-hidden-test-skip",
                  message: `Remove '${optName}' option on test call`,
                });
              }
            }
          }
        }
      }
    },
  }).visit(program);

  return findings;
}

export function runRepositoryQualityGuard(root = process.cwd()) {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);

  const findings = [...checkTrackedFilesHygiene(tracked)];
  const base = process.env.REVIEW_BASE;
  const revision = base && !/^0+$/.test(base) ? base : "HEAD";
  if (revision !== "HEAD" && !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error("Expected a full commit SHA for REVIEW_BASE");
  }
  const before = baseManifest(root, revision);
  const current = readFileSync(path.join(root, "Cargo.toml"), "utf8");
  for (const name of weakenedLints(before, current)) {
    findings.push({
      file: "Cargo.toml",
      line: 1,
      rule: "workspace-lint-level",
      message: `Do not remove or weaken ${name}`,
    });
  }

  const tauriConfPath = path.join(root, "apps/desktop/src-tauri/tauri.conf.json");
  if (existsSync(tauriConfPath)) {
    findings.push(...checkTauriCsp(JSON.parse(readFileSync(tauriConfPath, "utf8"))));
  }

  const rootPkgPath = path.join(root, "package.json");
  const desktopPkgPath = path.join(root, "apps/desktop/package.json");
  if (existsSync(rootPkgPath) && existsSync(desktopPkgPath)) {
    findings.push(
      ...checkPlaywrightVersionParity(
        JSON.parse(readFileSync(rootPkgPath, "utf8")),
        JSON.parse(readFileSync(desktopPkgPath, "utf8")),
      ),
    );
  }

  const filesToScan = [...new Set([...tracked, ...untracked])].sort();
  let scannedCount = 0;

  for (const rel of filesToScan) {
    if (rel.startsWith(".semgrep/tests/") || rel.startsWith("tests/guardrails/")) continue;
    const full = path.join(root, rel);
    if (!existsSync(full)) continue;

    if (
      /^(?:apps\/desktop\/src|apps\/desktop\/tests|scripts)\//.test(rel) &&
      /\.(?:[cm]?[jt]sx?)$/.test(rel)
    ) {
      scannedCount += 1;
      findings.push(...inspectJsTsSource(rel, readFileSync(full, "utf8")));
    } else if (/^(?:crates|apps)\//.test(rel) && rel.endsWith(".rs")) {
      scannedCount += 1;
      findings.push(...inspectRustSource(rel, readFileSync(full, "utf8")));
    }
  }

  return { scannedCount, findings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { scannedCount, findings } = runRepositoryQualityGuard();
  const statusLine =
    findings.length === 0
      ? `Quality & static security guard passed (${scannedCount} files scanned, 0 findings)`
      : `Quality & static security guard failed (${findings.length} finding(s) across ${scannedCount} files)`;
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    console.error(statusLine);
    process.exitCode = 1;
  } else {
    console.log(statusLine);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `## Coding-Agent Quality & Static Security Guard\n\n${statusLine}\n\n`,
    );
  }
}
