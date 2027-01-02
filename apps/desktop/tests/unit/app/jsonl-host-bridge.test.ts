import { describe, expect, it, vi } from "vitest";
import { createJsonlStdioBackend } from "../../support/jsonl-host-bridge";

const INLINE_ECHO_ADAPTER = `
const readline = require("node:readline");
process.stdin.once("end", () => console.error("delivery report"));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.cmd === "agent_host_submit" && req.body && req.body.fail) {
    process.stdout.write(JSON.stringify({ id: req.id, error: "interrupted" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: req.id, ok: { echoed: req.cmd, body: req.body } }) + "\\n");
  }
});
`;

describe("createJsonlStdioBackend", () => {
  it("exchanges id,cmd,body JSONL frames and maps ok and error replies", async () => {
    const handle = createJsonlStdioBackend({
      command: process.execPath,
      args: ["-e", INLINE_ECHO_ADAPTER],
    });
    try {
      const okRes = await handle.backend.invoke("agent_host_discover", {
        query: { worktreeId: "test" },
      });
      expect(okRes).toEqual({
        echoed: "agent_host_discover",
        body: { query: { worktreeId: "test" } },
      });

      await expect(handle.backend.invoke("agent_host_submit", { fail: true })).rejects.toBe(
        "interrupted",
      );

      expect(handle.getTrace().filter((entry) => entry.phase === "sent")).toHaveLength(2);
    } finally {
      await handle.close();
    }
    expect(handle.getStderrLines()).toEqual(["delivery report"]);
  });

  it("preserves ok: null and rejects replies missing both ok and error", async () => {
    const script = `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const req = JSON.parse(line);
  if (req.body.mode === "null") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: null }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ id: req.id }) + "\\n");
  }
});
`;
    const handle = createJsonlStdioBackend({ command: process.execPath, args: ["-e", script] });
    try {
      await expect(
        handle.backend.invoke("agent_host_submit", { mode: "null" }),
      ).resolves.toBeNull();
      await expect(handle.backend.invoke("agent_host_submit", { mode: "missing" })).rejects.toBe(
        "unavailable",
      );
    } finally {
      await handle.close();
    }
  });

  it("rejects as unavailable without uncaught EPIPE when child closes stdin", async () => {
    const script = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");
  rl.close();
  process.stdin.destroy();
  setTimeout(() => {
    console.error("stdin-closed");
  }, 15);
  setTimeout(() => process.exit(0), 300);
});
`;
    const handle = createJsonlStdioBackend({ command: process.execPath, args: ["-e", script] });
    try {
      await expect(handle.backend.invoke("agent_host_discover", {})).resolves.toBe(true);
      await vi.waitFor(() => {
        expect(handle.getStderrLines()).toContain("stdin-closed");
      });
      await expect(handle.backend.invoke("agent_host_discover", {})).rejects.toBe("unavailable");
    } finally {
      await handle.close();
    }
  });

  it("escalates termination when child ignores SIGTERM", async () => {
    const script = `
process.on("SIGTERM", () => {});
process.stdin.resume();
setInterval(() => {}, 1000);
`;
    const handle = createJsonlStdioBackend({
      command: process.execPath,
      args: ["-e", script],
      closeGraceMs: 80,
      forceKillGraceMs: 80,
    });
    const started = Date.now();
    await handle.close();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
