#!/usr/bin/env node
// Stdio MCP server exposing Machina component fixture listing, screenshots, and side-by-side compares.
// Newline-delimited JSON-RPC 2.0; stdout carries protocol frames only.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import {
  compareShotPath,
  DEFAULT_COMPARE_DIR,
  DEFAULT_MCP_ALLOWED_REFS_DIRS,
  DEFAULT_RUNS_DIR,
  resolveReferencePng,
  resolveThemes,
} from "./fixture-paths.mts";
import { createFixtureSession, reportCleanupFailure } from "./fixture-runner.mts";

const MAX_INLINE_IMAGES = 6;
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type FixtureSession = Awaited<ReturnType<typeof createFixtureSession>>;

type ScreenshotResult = {
  id: string;
  theme: string;
  error?: string;
  path?: string;
  ms?: number;
  pageErrors: string[];
};

type ScreenshotPayload = {
  error?: string;
  knownIds?: string[];
  results: ScreenshotResult[];
};

type McpSession = {
  listFixtures(): Promise<Array<{ id: string; file: string }>>;
  screenshotFixtures(input: {
    ids: string[];
    themes: string[];
    scale: number;
    outDir: string;
  }): Promise<ScreenshotPayload>;
  stitchSideBySide(input: {
    refPath: string;
    actualPath: string;
    outPath: string;
    refLabel: string;
    actualLabel: string;
    theme: string;
  }): Promise<{ path: string; width: number; height: number }>;
};

type McpOptions = {
  allowedRefsDirs?: string[];
  runsDir?: string;
  compareDir?: string;
};

type JsonRpcRequest = {
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
};

export const TOOLS = [
  {
    name: "list_fixtures",
    description:
      'List Machina component fixtures (*.fixture.tsx). Ids look like "design-system/primitives/Button:variants".',
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Optional substring filter on fixture id." },
      },
    },
  },
  {
    name: "screenshot_fixture",
    description:
      "Render Machina component fixtures headlessly into a unique run directory and return PNG screenshots with paths and any page errors.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: 'Exact fixture id, component path, or glob (e.g. "design-system/*").',
        },
        theme: {
          type: "string",
          enum: ["dark", "light", "high-contrast", "both", "all"],
          default: "dark",
        },
        scale: { type: "number", description: "Device pixel ratio (default 1).", default: 1 },
      },
      required: ["id"],
    },
  },
  {
    name: "compare_fixture",
    description:
      "Render a Machina fixture into a unique run directory and stitch it side-by-side against a reference PNG inside .local/fixtures/refs, .local/orca-ref/.cache/fixtures, or .local/fixtures/actual.",
    inputSchema: {
      type: "object",
      properties: {
        machinaId: { type: "string", description: "Exact Machina fixture id." },
        reference: {
          type: "string",
          description: "Path or fixture slug inside an allowed fixture reference directory.",
        },
        referenceLabel: { type: "string", default: "Reference" },
        theme: {
          type: "string",
          enum: ["dark", "light", "high-contrast", "both", "all"],
          default: "dark",
        },
        scale: { type: "number", default: 1 },
      },
      required: ["machinaId", "reference"],
    },
  },
];

function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

type SessionCache<T> = {
  getSession(): Promise<T>;
  closeSession(): Promise<void>;
};

export function createSessionCache(): SessionCache<FixtureSession>;
export function createSessionCache<T extends { close: () => Promise<unknown> }>(
  factory: () => Promise<T>,
): SessionCache<T>;
export function createSessionCache(factory = createFixtureSession) {
  let sessionPromise: ReturnType<typeof factory> | null = null;
  return {
    getSession() {
      if (!sessionPromise) {
        const pending = Promise.resolve()
          .then(() => factory())
          .catch((error) => {
            if (sessionPromise === pending) sessionPromise = null;
            throw error;
          });
        sessionPromise = pending;
      }
      return sessionPromise;
    },
    async closeSession() {
      const pending = sessionPromise;
      if (!pending) return;
      sessionPromise = null;
      const session = await pending.catch(() => {
        // reason: startup failure already reached the requester and there is no session to close.
        return null;
      });
      if (session) await session.close().catch(reportCleanupFailure);
    },
  };
}

export function createMcpHandler(getSession: () => Promise<McpSession>, options: McpOptions = {}) {
  const allowedRefsDirs = options.allowedRefsDirs ?? DEFAULT_MCP_ALLOWED_REFS_DIRS;
  const runsDir = options.runsDir ?? DEFAULT_RUNS_DIR;
  const compareDir = options.compareDir ?? DEFAULT_COMPARE_DIR;

  async function callListFixtures(args: Record<string, unknown>) {
    const session = await getSession();
    const fixtures = await session.listFixtures();
    const filter = typeof args.filter === "string" ? args.filter : "";
    const lines = fixtures
      .filter((fixture) => fixture.id.includes(filter))
      .map((fixture) => `${fixture.id}\t${fixture.file}`);
    return textResult(lines.join("\n") || "No fixtures match.");
  }

  async function callScreenshotFixture(args: Record<string, unknown>) {
    const id = typeof args.id === "string" ? args.id : "";
    if (!id) {
      return textResult("`id` is required.", true);
    }
    const themes = resolveThemes(typeof args.theme === "string" ? args.theme : "dark");
    const scale = typeof args.scale === "number" ? args.scale : 1;
    const runId = randomUUID();
    const outDir = path.join(runsDir, runId);
    const session = await getSession();
    const payload = await session.screenshotFixtures({
      ids: [id],
      themes,
      scale,
      outDir,
    });
    if (payload.error) {
      return textResult(`${payload.error}\nKnown fixtures: ${payload.knownIds?.join(", ")}`, true);
    }
    const content = [];
    let inlined = 0;
    for (const result of payload.results) {
      const errors = result.pageErrors.length
        ? `\npage errors:\n${result.pageErrors.join("\n")}`
        : "";
      if (result.error) {
        content.push({
          type: "text",
          text: `FAIL ${result.id} [${result.theme}] run=${runId}: ${result.error}${errors}`,
        });
        continue;
      }
      if (!result.path) throw new Error(`Missing screenshot path for ${result.id}`);
      content.push({
        type: "text",
        text: `${result.id} [${result.theme}] run=${runId} ${result.path} (${result.ms}ms)${errors}`,
      });
      if (inlined < MAX_INLINE_IMAGES) {
        inlined += 1;
        const data = (await readFile(result.path)).toString("base64");
        content.push({ type: "image", data, mimeType: "image/png" });
      }
    }
    return {
      content,
      isError: payload.results.some(
        (result) => Boolean(result.error) || result.pageErrors.length > 0,
      ),
    };
  }

  async function callCompareFixture(args: Record<string, unknown>) {
    const machinaId = typeof args.machinaId === "string" ? args.machinaId : "";
    if (!machinaId) {
      return textResult("`machinaId` is required.", true);
    }
    const reference = typeof args.reference === "string" ? args.reference : "";
    if (!reference) {
      return textResult("`reference` is required.", true);
    }
    const themes = resolveThemes(typeof args.theme === "string" ? args.theme : "dark");
    const scale = typeof args.scale === "number" ? args.scale : 1;
    const refLabel = typeof args.referenceLabel === "string" ? args.referenceLabel : "Reference";
    const runId = randomUUID();
    const runDir = path.join(runsDir, runId);
    const runCompareDir = path.join(compareDir, runId);
    const session = await getSession();
    const payload = await session.screenshotFixtures({
      ids: [machinaId],
      themes,
      scale,
      outDir: runDir,
    });
    if (payload.error) {
      return textResult(payload.error, true);
    }
    const content = [];
    let isError = false;
    let inlined = 0;
    for (const shot of payload.results) {
      if (shot.error || shot.pageErrors.length > 0) {
        isError = true;
        content.push({
          type: "text",
          text: `FAIL ${shot.id} [${shot.theme}] run=${runId}: ${shot.error ?? "page errors"}\n${shot.pageErrors.join("\n")}`,
        });
        continue;
      }
      if (!shot.path) throw new Error(`Missing screenshot path for ${shot.id}`);
      const refPath = resolveReferencePng(reference, shot.theme, allowedRefsDirs, {
        restrictToRefs: true,
      });
      const outPath = compareShotPath(runCompareDir, shot.id, shot.theme);
      const stitched = await session.stitchSideBySide({
        refPath,
        actualPath: shot.path,
        outPath,
        refLabel,
        actualLabel: `Machina (${shot.theme}, ${scale}x)`,
        theme: shot.theme,
      });
      content.push({
        type: "text",
        text: `${shot.id} [${shot.theme}] run=${runId} compare=${stitched.path} (${stitched.width}x${stitched.height}) ref=${refPath} actual=${shot.path}`,
      });
      if (inlined < MAX_INLINE_IMAGES) {
        inlined += 1;
        const data = (await readFile(stitched.path)).toString("base64");
        content.push({ type: "image", data, mimeType: "image/png" });
      }
    }
    return { content, isError };
  }

  return async function handleRequest(message: JsonRpcRequest) {
    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion ?? "";
        return {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "machina-component-fixtures", version: "0.1.0" },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOLS };
      case "tools/call": {
        const args: Record<string, unknown> =
          message.params?.arguments && typeof message.params.arguments === "object"
            ? message.params.arguments
            : {};
        try {
          if (message.params?.name === "list_fixtures") return await callListFixtures(args);
          if (message.params?.name === "screenshot_fixture") {
            return await callScreenshotFixture(args);
          }
          if (message.params?.name === "compare_fixture") return await callCompareFixture(args);
          return textResult(`Unknown tool: ${String(message.params?.name)}`, true);
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), true);
        }
      }
      default: {
        const err = Object.assign(new Error(`Method not found: ${String(message.method)}`), {
          code: -32601,
        });
        throw err;
      }
    }
  };
}

export function processJsonRpcLine(
  line: string,
  handleRequest: (message: JsonRpcRequest) => Promise<unknown>,
  send: (frame: unknown) => void,
) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return Promise.resolve();
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    return Promise.resolve();
  }
  if (message.id === undefined || message.id === null) return Promise.resolve();
  return Promise.resolve()
    .then(() => handleRequest(message))
    .then(
      (result) => send({ jsonrpc: "2.0", id: message.id, result }),
      (error) =>
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: typeof error?.code === "number" ? error.code : -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        }),
    );
}

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

if (import.meta.main || process.argv[1]?.endsWith("fixtures-mcp-server.mts")) {
  const { getSession, closeSession } = createSessionCache();
  const handleRequest = createMcpHandler(getSession);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      void closeSession().finally(() => process.exit(0));
    });
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(() => processJsonRpcLine(line, handleRequest, send));
  });
  rl.on("close", () => {
    void queue.finally(() => closeSession());
  });
}
