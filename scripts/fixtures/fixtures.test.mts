import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  assertSafeLocalReferencePath,
  matchFixtureIds,
  matchGlob,
  resolveReferencePng,
  resolveThemes,
  safeFixtureSlug,
} from "./fixture-paths.mts";
import { createFixtureSession } from "./fixture-runner.mts";
import {
  createMcpHandler,
  createSessionCache,
  processJsonRpcLine,
} from "./fixtures-mcp-server.mts";

const STITCH_CALLBACK_PROBE_ENV = "MACHINA_STITCH_CALLBACK_PROBE";
const EXPECTED_STITCH = { width: 84, height: 94 };

function createCompareBrowserGlobals() {
  class ImageStub {
    naturalWidth = 10;
    naturalHeight = 20;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      if (!this.onload) throw new Error("Image onload handler missing");
      this.onload();
    }
  }
  const context2d = {
    fillStyle: "",
    font: "",
    strokeStyle: "",
    lineWidth: 0,
    fillRect() {},
    fillText() {},
    strokeRect() {},
    drawImage() {},
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext(kind: string) {
      return kind === "2d" ? context2d : null;
    },
    toDataURL() {
      return "data:image/png;base64,ZmFrZQ==";
    },
  };
  const document = {
    createElement(tag: string) {
      if (tag !== "canvas") throw new Error(`Unexpected element: ${tag}`);
      return canvas;
    },
  };
  return { Image: ImageStub, document };
}

async function executeSerializedCompareCallback(source: string, args: unknown) {
  return vm.runInNewContext(`(${source})(${JSON.stringify(args)})`, createCompareBrowserGlobals());
}

async function captureStitchCallback() {
  const dir = mkdtempSync(join(tmpdir(), "machina-stitch-callback-"));
  try {
    const refPath = join(dir, "ref.png");
    const actualPath = join(dir, "actual.png");
    writeFileSync(refPath, "ref");
    writeFileSync(actualPath, "actual");
    let captured: { source: string; args: unknown } | undefined;
    const browser = {
      newContext: async () => ({
        newPage: async () => ({
          evaluate: async (fn: { toString(): string }, args: unknown) => {
            captured = { source: fn.toString(), args };
            return {
              dataUrl: "data:image/png;base64,",
              width: 1,
              height: 1,
              refSize: [1, 1],
              actualSize: [1, 1],
            };
          },
        }),
        close: async () => {},
      }),
      close: async () => {},
    };
    const session = await createFixtureSession({
      loadVite: async () => ({
        createServer: async () => ({
          listen: async () => {},
          httpServer: { address: () => ({ port: 12345 }) },
          close: async () => {},
        }),
      }),
      launchBrowser: async () => ({
        browser: browser as never,
        server: { close: async () => {} },
      }),
    });
    try {
      await session.stitchSideBySide({
        refPath,
        actualPath,
        outPath: join(dir, "out.png"),
        refLabel: "Reference",
        actualLabel: "Machina",
        theme: "dark",
      });
    } finally {
      await session.close();
    }
    if (!captured) throw new Error("stitchSideBySide did not call page.evaluate");
    return captured;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NATIVE_CALLBACK_PROBE = [
  'import { readFileSync } from "node:fs";',
  'import { runInNewContext } from "node:vm";',
  'const { source, args } = JSON.parse(readFileSync(0, "utf8"));',
  "class Image {",
  "  naturalWidth = 10;",
  "  naturalHeight = 20;",
  "  onload = null;",
  "  onerror = null;",
  "  set src(_value) {",
  '    if (!this.onload) throw new Error("Image onload handler missing");',
  "    this.onload();",
  "  }",
  "}",
  "const context2d = {",
  '  fillStyle: "",',
  '  font: "",',
  '  strokeStyle: "",',
  "  lineWidth: 0,",
  "  fillRect() {},",
  "  fillText() {},",
  "  strokeRect() {},",
  "  drawImage() {},",
  "};",
  "const canvas = {",
  "  width: 0,",
  "  height: 0,",
  "  getContext: () => context2d,",
  '  toDataURL: () => "data:image/png;base64,ZmFrZQ==",',
  "};",
  "const document = { createElement: () => canvas };",
  'const result = await runInNewContext("(" + source + ")(" + JSON.stringify(args) + ")", { Image, document });',
  'if (result.width !== 84 || result.height !== 94) throw new Error("Unexpected stitch result: " + JSON.stringify(result));',
].join("\n");

test("safeFixtureSlug rejects traversal and preserves distinct fixture identity", () => {
  const slashId = safeFixtureSlug("a/b:example");
  const underscoreId = safeFixtureSlug("a__b:example");
  assert.notEqual(slashId, underscoreId);
  assert.match(slashId, /^a__b--example\.[0-9a-f]{8}$/);
  for (const bad of ["", "../escape", "a\\b", "id with spaces", "a;rm -rf /"]) {
    assert.throws(() => safeFixtureSlug(bad), /Unsafe|non-empty/);
  }
});

test("resolveThemes expands presets and rejects invalid values", () => {
  assert.deepEqual(resolveThemes("both"), ["dark", "light"]);
  assert.deepEqual(resolveThemes("all"), ["dark", "light", "high-contrast"]);
  assert.deepEqual(resolveThemes("light"), ["light"]);
  assert.throws(() => resolveThemes("neon"), /Invalid theme/);
});

test("matchGlob handles repeated stars without backtracking and matches normal globs", () => {
  const longId = `${"a".repeat(80)}b`;
  assert.equal(matchGlob(`${"a*".repeat(20)}c`, longId), false);
  assert.equal(
    matchGlob("design-system/*:variants", "design-system/primitives/Button:variants"),
    true,
  );
  assert.equal(matchGlob("a***b", "axxxb"), true);
  const known = [
    "design-system/primitives/Button:variants",
    "design-system/primitives/Button:sizes",
    "design-system/primitives/SecuritySurface:approvalCard",
  ];
  assert.deepEqual(matchFixtureIds(known, ["design-system/primitives/Button"]).ids, [
    "design-system/primitives/Button:sizes",
    "design-system/primitives/Button:variants",
  ]);
  assert.deepEqual(matchFixtureIds(known, ["*Security*"]).ids, [
    "design-system/primitives/SecuritySurface:approvalCard",
  ]);
  assert.deepEqual(matchFixtureIds(known, ["missing/Item"]).missing, ["missing/Item"]);
});

test("resolveReferencePng resolves paths, enforces restrictToRefs, and supports slugs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "machina-refs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, "refs");
  const outside = join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const slug = safeFixtureSlug("ui/button:variants");
  const insideFile = join(allowed, `${slug}.dark.png`);
  const outsideFile = join(outside, "secret.png");
  writeFileSync(insideFile, "fake-png");
  writeFileSync(outsideFile, "secret-png");

  assert.equal(
    resolveReferencePng(insideFile, "dark", [allowed], { restrictToRefs: true }),
    insideFile,
  );
  assert.equal(resolveReferencePng("ui/button:variants", "dark", [allowed]), insideFile);
  assert.throws(
    () => resolveReferencePng(outsideFile, "dark", [allowed], { restrictToRefs: true }),
    /allowed fixture reference/,
  );
  assert.equal(resolveReferencePng(outsideFile, "dark", [allowed]), outsideFile);
  assert.throws(
    () => resolveReferencePng("ui/missing:variants", "dark", [allowed]),
    /No reference/,
  );
});

test("assertSafeLocalReferencePath rejects UNC, device namespaces, and ADS colons before fs access", () => {
  for (const bad of [
    "\\\\attacker.example\\share\\shot.png",
    "//attacker.example/share/shot.png",
    "/\\attacker.example/share/shot.png",
    "\\/attacker.example/share/shot.png",
    "\\\\.\\pipe\\foo.png",
    "\\\\?\\C:\\temp\\shot.png",
    "C:\\temp\\shot.png:hidden",
    "shot.png:stream",
  ]) {
    assert.throws(() => assertSafeLocalReferencePath(bad), /UNC|alternate data stream/);
  }
  assert.doesNotThrow(() => assertSafeLocalReferencePath("C:\\temp\\shot.png"));
  assert.doesNotThrow(() =>
    assertSafeLocalReferencePath("ui/button:variants", { checkAds: false }),
  );
});

test("createFixtureSession closes acquired resources on startup failure", async () => {
  let closed = [];
  await assert.rejects(
    () =>
      createFixtureSession({
        loadVite: async () => ({
          createServer: async () => ({
            listen: async () => {
              throw new Error("listen failed");
            },
            close: async () => {
              closed.push("vite");
            },
          }),
        }),
        launchBrowser: async () => {
          closed.push("browser-should-not-start");
          throw new Error("unexpected");
        },
      }),
    /listen failed/,
  );
  assert.deepEqual(closed, ["vite"]);

  closed = [];
  await assert.rejects(
    () =>
      createFixtureSession({
        loadVite: async () => ({
          createServer: async () => ({
            listen: async () => {},
            httpServer: { address: () => ({ port: 12345 }) },
            close: async () => {
              closed.push("vite");
            },
          }),
        }),
        launchBrowser: async () => {
          throw new Error("browser launch failed");
        },
      }),
    /browser launch failed/,
  );
  assert.deepEqual(closed, ["vite"]);
});

test("fixture comparison callback serializes without tsx helper dependencies", async () => {
  const captured = await captureStitchCallback();
  const result = await executeSerializedCompareCallback(captured.source, captured.args);
  assert.equal(result.width, EXPECTED_STITCH.width);
  assert.equal(result.height, EXPECTED_STITCH.height);
  assert.deepEqual([...result.refSize], [10, 20]);
  assert.deepEqual([...result.actualSize], [10, 20]);
  assert.equal(result.dataUrl, "data:image/png;base64,ZmFrZQ==");
  if (process.env[STITCH_CALLBACK_PROBE_ENV] === "1") return;

  const childEnv: NodeJS.ProcessEnv = { ...process.env, [STITCH_CALLBACK_PROBE_ENV]: "1" };
  delete childEnv.NODE_TEST_CONTEXT;
  const tsx = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--test",
      "--test-name-pattern=fixture comparison callback serializes without tsx helper dependencies",
      fileURLToPath(import.meta.url),
    ],
    { encoding: "utf8", env: childEnv },
  );
  assert.equal(tsx.status, 0, `tsx fallback failed:\n${tsx.stdout}\n${tsx.stderr}`);
  assert.match(
    tsx.stdout,
    /fixture comparison callback serializes without tsx helper dependencies/,
  );

  const native = spawnSync(process.execPath, ["--input-type=module", "-e", NATIVE_CALLBACK_PROBE], {
    encoding: "utf8",
    input: JSON.stringify(captured),
  });
  assert.equal(native.status, 0, `native Node failed:\n${native.stdout}\n${native.stderr}`);
});

test("createSessionCache clears rejected session promise and retries", async () => {
  let calls = 0;
  const cache = createSessionCache(async () => {
    calls += 1;
    if (calls === 1) throw new Error("transient boot failure");
    return { id: calls, close: async () => {} };
  });
  await assert.rejects(() => cache.getSession(), /transient boot failure/);
  const second = await cache.getSession();
  const third = await cache.getSession();
  assert.equal(second.id, 2);
  assert.equal(second, third);
  await cache.closeSession();
});

test("processJsonRpcLine rejects non-object frames without breaking later requests", async () => {
  const frames = [];
  const handler = createMcpHandler(async () => ({
    listFixtures: async () => [],
    screenshotFixtures: async () => ({ results: [] }),
    stitchSideBySide: async () => ({ path: "out.png", width: 100, height: 50 }),
  }));
  await processJsonRpcLine("null", handler, (frame) => frames.push(frame));
  await processJsonRpcLine("[1,2]", handler, (frame) => frames.push(frame));
  await processJsonRpcLine('{"jsonrpc":"2.0","id":7,"method":"ping"}', handler, (frame) =>
    frames.push(frame),
  );
  assert.equal(frames[0].error.code, -32600);
  assert.equal(frames[1].error.code, -32600);
  assert.deepEqual(frames[2], { jsonrpc: "2.0", id: 7, result: {} });
});

test("justfile keeps workflow recipes and desktop examples select one positional theme", () => {
  const summary = execFileSync("just", ["--summary"], { encoding: "utf8" }).trim().split(/\s+/);
  for (const recipe of [
    "backlog",
    "next",
    "issue",
    "spec-check",
    "decisions",
    "review",
    "pr-reviews",
    "tracker-sync",
    "fixtures-shot",
    "fixtures-compare",
  ]) {
    assert.ok(summary.includes(recipe), `Missing just recipe: ${recipe}`);
  }
  const desktopAgents = readFileSync("apps/desktop/AGENTS.md", "utf8");
  const examples = [...desktopAgents.matchAll(/`just (fixtures-(?:shot|compare)) ([^`]+)`/g)];
  const examplesToCheck: [string, number][] = [
    ["fixtures-shot", 1],
    ["fixtures-compare", 2],
  ];
  for (const [recipe, inputs] of examplesToCheck) {
    const example = examples.find(([, name]) => name === recipe);
    assert.ok(example, `Missing desktop example for ${recipe}`);
    const args = example[2].trim().split(/\s+/);
    assert.equal(args.length, inputs + 1, example[0]);
    assert.equal(resolveThemes(args[inputs]).length, 1, example[0]);
  }
});
