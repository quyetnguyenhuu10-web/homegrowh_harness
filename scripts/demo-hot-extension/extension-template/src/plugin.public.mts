import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

type DemoError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: DemoError[] };
const instances = new Map<string, Server>();
const errors: DemoError[] = [];
const assets: Record<string, string> = {
  "panel.html": "text/html; charset=utf-8",
  "embedded.js": "text/javascript; charset=utf-8",
  "embedded.css": "text/css; charset=utf-8"
};
function normalizeError(operation: string, cause: unknown): DemoError {
  return { source: "agent-demo-spark", operation, type: "system_error",
    message: cause instanceof Error ? cause.message : String(cause),
    data: [{ code: (cause as { code?: unknown } | null | undefined)?.code ?? null }], causes: [] };
}
export const plugin = {
  async invoke({ api, input = {} }: { api: number; input?: Record<string, unknown> }) {
    if (api === 1) return errors.splice(0);
    const operation = ({ 2: "describe", 3: "open", 4: "close" } as Record<number, string>)[api] || "invoke";
    try {
      if (api === 2) return { pluginId: "agent-demo-spark", entry: "panel.html" };
      if (api === 3) {
        const { instanceId, rendererOrigin } = input;
        if (typeof instanceId !== "string" || !instanceId || instances.has(instanceId))
          throw new TypeError("Panel instance must be unique and nonempty");
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rendererOrigin as string))
          throw new TypeError("Invalid renderer origin");
        const files = new Map(await Promise.all(Object.keys(assets).map(async name =>
          [name, await readFile(new URL("../dist/" + name, import.meta.url))] as const)));
        const prefix = "/" + randomBytes(24).toString("hex") + "/";
        const server = createServer((request, response) => {
          const path = new URL(request.url || "/", "http://127.0.0.1").pathname;
          const name = path.startsWith(prefix) ? path.slice(prefix.length) : "";
          if (request.method !== "GET" || !Object.hasOwn(assets, name)) {
            response.writeHead(404); response.end(); return;
          }
          response.writeHead(200, { "Content-Type": assets[name], "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": rendererOrigin as string, "X-Content-Type-Options": "nosniff" });
          response.end(files.get(name));
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        instances.set(instanceId, server);
        return { ready: true, url: "http://127.0.0.1:" + (server.address() as import("node:net").AddressInfo).port + prefix + "panel.html" };
      }
      if (api === 4) {
        if (typeof input.instanceId !== "string" || !input.instanceId)
          throw new TypeError("Missing instanceId");
        const server = instances.get(input.instanceId);
        if (server) {
          instances.delete(input.instanceId);
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
        return { closed: true };
      }
      throw new TypeError("Unknown plugin API");
    } catch (cause) {
      const error = normalizeError(operation, cause);
      errors.push(error);
      return { value: null, error };
    }
  }
};
