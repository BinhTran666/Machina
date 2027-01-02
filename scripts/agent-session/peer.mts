// Offline-only ACP fixture. Never echo arbitrary prompts to the test log.
import { createInterface } from "node:readline";
const sessionId = "offline";
let turn = 0;
function send(frame: object) {
  console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
}
function update(event: object) {
  send({ method: "session/update", params: { sessionId, update: event } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "opencode", version: "1.2.3" },
        agentCapabilities: {},
        authMethods: [],
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt" && params.sessionId === sessionId) {
    const text = params.prompt[0]?.text;
    console.error(
      params.prompt.length === 1 && (text === "first" || text === "second") ? text : "unexpected",
    );
    turn++;
    update({
      sessionUpdate: "tool_call",
      toolCallId: `inspect-${turn}`,
      title: "Inspect",
      status: "completed",
    });
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `reply-${turn}` },
    });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: "Unsupported fixture request" } });
  }
}
