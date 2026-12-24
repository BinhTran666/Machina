import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

const providers = ["provider-linear", "provider-github", "provider-azdo"];
const edges = {
  domain: [],
  "ipc-protocol": ["domain"],
  platform: ["domain"],
  persistence: ["domain", "review-engine"],
  worktree: ["domain", "platform"],
  "review-engine": ["domain"],
  "acp-runtime": ["domain", "platform"],
  "provider-github": ["domain"],
  "provider-linear": ["domain"],
  "provider-azdo": ["domain"],
  daemon: [
    "domain",
    "platform",
    "persistence",
    "worktree",
    "review-engine",
    "acp-runtime",
    "ipc-protocol",
  ],
  "wsl-relay": ["ipc-protocol", "platform"],
  "desktop-tauri": ["platform", "ipc-protocol", "domain", ...providers],
};

export function checkEdge(owner, dependency) {
  const from = owner.replace(/^machina-/, "");
  const to = dependency.replace(/^machina-/, "");
  const pure = ["domain", "review-engine", "ipc-protocol"].includes(from);
  const forbidden =
    (dependency.startsWith("machina-") && !edges[from]?.includes(to)) ||
    (pure && ["tokio", "reqwest", "sqlx"].includes(dependency)) ||
    (dependency === "rusqlite" && from !== "persistence") ||
    (/^tauri($|-)/.test(dependency) && from !== "desktop-tauri");
  if (forbidden) throw new Error(`forbidden dependency: ${owner} -> ${dependency}`);
}

export function checkSources(root) {
  for (const file of readdirSync(root, { recursive: true })) {
    if (/\.(?:[jt]sx?|[cm][jt]s)$/.test(file)) {
      checkSource(file.replaceAll("\\", "/"), readFileSync(posix.join(root, file), "utf8"));
    }
  }
}

function specifier(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0].value.cooked;
  return null;
}

export function checkSource(file, source) {
  if (!file.startsWith("picker/") && !file.startsWith("features/")) return;
  const { module, errors, program } = parseSync(file, source);
  if (errors.length) throw new Error(`Cannot parse ${file}: ${errors[0].message}`);
  const specs = [
    ...module.staticImports.map((i) => i.moduleRequest.value),
    ...module.staticExports.flatMap((e) =>
      e.entries.map((i) => i.moduleRequest?.value).filter(Boolean),
    ),
  ];
  new Visitor({
    ImportExpression(node) {
      specs.push(specifier(node.source));
    },
    CallExpression(node) {
      if (node.callee.type === "Identifier" && node.callee.name === "require") {
        specs.push(specifier(node.arguments[0]));
      }
    },
  }).visit(program);
  const feature = file.split("/")[1];
  for (const spec of specs) {
    const relative = spec?.startsWith("./") || spec?.startsWith("../");
    const target = relative ? posix.join(posix.dirname(file), spec) : spec;
    if (file.startsWith("picker/") && (!relative || !target?.startsWith("picker/"))) {
      throw new Error(`picker cannot import ${spec ?? "a computed path"} in ${file}`);
    }
    if (!target) throw new Error(`Cannot check computed import in ${file}`);
    const [root, owner, ...rest] = target.split("/");
    if (
      file.startsWith("features/") &&
      root === "features" &&
      owner !== feature &&
      rest.length &&
      !/^index(\.tsx?)?$/.test(rest.join("/"))
    ) {
      throw new Error(`${file} imports a sibling's private module: ${spec}`);
    }
  }
}

export function checkCapability(capability) {
  const { identifier, windows, remote, webviews, permissions, local } = capability;
  if (
    identifier !== "shell" ||
    windows ||
    remote ||
    local === false ||
    JSON.stringify(webviews) !== '["shell"]' ||
    JSON.stringify(permissions) !== '["allow-shell-info"]'
  ) {
    throw new Error("Unexpected capability: review shell permissions and isolation");
  }
}
