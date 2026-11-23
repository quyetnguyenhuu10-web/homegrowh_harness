import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { Broker, loadConfig, mcpContent, startHttp } from "../src/server.public.ts";

const config = loadConfig(resolve(import.meta.dirname, "../config.toml"));

function fakeNativeSpawn(onRequest) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.stdin = {
      writable: true,
      write(input) { onRequest(JSON.parse(input), child); },
      end(input) {
        onRequest(JSON.parse(input), child);
      },
      destroy() { this.writable = false; },
    };
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit("close", 0)); };
    return child;
  };
}
function emitJson(child, value) {
  queueMicrotask(() => {
    child.stdout.emit("data", Buffer.from(JSON.stringify(value) + "\n"));
  });
}

test("stdio entrypoint negotiates initialize and tools/list with two tools only", async () => {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "../src/server.public.ts"),
    "--config", resolve(import.meta.dirname, "../config.toml")],
  { cwd: config.workspace, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const frames = [];
  let buffer = "";
  const done = new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill(); reject(new Error("MCP stdio handshake timed out"));
    }, 15000);
    timer.unref?.();
    child.stdout.on("data", chunk => {
      buffer += chunk.toString("utf8");
      let i;
      while ((i = buffer.indexOf("\n")) !== -1) {
        const frame = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        frames.push(frame);
        if (frames.length === 2) child.stdin.end();
      }
    });
    child.once("error", reject);
    child.once("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error("MCP stdio process exited " + code));
      else resolvePromise();
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {} } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  await done;
  assert.equal(frames[0].result.protocolVersion, "2025-11-25");
  assert.deepEqual(frames[1].result.tools.map(x => x.name), ["ToolCatalog", "Execute"]);
});

test("only ToolCatalog and Execute are published, and extension is never loaded", async () => {
  const broker = new Broker(config);
  const reply = await broker.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(reply.result.tools.map(x => x.name), ["ToolCatalog", "Execute"]);
  const executeSchema = reply.result.tools.find(x => x.name === "Execute").inputSchema;
  assert.deepEqual(executeSchema.required, ["statusMessage", "calls"], "new Execute calls require statusMessage");
  assert.deepEqual(executeSchema.properties.statusMessage, {
    type: "string", minLength: 1, maxLength: 500, pattern: "\\S",
    description: "Brief user-facing description of what you are doing now. REUSE EXACTLY THE SAME statusMessage for consecutive Execute batches continuing the SAME activity; the UI merges identical statuses. Do not invent rephrasings for each tool batch. Only change it when the activity changes. This is display-only, not an authorization, and never passed to child tools.",
  });
  assert.deepEqual(Object.keys(broker.groups).sort(), ["computer_use", "standard"]);
  assert.equal(broker.native.has("ExtensionDeploy"), false);
  assert.ok(broker.groups.standard.some(x => x.function.name === "view_image"));
  assert.deepEqual(broker.catalog({ action: "list_mcp" }), { servers: [] });
  assert.throws(() => broker.catalog({ action: "native", group: "extension" }), /Unknown native group/);
  broker.close();
});

test("Execute accepts statusMessage without passing it to children; invalid statuses and unknown fields fail", async () => {
  const broker = new Broker(config);
  const calls = [{ id: "missing", tool: "not_a_registered_tool", data: {} }];
  try {
    const withStatus = await broker.execute({ statusMessage: "Checking available tools", calls });
    assert.equal(withStatus.structuredContent.results.length, 1);
    assert.equal(withStatus.structuredContent.results[0].id, "missing");
    assert.match(withStatus.structuredContent.results[0].error.message, /Unknown or disconnected MCP tool/);
    assert.equal("statusMessage" in withStatus.structuredContent.results[0], false);
    const continuedBatch = await broker.execute({ statusMessage: "Checking available tools",
      calls: [{ id: "still-missing", tool: "not_a_registered_tool", data: {} }] });
    assert.equal(continuedBatch.structuredContent.results[0].id, "still-missing",
      "Reusing exactly the same statusMessage in another Execute batch is valid");
    await assert.rejects(() => broker.execute({ calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ reason: "legacy is no longer accepted", calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ statusMessage: "   ", calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ statusMessage: "", calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ statusMessage: "x".repeat(501), calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ statusMessage: "x\0y", calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ statusMessage: 123, calls }), /nonempty statusMessage/);
    await assert.rejects(() => broker.execute({ statusMessage: "Checking files", calls, extra: true }), /nonempty statusMessage/);
  } finally { await broker.close(); }
});

test("permission state uses TOML, denied grants do not change permissions", async () => {
  const settings = { ...config, permissions: { ...config.permissions,
    readOnly: true, mode: "workspace_ro_ask" } };
  const broker = new Broker(settings);
  const snapshot = broker.permissionsSnapshot();
  assert.equal(snapshot.filesystem_access, "read_only");
  assert.equal(snapshot.network_access, config.permissions.network);
  const result = await broker.requestAccess({ path: config.workspace }, {});
  assert.equal(result.status, "denied");
  assert.deepEqual(broker.permissionsSnapshot().additional_writable_directories, []);
  broker.close();
});

test("standalone MCP refuses sandbox:false before launching any terminal", async () => {
  let launches = 0;
  const broker = new Broker(config, { spawnFn: () => {
    launches++;
    throw new Error("Sandbox bypass must not spawn");
  } });
  try {
    const denied = await broker.execute({ statusMessage: "Checking sandbox rejection before launching a terminal", calls: [{ id: "unsafe", tool: "TerminalRun",
      data: { commands: ["echo UNAUTHORIZED"], shell: "cmd", pty: false, sandbox: false } }] });
    assert.equal(denied.structuredContent.results[0].ok, false);
    assert.match(denied.structuredContent.results[0].error.message, /interactive Desktop Session approval/);
    assert.equal(launches, 0);
    assert.equal(broker.terminals.size, 0);
  } finally { broker.close(); }
});

test("tool media translates input_image into pure MCP image, independent of a model", () => {
  const payload = "aGVsbG8=";
  const converted = mcpContent([{ type: "input_text", text: "dimensions" },
    { type: "input_image", image_url: "data:image/png;base64," + payload }]);
  assert.deepEqual(converted, [
    { type: "text", text: "dimensions" },
    { type: "image", data: payload, mimeType: "image/png" },
  ]);
});

test("native view_image is routed to the sandbox and image output is emitted as MCP media", async () => {
  const content = "aGVsbG8=";
  const intercepted = [];
  const fake = fakeNativeSpawn((packet, child) => {
    intercepted.push(packet);
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from(JSON.stringify({
        ok: true, stdout: JSON.stringify({ ok: true, result: {
          content: [{ type: "input_text", text: "metadata" },
            { type: "input_image", image_url: "data:image/png;base64," + content }],
        } }), stderr: "", exit_code: 0,
      })));
      child.emit("close", 0);
    });
  });
  // The fake spawn owns the entire native protocol: use an existing binary
  // path only to satisfy the launcher preflight in isolated test worktrees.
  const broker = new Broker({ ...config, nativeRunner: config.node }, { spawnFn: fake });
  const response = await broker.execute({ statusMessage: "Reading the requested image within the sandbox", calls: [{ id: "img", tool: "view_image",
    data: { images: [{ path: join(config.workspace, "image.png") }] } }] });
  assert.equal(intercepted[0].kind, "run");
  assert.equal(intercepted[0].workspace, config.workspace);
  assert.equal(intercepted[0].network, config.permissions.network);
  assert.equal(response.content[1].type, "image");
  assert.equal(response.content[1].data, content);
  assert.doesNotMatch(response.content[0].text, /data:image\/png;base64/);
  assert.match(response.content[0].text, /^\[img\] view_image\n/);
  assert.deepEqual(response.structuredContent.results[0].value.content[1],
    { type: "image", mimeType: "image/png", bytes: 5 });
  assert.doesNotMatch(JSON.stringify(response.structuredContent), /aGVsbG8=/);
  broker.close();
});

test("standalone Streamable HTTP exposes the same exact two-tool catalog",
  { skip: process.env.HH_NATIVE_MCP_HTTP_TEST === "1" ? false :
    "Top-level HTTP loopback test; current Session V2 PSEC denies 127.0.0.1 connections" }, async () => {
  const token = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH";
  const running = await startHttp({ ...config, downstream: new Map(), httpPort: 0 }, { token });
  try {
    const endpoint = running.endpoint;
    const init = await fetch(endpoint, { method: "POST",
      headers: { "accept": "application/json", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {} } }),
    });
    assert.equal(init.status, 200);
    const session = init.headers.get("mcp-session-id");
    assert.ok(session);
    const catalog = await fetch(endpoint, { method: "POST",
      headers: { "accept": "application/json", "content-type": "application/json",
        "mcp-session-id": session },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(catalog.status, 200);
    const reply = await catalog.json();
    assert.deepEqual(reply.result.tools.map(x => x.name), ["ToolCatalog", "Execute"]);
    const unauthorized = await fetch(endpoint, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(unauthorized.status, 400);
  } finally { await running.close(); }
});

test("MCP peer catalog maps original tool names to namespaced aliases", async () => {
  const fake = fakeNativeSpawn((packet, child) => {
    if (packet.kind === "bridge") return;
    if (packet.method === "initialize") emitJson(child, {
      jsonrpc: "2.0", id: packet.id, result: {
        protocolVersion: "2025-11-25", capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      } });
    if (packet.method === "tools/list") emitJson(child, {
      jsonrpc: "2.0", id: packet.id, result: { tools: [{
        name: "echo", description: "Echo",
        inputSchema: { type: "object", required: ["text"], properties: {
          text: { type: "string" },
        }, additionalProperties: false },
      }] } });
    if (packet.method === "tools/call") emitJson(child, {
      jsonrpc: "2.0", id: packet.id, result: { content: [
        { type: "text", text: packet.params.arguments.text },
      ] } });
  });
  const peer = { id: "example", type: "stdio", connected: true, command: config.node,
    args: ["fixture"], cwd: config.workspace, env: {}, timeoutMs: 30000,
    name: "Example", protocolVersion: "2025-11-25" };
  const broker = new Broker({ ...config, nativeRunner: config.node, downstream: new Map([["example", peer]]) },
    { spawnFn: fake });
  try {
    assert.deepEqual((await broker.start()).map(x => x.connected), [true]);
    const catalog = broker.catalog({ action: "mcp", servers: ["example"] });
    assert.equal(catalog.servers[0].definitions[0].name, "mcp__example__echo");
    const result = await broker.execute({ statusMessage: "Checking the namespaced MCP echo call", calls: [
      { id: "1", tool: "mcp__example__echo", data: { text: "routed" } },
    ] });
    const parsed = result.structuredContent;
    assert.equal(parsed.results[0].ok, true, JSON.stringify(parsed.results[0]));
    assert.equal(parsed.results[0].value.content[0].text, "routed");
  } finally { broker.close(); }
});
