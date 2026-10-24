import { request as httpRequest } from "node:http";

const MAX_MCP_RESULT_BYTES = 12 * 1024 * 1024;

/** Forward exactly one MCP call to Session V2.
 *
 * Shell and persistent-terminal calls may legitimately run for arbitrarily
 * long periods. Node's native http.request has no implicit response-headers
 * deadline; unlike fetch (Undici), it does not impose a hidden 300s timeout.
 * Only an explicit AbortSignal or a broken connection cancels the request.
 */
export function postMcpRelay({ port, key, params, signal,
  maxResponseBytes = MAX_MCP_RESULT_BYTES } = {}) {
  const payload = JSON.stringify(params);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1", port, method: "POST", path: "/_hh/mcp/call",
      headers: {
        Authorization: `Bearer ${key}`, "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      ...(signal ? { signal } : {}),
    }, res => {
      const chunks = [];
      let length = 0;
      res.on("data", chunk => {
        length += chunk.length;
        if (length > maxResponseBytes) {
          res.destroy(new Error("Session V2 tool response too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        let value;
        try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { reject(new Error("Session V2 tool relay returned invalid JSON")); return; }
        if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
          reject(new Error(value?.error?.message ?? `Tool relay HTTP ${res.statusCode}`));
          return;
        }
        resolve(value);
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}
