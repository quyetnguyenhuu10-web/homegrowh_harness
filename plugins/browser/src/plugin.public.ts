import { createServer, type Server } from "node:http";
import type { ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Browser's independent Node process owns its search and HTTP application.
// Desktop owns external browsing guests; the app returns navigation intent.
const ownProfile = process.env.HH_BROWSER_PROFILE_DIR ||
  join(process.env.APPDATA ?? homedir(), "homegrowh-harness", "extensions", "browser");
mkdirSync(ownProfile, { recursive: true });
const recentPath = join(ownProfile, "recent-searches.json");
const recentLimit = 10;
function recentSearches(): string[] {
  let content: string;
  try { content = readFileSync(recentPath, "utf8"); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
  const parsed: unknown = JSON.parse(content);
  if (!Array.isArray(parsed) || parsed.length > recentLimit ||
    !parsed.every(item => typeof item === "string" && !!item.trim() && item.length <= 256))
    throw new Error("Invalid Browser search history");
  return parsed as string[];
}
function rememberSearch(keyword: string): string[] {
  const value = keyword.trim();
  if (!value || value.length > 256) throw new RangeError("Invalid search keyword");
  const entries = [value, ...recentSearches().filter(item => item.toLowerCase() !== value.toLowerCase())]
    .slice(0, recentLimit);
  const temporary = recentPath + "." + randomBytes(8).toString("hex") + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(entries), { encoding: "utf8", flag: "wx" });
    renameSync(temporary, recentPath);
  } finally {
    rmSync(temporary, { force: true });
  }
  return entries;
}

type HHError = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: HHError[];
};
type Input = { instanceId?: unknown; rendererOrigin?: unknown; query?: unknown };
const panels = new Map<string, Server>();
const navigationStreams = new Map<string,Set<ServerResponse>>();
const errors: HHError[] = [];
const assets: Record<string, string> = { "panel.html": "text/html; charset=utf-8", "embedded.js": "text/javascript; charset=utf-8",
  "embedded.css": "text/css; charset=utf-8" };
function normalize(operation: string, cause: unknown): HHError {
  const value = cause as Partial<HHError> & { name?: string; code?: unknown; syscall?: unknown; path?: unknown; cause?: unknown } | null;
  if (value?.source && Array.isArray(value.data) && Array.isArray(value.causes)) return value as HHError;
  return { source: "browser", operation, type: value?.name || "system_error",
    message: cause instanceof Error ? cause.message : String(cause),
    data: [{ code: value?.code ?? null, syscall: value?.syscall ?? null, path: value?.path ?? null }],
    causes: value?.cause ? [normalize(operation, value.cause)] : [] };
}
export const application = {
  async request(operation: string, input: Input = {}) {
    if (operation === "get_error") return errors.splice(0);
    try {
      if (operation === "describe") return { pluginId: "browser", entry: "panel.html" };
      if (operation === "recent_searches") return recentSearches();
      if (operation === "navigate") {
        if (typeof input.instanceId !== "string" || !panels.has(input.instanceId) || typeof input.query !== "string")
          throw new TypeError("Navigation requires an open Browser instance and query");
        const query = input.query.trim();
        if (!query || query.length > 8192 || /[\x00-\x1f\x7f]/.test(query)) throw new TypeError("Invalid Browser query");
        const isHost = !/\s/.test(query) && /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[/?#].*)?$/i.test(query);
        if (!isHost && /^[a-z][a-z0-9+.-]*:/i.test(query) && !/^https?:\/\//i.test(query)) throw new TypeError("Only HTTP(S) navigation is allowed");
        const url = new URL(/^https?:\/\//i.test(query) ? query : isHost ? "https://" + query : "https://www.google.com/search?q=" + encodeURIComponent(query));
        if (!url.hostname || url.username || url.password || !["http:","https:"].includes(url.protocol)) throw new TypeError("Invalid Browser URL");
        if (!isHost && !/^https?:\/\//i.test(query) && query.length <= 256) rememberSearch(query);
        for (const stream of navigationStreams.get(input.instanceId) ?? []) stream.write("data: "+JSON.stringify(query)+"\n\n");
        return { url:url.href, title:query };
      }
      if (operation === "open") {
        const { instanceId } = input; const suppliedOrigin = input.rendererOrigin;
        if (typeof instanceId !== "string" || !instanceId || panels.has(instanceId))
          throw new TypeError("Panel instance must be unique and nonempty");
        if (typeof suppliedOrigin !== "string" || (suppliedOrigin !== "self" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(suppliedOrigin)))
          throw new TypeError("Invalid renderer origin");
        let rendererOrigin: string = suppliedOrigin;
        const buffers = new Map(await Promise.all(Object.keys(assets).map(async (file): Promise<[string, Buffer]> =>
          [file, await readFile(new URL("./" + file, import.meta.url))])));
        const prefix = "/" + randomBytes(24).toString("hex") + "/";
        const streams = new Set<ServerResponse>();
        const server = createServer(async (req, res) => {
          const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
          const file = path.startsWith(prefix) ? path.slice(prefix.length) : "";
          if (file === "navigate-events" && req.method === "GET") {
            if (req.headers["sec-fetch-site"] !== "same-origin" || (req.headers.origin !== undefined && req.headers.origin !== rendererOrigin)) {res.writeHead(403);res.end();return;}
            res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store"});res.flushHeaders();streams.add(res);res.on("close",()=>{streams.delete(res)});return;
          }
          if (file === "recent-searches") {
            if (req.headers.origin !== rendererOrigin && !(suppliedOrigin === "self" && req.method === "GET" && req.headers.origin === undefined && req.headers["sec-fetch-site"] === "same-origin")) {
              res.writeHead(403); res.end(); return;
            }
            if (req.method !== "GET" && req.method !== "POST") {
              res.writeHead(405); res.end(); return;
            }
            try {
              let entries: string[];
              if (req.method === "POST") {
                if (!String(req.headers["content-type"] || "").startsWith("text/plain")) {
                  res.writeHead(415); res.end(); return;
                }
                const chunks: Buffer[] = [];
                let length = 0;
                for await (const chunk of req) {
                  length += chunk.length;
                  if (length > 1024) { res.writeHead(413); res.end(); return; }
                  chunks.push(chunk);
                }
                entries = rememberSearch(Buffer.concat(chunks).toString("utf8"));
              } else entries = recentSearches();
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store", "Access-Control-Allow-Origin": rendererOrigin,
                "X-Content-Type-Options": "nosniff" });
              res.end(JSON.stringify(entries));
            } catch (cause) {
              errors.push(normalize("recent_searches", cause));
              res.writeHead(500); res.end();
            }
            return;
          }
          if (req.method !== "GET" || !Object.hasOwn(assets, file)) {
            res.writeHead(404); res.end(); return;
          }
          res.writeHead(200, { "Content-Type": assets[file], "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": rendererOrigin, "X-Content-Type-Options": "nosniff" });
          res.end(buffers.get(file));
        });
        await new Promise<void>((done, fail) => {
          server.once("error", fail);
          server.listen(0, "127.0.0.1", () => done());
        });
        panels.set(instanceId, server);
        navigationStreams.set(instanceId,streams);
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Invalid panel server address");
        if (rendererOrigin === "self") rendererOrigin = "http://127.0.0.1:" + address.port;
        return { ready: true, url: "http://127.0.0.1:" + address.port + prefix + "panel.html" };
      }
      if (operation === "close") {
        if (typeof input.instanceId !== "string" || !input.instanceId) throw new TypeError("Missing instanceId");
        const server = panels.get(input.instanceId);
        if (server) {
          panels.delete(input.instanceId);
          for(const stream of navigationStreams.get(input.instanceId) ?? []) stream.end();
          navigationStreams.delete(input.instanceId);
          server.closeAllConnections();
          await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
        }
        return { closed: true };
      }
      if (operation === "uninstall") {
        if (panels.size) throw new Error("Browser panels must close before uninstall");
        // Browser owns its data policy. Uninstall only closes its resources;
        // persistent browsing data is retained for a future installation.
        return { uninstalled: true, message: "Đã gỡ Browser" };
      }
      throw new TypeError("Unknown plugin API");
    } catch (cause) {
      const error = normalize(operation, cause); errors.push(error);
      return { value: null, error };
    }
  },
};


// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input: Input) { return application.request("open", input); }
export function closeApplicationPanel(instanceId: string) { return application.request("close", {instanceId}); }
export function stopApplication() { return application.request("uninstall", {}); }
export function browserNavigate(instanceId: string, query: string) { return application.request("navigate", {instanceId,query}); }
