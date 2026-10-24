import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { ToolRelay } from "../src/tool-relay.mjs";
import { postMcpRelay } from "../src/relay-http.mjs";
import { CosNativeTextStream } from "../src/cos-responses.mjs";
import { createMcpHandler, nativeMcpTools, readCanonicalTools,
  watchCanonicalToolCatalog } from "../src/mcp-stdio.mjs";
import { tunnelCommand } from "../src/tunnel.mjs";
import { readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway } from "../src/gateway.mjs";

function sink() {
  return {
    headersSent: false, writableEnded: false, destroyed: false, frames: [],
    writeHead(status) { assert.equal(status, 200); this.headersSent = true; },
    write(raw) { this.frames.push(raw); return true; },
    end() { this.writableEnded = true; },
    destroy() { this.destroyed = true; },
  };
}

test("local MCP HTTP remains pending while Shell executes and returns only its real result", async () => {
  let answer;
  let accepted;
  const received = new Promise(resolve => { accepted = resolve; });
  const finish = new Promise(resolve => { answer = resolve; });
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the caller's JSON */ }
    accepted();
    await finish;
    if (!res.destroyed) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "Shell completed normally" }] }));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    let status = "pending";
    const request = postMcpRelay({ port: server.address().port, key: "local-test",
      params: { turn_token: "hhcos_test", tool_name: "Shell", arguments: {} } })
      .then(reply => { status = "completed"; return reply; }, error => {
        status = "failed"; throw error;
      });
    await received;
    await new Promise(resolve => setTimeout(resolve, 170));
    assert.equal(status, "pending", "an in-progress Shell is not a transport error");
    answer();
    const response = await request;
    assert.equal(response.content[0].text, "Shell completed normally");
    assert.equal(status, "completed");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("long MCP call returns a resumable pending receipt before its client deadline without re-executing", async () => {
  let finish, executions = 0;
  const progress = [];
  const running = new Promise(resolve => { finish = resolve; });
  const handle = createMcpHandler({ waitSliceMs: 15,
    invokeTool: async () => { executions++; return running; },
    onToolStart(token) { progress.push(`started:${token}`);
      return () => progress.push(`stopped:${token}`); },
  });
  const token = "hhcos_" + "b".repeat(32);
  const args = { commands: ["long-running command"], pty: false };
  const start = id => handle({ jsonrpc: "2.0", id, method: "tools/call", params: {
    name: "hh_TerminalRun", arguments: { turn_token: token, arguments: args },
  } });
  const first = await start(301);
  const pending = JSON.parse(first.result.content[0].text);
  assert.equal(pending.status, "running");
  assert.match(pending.message, /NOT completed or failed/);
  assert.match(pending.message, /__await__/);
  assert.equal(executions, 1);
  assert.ok(/^[0-9a-f-]{36}$/.test(pending.pending_id));
  // Even an accidentally repeated original call joins the existing operation.
  const again = await start(302);
  assert.equal(JSON.parse(again.result.content[0].text).pending_id, pending.pending_id);
  assert.equal(executions, 1);
  const poll = (id, turn_token = token) => handle({ jsonrpc: "2.0", id,
    method: "tools/call", params: { name: "harness_call", _meta: { progressToken: 77 }, arguments: {
      turn_token, tool_name: "__await__", arguments: { pending_id: pending.pending_id },
    } },
  });
  assert.equal((await poll(303, "hhcos_" + "c".repeat(32))).result.isError, true);
  assert.equal(JSON.parse((await poll(304)).result.content[0].text).status, "running");
  finish({ content: [{ type: "text", text: "NATIVE_COMPLETED" }] });
  const completed = await poll(305);
  assert.equal(completed.result.content[0].text, "NATIVE_COMPLETED");
  assert.equal(completed.result.isError, undefined);
  assert.equal(executions, 1);
  assert.equal((await poll(306)).result.content[0].text, "NATIVE_COMPLETED",
    "completion remains available after a lost MCP acknowledgement");
  assert.deepEqual(progress, ["started:77", "stopped:77", "started:77", "stopped:77",
    "started:77", "stopped:77"], "each valid pending wait retains opt-in progress notification ownership");
});

test("fast MCP calls return native results directly without deferred receipts", async () => {
  const handle = createMcpHandler({ waitSliceMs: 10,
    invokeTool: async () => ({ content: [{ type: "text", text: "ready" }] }) });
  const reply = await handle({ jsonrpc: "2.0", id: 307,
    method: "tools/call", params: { name: "hh_TerminalRun", arguments: {
      turn_token: "hhcos_" + "d".repeat(32), arguments: { commands: ["echo ready"] },
    } } });
  assert.equal(reply.result.content[0].text, "ready");
});

test("MCP handler exposes native tool schemas and a backwards-compatible Session-owned dispatcher", async () => {
  let seen;
  const handle = createMcpHandler({ invokeTool: async args => { seen = args; return { content: [{ type: "text", text: "ok" }] }; } });
  assert.equal((await handle({ jsonrpc: "2.0", id: 1, method: "initialize" })).result.serverInfo.name, "homegrowh-harness-tool-relay");
  const catalog = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools;
  assert.equal(catalog.length, readCanonicalTools().length + 1);
  assert.ok(catalog.some(x => x.name === "harness_call"));
  assert.ok(catalog.some(x => x.name === "hh_read"));
  assert.ok(catalog.some(x => x.name === "hh_edit_file"));
  assert.ok(!catalog.some(x => x.name === "hh_Shell"), "Shell is no longer in the standard tool group");
  assert.ok(catalog.some(x => x.name === "hh_LoadTool"));
  assert.ok(catalog.some(x => x.name === "hh_ComputerRegisterSession"));
  assert.ok(catalog.some(x => x.name === "hh_ComputerScreenshotWindow"));
  const originalComputer = JSON.parse(readFileSync(new URL("../../../package/tools/src/tool_groups/computer_use.json",
    import.meta.url), "utf8")).find(x => x.function.name === "ComputerScreenshotWindow");
  assert.deepEqual(catalog.find(x => x.name === "hh_ComputerScreenshotWindow").inputSchema.properties.arguments,
    originalComputer.function.parameters);
  const read = catalog.find(x => x.name === "hh_read");
  assert.deepEqual(read.inputSchema.required, ["turn_token", "arguments"]);
  assert.deepEqual(read.inputSchema.properties.arguments.required, ["reads"]);
  assert.deepEqual(read.inputSchema.properties.arguments.properties.reads.items.required, ["filePath"]);
  const write = catalog.find(x => x.name === "hh_write");
  assert.deepEqual(write.inputSchema.properties.arguments.required, ["writes"]);
  assert.deepEqual(write.inputSchema.properties.arguments.properties.writes.items.required,
    ["filePath", "content"]);
  const canonical = ["tool_definitions.json", "tool_groups/standard.json", "tool_groups/computer_use.json"]
    .flatMap(path => JSON.parse(readFileSync(new URL(`../../../package/tools/src/${path}`, import.meta.url), "utf8")))
    .map(entry => entry.function);
  assert.deepEqual(readCanonicalTools(), canonical, "no canonical tool may be dropped or rewritten");
  assert.deepEqual(nativeMcpTools().map(tool => ({ name: tool.name,
    parameters: tool.inputSchema.properties.arguments })),
  canonical.map(tool => ({ name: `hh_${tool.name}`, parameters: tool.parameters })));
  assert.equal((await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope" } })).result.isError, true);
  const token = "hhcos_" + "a".repeat(32);
  const call = { turn_token: token, tool_name: "read", arguments: { reads: [{ filePath: "a.txt" }] } };
  assert.equal((await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "harness_call", arguments: call } })).result.content[0].text, "ok");
  assert.deepEqual(seen, call);
  assert.equal((await handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "hh_read", arguments: {
    turn_token: token, arguments: { reads: [{ filePath: "CONTRACT.md" }] } } } })).result.content[0].text, "ok");
  assert.deepEqual(seen, { turn_token: token, tool_name: "read", arguments: { reads: [{ filePath: "CONTRACT.md" }] } });
  assert.equal((await handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "hh_read", arguments: {
    turn_token: token, arguments: { other: "invalid" } } } })).result.isError, true);
  assert.equal((await handle({ jsonrpc: "2.0", id: 71, method: "tools/call", params: { name: "hh_read", arguments: {
    turn_token: token, arguments: { filePath: "legacy.txt" } } } })).result.isError, true);
  assert.equal((await handle({ jsonrpc: "2.0", id: 711, method: "tools/call", params: { name: "harness_call", arguments: {
    turn_token: token, tool_name: "read", arguments: { filePath: "legacy.txt" } } } })).result.isError, true,
  "cached dispatcher calls to canonical tools must use current argument schemas");
  const writes = [{ filePath: "src/a.txt", content: "text" }];
  assert.equal((await handle({ jsonrpc: "2.0", id: 72, method: "tools/call", params: { name: "hh_write",
    arguments: { turn_token: token, arguments: { writes } } } })).result.content[0].text, "ok");
  assert.deepEqual(seen, { turn_token: token, tool_name: "write", arguments: { writes } });
  assert.equal((await handle({ jsonrpc: "2.0", id: 73, method: "tools/call", params: { name: "hh_write",
    arguments: { turn_token: token, arguments: { filePath: "legacy.txt", content: "old" } } } })).result.isError, true);
  assert.equal((await handle({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "hh_read", arguments: {
    turn_token: "FAKE", arguments: { filePath: "x" } } } })).result.isError, true);
  assert.equal((await handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "hh_write", arguments: {
    turn_token: token, arguments: { filePath: "foo", content: "bar" }, extra: true } } })).result.isError, true);
  assert.equal((await handle({ jsonrpc: "2.0", id: 5, method: "unrecognized" })).error.code, -32601);
  assert.match(tunnelCommand("C:\\Program Files\\node.exe", "D:\\my plugin\\mcp.mjs"), /my plugin/);
});

test("ChatGPT Web MCP routes TerminalManager all/single/multi IDs using the live canonical schema", async () => {
  const calls = [];
  const handle = createMcpHandler({ invokeTool: async request => {
    calls.push(request);
    return { content: [{ type: "text", text: "native manager result" }] };
  } });
  const token = "hhturn_" + "d".repeat(32);
  const listed = (await handle({ jsonrpc: "2.0", id: 500, method: "tools/list" })).result.tools;
  const schema = listed.find(tool => tool.name === "hh_TerminalManager")?.inputSchema.properties.arguments;
  assert.ok(schema);
  assert.deepEqual(schema.required ?? [], []);
  assert.equal(schema.properties.terminalIds.uniqueItems, true);
  const invoke = async args => (await handle({ jsonrpc: "2.0", id: 501, method: "tools/call",
    params: { name: "hh_TerminalManager", arguments: { turn_token: token, arguments: args } } })).result;
  const a = "term-11111111", b = "term-22222222";
  assert.equal((await invoke({})).isError, undefined);
  assert.equal((await invoke({ terminalId: a })).isError, undefined);
  assert.equal((await invoke({ terminalIds: [a, b] })).isError, undefined);
  assert.deepEqual(calls.map(call => call.arguments), [{}, { terminalId: a }, { terminalIds: [a, b] }]);
  for (const invalid of [{ terminalId: a, terminalIds: [b] }, { terminalIds: [] },
    { terminalIds: [a, a] }, { terminalIds: "all" }, { terminalIds: [12] }])
    assert.equal((await invoke(invalid)).isError, true);
  assert.equal(calls.length, 3, "Rejected manager filters reached the native tool");
  const catalog = await handle({ jsonrpc: "2.0", id: 502, method: "tools/call", params: {
    name: "harness_call", arguments: { turn_token: token, tool_name: "__catalog__",
      arguments: { names: ["TerminalManager"] } },
  } });
  assert.deepEqual(JSON.parse(catalog.result.content[0].text).tools[0].parameters, schema);
});

test("ChatGPT Web MCP publishes only TerminalRun commands[] for new and reused terminals", async () => {
  const invoked = [];
  const handle = createMcpHandler({ invokeTool: async call => {
    invoked.push(call);
    return { content: [{ type: "text", text: "native receipt" }] };
  } });
  const catalog = (await handle({ jsonrpc: "2.0", id: 30, method: "tools/list" })).result.tools;
  const native = catalog.find(def => def.name === "hh_TerminalRun");
  assert.ok(native, "The direct MCP tool must be advertised");
  assert.ok(!catalog.some(def => def.name === "hh_TerminalWrite"), "Retired TerminalWrite must not be advertised");
  assert.equal(native.inputSchema.properties.arguments.properties.commands.maxItems, 32);
  assert.equal(native.inputSchema.properties.arguments.properties.commands.minItems, 1);
  assert.deepEqual(native.inputSchema.properties.arguments.required, ["commands"]);
  for (const removed of ["command", "stopBefore", "columns", "rows"]) {
    assert.ok(!Object.hasOwn(native.inputSchema.properties.arguments.properties, removed),
      `Retired argument ${removed} leaked into MCP catalog`);
  }
  assert.deepEqual(native.inputSchema.required, ["turn_token", "arguments"]);

  const token = "hhturn_" + "f".repeat(32);
  const direct = async arguments_ => (await handle({ jsonrpc: "2.0", id: 31, method: "tools/call",
    params: { name: "hh_TerminalRun", arguments: { turn_token: token, arguments: arguments_ } } })).result;
  const fallback = async (tool_name, arguments_) => (await handle({ jsonrpc: "2.0", id: 32, method: "tools/call",
    params: { name: "harness_call", arguments: { turn_token: token, tool_name, arguments: arguments_ } } })).result;
  const fresh = { commands: ["echo first", "echo second"], pty: false };
  const reused = { terminalId: "term-test", commands: ["echo third"], yield_time_ms: 1000 };
  assert.equal((await direct(fresh)).content[0].text, "native receipt");
  assert.equal((await direct(reused)).content[0].text, "native receipt");
  assert.equal((await fallback("TerminalRun", { commands: ["echo through fallback"] })).isError, undefined);
  assert.deepEqual(invoked, [
    { turn_token: token, tool_name: "TerminalRun", arguments: fresh },
    { turn_token: token, tool_name: "TerminalRun", arguments: reused },
    { turn_token: token, tool_name: "TerminalRun", arguments: { commands: ["echo through fallback"] } },
  ]);
  for (const invalid of [
    { terminalId: "term-test" },
    { terminalId: "term-test", command: "echo a", commands: ["echo b"] },
    { command: "echo legacy" },
    { commands: ["echo ok"], stopBefore: true },
    { commands: ["echo ok"], columns: 80 },
    { commands: ["echo ok"], rows: 24 },
    { terminalId: "term-test", commands: [] },
    { terminalId: "term-test", commands: ["echo ok", ""] },
    { terminalId: "term-test", commands: Array(33).fill("echo ok") },
    { terminalId: "term-test", commands: ["echo ok"], yield_time_ms: 300001 },
  ]) {
    assert.equal((await direct(invalid)).isError, true,
      "Stale/inconsistent TerminalRun arguments must fail before reaching native Session V2");
    assert.equal((await fallback("TerminalRun", invalid)).isError, true,
      "The generic dispatcher must enforce the same live schema");
  }
  assert.equal((await fallback("TerminalWrite", { terminalId: "term-test", commands: ["echo old"] })).isError, true,
    "The retired TerminalWrite must not cross the generic dispatcher");
  assert.equal((await handle({ jsonrpc: "2.0", id: 33, method: "tools/call",
    params: { name: "hh_TerminalWrite", arguments: { turn_token: token, arguments: fresh } } })).result.isError, true);
  assert.equal(invoked.length, 3, "Only valid native calls may cross the MCP relay");
  const dispatcher = (await handle({ jsonrpc: "2.0", id: 32, method: "tools/call", params: {
    name: "harness_call", arguments: { turn_token: token, tool_name: "__catalog__",
      arguments: { names: ["TerminalRun", "TerminalWrite"] } },
  } })).result;
  const latest = JSON.parse(dispatcher.content[0].text);
  assert.deepEqual(latest.unknown, ["TerminalWrite"]);
  assert.deepEqual(latest.tools[0].parameters, native.inputSchema.properties.arguments,
    "The fallback catalog must show exactly the current schema, not cached ChatGPT definitions");
});

test("ChatGPT Web MCP targets TerminalInput by terminalId, commandId and raw text only", async () => {
  const calls = [];
  const handle = createMcpHandler({ invokeTool: async request => {
    calls.push(request);
    return { content: [{ type: "text", text: "stdin queued" }] };
  } });
  const token = "hhturn_" + "e".repeat(32);
  const listed = (await handle({ jsonrpc: "2.0", id: 40, method: "tools/list" })).result.tools;
  const native = listed.find(def => def.name === "hh_TerminalInput");
  assert.ok(native);
  const schema = native.inputSchema.properties.arguments;
  assert.deepEqual(schema.required, ["terminalId", "commandId", "text"]);
  assert.equal(schema.additionalProperties, false);
  const invoke = async (name, args) => (await handle({ jsonrpc: "2.0", id: 41, method: "tools/call",
    params: { name, arguments: name === "harness_call"
      ? { turn_token: token, tool_name: "TerminalInput", arguments: args }
      : { turn_token: token, arguments: args } } })).result;
  const input = { terminalId: "term-123", commandId: 7, text: "hello\\n" };
  assert.equal((await invoke("hh_TerminalInput", input)).content[0].text, "stdin queued");
  assert.equal((await invoke("harness_call", input)).content[0].text, "stdin queued");
  for (const invalid of [
    { terminalId: "term-123", text: "hello" },
    { terminalId: "term-123", commandId: "7", text: "hello" },
    { terminalId: "term-123", commandId: 0, text: "hello" },
    { terminalId: "term-123", commandId: 7, text: "" },
    { terminalId: "term-123", commandId: 7, text: "hello", command: "legacy" },
  ]) {
    assert.equal((await invoke("hh_TerminalInput", invalid)).isError, true);
    assert.equal((await invoke("harness_call", invalid)).isError, true);
  }
  assert.deepEqual(calls, [
    { turn_token: token, tool_name: "TerminalInput", arguments: input },
    { turn_token: token, tool_name: "TerminalInput", arguments: input },
  ]);
  const describe = (await handle({ jsonrpc: "2.0", id: 42, method: "tools/call",
    params: { name: "harness_call", arguments: { turn_token: token, tool_name: "__catalog__",
      arguments: { names: ["TerminalInput"] } } } })).result;
  assert.deepEqual(JSON.parse(describe.content[0].text).tools[0].parameters, schema);
});

test("ChatGPT Web MCP exposes extension list, open, and approval-gated deployment tools without altering their schemas", async () => {
  const calls = [];
  const handle = createMcpHandler({ invokeTool: async call => {
    calls.push(call);
    return { content: [{ type: "text", text: "host approval pending" }] };
  } });
  const tools = (await handle({ jsonrpc: "2.0", id: 70, method: "tools/list" })).result.tools;
  const canonical = readCanonicalTools();
  for (const name of ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"]) {
    const direct = tools.find(entry => entry.name === `hh_${name}`);
    const source = canonical.find(entry => entry.name === name);
    assert.ok(direct && source, `Missing native MCP schema: ${name}`);
    assert.deepEqual(direct.inputSchema.properties.arguments, source.parameters,
      `MCP must use the original Session V2 schema for ${name}`);
  }
  const token = "hhturn_" + "a".repeat(32);
  const call = async (name, arguments_) => (await handle({ jsonrpc: "2.0", id: 71,
    method: "tools/call", params: { name: `hh_${name}`,
      arguments: { turn_token: token, arguments: arguments_ } } })).result;
  assert.equal((await call("ExtensionList", {})).isError, undefined);
  assert.equal((await call("ExtensionOpen", { extensionId: "my-extension" })).isError, undefined);
  assert.equal((await call("ExtensionDeploy", { extensionId: "my-extension", install: false })).isError, undefined);
  assert.deepEqual(calls.map(x => [x.tool_name, x.arguments]), [
    ["ExtensionList", {}], ["ExtensionOpen", { extensionId: "my-extension" }],
    ["ExtensionDeploy", { extensionId: "my-extension", install: false }],
  ]);
  for (const invalid of [{ extensionId: "foo" }, { extensionId: "foo", install: "yes" },
    { extensionId: "", install: true }])
    assert.equal((await call("ExtensionDeploy", invalid)).isError, true);
  assert.equal(calls.length, 3, "Invalid deploy operations must not reach the Host approval flow");
  const catalogResult = await handle({ jsonrpc: "2.0", id: 72, method: "tools/call",
    params: { name: "harness_call", arguments: { turn_token: token,
      tool_name: "__catalog__", arguments: { names: ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"] } } } });
  assert.deepEqual(JSON.parse(catalogResult.result.content[0].text).tools.map(x => x.name),
    ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"]);
});

test("MCP live catalog refreshes source schemas and validators without a server restart", async () => {
  const token = "hhcos_" + "f".repeat(32);
  let current = [{ name: "read", description: "legacy read",
    parameters: { type: "object", properties: { filePath: { type: "string" } },
      required: ["filePath"], additionalProperties: false } }];
  const calls = [], changes = [];
  const handle = createMcpHandler({ definitions: () => current,
    onCatalogChange: () => changes.push("notifications/tools/list_changed"),
    invokeTool: async args => {
      calls.push(args);
      return { content: [{ type: "text", text: "accepted" }] };
    } });
  const initialized = await handle({ jsonrpc: "2.0", method: "initialize", id: 0 });
  assert.equal(initialized.result.capabilities.tools.listChanged, true);
  const oldVersion = initialized.result.serverInfo.version;
  const list = async () => (await handle({
    jsonrpc: "2.0", method: "tools/list", id: 1 })).result.tools;
  const call = async args => (await handle({ jsonrpc: "2.0", id: 2,
    method: "tools/call", params: { name: "hh_read",
      arguments: { turn_token: token, arguments: args } } })).result;
  const fallback = async (tool_name, arguments_) => (await handle({
    jsonrpc: "2.0", id: 21, method: "tools/call", params: {
      name: "harness_call", arguments: { turn_token: token, tool_name, arguments: arguments_ },
    },
  })).result;
  assert.deepEqual((await list()).find(tool => tool.name === "hh_read")
    .inputSchema.properties.arguments.required, ["filePath"]);
  assert.equal((await call({ filePath: "old.txt" })).isError, undefined);
  assert.equal((await fallback("read", { filePath: "old.txt" })).isError, undefined);
  current = [{ name: "read", description: "batch read",
    parameters: { type: "object", properties: {
      reads: { type: "array", minItems: 1, items: { type: "object",
        properties: { filePath: { type: "string" } }, required: ["filePath"] } },
    }, required: ["reads"], additionalProperties: false } },
    { name: "custom_new_tool", parameters: { type: "object", properties: {} } }];
  const newList = await list();
  assert.notEqual((await handle({ jsonrpc: "2.0", method: "initialize", id: 3 }))
    .result.serverInfo.version, oldVersion, "tool schema revisions must alter MCP server version");
  assert.equal(newList.some(tool => tool.name === "hh_custom_new_tool"), true);
  assert.deepEqual(newList.find(tool => tool.name === "hh_read")
    .inputSchema.properties.arguments.required, ["reads"]);
  assert.equal((await call({ filePath: "old.txt" })).isError, true,
    "old cached native schema must be invalid after the tool group changes");
  assert.equal((await fallback("read", { filePath: "old.txt" })).isError, true,
    "generic dispatcher must refresh its validator with the same catalog version");
  assert.equal((await call({ reads: [{ filePath: "new.txt" }] })).isError, undefined);
  assert.equal((await fallback("read", { reads: [{ filePath: "new.txt" }] })).isError, undefined);
  assert.equal((await fallback("external_mcp_tool", { detail: 1 })).isError, undefined,
    "Session-registered external MCP tools must remain eligible for generic dispatch");
  assert.equal(calls.length, 5);
  assert.deepEqual(changes, ["notifications/tools/list_changed"]);
  current = [{ name: "broken", parameters: { type: "object",
    properties: { missing: { type: "not-a-json-schema-type" } } } }];
  assert.equal((await handle({ jsonrpc: "2.0", method: "tools/list", id: 3 })).error.code, -32603);
  assert.equal(changes.length, 1, "invalid schema never triggers a false change notification");
});

test("cached ChatGPT harness_call obtains fresh native tool names and exact schema without executing a tool", async () => {
  const token = "hhcos_" + "f".repeat(32);
  let current = [{ name: "read", description: "Original reader", parameters: {
    type: "object", required: ["filePath"], additionalProperties: false,
    properties: { filePath: { type: "string" } },
  } }];
  const execution = [];
  const handler = createMcpHandler({ definitions: () => current,
    invokeTool: async args => {
      execution.push(args);
      return { content: [{ type: "text", text: "Session V2 result" }] };
    } });
  const call = async (tool_name, args = {}, turn_token = token) =>
    (await handler({ jsonrpc: "2.0", id: 8, method: "tools/call",
      params: { name: "harness_call", arguments: {
        turn_token, tool_name, arguments: args,
      } } })).result;
  const initial = JSON.parse((await call("__catalog__")).content[0].text);
  assert.deepEqual(initial.tools.map(tool => [tool.name, tool.required]), [["read", ["filePath"]]]);
  assert.equal(execution.length, 0);
  current = [{ name: "read", description: "New batch reader", parameters: {
    type: "object", required: ["reads"], additionalProperties: false,
    properties: { reads: { type: "array", minItems: 1, items: {
      type: "object", required: ["filePath"], properties: { filePath: { type: "string" } },
    } } },
  } }, { name: "new_native_tool", description: "Newly registered tool", parameters: {
    type: "object", required: ["value"], properties: { value: { type: "number" } },
  } }];
  const names = JSON.parse((await call("__catalog__")).content[0].text);
  assert.notEqual(initial.catalogVersion, names.catalogVersion);
  assert.deepEqual(names.tools.map(tool => [tool.name, tool.required]), [
    ["read", ["reads"]], ["new_native_tool", ["value"]],
  ]);
  const description = JSON.parse((await call("__catalog__", {
    names: ["read", "new_native_tool", "removed_tool"],
  })).content[0].text);
  assert.deepEqual(description.unknown, ["removed_tool"]);
  assert.deepEqual(description.tools[0].parameters, current[0].parameters);
  assert.deepEqual(description.tools[1].parameters, current[1].parameters);
  assert.equal(execution.length, 0, "introspection must never invoke Session V2");
  assert.equal((await call("__catalog__", { names: "read" })).isError, true);
  assert.equal((await call("__catalog__", {}, "FAKE")).isError, true);
  assert.equal((await call("read", { reads: [{ filePath: "a.ts" }] })).content[0].text,
    "Session V2 result");
  assert.deepEqual(execution, [{
    turn_token: token, tool_name: "read", arguments: { reads: [{ filePath: "a.ts" }] },
  }]);
});

test("MCP catalog watcher notifies without a new tools/list request after an atomic schema edit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-mcp-catalog-"));
  const path = join(dir, "tools.json");
  const oldSchema = [{ name: "read", parameters: { type: "object",
    properties: { filePath: { type: "string" } }, required: ["filePath"] } }];
  const newSchema = [{ name: "read", parameters: { type: "object",
    properties: { reads: { type: "array", items: { type: "string" } } }, required: ["reads"] } }];
  let stop;
  try {
    await writeFile(path, JSON.stringify(oldSchema));
    let notify;
    const changed = new Promise(resolve => { notify = resolve; });
    const handle = createMcpHandler({ definitions: () => JSON.parse(readFileSync(path, "utf8")),
      invokeTool: async () => ({ content: [] }), onCatalogChange: notify });
    handle.refreshCatalog();
    stop = watchCanonicalToolCatalog(() => handle.refreshCatalog(), { paths: [path], intervalMs: 25 });
    await writeFile(path, JSON.stringify(newSchema));
    await Promise.race([changed, new Promise((_, reject) =>
      setTimeout(() => reject(new Error("MCP tool schema change was not observed")), 2000))]);
    const listed = (await handle({ jsonrpc: "2.0", method: "tools/list", id: 8 })).result.tools;
    assert.deepEqual(listed[0].inputSchema.properties.arguments.required, ["reads"]);
  } finally {
    stop?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("stdio MCP progress is opt-in and is stopped after the real tool result or error", async () => {
  const started = [];
  const finished = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const handle = createMcpHandler({
    definitions: [{ name: "read", description: "Read file",
      parameters: { type: "object", required: ["filePath"],
        properties: { filePath: { type: "string" } } } }],
    invokeTool: async () => { await pending; return { content: [{ type: "text", text: "real output" }] }; },
    onToolStart: progressToken => {
      started.push(progressToken);
      return () => finished.push(progressToken);
    },
  });
  const params = { name: "hh_read", _meta: { progressToken: "call-progress-1" },
    arguments: { turn_token: "hhcos_" + "a".repeat(32),
      arguments: { filePath: "README.md" } } };
  const request = handle({ jsonrpc: "2.0", id: 14,
    method: "tools/call", params });
  assert.deepEqual(started, ["call-progress-1"]);
  assert.deepEqual(finished, []);
  release();
  const result = await request;
  assert.equal(result.result.content[0].text, "real output");
  assert.deepEqual(finished, ["call-progress-1"]);
  await handle({ jsonrpc: "2.0", id: 15, method: "tools/call",
    params: { ...params, _meta: undefined } });
  assert.deepEqual(started, ["call-progress-1"], "no unsolicited MCP progress notification");
  await handle({ jsonrpc: "2.0", id: 16, method: "tools/call",
    params: { ...params, arguments: { ...params.arguments,
      arguments: {} } } });
  assert.deepEqual(started, ["call-progress-1"], "invalid schema never starts progress");
  const failing = createMcpHandler({
    definitions: [{ name: "read", parameters: {
      type: "object", properties: {}, additionalProperties: true } }],
    invokeTool: async () => { throw new Error("real Session V2 failure"); },
    onToolStart: progressToken => {
      started.push(progressToken);
      return () => finished.push(progressToken);
    },
  });
  const errorResult = await failing({ jsonrpc: "2.0", id: 17, method: "tools/call",
    params: { ...params, _meta: { progressToken: 17 } } });
  assert.equal(errorResult.result.isError, true);
  assert.match(errorResult.result.content[0].text, /real Session V2 failure/);
  assert.deepEqual(started, ["call-progress-1", 17]);
  assert.deepEqual(finished, ["call-progress-1", 17]);
});

test("MCP tool call is converted to native Responses function_call and paired with real Session V2 output", async () => {
  const relay = new ToolRelay();
  const original = sink();
  const first = relay.open({ model: "chatgpt-web/gpt-5.6-sol", tools: [{ type: "function", name: "read", description: "Read a file" }] }, original);
  assert.match(first.request.instructions, /hh_read/);
  await assert.rejects(() => relay.call({ token: first.turn.token, toolName: "write", argumentsJson: "{}" }), /not registered/);
  const toolPromise = relay.call({ token: first.turn.token, toolName: "read", argumentsJson: '{"path":"test.md"}' });
  assert.equal(original.writableEnded, true);
  const output = original.frames.join("");
  assert.match(output, /response\.output_item\.done/);
  assert.match(output, /response\.completed/);
  const frame = output.split("\n\n").find(entry => entry.startsWith("event: response.output_item.done"));
  const item = JSON.parse(frame.match(/^data: (.*)$/m)[1]).item;
  assert.equal(item.name, "read");
  assert.deepEqual(JSON.parse(item.arguments), { path: "test.md" });
  const next = sink();
  assert.equal(relay.resume({ model: first.turn.model,
    input: [{ type: "function_call_output", call_id: item.call_id, output: '{"ok":true,"text":"contents"}' }] }, next), true);
  assert.deepEqual(await toolPromise, { content: [{ type: "text", text: '{"ok":true,"text":"contents"}' }] });
  relay.writeUpstream(first.turn, "response.completed", { response: { output: [{ type: "message", role: "assistant" }], status: "completed" } }, "");
  assert.equal(next.writableEnded, true);
  assert.match(next.frames.join(""), /response\.completed/);
});

test("Session V2 image outputs reach MCP as native image blocks with exact original base64", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "view_image" }] }, first);
  const requested = relay.call({ token: turn.token, toolName: "view_image",
    argumentsJson: '{"path":"screenshot.png"}' });
  const done = first.frames.join("").split("\n\n").find(entry =>
    entry.startsWith("event: response.output_item.done"));
  const callId = JSON.parse(done.match(/^data: (.*)$/m)[1]).item.call_id;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const another = "AQIDBA==";
  const meta = JSON.stringify({ path: "screenshot.png",
    mime_type: "image/png", width: 1, height: 1 });
  const output = [
    { type: "input_text", text: meta },
    { type: "input_image", image_url: "data:image/png;base64," + png },
    { type: "input_text", text: "Second visual observation" },
    { type: "input_image", image_url: "data:image/jpeg;base64," + another },
  ];
  const second = sink();
  assert.equal(relay.resume({ model: turn.model, tools: [{ type: "function", name: "view_image" }],
    input: [{ type: "function_call_output", call_id: callId, output }] }, second), true);
  const result = await requested;
  assert.deepEqual(result.content.slice(0, 4), [
    { type: "text", text: meta },
    { type: "image", mimeType: "image/png", data: png },
    { type: "text", text: "Second visual observation" },
    { type: "image", mimeType: "image/jpeg", data: another },
  ]);
  assert.match(result.content.at(-1).text, /current request tools/);
  assert.ok(result.content.filter(part => part.type === "text")
    .every(part => !part.text.includes("base64") && !part.text.includes(png)));
  assert.deepEqual(output[1], {
    type: "input_image", image_url: "data:image/png;base64," + png,
  }, "MCP conversion must not mutate the Session V2 result");
  relay.writeUpstream(turn, "response.completed",
    { response: { status: "completed", output: [] } }, "");
  assert.equal(second.writableEnded, true);
});

test("invalid image part rejects retryable MCP resume without losing pending tool identity", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "view_image" }] }, first);
  const requested = relay.call({ token: turn.token, toolName: "view_image",
    argumentsJson: '{"path":"picture.png"}' });
  const done = first.frames.join("").split("\n\n").find(entry =>
    entry.startsWith("event: response.output_item.done"));
  const callId = JSON.parse(done.match(/^data: (.*)$/m)[1]).item.call_id;
  const send = output => relay.resume({ model: turn.model,
    input: [{ type: "function_call_output", call_id: callId, output }] }, sink());
  assert.throws(() => send([{ type: "input_image",
    image_url: "data:image/png;base64,not-valid!!!" }]), /image data URL/);
  assert.equal(turn.pending?.callId, callId);
  assert.equal(relay.calls.get(callId), turn);
  assert.equal(send([{ type: "input_text", text: "good" },
    { type: "input_image", image_url: "data:image/png;base64,AQIDBA==" }]), true);
  const resolved = await requested;
  assert.deepEqual(resolved.content.slice(0, 2), [
    { type: "text", text: "good" },
    { type: "image", mimeType: "image/png", data: "AQIDBA==" },
  ]);
  assert.match(resolved.content.at(-1).text, /current request tools/);
  relay.close(turn);
});

test("MCP retry attaches to one running tool after caller disconnects, without duplicate execution", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "Shell" }] }, first);
  const command = '{"command":"python long_running.py","description":"Run one job"}';
  const original = relay.call({ token: turn.token, toolName: "Shell", argumentsJson: command });
  assert.equal(first.writableEnded, true);
  const frame = first.frames.join("").split("\n\n").find(x =>
    x.startsWith("event: response.output_item.done") && x.includes('"name":"Shell"'));
  const callId = JSON.parse(frame.match(/^data: (.+)$/m)[1]).item.call_id;
  assert.equal(relay.calls.size, 1);
  assert.equal(turn.nextOutputIndex, 1);
  // No tool-result arrives yet; the original MCP HTTP response was dropped.
  const retried = relay.call({ token: turn.token, toolName: "Shell", argumentsJson: command });
  await assert.rejects(relay.call({ token: turn.token, toolName: "Shell",
    argumentsJson: '{"command":"other"}' }), /another tool is already running/);
  assert.equal(relay.calls.size, 1, "retry cannot schedule another tool");
  assert.equal(turn.nextOutputIndex, 1, "retry cannot produce a second function_call");
  const second = sink();
  assert.equal(relay.resume({ model: turn.model,
    tools: [{ type: "function", name: "Shell" }],
    input: [{ type: "function_call_output", call_id: callId,
      output: "long-running job finished" }] }, second), true);
  assert.deepEqual(await original, await retried);
  assert.match((await retried).content[0].text, /long-running job finished/);
  relay.writeUpstream(turn, "response.completed",
    { response: { status: "completed", output: [] } }, "");
  assert.equal(second.writableEnded, true);
});

test("an identical retry during browser tool-order synchronization shares the same barrier", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "write" }] }, first);
  let release;
  let barriers = 0;
  turn.beforeTool = () => {
    barriers++;
    return new Promise(resolve => { release = resolve; });
  };
  const call = { token: turn.token, toolName: "write", argumentsJson: '{"content":"ok"}' };
  const original = relay.call(call);
  const retried = relay.call(call);
  assert.equal(barriers, 1);
  assert.equal(turn.nextOutputIndex, 0);
  release();
  await new Promise(resolve => setImmediate(resolve));
  const frame = first.frames.join("").split("\n\n").find(x =>
    x.startsWith("event: response.output_item.done") && x.includes('"name":"write"'));
  const callId = JSON.parse(frame.match(/^data: (.+)$/m)[1]).item.call_id;
  const next = sink();
  assert.equal(relay.resume({ model: turn.model,
    input: [{ type: "function_call_output", call_id: callId, output: "saved" }] }, next), true);
  assert.deepEqual(await original, await retried);
  relay.close(turn);
});

test("closing a pending turn rejects both original call and retry, without replay", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "read" }] }, sink());
  const input = { token: turn.token, toolName: "read", argumentsJson: '{"filePath":"x"}' };
  const original = relay.call(input);
  const retry = relay.call(input);
  relay.close(turn, new Error("Session V2 explicitly cancelled"));
  const results = await Promise.allSettled([original, retry]);
  assert.deepEqual(results.map(x => x.status), ["rejected", "rejected"]);
  for (const value of results) assert.match(value.reason.message, /explicitly cancelled/);
  assert.equal(relay.calls.size, 0);
  assert.equal(relay.turns.size, 0);
});

test("COS interim SSE items do not collide with native tool call indices and final continues after resume", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "read", description: "Read file" }] }, first);
  const stream = new CosNativeTextStream(relay, turn);
  stream.snapshot({ messageId: "progress1", text: "Opening file", final: false });
  stream.snapshot({ messageId: "progress1", text: "Opening file now", final: false });
  const promise = relay.call({ token: turn.token, toolName: "read",
    argumentsJson: '{"filePath":"CONTRACT.md"}' });
  const frames = first.frames.join("");
  const callItem = frames.split("\n\n").find(x => x.includes('"name":"read"') &&
    x.startsWith("event: response.output_item.done"));
  const call = JSON.parse(callItem.match(/^data: (.*)$/m)[1]);
  assert.equal(call.output_index, 1, "Progress and tool call must have unique indices");
  const completed = frames.split("\n\n").find(x => x.startsWith("event: response.completed"));
  const firstOutput = JSON.parse(completed.match(/^data: (.*)$/m)[1]).response.output;
  assert.equal(firstOutput.length, 2);
  assert.equal(firstOutput[0].content[0].text, "Opening file now");
  assert.equal(firstOutput[1].type, "function_call");
  const second = sink();
  assert.equal(relay.resume({ model: turn.model,
    input: [{ type: "function_call_output", call_id: call.item.call_id, output: "# Contract" }] }, second), true);
  const toolResult = await promise;
  assert.match(toolResult.content[0].text, /^# Contract/);
  assert.match(toolResult.content[0].text, /current request tools/);
  stream.snapshot({ messageId: "final1", text: "The heading is Contract", final: true });
  stream.complete({ kind: "final", text: "The heading is Contract",
    usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 } });
  assert.match(second.frames.join(""), /The heading is Contract/);
  assert.equal(second.writableEnded, true);
});

test("browser tool barrier keeps authored commentary before the function call without waiting for final", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "read" }] }, first);
  const stream = new CosNativeTextStream(relay, turn);
  let release;
  turn.beforeTool = () => new Promise(resolve => { release = () => {
    stream.snapshot({ messageId: 'before-tool', text: 'Mình sẽ đọc file ✅',
      settled: true, final: false });
    resolve();
  }; });
  const tool = relay.call({ token: turn.token, toolName: 'read',
    argumentsJson: '{"filePath":"README.md"}' });
  assert.equal(typeof release, 'function');
  assert.doesNotMatch(first.frames.join(''), /response\.function_call_arguments\.delta/);
  release();
  await new Promise(resolve => setImmediate(resolve));
  const types = first.frames.flatMap(raw => raw.split('\n\n'))
    .filter(raw => raw.startsWith('event: ')).map(raw => raw.match(/^event: ([^\n]+)/)?.[1]);
  assert.ok(types.indexOf('response.output_text.delta') >= 0);
  assert.ok(types.indexOf('response.output_text.delta') <
    types.indexOf('response.function_call_arguments.delta'), types.join(' -> '));
  assert.equal(first.writableEnded, true);
  assert.equal(turn.pending !== null, true);
  const call = first.frames.join('').split('\n\n').find(raw =>
    raw.startsWith('event: response.output_item.done') && raw.includes('"name":"read"'));
  const callId = JSON.parse(call.match(/^data: (.+)$/m)[1]).item.call_id;
  assert.equal(relay.resume({ model: turn.model,
    input: [{ type: 'function_call_output', call_id: callId, output: 'README' }] }, sink()), true);
  await tool;
  relay.close(turn);
});

test("COS completion between MCP call and Session V2 resume replays every delta before terminal SSE", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "read" }] }, first);
  const stream = new CosNativeTextStream(relay, turn);
  stream.snapshot({ messageId: "progress", text: "Reading file...", final: false });
  const pending = relay.call({ token: turn.token, toolName: "read",
    argumentsJson: '{"filePath":"README.md"}' });
  const called = first.frames.join("").split("\n\n").find(x =>
    x.startsWith("event: response.output_item.done") && x.includes('"name":"read"'));
  const callId = JSON.parse(called.match(/^data: (.+)$/m)[1]).item.call_id;
  assert.equal(first.writableEnded, true);
  // COS can finish immediately after the tool is initiated while the
  // previous HTTP/SSE stream is closed and the next one is not yet attached.
  stream.snapshot({ messageId: "answer", text: "The file contains a project overview", final: true });
  stream.complete({ kind: "final", text: "The file contains a project overview",
    usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 } });
  assert.equal(turn.ended, false, "EOS must wait for the function_call_output HTTP request");
  assert.equal(turn.buffered.length, 0, "all later snapshots and terminal are held until resume");
  const second = sink();
  assert.equal(relay.resume({ model: turn.model, tools: [{ type: "function", name: "read" }],
    input: [{ type: "function_call_output", call_id: callId,
      output: "# README\nProject overview" }] }, second), true);
  await pending;
  const frames = second.frames.join("").split("\n\n").filter(Boolean);
  const names = frames.map(x => x.match(/^event: ([^\n]+)/)?.[1]);
  assert.equal(names[0], "response.created");
  assert.equal(names.at(-1), "response.completed");
  assert.ok(names.indexOf("response.output_text.delta") < names.indexOf("response.output_text.done"));
  assert.ok(names.indexOf("response.output_text.done") < names.indexOf("response.completed"));
  const text = frames.filter(x => x.startsWith("event: response.output_text.delta"))
    .map(x => JSON.parse(x.match(/^data: (.+)$/m)[1]).delta).join("");
  assert.equal(text, "The file contains a project overview");
  assert.equal(second.writableEnded, true);
});

test("Responses SSE writer buffers frames and honors drain backpressure before ending", async () => {
  class SlowSocket extends EventEmitter {
    constructor() {
      super(); this.headersSent = false; this.destroyed = false;
      this.writableEnded = false; this.frames = []; this.waiting = false;
    }
    writeHead() { this.headersSent = true; }
    write(chunk) {
      assert.equal(this.waiting, false, "write must pause after res.write(false)");
      this.frames.push(chunk);
      this.waiting = true;
      return false;
    }
    end() {
      assert.equal(this.waiting, false, "end must wait until buffered frame drains");
      this.writableEnded = true;
    }
    drain() { assert.equal(this.waiting, true); this.waiting = false; this.emit("drain"); }
  }
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const socket = new SlowSocket();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp", tools: [] }, socket,
    { allowEmpty: true });
  const stream = new CosNativeTextStream(relay, turn);
  const target = "A long final answer, ending with a unique final marker /CHECKPOINT/";
  for (let i = 1; i <= target.length; i += 4)
    stream.snapshot({ messageId: "one", text: target.slice(0, i), final: false });
  stream.snapshot({ messageId: "one", text: target, final: true });
  stream.complete({ kind: "final", text: target, usage: {
    input_tokens: 8, output_tokens: 30, total_tokens: 38 } });
  assert.equal(socket.writableEnded, false, "slow socket must not close before queued frames");
  for (let i = 0; i < 256 && !socket.writableEnded; i++) socket.drain();
  assert.equal(socket.writableEnded, true);
  const frames = socket.frames.join("").split("\n\n").filter(Boolean);
  assert.equal(frames.at(-1).match(/^event: ([^\n]+)/)[1], "response.completed");
  const reconstructed = frames.filter(x => x.startsWith("event: response.output_text.delta"))
    .map(x => JSON.parse(x.match(/^data: (.+)$/m)[1]).delta).join("");
  assert.equal(reconstructed, target);
});

test("COS snapshots produced instantly are paced as small Unicode-safe deltas and flush before EOS", async () => {
  const output = "🚀 Xin chào, đây là câu trả lời được truyền tuần tự. ".repeat(6);
  const socket = sink();
  const writes = [];
  const originalWrite = socket.write.bind(socket);
  socket.write = raw => {
    writes.push({ at: performance.now(), raw });
    return originalWrite(raw);
  };
  const interval = 12;
  const relay = new ToolRelay({ tokenPrefix: "hhcos_", deltaCharacters: 12,
    deltaIntervalMs: interval });
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp", tools: [] }, socket,
    { allowEmpty: true });
  const stream = new CosNativeTextStream(relay, turn);
  const begin = performance.now();
  stream.snapshot({ messageId: "instant", text: output.slice(0, 105), final: false });
  stream.snapshot({ messageId: "instant", text: output, final: true });
  stream.complete({ kind: "final", text: output, usage: {
    input_tokens: 2, output_tokens: 50, total_tokens: 52 } });
  assert.equal(socket.writableEnded, false, "producer completion cannot close a queued SSE response");
  for (let tries = 0; tries < 200 && !socket.writableEnded; tries++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(socket.writableEnded, true, "pacing must eventually drain every delta and EOS");
  const deltas = writes.filter(x => x.raw.startsWith("event: response.output_text.delta"));
  assert.ok(deltas.length > 15);
  for (const chunk of deltas) {
    const parsed = JSON.parse(chunk.raw.match(/^data: (.+)$/m)[1]);
    assert.ok([...parsed.delta].length <= 12);
    assert.equal([...parsed.delta].join(""), parsed.delta, "no Unicode surrogate split");
  }
  const assembled = deltas.map(x => JSON.parse(x.raw.match(/^data: (.+)$/m)[1]).delta).join("");
  assert.equal(assembled, output);
  const sequence = writes.map(x => x.raw.match(/^event: ([^\n]+)/)?.[1]);
  assert.equal(sequence.at(-1), "response.completed");
  assert.ok(writes.at(-1).at - begin >= (deltas.length - 1) * interval * 0.7,
    "the endpoint must not burst all deltas when COS is already finished");
});

test("paced SSE and a repeatedly backpressured HTTP socket drain the complete answer", async () => {
  class BackpressuredSocket extends EventEmitter {
    constructor() {
      super(); this.headersSent = false; this.writableEnded = false;
      this.destroyed = false; this.frames = []; this.writes = 0; this.backpressured = false;
    }
    writeHead() { this.headersSent = true; }
    write(frame) {
      assert.equal(this.backpressured, false);
      this.frames.push(frame);
      if (++this.writes % 3 === 0) {
        this.backpressured = true;
        setTimeout(() => { this.backpressured = false; this.emit("drain"); }, 8);
        return false;
      }
      return true;
    }
    end() { this.writableEnded = true; this.emit("finish"); }
  }
  const relay = new ToolRelay({ tokenPrefix: "hhcos_", deltaCharacters: 13,
    deltaIntervalMs: 9 });
  const socket = new BackpressuredSocket();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp", tools: [] }, socket,
    { allowEmpty: true });
  const stream = new CosNativeTextStream(relay, turn);
  const answer = "Vietnamese Unicode 👨‍💻 cùng câu trả lời đầy đủ. ".repeat(18);
  stream.snapshot({ messageId: "final", text: answer, final: true });
  stream.complete({ kind: "final", text: answer,
    usage: { input_tokens: 10, output_tokens: 160, total_tokens: 170 } });
  await Promise.race([
    new Promise(resolve => socket.once("finish", resolve)),
    new Promise((_, reject) => setTimeout(() => reject(new Error("paced backpressure drain stalled")), 5000)),
  ]);
  const frames = socket.frames.join("").split("\n\n").filter(x => x.startsWith("event: "));
  const types = frames.map(x => x.match(/^event: ([^\n]+)/)[1]);
  assert.equal(types.at(-1), "response.completed");
  assert.equal(types.filter(x => x === "response.completed").length, 1);
  const rebuilt = frames.filter(x => x.startsWith("event: response.output_text.delta"))
    .map(x => JSON.parse(x.match(/^data: (.+)$/m)[1]).delta).join("");
  assert.equal(rebuilt, answer);
  assert.equal(relay.turns.size, 0);
});

test("long-running Shell tool remains pending after its SSE flush until Session V2 returns or cancels", async () => {
  const socket = new EventEmitter();
  socket.headersSent = false; socket.destroyed = false;
  socket.writableEnded = false; socket.frames = [];
  socket.writeHead = () => { socket.headersSent = true; };
  socket.write = frame => { socket.frames.push(frame); return true; };
  socket.end = () => { socket.writableEnded = true; setTimeout(() => socket.emit("finish"), 15); };
  const relay = new ToolRelay({ tokenPrefix: "hhcos_", deltaCharacters: 10,
    deltaIntervalMs: 9 });
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "read" }] }, socket);
  const stream = new CosNativeTextStream(relay, turn);
  stream.snapshot({ messageId: "intro", text: "A".repeat(600), final: false });
  const pendingResult = relay.call({ token: turn.token, toolName: "read",
    argumentsJson: '{"filePath":"README.md"}' });
  assert.equal(turn.pending?.timer, undefined);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(turn.pending?.timer, undefined, "no transport timer during buffered delta pacing");
  await new Promise(resolve => socket.once("finish", resolve));
  assert.equal(turn.pending?.timer, undefined,
    "a flushed function_call must not start any fixed deadline for a still-running Shell");
  assert.equal(turn.aborted, false);
  const frame = socket.frames.join("").split("\n\n").find(x =>
    x.startsWith("event: response.output_item.done") && x.includes('"name":"read"'));
  const id = JSON.parse(frame.match(/^data: (.+)$/m)[1]).item.call_id;
  const second = sink();
  assert.equal(relay.resume({ model: turn.model, tools: [{ type: "function", name: "read" }],
    input: [{ type: "function_call_output", call_id: id, output: "contents" }] }, second), true);
  await pendingResult;
  relay.writeUpstream(turn, "response.completed", { response: { output: [], status: "completed" } }, "");
  assert.equal(second.writableEnded, true);
});

test("very large final COS snapshot stays one lazy text buffer, not thousands of queued SSE frames", () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_", deltaCharacters: 48,
    deltaIntervalMs: 35 });
  const socket = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp", tools: [] }, socket,
    { allowEmpty: true });
  const stream = new CosNativeTextStream(relay, turn);
  const text = "Long answer. ".repeat(30_000);
  stream.snapshot({ messageId: "massive", text, final: true });
  stream.complete({ kind: "final", text,
    usage: { input_tokens: 2, output_tokens: 100_000, total_tokens: 100_002 } });
  assert.ok(turn.buffered.length < 12, "segment SSE lazily instead of pre-allocating every delta");
  assert.ok(turn.bufferedBytes < 4 * 1024 * 1024);
  assert.equal(turn.aborted, false);
  assert.equal(socket.writableEnded, false);
  socket.destroyed = true;
  relay.close(turn);
});

test("SSE failure is queued after buffered text while the client is backpressured", () => {
  const socket = new EventEmitter();
  socket.headersSent = false;
  socket.destroyed = false;
  socket.writableEnded = false;
  socket.frames = [];
  socket.waiting = false;
  socket.writeHead = () => { socket.headersSent = true; };
  socket.write = chunk => {
    assert.equal(socket.waiting, false);
    socket.frames.push(chunk);
    socket.waiting = true;
    return false;
  };
  socket.end = () => { assert.equal(socket.waiting, false); socket.writableEnded = true; };
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp", tools: [] }, socket,
    { allowEmpty: true });
  const stream = new CosNativeTextStream(relay, turn);
  stream.snapshot({ messageId: "progress", text: "A partial model result", final: false });
  relay.close(turn, new Error("COS failed after its partial result"));
  assert.equal(socket.writableEnded, false);
  for (let i = 0; i < 40 && !socket.writableEnded; i++) {
    socket.waiting = false;
    socket.emit("drain");
  }
  assert.equal(socket.writableEnded, true);
  const output = socket.frames.join("");
  assert.ok(output.indexOf('"delta":"A partial model result"') < output.indexOf("event: response.failed"));
  assert.match(output, /COS failed after its partial result/);
});

test("100 deterministic COS/tool races preserve final answer and exactly one terminal SSE", async () => {
  for (let i = 0; i < 100; i++) {
    const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
    const first = sink();
    const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
      tools: [{ type: "function", name: "read" }] }, first);
    const stream = new CosNativeTextStream(relay, turn);
    const full = `The final answer for iteration ${i}: ` + "abcdefghij".repeat(60);
    if (i % 3 === 0) stream.snapshot({ messageId: "intro", text: "Reading...", final: false });
    const pending = relay.call({ token: turn.token, toolName: "read",
      argumentsJson: '{"filePath":"README.md"}' });
    const raw = first.frames.join("").split("\n\n").find(x =>
      x.startsWith("event: response.output_item.done") && x.includes('"name":"read"'));
    const callId = JSON.parse(raw.match(/^data: (.+)$/m)[1]).item.call_id;
    const second = sink();
    if (i % 2 === 0) {
      stream.snapshot({ messageId: "final", text: full.slice(0, 90), final: false });
      stream.snapshot({ messageId: "final", text: full, final: true });
      stream.complete({ kind: "final", text: full,
        usage: { input_tokens: 10, output_tokens: 100, total_tokens: 110 } });
    }
    assert.equal(relay.resume({ model: turn.model, tools: [{ type: "function", name: "read" }],
      input: [{ type: "function_call_output", call_id: callId, output: "README contents" }] },
    second), true);
    await pending;
    if (i % 2 !== 0) {
      stream.snapshot({ messageId: "final", text: full.slice(0, 90), final: false });
      stream.snapshot({ messageId: "final", text: full, final: true });
      stream.complete({ kind: "final", text: full,
        usage: { input_tokens: 10, output_tokens: 100, total_tokens: 110 } });
    }
    const messages = second.frames.join("").split("\n\n").filter(x => x.startsWith("event: "));
    assert.equal(messages.filter(x => x.startsWith("event: response.completed")).length, 1);
    assert.equal(messages.at(-1).match(/^event: ([^\n]+)/)[1], "response.completed");
    assert.equal(messages.filter(x => x.startsWith("event: response.output_text.delta"))
      .map(x => JSON.parse(x.match(/^data: (.+)$/m)[1]).delta).join(""), full);
    assert.equal(second.writableEnded, true);
  }
});

test("native LoadTool enables standard tools only on the NEXT Session V2 Responses request", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const first = sink();
  const { turn } = relay.open({ model: "chatgpt-web-cos/native-mcp",
    tools: [{ type: "function", name: "LoadTool" }] }, first);
  await assert.rejects(relay.call({ token: turn.token,
    toolName: "read", argumentsJson: '{"filePath":"README.md"}' }), /not registered/);
  const load = relay.call({ token: turn.token, toolName: "LoadTool",
    argumentsJson: '{"group":"standard"}' });
  const loadEvent = first.frames.join("").split("\n\n").find(x =>
    x.startsWith("event: response.output_item.done"));
  const loadId = JSON.parse(loadEvent.match(/^data: (.*)$/m)[1]).item.call_id;
  const second = sink();
  assert.equal(relay.resume({ model: turn.model,
    tools: [{ type: "function", name: "LoadTool" }, { type: "function", name: "read" }],
    input: [{ type: "function_call_output", call_id: loadId,
      output: '{"status":"loaded","group":"standard"}' }] }, second), true);
  const result = await load;
  assert.match(result.content[0].text, /"read"/);
  const read = relay.call({ token: turn.token, toolName: "read",
    argumentsJson: '{"filePath":"README.md"}' });
  const readEvent = second.frames.join("").split("\n\n").find(x =>
    x.startsWith("event: response.output_item.done"));
  assert.ok(readEvent);
  const readId = JSON.parse(readEvent.match(/^data: (.*)$/m)[1]).item.call_id;
  const third = sink();
  assert.equal(relay.resume({ model: turn.model, tools: [{ type: "function", name: "read" }],
    input: [{ type: "function_call_output", call_id: readId, output: "README CONTENT" }] }, third), true);
  assert.match((await read).content[0].text, /README CONTENT/);
  relay.writeUpstream(turn, "response.completed", { response: { status: "completed", output: [] } }, "");
  assert.equal(third.writableEnded, true);
});

test("gateway relays MCP tool call across two HTTP/SSE provider rounds with local auth and no direct tool execution", async () => {
  const key = "a".repeat(43);
  let upstreamStarted;
  const started = new Promise(resolve => { upstreamStarted = resolve; });
  let releaseUpstream;
  const finishedTool = new Promise(resolve => { releaseUpstream = resolve; });
  const engine = { origin: "http://127.0.0.1:17841",
    health: async () => ({ mode: "browser-only" }), models: async () => [] };
  let received;
  const proxy = createGateway({ engine, localKey: key, port: 0, enableMcpRelay: true,
    fetchImpl: async (_url, options) => {
      received = JSON.parse(options.body);
      upstreamStarted();
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {"type":"response.created"}\n\n'));
          await finishedTool;
          controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"real browser answer"}\n\n'));
          controller.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n'));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const { endpoint } = await proxy.start();
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const call = { model: "chatgpt-web/gpt-5.6-sol", stream: true, input: [{ role: "user", content: "Read test.md" }],
    tools: [{ type: "function", name: "read", description: "Read text", parameters: { type: "object", properties: { path: { type: "string" } } } }] };
  try {
    const firstHttp = fetch(endpoint, { method: "POST", headers, body: JSON.stringify(call) });
    await started;
    const token = received.instructions.match(/turn_token=(hhturn_[A-Za-z0-9_-]+)/)?.[1];
    assert.ok(token);
    const callRequest = fetch(endpoint.replace("/v1/responses", "/_hh/mcp/call"), { method: "POST", headers,
      body: JSON.stringify({ turn_token: token, tool_name: "read", arguments: { path: "test.md" } }) });
    const firstResponse = await firstHttp;
    const firstText = await firstResponse.text();
    assert.equal(firstResponse.status, 200);
    assert.match(firstText, /response\.completed/);
    const done = firstText.split("\n\n").find(f => f.startsWith("event: response.output_item.done"));
    const id = JSON.parse(done.match(/^data: (.*)$/m)[1]).item.call_id;
    const secondHttp = fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...call,
      input: [...call.input, { type: "function_call_output", call_id: id, output: "{\"ok\":true}" }] }) });
    const mcpResponse = await callRequest;
    assert.equal(mcpResponse.status, 200);
    assert.equal((await mcpResponse.json()).content[0].text, '{"ok":true}');
    releaseUpstream();
    const secondResponse = await secondHttp;
    const text = await secondResponse.text();
    assert.match(text, /real browser answer/);
    assert.match(text, /response\.completed/);
  } finally { releaseUpstream(); await proxy.stop(); }
});
