import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", line => {
  const input = JSON.parse(line);
  if (input.id === undefined) return;
  let result;
  if (input.method === "initialize") result = {
    protocolVersion: "2025-11-25", capabilities: { tools: {} },
    serverInfo: { name: "fixture", version: "1" } };
  else if (input.method === "tools/list") result = { tools: [{
    name: "echo", description: "Return a supplied string",
    inputSchema: { type: "object", properties: { text: { type: "string" } },
      required: ["text"], additionalProperties: false },
  }] };
  else if (input.method === "tools/call") result = {
    content: [{ type: "text", text: input.params.arguments.text }],
  };
  else result = {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }) + "\n");
});
