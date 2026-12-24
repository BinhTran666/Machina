#!/usr/bin/env node
// Stdio MCP server exposing Machina component fixture listing, screenshots, and side-by-side compares.
// Newline-delimited JSON-RPC 2.0; stdout carries protocol frames only.
import { readFile } from "node:fs/promises";
import process from "node:process";
import { createInterface } from "node:readline";
import {
  compareShotPath,
  DEFAULT_ACTUAL_DIR,
  DEFAULT_COMPARE_DIR,
  resolveReferencePng,
  resolveThemes,
} from "./fixture-paths.mjs";
import { createFixtureSession } from "./fixture-runner.mjs";

const MAX_INLINE_IMAGES = 6;
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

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
      "Render Machina component fixtures headlessly and return PNG screenshots with paths and any page errors.",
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
      "Render a Machina fixture and stitch it side-by-side against a local reference PNG (for example from .local/orca-ref/ or .local/fixtures/refs/).",
    inputSchema: {
      type: "object",
      properties: {
        machinaId: { type: "string", description: "Exact Machina fixture id." },
        reference: {
          type: "string",
          description: "Path to a reference PNG or fixture slug under .local/fixtures/refs/.",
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

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

export function createMcpHandler(getSession) {
  async function callListFixtures(args) {
    const session = await getSession();
    const fixtures = await session.listFixtures();
    const filter = typeof args.filter === "string" ? args.filter : "";
    const lines = fixtures
      .filter((fixture) => fixture.id.includes(filter))
      .map((fixture) => `${fixture.id}\t${fixture.file}`);
    return textResult(lines.join("\n") || "No fixtures match.");
  }

  async function callScreenshotFixture(args) {
    if (typeof args.id !== "string" || !args.id) {
      return textResult("`id` is required.", true);
    }
    const themes = resolveThemes(typeof args.theme === "string" ? args.theme : "dark");
    const scale = typeof args.scale === "number" ? args.scale : 1;
    const session = await getSession();
    const payload = await session.screenshotFixtures({
      ids: [args.id],
      themes,
      scale,
      outDir: DEFAULT_ACTUAL_DIR,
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
          text: `FAIL ${result.id} [${result.theme}]: ${result.error}${errors}`,
        });
        continue;
      }
      content.push({
        type: "text",
        text: `${result.id} [${result.theme}] ${result.path} (${result.ms}ms)${errors}`,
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

  async function callCompareFixture(args) {
    if (typeof args.machinaId !== "string" || !args.machinaId) {
      return textResult("`machinaId` is required.", true);
    }
    if (typeof args.reference !== "string" || !args.reference) {
      return textResult("`reference` is required.", true);
    }
    const themes = resolveThemes(typeof args.theme === "string" ? args.theme : "dark");
    const scale = typeof args.scale === "number" ? args.scale : 1;
    const refLabel = typeof args.referenceLabel === "string" ? args.referenceLabel : "Reference";
    const session = await getSession();
    const payload = await session.screenshotFixtures({
      ids: [args.machinaId],
      themes,
      scale,
      outDir: DEFAULT_ACTUAL_DIR,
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
          text: `FAIL ${shot.id} [${shot.theme}]: ${shot.error ?? "page errors"}\n${shot.pageErrors.join("\n")}`,
        });
        continue;
      }
      const refPath = resolveReferencePng(args.reference, shot.theme);
      const outPath = compareShotPath(DEFAULT_COMPARE_DIR, shot.id, shot.theme);
      const stitched = await session.stitchSideBySide({
        refPath,
        actualPath: shot.path,
        outPath,
        refLabel,
        actualLabel: `Machina (${shot.theme})`,
        theme: shot.theme,
      });
      content.push({
        type: "text",
        text: `${shot.id} [${shot.theme}] compare=${stitched.path} (${stitched.width}x${stitched.height}) ref=${refPath} actual=${shot.path}`,
      });
      if (inlined < MAX_INLINE_IMAGES) {
        inlined += 1;
        const data = (await readFile(stitched.path)).toString("base64");
        content.push({ type: "image", data, mimeType: "image/png" });
      }
    }
    return { content, isError };
  }

  return async function handleRequest(message) {
    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion;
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
        const args = message.params?.arguments ?? {};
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
        const err = new Error(`Method not found: ${String(message.method)}`);
        err.code = -32601;
        throw err;
      }
    }
  };
}

function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

if (import.meta.main || process.argv[1]?.endsWith("fixtures-mcp-server.mjs")) {
  let sessionPromise = null;
  const getSession = () => {
    if (!sessionPromise) sessionPromise = createFixtureSession();
    return sessionPromise;
  };
  const handleRequest = createMcpHandler(getSession);
  const closeSession = async () => {
    if (!sessionPromise) return;
    const session = await sessionPromise.catch(() => null);
    sessionPromise = null;
    if (session) await session.close().catch(() => {});
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      void closeSession().finally(() => process.exit(0));
    });
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      if (message.id === undefined || message.id === null) return;
      try {
        const result = await handleRequest(message);
        send({ jsonrpc: "2.0", id: message.id, result });
      } catch (error) {
        send({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: typeof error?.code === "number" ? error.code : -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    });
  });
  rl.on("close", () => {
    void queue.finally(() => closeSession());
  });
}
