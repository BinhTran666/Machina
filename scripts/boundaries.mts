import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

const providers = ["provider-linear", "provider-github", "provider-azdo"];
const edges = {
  // Session identity flows from domain to IPC and the daemon. Drivers and
  // storage must not import the wire protocol or the daemon's composition root.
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

const VAGUE_SEGMENT = /(?:^|[-_.])(?:helpers|utils?|misc)(?:[-_.]|$)/i;
const VAGUE_CAMEL_SEGMENT =
  /(?:^|[A-Za-z0-9])(?:Helpers|Utils?|Misc)(?:[A-Z_.-]|$)|(?:^|[-_.])(?:helpers|utils?|misc)[A-Z]/;
const FIXTURE_IMPORT = /\.fixture(?:\.[cm]?[jt]sx?)?(?:[?#].*)?$/i;
const ARBITRARY_FONT_SIZE =
  /(?:^|\s)!?(?:(?:\[[^\]\s]*\]|[^\s:[\]])+:)*!?text-\[(?:length:)?[\d.]+(?:px|rem|em)\]!?(?:\s|$)/;
const SOFTENED_FOREGROUND =
  /(?:^|\s)!?(?:(?:\[[^\]\s]*\]|[^\s:[\]])+:)*!?text-(?:fg|foreground)\/\d+!?(?:\s|$)/;
const WEAKENED_FOCUS_RING =
  /(?:^|\s)!?(?:(?:\[[^\]\s]*\]|[^\s:[\]])+:)*!?ring-(?:focus-ring|ring)\/\d+!?(?:\s|$)/;

function isFixtureAllowed(file) {
  return (
    file.startsWith("component-fixtures/") || /\.(?:fixture|test|spec)\.[cm]?[jt]sx?$/.test(file)
  );
}

export function checkStyleTokens(file, source) {
  if (
    file === "bindings/bindings.ts" ||
    file.startsWith("component-fixtures/") ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  ) {
    return;
  }
  const { errors, program } = parseSync(file, source);
  if (errors.length) throw new Error(`Cannot parse ${file}: ${errors[0].message}`);
  const checkText = (value) => {
    if (typeof value !== "string") return;
    if (ARBITRARY_FONT_SIZE.test(value)) {
      throw new Error(
        `Arbitrary font size in ${file}: use Tailwind scale tokens (text-xs, text-sm, ...) per docs/styleguide.md`,
      );
    }
    if (SOFTENED_FOREGROUND.test(value)) {
      throw new Error(
        `Softened foreground in ${file}: use text-fg-muted instead of text-fg/N per docs/styleguide.md`,
      );
    }
    if (WEAKENED_FOCUS_RING.test(value)) {
      throw new Error(
        `Weakened focus ring in ${file}: keep ring-focus-ring opaque for 3:1 contrast per docs/styleguide.md`,
      );
    }
  };
  new Visitor({
    Literal(node) {
      checkText(node.value);
    },
    TemplateElement(node) {
      checkText(node.value?.cooked);
    },
  }).visit(program);
}

export function checkModuleName(file) {
  if (file === "bindings/bindings.ts") return;
  const segments = file.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const raw = segments[i];
    const name = i === segments.length - 1 ? raw.replace(/\.[^.]+$/, "") : raw;
    if (VAGUE_SEGMENT.test(name) || VAGUE_CAMEL_SEGMENT.test(name)) {
      throw new Error(
        `Vague module name in ${file}: name files after what they own instead of helpers/utils/misc`,
      );
    }
  }
}

export function checkFileBudget(file, source) {
  if (file === "bindings/bindings.ts") return;
  const lines = source.length === 0 ? 0 : source.split(/\r?\n/).length;
  const limit = /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    ? 800
    : file.endsWith(".tsx") || file.endsWith(".jsx")
      ? 400
      : 300;
  if (lines > limit) {
    throw new Error(`${file} has ${lines} lines (limit ${limit}); split by responsibility`);
  }
}

export function checkSources(root) {
  for (const entry of readdirSync(root, { recursive: true })) {
    const file = String(entry).replaceAll("\\", "/");
    if (/\.(?:[jt]sx?|[cm][jt]s)$/.test(file)) {
      const source = readFileSync(posix.join(root, file), "utf8");
      checkModuleName(file);
      checkFileBudget(file, source);
      checkStyleTokens(file, source);
      checkSource(file, source);
    }
  }
}

function specifier(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

export function checkSource(file, source) {
  const inPicker = file.startsWith("picker/");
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
      if (inPicker && node.callee.type === "Identifier" && node.callee.name === "invoke") {
        throw new Error(`picker cannot invoke native commands in ${file}`);
      }
      if (node.callee.type === "Identifier" && node.callee.name === "require") {
        specs.push(specifier(node.arguments[0]));
      }
    },
  }).visit(program);
  const inFeatures = file.startsWith("features/");
  const feature = file.split("/")[1];
  for (const spec of specs) {
    const relative = spec?.startsWith("./") || spec?.startsWith("../");
    const target = relative ? posix.join(posix.dirname(file), spec) : spec;
    if (inPicker && (!relative || !target?.startsWith("picker/"))) {
      throw new Error(`picker cannot import ${spec ?? "a computed path"} in ${file}`);
    }
    if (target && FIXTURE_IMPORT.test(target) && !isFixtureAllowed(file)) {
      throw new Error(`Production file ${file} cannot import dev-only fixture ${spec}`);
    }
    if (!inFeatures) continue;
    if (!target) throw new Error(`Cannot check computed import in ${file}`);
    const [root, owner, ...rest] = target.split("/");
    if (
      root === "features" &&
      owner !== feature &&
      rest.length &&
      !/^index(\.tsx?)?$/.test(rest.join("/"))
    ) {
      throw new Error(`${file} imports a sibling's private module: ${spec}`);
    }
  }
}

const ALLOWED_SHELL_PERMISSIONS = new Set([
  "allow-shell-info",
  "allow-open-system-link",
  "allow-agent-host-discover",
  "allow-agent-host-submit",
  "allow-agent-host-next",
  "allow-agent-host-cancel-next",
  "allow-agent-host-snapshot",
]);

export function checkCapability(capability) {
  const { identifier, windows, remote, webviews, permissions, local } = capability;
  const validPermissions =
    Array.isArray(permissions) &&
    permissions.length > 0 &&
    new Set(permissions).size === permissions.length &&
    permissions.includes("allow-shell-info") &&
    permissions.every((p) => typeof p === "string" && ALLOWED_SHELL_PERMISSIONS.has(p));
  if (
    identifier !== "shell" ||
    windows ||
    remote ||
    local === false ||
    JSON.stringify(webviews) !== '["shell"]' ||
    !validPermissions
  ) {
    throw new Error("Unexpected capability: review shell permissions and isolation");
  }
}
