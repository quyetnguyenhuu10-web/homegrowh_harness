import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Server, ServerResponse } from "node:http";
import { TerminalSession } from "./pty_session.js";
import { terminalError } from "./error.js";
type Channel = { id: string; response: ServerResponse; closed: boolean; session?: TerminalSession; attached: boolean; sequence: number; pending: number; outstanding: Map<number, number>; buffered: unknown[] };
type TerminalInstance = { id: string; repositoryPath: string; server: Server; channels: Map<string, Channel> };
const instances = new Map<string, TerminalInstance>();
const errors: unknown[] = [];
const HIGH = 256 * 1024, LOW = 64 * 1024, LIMIT = 1024 * 1024;
const assets: Record<string, string> = { "panel.html": "text/html", "embedded.js": "text/javascript", "embedded.css": "text/css" };
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function remember(operation: string, cause: unknown) { const error = terminalError(operation, cause); errors.push(error); if (errors.length > 100) errors.shift(); return error; }
function environment() {
  const result: Record<string, string> = {};
  for (const name of ["SystemRoot", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "PSModulePath", "USERNAME", "USERDOMAIN"]) {
    const key = Object.keys(process.env).find(k => k.toLowerCase() === name.toLowerCase());
    if (key && process.env[key] !== undefined) result[name] = process.env[key];
  }
  result.TERM = "xterm-256color"; return result;
}
function dimension(value: unknown) { if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000) throw new TypeError("Terminal dimensions must be integers from 1 to 1000"); return value; }
function disposeChannel(instance: TerminalInstance, channel: Channel) {
  channel.closed = true;
  try { channel.session?.dispose(); instance.channels.delete(channel.id); }
  finally { channel.response.end(); }
}
async function closeInstance(instance: TerminalInstance) {
  const failures: unknown[] = [];
  for (const channel of instance.channels.values()) { try { disposeChannel(instance, channel); } catch (cause) { failures.push(cause); } }
  if (failures.length) throw new AggregateError(failures, "Terminal process-tree cleanup failed");
  instance.server.closeAllConnections();
  await new Promise<void>((resolve, reject) => instance.server.close(error => error ? reject(error) : resolve()));
  instances.delete(instance.id);
}
process.once("exit", () => {
  for (const instance of instances.values()) for (const channel of instance.channels.values()) {
    try { channel.session?.dispose(); } catch (cause) { console.error(JSON.stringify(terminalError("exit_cleanup", cause))); }
  }
});
export const application = {
  async request(operation: string, input: unknown = {}) {
    if (operation === "get_error") return errors.splice(0);
    try {
      if (!record(input)) throw new TypeError("Plugin input must be an object");
      if (operation === "describe") return { pluginId: "terminal", entry: "panel.html" };
      if (operation === "open") {
        const { instanceId, repositoryPath } = input; const suppliedOrigin = input.rendererOrigin;
        if (typeof instanceId !== "string" || !instanceId || instances.has(instanceId)) throw new TypeError("Panel instance must be unique and nonempty");
        if (typeof suppliedOrigin !== "string" || (suppliedOrigin !== "self" && !/^http:\/\/127\.0\.0\.1:\d+$/.test(suppliedOrigin))) throw new TypeError("Invalid renderer origin");
        let rendererOrigin: string = suppliedOrigin;
        if (typeof repositoryPath !== "string") throw new TypeError("Invalid terminal repository path");
        const files = new Map(await Promise.all(Object.keys(assets).map(async name => [name, await readFile(new URL(name, import.meta.url))] as const)));
        const prefix = "/" + randomBytes(32).toString("hex") + "/";
        const instance: TerminalInstance = { id: instanceId, repositoryPath, server: createServer(), channels: new Map() };
        const send = (channel: Channel, frame: unknown) => {
          if (channel.closed) return;
          if (channel.response.writableLength > 2 * LIMIT) throw new RangeError("Terminal transport buffer exceeded limit");
          channel.response.write(JSON.stringify(frame) + "\n");
        };
        const fail = (channel: Channel, failedOperation: string, cause: unknown) => {
          const error = remember(failedOperation, cause);
          try { send(channel, { type: "error", error }); } catch (sendCause) { remember("error_delivery", sendCause); }
          try { disposeChannel(instance, channel); } catch (cleanupCause) { remember("failure_cleanup", cleanupCause); }
        };
        const handle = (channel: Channel, message: unknown) => {
          if (!record(message) || channel.closed) throw new TypeError("Invalid or closed terminal channel");
          if (message.type === "create") {
            if (channel.session) throw new TypeError("One terminal per channel");
            const cols = dimension(message.cols), rows = dimension(message.rows);
            // Each terminal selects its cwd once. The Host's active-repository
            // buffer may change between creating two independent terminals.
            const cwd = message.repositoryPath === undefined ? instance.repositoryPath : message.repositoryPath;
            if (suppliedOrigin === "self" && cwd !== instance.repositoryPath) throw new TypeError("Terminal cwd is outside authorized instance context");
            if (typeof cwd !== "string" || !cwd) throw new TypeError("Invalid terminal repository path");
            channel.session = new TerminalSession({ cwd, cols, rows, env: environment(),
              onData(data) {
                try {
                  const seq = ++channel.sequence, bytes = Buffer.byteLength(data, "utf8");
                  channel.pending += bytes; channel.outstanding.set(seq, bytes);
                  if (channel.pending > LIMIT) throw new RangeError("Unacknowledged terminal output exceeded 1 MiB");
                  if (channel.pending >= HIGH) channel.session?.pause();
                  const frame = { type: "data", seq, data };
                  if (channel.attached) send(channel, frame); else channel.buffered.push(frame);
                } catch (cause) { fail(channel, "output", cause); }
              },
              onExit(event) { try { const frame = { type: "exit", ...event }; if (channel.attached) send(channel, frame); else channel.buffered.push(frame); } catch (cause) { fail(channel, "exit_output", cause); } }
            });
            send(channel, { type: "ready", cwd, pid: channel.session.processId }); return;
          }
          if (!channel.session) throw new TypeError("Create a terminal before using it");
          if (message.type === "attach") {
            if (channel.attached) throw new TypeError("Terminal already attached");
            channel.attached = true; for (const frame of channel.buffered.splice(0)) send(channel, frame); return;
          }
          if (!channel.attached) throw new TypeError("Attach terminal before input or ACK");
          if (message.type === "write") {
            if (typeof message.data !== "string" || message.data.length > 32768) throw new TypeError("Invalid terminal input");
            channel.session.write(message.data); return;
          }
          if (message.type === "resize") { channel.session.resize(dimension(message.cols), dimension(message.rows)); return; }
          if (message.type === "ack") {
            const first = channel.outstanding.keys().next().value;
            if (first === undefined || !Number.isInteger(message.seq) || message.seq !== first) throw new TypeError("Output ACK is stale or out of order");
            channel.pending -= channel.outstanding.get(first)!; channel.outstanding.delete(first);
            if (channel.pending <= LOW) channel.session.resume(); return;
          }
          throw new TypeError("Unknown terminal message");
        };
        const server = instance.server;
        server.on("request", (request, response) => {
          const path = request.url?.startsWith(prefix) ? request.url.slice(prefix.length) : "";
          const route = /^(stream|message)\/([a-f0-9-]{36})$/.exec(path);
          const reply = (status: number, body: unknown) => { response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); response.end(JSON.stringify(body)); };
          if (!route) {
            if (request.method !== "GET" || !Object.hasOwn(assets, path)) { reply(404, null); return; }
            response.writeHead(200, { "Content-Type": assets[path] + "; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": rendererOrigin, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }); response.end(files.get(path)); return;
          }
          if (request.headers.origin !== rendererOrigin && !(suppliedOrigin === "self" && request.method === "GET" && request.headers.origin === undefined && request.headers["sec-fetch-site"] === "same-origin")) { reply(403, null); return; }
          response.setHeader("Access-Control-Allow-Origin", rendererOrigin); response.setHeader("Vary", "Origin");
          if (request.method === "OPTIONS" && route[1] === "message" && request.headers["access-control-request-method"] === "POST") {
            response.setHeader("Access-Control-Allow-Methods", "POST"); response.setHeader("Access-Control-Allow-Headers", "content-type"); reply(204, null); return;
          }
          const id = route[2];
          if (request.method === "GET" && route[1] === "stream") {
            if (instance.channels.has(id) || instance.channels.size >= 16) { reply(409, null); return; }
            const channel: Channel = { id, response, closed: false, attached: false, sequence: 0, pending: 0, outstanding: new Map(), buffered: [] };
            instance.channels.set(id, channel);
            response.on("close", () => { if (!channel.closed) { try { disposeChannel(instance, channel); } catch (cause) { remember("stream_cleanup", cause); } } });
            response.on("error", cause => fail(channel, "stream", cause));
            response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
            response.flushHeaders(); return;
          }
          if (request.method !== "POST" || route[1] !== "message") { reply(405, null); return; }
          const channel = instance.channels.get(id);
          if (!channel || channel.closed) { reply(404, null); return; }
          if (!request.headers["content-type"]?.startsWith("application/json")) { reply(415, null); return; }
          void (async () => {
            try {
              const chunks: Buffer[] = []; let length = 0;
              const incoming: AsyncIterable<unknown> = request;
              for await (const chunk of incoming) {
                if (!Buffer.isBuffer(chunk)) throw new TypeError("Invalid terminal request body");
                length += chunk.length; if (length > 64 * 1024) throw new RangeError("Terminal message exceeds 64 KiB"); chunks.push(chunk);
              }
              const message: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              handle(channel, message); reply(200, { accepted: true });
            } catch (cause) { const error = remember("message", cause); fail(channel, "message", error); reply(400, { error }); }
          })();
        });
        server.on("error", cause => remember("server", cause));
        await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); }); });
        instances.set(instanceId, instance);
        const address = server.address(); if (!address || typeof address === "string") throw new TypeError("Invalid terminal server address");
        if (rendererOrigin === "self") rendererOrigin = "http://127.0.0.1:" + address.port;
        return { ready: true, url: "http://127.0.0.1:" + address.port + prefix + "panel.html" };
      }
      if (operation === "close") { if (typeof input.instanceId !== "string" || !input.instanceId) throw new TypeError("Missing instanceId"); const instance = instances.get(input.instanceId); if (instance) await closeInstance(instance); return { closed: true }; }
      if (operation === "uninstall") { for (const instance of instances.values()) await closeInstance(instance); return { uninstalled: true }; }
      if (operation === "set_repository") {
        const instance = typeof input.instanceId === "string" ? instances.get(input.instanceId) : undefined;
        if (!instance || (input.repositoryPath !== null && (typeof input.repositoryPath !== "string" || !input.repositoryPath))) throw new TypeError("Invalid panel instance or repository path");
        instance.repositoryPath = input.repositoryPath ?? ""; return { updated: true };
      }
      throw new TypeError("Unknown plugin API");
    } catch (cause) { return { value: null, error: remember(operation, cause) }; }
  }
};


// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input: unknown) { return application.request("open", input); }
export function closeApplicationPanel(instanceId: string) { return application.request("close", {instanceId}); }
export function stopApplication() { return application.request("uninstall", {}); }
