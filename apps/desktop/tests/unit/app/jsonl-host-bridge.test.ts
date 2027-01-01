import { describe, expect, it } from "vitest";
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
});
