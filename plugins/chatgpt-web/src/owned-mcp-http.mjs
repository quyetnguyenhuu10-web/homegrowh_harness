import { createServer } from "node:http";
import { createMcpHandler, watchCanonicalToolCatalog } from "./mcp-stdio.mjs";
import { postMcpRelay } from "./relay-http.mjs";
import { createNormalToolExecutor } from "./normal-tool.mjs";

const MAX_RPC_BODY = 1024 * 1024;
const MAX_TOOL_BODY = 12 * 1024 * 1024;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{40,128}$/;

/** Independent Streamable HTTP MCP host, usable behind a user-owned HTTPS
 * reverse proxy. No COS tunnel binaries, agents or control-plane required.
 * ChatGPT must be explicitly configured to call the public HTTPS MCP URL. */
export function createOwnedMcpHttp({ port = 20135, token, proxyKey,
  providerPort = 20132, heartbeatMs = 10_000,
  definitions, catalogWatchPaths } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !TOKEN_FORMAT.test(token ?? ""))
    throw new TypeError("Invalid independent MCP HTTP configuration");
  if (typeof proxyKey !== "string" || !TOKEN_FORMAT.test(proxyKey))
    throw new TypeError("Missing Session V2 provider authentication key");
  if (!Number.isInteger(heartbeatMs) || heartbeatMs < 1)
    throw new TypeError("Invalid MCP heartbeat interval");
  let server;
  let stopCatalogWatch;
  const subscribers = new Set();
  const handler = createMcpHandler({ definitions,
    invokeNormalTool: createNormalToolExecutor(), invokeTool: async params => {
    return postMcpRelay({ port: providerPort, key: proxyKey, params,
      maxResponseBytes: MAX_TOOL_BODY });
  }, onCatalogChange() {
    const notification = "event: message\ndata: " + JSON.stringify({
      jsonrpc: "2.0", method: "notifications/tools/list_changed",
    }) + "\n\n";
    for (const res of subscribers) {
      if (!res.destroyed && !res.writableEnded) res.write(notification);
    }
  } });
  async function handle(req, res) {
    const send = (status, body) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    try {
      const route = new URL(req.url, "http://localhost");
      // Unlike stdio, the HTTP endpoint may be exposed via the owner's TLS
      // reverse proxy. A long random path capability blocks anonymous scans.
      if (route.pathname !== `/mcp/${token}` || route.search) return send(404, { error: "not_found" });
      if (req.method === "GET") {
        if (!req.headers.accept?.includes("text/event-stream"))
          return send(406, { error: "SSE requires Accept: text/event-stream" });
        // MCP 2025-11-25: clients may hold a GET SSE subscription for
        // server-initiated tools/list_changed notifications. Never attach
        // another client's tool result to this stream.
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform", "connection": "keep-alive",
          "x-accel-buffering": "no", "x-content-type-options": "nosniff" });
        res.write(": hh-mcp-catalog\n\n");
        subscribers.add(res);
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(": hh-mcp-catalog\n\n");
        }, heartbeatMs);
        heartbeat.unref?.();
        res.once("close", () => { clearInterval(heartbeat); subscribers.delete(res); });
        return;
      }
      if (req.method !== "POST") return send(405, { error: "method_not_allowed" });
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_RPC_BODY) return send(413, { error: "request_too_large" });
        chunks.push(chunk);
      }
      let rpc;
      try { rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return send(400, { jsonrpc: "2.0", id: null,
        error: { code: -32700, message: "Invalid JSON-RPC" } }); }
      // A tool call can legitimately outlive a reverse proxy's idle timeout.
      // Streamable HTTP MCP permits an SSE response to a POST. Negotiate it
      // only when the client advertises text/event-stream, and preserve JSON
      // for older MCP clients. Comments are transport keepalives, NEVER fake
      // tool results: the sole JSON-RPC message contains Session V2's answer.
      const accept = req.headers.accept ?? "";
      const streamTool = rpc?.method === "tools/call" && rpc.id !== undefined &&
        /(?:^|,)\s*text\/event-stream(?:\s*;[^,]*)?(?:,|$)/i.test(accept);
      if (streamTool) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform", "connection": "keep-alive",
          "x-accel-buffering": "no", "x-content-type-options": "nosniff" });
        res.write(": hh-mcp-tool-pending\n\n");
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded)
            res.write(": hh-mcp-tool-pending\n\n");
        }, heartbeatMs);
        heartbeat.unref?.();
        try {
          const result = await handler(rpc);
          if (!res.destroyed && !res.writableEnded) {
            res.write("event: message\ndata: " + JSON.stringify(result) + "\n\n");
            res.end();
          }
        } catch (error) {
          if (!res.destroyed && !res.writableEnded) {
            res.write("event: message\ndata: " + JSON.stringify({
              jsonrpc: "2.0", id: rpc.id, error: {
                code: -32603, message: error instanceof Error ? error.message : String(error),
              },
            }) + "\n\n");
            res.end();
          }
        } finally { clearInterval(heartbeat); }
        return;
      }
      const result = await handler(rpc);
      if (result === null) return send(202);
      return send(200, result);
    } catch (error) {
      return send(500, { jsonrpc: "2.0", id: null,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }
  return {
    async start() {
      if (server) throw Error("Independent MCP server already started");
      handler.refreshCatalog();
      const candidate = createServer((req, res) => { void handle(req, res); });
      await new Promise((resolve, reject) => {
        candidate.once("error", reject);
        candidate.listen(port, "127.0.0.1", resolve);
      });
      server = candidate;
      stopCatalogWatch = watchCanonicalToolCatalog(() => handler.refreshCatalog(),
        { paths: catalogWatchPaths });
      return { endpoint: `http://127.0.0.1:${server.address().port}/mcp/${token}` };
    },
    async stop() {
      if (!server) return;
      stopCatalogWatch?.(); stopCatalogWatch = undefined;
      for (const res of subscribers) res.end();
      subscribers.clear();
      const old = server; server = null;
      old.closeAllConnections();
      await new Promise(resolve => old.close(resolve));
    },
  };
}
