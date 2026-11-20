import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { terminalError } from "../src/error.ts";

// Execute real panel orchestration with fake HTTP/native peers. No listener is opened.
function fixture() {
  const peers = [], servers = [];
  class Session {
    state = "running"; processId = 777; calls = [];
    constructor(options) { this.options = options; peers.push(this); }
    pause() { this.calls.push(["pause"]); }
    resume() { this.calls.push(["resume"]); }
    write(data) { this.calls.push(["write", data]); }
    resize(cols, rows) { this.calls.push(["resize", cols, rows]); }
    dispose() { this.calls.push(["dispose"]); this.state = "terminating"; }
  }
  class HttpResponse extends EventEmitter {
    status = 0; headers = new Map(); chunks = []; ended = false; writableLength = 0;
    constructor(onFlush) {
      super(); this.onFlush = onFlush;
      this.ready = new Promise(resolve => { this.markReady = resolve; });
      this.finished = new Promise(resolve => { this.markFinished = resolve; });
    }
    setHeader(name, value) { this.headers.set(name.toLowerCase(), value); }
    writeHead(status, headers = {}) { this.status = status; for (const [name, value] of Object.entries(headers)) this.setHeader(name, value); }
    write(text) { this.chunks.push(String(text)); return true; }
    flushHeaders() { this.onFlush?.(); this.markReady(this); }
    end(text) {
      if (this.ended) return;
      if (text !== undefined) this.write(text);
      this.ended = true; this.markReady(this); this.markFinished(this); this.emit("close");
    }
    get frames() { return this.chunks.join("").split("\n").filter(Boolean).map(line => JSON.parse(line)); }
    get json() { return JSON.parse(this.chunks.join("")); }
  }
  const modules = {
    "node:http": { createServer() {
      const server = new EventEmitter();
      server.listen = (port, host, callback) => { server.host = host; queueMicrotask(callback); };
      server.address = () => ({ port: 43210 + servers.indexOf(server) }); server.closeAllConnections = () => {};
      server.close = callback => { server.closed = true; callback(); };
      servers.push(server); return server;
    } },
    "node:crypto": { randomBytes: count => Buffer.alloc(count, servers.length + 1) },
    "node:fs/promises": { readFile: async () => Buffer.from("test asset") },
  };
  let code = stripTypeScriptTypes(readFileSync(new URL("../src/plugin.public.ts", import.meta.url), "utf8"));
  code = code.replace(/import \{ (\w+) \} from "(node:[^"]+)";/g, (_, name, module) => `const { ${name} } = modules[${JSON.stringify(module)}];`)
    .replace(/import \{ TerminalSession \} from "\.\/pty_session\.js";/, "const TerminalSession = Session;")
    .replace(/import \{ terminalError \} from "\.\/error\.js";/, "const terminalError = error;")
    .replaceAll("import.meta.url", '"file:///test/plugin.mjs"')
    .replace("export const plugin", "const plugin");
  const plugin = runInNewContext(code + "\nplugin", { modules, Session, error: terminalError, Buffer, URL,
    process: { env: { PATH: "C:\\bin", PRIVATE_CREDENTIAL: "not-for-child" }, once() {} }, console });
  const origin = "http://127.0.0.1:12345";
  const open = async (id = "panel-one") => {
    const result = await plugin.invoke({ api: 3, input: { instanceId: id, rendererOrigin: origin, repositoryPath: "D:\\repo" } });
    assert.equal(result.ready, true); return new URL(result.url);
  };
  const issue = (url, method, options = {}) => {
    const server = servers.find(candidate => candidate.address().port === Number(url.port));
    const headers = { ...options.headers };
    if (options.origin !== null) headers.origin = options.origin ?? origin;
    const request = { method, url: url.pathname, headers,
      async *[Symbol.asyncIterator]() { for (const chunk of options.chunks ?? []) yield chunk; } };
    const response = new HttpResponse(options.onFlush);
    server.emit("request", request, response); return response;
  };
  let nextId = 0;
  const connect = (url, options = {}) => {
    const id = options.id ?? `00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`;
    const streamUrl = new URL("stream/" + id, url), messageUrl = new URL("message/" + id, url);
    const stream = issue(streamUrl, "GET", options);
    const message = async (frame, requestOptions = {}) => {
      const response = issue(messageUrl, "POST", { headers: { "content-type": "application/json" },
        chunks: [Buffer.from(JSON.stringify(frame))], ...requestOptions });
      await response.finished; return response;
    };
    return { id, stream, streamUrl, messageUrl, message, disconnect: () => stream.emit("close") };
  };
  const close = () => plugin.invoke({ api: 4, input: { instanceId: "panel-one" } });
  return { plugin, peers, servers, open, issue, connect, close, origin };
}

test("tokenized HTTP stream and message endpoints reject foreign, null and absent Origin", async () => {
  const f = fixture(); const url = await f.open();
  assert.equal(url.hostname, "127.0.0.1"); assert.equal(f.servers[0].host, "127.0.0.1");
  assert.match(url.pathname, /^\/[a-f0-9]{64}\/panel\.html$/);
  for (const origin of ["https://attacker.invalid", "null", "", null]) {
    const c = f.connect(url, { origin });
    assert.equal(c.stream.status, 403);
    const result = await c.message({ type: "create", cols: 80, rows: 24 }, { origin });
    assert.equal(result.status, 403);
  }
  assert.equal(f.issue(new URL("/stream/00000000-0000-4000-8000-000000000001", url), "GET").status, 404);
  assert.equal(f.peers.length, 0); await f.close();
});

test("channel is registered before stream headers are flushed and create can race header delivery", async () => {
  const f = fixture(); const url = await f.open();
  const id = "12345678-1234-4234-8234-123456789abc";
  let pending;
  const c = f.connect(url, { id, onFlush() {
    const response = f.issue(new URL("message/" + id, url), "POST", {
      headers: { "content-type": "application/json" }, chunks: [Buffer.from('{"type":"create","cols":80,"rows":24}')] });
    pending = response.finished;
  } });
  assert.equal((await pending).status, 200);
  assert.equal(c.stream.frames[0].type, "ready");
  assert.equal(c.stream.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(c.stream.headers.get("access-control-allow-origin"), f.origin);
  await f.close();
});

test("HTTP create/ready/attach preserves startup data and exit ordering", async () => {
  const f = fixture(); const url = await f.open(); const c = f.connect(url);
  assert.equal((await c.message({ type: "create", cols: 80, rows: 24 })).status, 200);
  assert.equal(c.stream.frames[0].type, "ready");
  assert.equal(f.peers[0].options.cwd, "D:\\repo");
  assert.equal(f.peers[0].options.env.PRIVATE_CREDENTIAL, undefined);
  f.peers[0].options.onData("startup prompt"); f.peers[0].options.onExit({ exitCode: 0 });
  assert.equal(c.stream.frames.length, 1);
  await c.message({ type: "attach" });
  assert.deepEqual(c.stream.frames.map(frame => frame.type), ["ready", "data", "exit"]);
  assert.equal((await c.message({ type: "ack", seq: 1 })).status, 200);
  assert.equal(c.stream.ended, false); await f.close();
});

test("output high watermark pauses; FIFO consumed-output ACK resumes and stale ACK fails", async () => {
  const f = fixture(); const url = await f.open(); const c = f.connect(url);
  await c.message({ type: "create", cols: 80, rows: 24 }); await c.message({ type: "attach" });
  f.peers[0].options.onData("x".repeat(256 * 1024));
  assert.equal(f.peers[0].calls.at(-1)[0], "pause");
  await c.message({ type: "ack", seq: 1 }); assert.equal(f.peers[0].calls.at(-1)[0], "resume");
  const invalid = await c.message({ type: "ack", seq: 1 });
  assert.equal(invalid.status, 400); assert.match(invalid.json.error.message, /ACK is stale/);
  assert.equal(c.stream.frames.at(-1).type, "error"); assert.equal(c.stream.ended, true);
  assert.equal((await c.message({ type: "write", data: "late" })).status, 404);
  await f.close();
});

test("streams own separate terminals, reject invalid geometry and clean up disconnect exactly once", async () => {
  const f = fixture(); const url = await f.open(); const invalid = f.connect(url);
  assert.equal((await invalid.message({ type: "create", cols: 0, rows: 24 })).status, 400);
  assert.equal(f.peers.length, 0); assert.equal(invalid.stream.ended, true);
  const first = f.connect(url), second = f.connect(url);
  for (const c of [first, second]) { await c.message({ type: "create", cols: 80, rows: 24 }); await c.message({ type: "attach" }); }
  await first.message({ type: "write", data: "one\r", cwd: "C:\\other", sessionId: second.id });
  assert.deepEqual(f.peers[0].calls, [["write", "one\r"]]); assert.equal(f.peers[1].calls.length, 0);
  first.disconnect(); first.disconnect();
  assert.equal(f.peers[0].calls.filter(call => call[0] === "dispose").length, 1);
  assert.equal(f.peers[1].calls.length, 0); await f.close();
  assert.equal(f.peers[1].calls.filter(call => call[0] === "dispose").length, 1);
});

test("repository changes affect new shells only; uninstall closes streams and server", async () => {
  const f = fixture(); const url = await f.open(); const first = f.connect(url);
  await first.message({ type: "create", cols: 80, rows: 24 });
  await f.plugin.invoke({ api: 6, input: { instanceId: "panel-one", repositoryPath: "D:\\next" } });
  const second = f.connect(url); await second.message({ type: "create", cols: 80, rows: 24 });
  assert.equal(f.peers[0].options.cwd, "D:\\repo"); assert.equal(f.peers[1].options.cwd, "D:\\next");
  assert.equal((await f.plugin.invoke({ api: 5, input: {} })).uninstalled, true);
  assert.equal(first.stream.ended, true); assert.equal(second.stream.ended, true); assert.equal(f.servers[0].closed, true);
});

test("independent Host tabs snapshot the repo from the active-repository buffer when creating shells", async () => {
  const f = fixture(); const url = await f.open();
  const first = f.connect(url), second = f.connect(url), third = f.connect(url);
  assert.equal((await first.message({ type: "create", cols: 80, rows: 24, repositoryPath: "D:\\repo-A" })).status, 200);
  assert.equal((await second.message({ type: "create", cols: 80, rows: 24, repositoryPath: "D:\\repo-B" })).status, 200);
  assert.equal((await third.message({ type: "create", cols: 80, rows: 24 })).status, 200);
  assert.deepEqual(f.peers.map(peer => peer.options.cwd), ["D:\\repo-A", "D:\\repo-B", "D:\\repo"]);
  assert.deepEqual([first.stream.frames[0].cwd, second.stream.frames[0].cwd, third.stream.frames[0].cwd],
    ["D:\\repo-A", "D:\\repo-B", "D:\\repo"]);
  await f.plugin.invoke({ api: 6, input: { instanceId: "panel-one", repositoryPath: "D:\\repo-C" } });
  assert.deepEqual(f.peers.map(peer => peer.options.cwd), ["D:\\repo-A", "D:\\repo-B", "D:\\repo"]);
  const fourth = f.connect(url); await fourth.message({ type: "create", cols: 80, rows: 24 });
  assert.equal(f.peers[3].options.cwd, "D:\\repo-C");
  await f.close();
});

test("native exit HTTP transport overflow is recorded, stream ended and PTY disposed, never uncaught", async () => {
  const f = fixture(); const url = await f.open(); const c = f.connect(url);
  await c.message({ type: "create", cols: 80, rows: 24 }); await c.message({ type: "attach" });
  c.stream.writableLength = 2 * 1024 * 1024 + 1;
  assert.doesNotThrow(() => f.peers[0].options.onExit({ exitCode: 7 }));
  const errors = await f.plugin.invoke({ api: 1, input: {} });
  assert.ok(errors.some(error => error.operation === "exit_output" && /transport buffer exceeded/.test(error.message)));
  assert.equal(c.stream.ended, true); assert.equal(f.peers[0].calls.at(-1)[0], "dispose"); await f.close();
});

test("HTTP preflight and JSON body contracts enforce method, origin, content type and 64 KiB bound", async () => {
  const f = fixture(); const url = await f.open(); const c = f.connect(url);
  const preflight = f.issue(c.messageUrl, "OPTIONS", { headers: { "access-control-request-method": "POST" } });
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
  assert.equal(f.issue(c.messageUrl, "OPTIONS", { origin: "https://attacker.invalid", headers: { "access-control-request-method": "POST" } }).status, 403);
  assert.equal(f.issue(c.messageUrl, "GET").status, 405);
  assert.equal((await c.message({}, { headers: { "content-type": "text/plain" } })).status, 415);
  const result = await c.message({}, { chunks: [Buffer.alloc(65537, 32)] });
  assert.equal(result.status, 400); assert.match(result.json.error.message, /exceeds 64 KiB/);
  assert.equal(f.peers.length, 0); assert.equal(c.stream.ended, true); await f.close();
});
