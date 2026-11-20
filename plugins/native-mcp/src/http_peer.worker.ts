// HTTP MCP transport worker: always launched through the native Account Sandbox.
// The owner sends one trusted $transport header, then ordinary JSON-RPC lines.
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let config;
let sessionId;
let pending = Promise.resolve();
let initialized = false;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

async function exchange(request) {
  const timeout = AbortSignal.timeout(config.timeoutMs);
  const headers = { accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": config.protocolVersion, ...config.headers };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(config.url, {
    method: "POST", headers, body: JSON.stringify(request), signal: timeout,
    redirect: "error",
  });
  if (!response.ok && response.status !== 202)
    throw new Error("MCP HTTP request failed with status " + response.status);
  if (response.headers.get("mcp-session-id")) {
    if (sessionId && response.headers.get("mcp-session-id") !== sessionId)
      throw new Error("Downstream MCP-Session-Id changed unexpectedly");
    sessionId = response.headers.get("mcp-session-id");
  }
  if (request.id === undefined || response.status === 202) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_BODY_BYTES) throw new Error("MCP HTTP response too large");
  const text = bytes.toString("utf8");
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const value = JSON.parse(text);
    if (value.id !== request.id) throw new Error("MCP HTTP response has a mismatched JSON-RPC id");
    return value;
  }
  if (contentType.includes("text/event-stream")) {
    // Parse only finite POST SSE responses. Comments are keepalives and never
    // become results; other request identities cannot satisfy this call.
    let matched = null;
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const decoded = JSON.parse(data);
      if (decoded.id === request.id) {
        if (matched !== null) throw new Error("Duplicate MCP HTTP response id");
        matched = decoded;
      }
    }
    if (matched !== null) return matched;
    throw new Error("MCP HTTP SSE ended without the correlated response");
  }
  throw new Error("Unsupported MCP HTTP content type: " + contentType);
}
lines.on("line", line => {
  pending = pending.then(async () => {
    const packet = JSON.parse(line);
    if (!initialized) {
      if (!packet?.$transport || typeof packet.$transport.url !== "string" ||
          !packet.$transport.url.startsWith("http")) throw new Error("Invalid HTTP transport configuration");
      config = packet.$transport;
      initialized = true;
      return;
    }
    try {
      const response = await exchange(packet);
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    } catch (error) {
      if (packet?.id !== undefined)
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: packet.id,
          error: { code: -32603, message: String(error?.message ?? error) } }) + "\n");
      else console.error("MCP HTTP notification:", error?.message ?? error);
    }
  }).catch(error => {
    console.error("MCP HTTP worker:", error?.message ?? error);
    process.exitCode = 1;
    lines.close();
  });
});
