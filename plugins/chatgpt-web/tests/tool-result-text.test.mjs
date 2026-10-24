import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMcpHandler } from "../src/mcp-stdio.mjs";
import { ToolRelay } from "../src/tool-relay.mjs";
import { asMcpToolResult, modelTextFromToolOutput,
  projectRawToolResultText } from "../src/tool-result-text.mjs";

const readable = "<path>D:/repo/README.md</path>\r\n1: Xin chào!\n2: {\\\"a\\\":true}";
const success = { call_id: "a", results: [{
  ok: true, error: null, value: { modelText: readable,
    results: [{ output: "full structured result" }] },
}] };
const failure = { call_id: "a", results: [{
  ok: false, error: { source: "tools", operation: "read", type: "io_error",
    message: "one of the files failed", data: [{ modelText: readable + "\n3: ERROR: missing file" }], causes: [] },
}] };
const currentRules = JSON.parse(readFileSync(new URL("../../../configs/tool_results.json", import.meta.url), "utf8"));
const legacyRules = { ...currentRules, remove_fields: ["ansiOutput", "terminalOutput"] };
delete legacyRules.format;
const legacyProject = content => projectRawToolResultText(content, legacyRules);

test("MCP projection shares the native Harness rules for batch read and partial failure", () => {
  assert.equal(legacyProject(JSON.stringify(success)), readable);
  assert.equal(legacyProject(JSON.stringify(failure)), readable + "\n3: ERROR: missing file");
  const direct = { title: "README", metadata: { totalLines: 2 }, output: readable };
  assert.equal(legacyProject(JSON.stringify(direct)), readable);
  const oneRead = { results: [{
    ok: true, error: null, value: { title: "README", metadata: {}, output: readable },
  }] };
  assert.equal(legacyProject(JSON.stringify(oneRead)), readable);
});

test("unmatched multi-results stay structured but display-only ANSI fields are removed", () => {
  const content = { results: [
    { ok: true, error: null, value: { output: "a", ansiOutput: "\u001b[31ma" } },
    { ok: false, error: { data: [{ terminalOutput: "red", why: "no file" }] } },
  ] };
  assert.deepEqual(JSON.parse(legacyProject(JSON.stringify(content))),
    { results: [
      { ok: true, error: null, value: { output: "a" } },
      { ok: false, error: { data: [{ why: "no file" }] } },
    ] });
  assert.equal(legacyProject("raw text \r\n unchanged"), "raw text \r\n unchanged");
  assert.equal(legacyProject(' { "ordinary": true } '), ' { "ordinary": true } ');
});

test("MCP projection keeps already-projected text verbatim, even when a file contains a JSON envelope", () => {
  const content = JSON.stringify(success);
  assert.equal(modelTextFromToolOutput(content), content,
    "Session V2 projects strings before they reach the MCP bridge: do not project again");
  assert.equal(modelTextFromToolOutput(success), projectRawToolResultText(JSON.stringify(success)));
  const existing = { content: [{ type: "text", text: content }] };
  const image = { content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] };
  assert.equal(asMcpToolResult(existing), existing, "already-formed MCP text is trusted");
  assert.equal(asMcpToolResult(image), image, "vision tool blocks must not be flattened");
  assert.deepEqual(asMcpToolResult(success),
    { content: [{ type: "text", text: projectRawToolResultText(JSON.stringify(success)) }] });
  assert.deepEqual(asMcpToolResult("ordinary output"), { content: [{ type: "text", text: "ordinary output" }] });
});

test("MCP projection does not hide config errors or stringify a matched non-string", () => {
  const config = { rules: [{ when: [{ path: ["a"], exists: true }], text: ["a"] }], remove_fields: [] };
  assert.throws(() => projectRawToolResultText('{"a":123}', config), /non-text/);
  assert.throws(() => projectRawToolResultText("plain", {
    rules: [{ when: [{ path: [], unknown: 1 }], text: [] }], remove_fields: [],
  }), /predicate/);
});

test("native MCP handler projects raw result envelopes for both native and dispatcher calls", async () => {
  const handle = createMcpHandler({ definitions: [
    { name: "read", parameters: { type: "object", required: [],
      additionalProperties: false, properties: {} } },
  ], invokeTool: async () => success });
  const token = "hhcos_" + "a".repeat(32);
  for (const [name, argumentsObject] of [
    ["hh_read", { turn_token: token, arguments: {} }],
    ["harness_call", { turn_token: token, tool_name: "read", arguments: {} }],
  ]) {
    const response = await handle({ jsonrpc: "2.0", id: 10,
      method: "tools/call", params: { name, arguments: argumentsObject } });
    assert.deepEqual(response.result, { content: [{ type: "text", text: projectRawToolResultText(JSON.stringify(success)) }] });
  }
});

test("MCP relay sends a structured Responses output as projected text, preserving tool pairing", async () => {
  const relay = new ToolRelay({ tokenPrefix: "hhcos_" });
  const sink = () => ({
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead() { this.headersSent = true; },
    write() { return true; },
    end() { this.writableEnded = true; },
  });
  const initial = relay.open({ model: "native", tools: [{ type: "function", name: "read" }] }, sink());
  const result = relay.call({ token: initial.turn.token, toolName: "read", argumentsJson: "{}" });
  await new Promise(resolve => setImmediate(resolve));
  const callId = [...relay.calls.keys()][0];
  assert.ok(callId);
  assert.equal(relay.resume({ model: "native", tools: [{ type: "function", name: "read" }],
    input: [{ type: "function_call_output", call_id: callId, output: success }] }, sink()), true);
  const output = await result;
  assert.match(output.content[0].text, /D:\/repo\/README\.md/);
  assert.match(output.content[0].text, /Xin chào!/);
  assert.doesNotMatch(output.content[0].text, /<call_id\b|<tool\b|<modelText\b/);
  relay.close(initial.turn);
});

test("native read projection keeps path and numbered content without transport, schema or call metadata", () => {
  const content = {
    call_id: "internal-read-call-782", version: 1,
    tool: { function: { name: "read", parameters: { schema: "tool-schema-secret-782" } } },
    results: [{ ok: true, error: null, value: {
      title: "D:/repo/src/readme.txt", output: "<path>D:/repo/src/readme.txt</path>\n1: first line\n2: second line",
      metadata: { truncated: false, transportId: "transport-secret-782", sessionId: "session-secret-782" },
    } }],
  };
  const original = structuredClone(content);
  const text = projectRawToolResultText(JSON.stringify(content));
  assert.match(text, /D:\/repo\/src\/readme\.txt/);
  assert.match(text, /1: first line/);
  assert.match(text, /2: second line/);
  for (const secret of ["internal-read-call-782", "tool-schema-secret-782", "transport-secret-782",
    "session-secret-782", "<call_id", "<tool ", "<metadata"]) {
    assert.ok(!text.includes(secret), `read projection leaked ${secret}`);
  }
  assert.deepEqual(content, original, "projection must leave event/native result untouched");
  assert.equal(projectRawToolResultText(text), text, "already projected text is stable");
});

test("native multi read keeps file boundaries, ordered lines and the missing path", () => {
  const textForModel = "<path>D:/repo/a.txt</path>\n1: alpha\n\n"
    + "<path>D:/repo/b.txt</path>\n1: beta\n\n"
    + "<path>D:/repo/missing.txt</path>\n<error>ENOENT: no such file</error>";
  const envelope = { call_id: "unneeded-batch-id", results: [{ ok: false, value: null,
    error: { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "one of the files failed", data: [{ modelText: textForModel, failed_result_indexes: [2] }],
      causes: [] } }] };
  const output = projectRawToolResultText(JSON.stringify(envelope));
  for (const snippet of ["D:/repo/a.txt", "1: alpha", "D:/repo/b.txt", "1: beta",
    "D:/repo/missing.txt", "ENOENT: no such file"]) {
    assert.ok(output.includes(snippet), `lost multi-read segment ${snippet}`);
  }
  assert.ok(output.indexOf("D:/repo/a.txt") < output.indexOf("D:/repo/b.txt"));
  assert.ok(output.indexOf("D:/repo/b.txt") < output.indexOf("D:/repo/missing.txt"));
  assert.doesNotMatch(output, /unneeded-batch-id|failed_result_indexes|<call_id/);
});

test("native multi-result fallback keeps each file and cause but strips session routing metadata", () => {
  const payload = { call_id: "hidden-call-multi", results: [
    { ok: true, error: null, value: { filePath: "D:/repo/first.ts", output: "1: export const a = 1;",
      sessionId: "hidden-session-292", transportId: "hidden-transport-292", status: "read" } },
    { ok: false, value: null, error: { source: "tools", operation: "read", type: "io_error",
      message: "Could not open D:/repo/second.ts", data: [{ path: "D:/repo/second.ts" }],
      causes: [{ source: "filesystem", operation: "open", type: "file_not_found",
        message: "ENOENT: second.ts", data: [], causes: [] }] } },
  ] };
  const text = projectRawToolResultText(JSON.stringify(payload));
  assert.match(text, /D:\/repo\/first\.ts/);
  assert.match(text, /export const a = 1;/);
  assert.match(text, /D:\/repo\/second\.ts/);
  assert.match(text, /file_not_found|ENOENT: second\.ts/);
  assert.ok(text.indexOf("D:/repo/first.ts") < text.indexOf("D:/repo/second.ts"));
  assert.doesNotMatch(text, /hidden-call-multi|hidden-session-292|hidden-transport-292/);
});

test("native terminal and edit results keep actionable output and drop technical identifiers", () => {
  const terminal = { call_id: "internal-terminal-call", results: [{ ok: true, error: null,
    value: { terminalId: "term-secret-993", commandId: "cmd-secret-993",
      logPath: "D:/secret-993.log", pty: false, createdAt: "timestamp-secret-993",
      status: "exited", exitCode: 9, stdout: "build output line", stderr: "build failure line",
      modelText: "status: exited\nexitCode: 9\nstdout:\nbuild output line\nstderr:\nbuild failure line" } }] };
  const projected = projectRawToolResultText(JSON.stringify(terminal));
  for (const message of ["status", "exited", "exitCode", "9", "build output line", "build failure line"])
    assert.ok(projected.includes(message), `terminal projection lost ${message}`);
  for (const secret of ["cmd-secret-993", "secret-993.log", "timestamp-secret-993",
    "internal-terminal-call", "<pty", "pty:", "logPath", "commandId"])
    assert.ok(!projected.includes(secret), `terminal projection leaked ${secret}`);

  for (const name of ["write", "edit_file"]) {
    const payload = { call_id: "hidden-call-889", tool: { function: { name, schema: "schema-secret-889" } },
      results: [{ ok: true, error: null, value: { path: "D:/repo/updated.txt", status: "success",
        modelText: "<path>D:/repo/updated.txt</path>\nUpdated successfully.",
        requestId: "request-secret-889" } }] };
    const text = projectRawToolResultText(JSON.stringify(payload));
    assert.match(text, /D:\/repo\/updated\.txt/);
    assert.match(text, /Updated successfully/);
    assert.doesNotMatch(text, /hidden-call-889|schema-secret-889|request-secret-889|<tool\b|<call_id\b/);
  }
});

test("TerminalRun batch projection keeps terminal and per-command IDs while native event data remains raw", () => {
  const visible = "terminalId: term-456\ncommandId: 10\nstatus: completed\nexitCode: 0\n"
    + "commandId: 11\nstatus: running\nlogPath: D:/workspace/.homegrowh/11.log";
  const native = { call_id: "hidden-terminal-request", results: [{ ok: true, error: null,
    value: { terminalId: "term-456", commands: [
      { commandId: 10, status: "completed", exitCode: 0,
        stdout: "\u001b[32mready\u001b[0m", ansiOutput: "\u001b[32mready\u001b[0m" },
      { commandId: 11, status: "running", logPath: "D:/workspace/.homegrowh/11.log" },
    ], modelText: visible } }] };
  const unchanged = structuredClone(native);
  assert.equal(projectRawToolResultText(JSON.stringify(native)), visible,
    "MCP should use the compact native model projection, including IDs needed for TerminalInput");
  assert.ok(!visible.includes("\u001b"), "Raw ANSI from the event must not reach model text");
  assert.deepEqual(native, unchanged, "Projection must never mutate raw event or DB data");
});

test("TerminalInput projection is an acknowledgement without echoing stdin content", () => {
  const secretInput = "private-interactive-stdin-783";
  const native = { call_id: "hidden-stdin-request", results: [{ ok: true, error: null,
    value: { terminalId: "term-456", commandId: 11,
      text: secretInput, queuedBytes: secretInput.length,
      modelText: "terminalId: term-456\ncommandId: 11\nstdin: queued" } }] };
  const projected = projectRawToolResultText(JSON.stringify(native));
  assert.match(projected, /terminalId: term-456/);
  assert.match(projected, /commandId: 11/);
  assert.match(projected, /stdin: queued/);
  assert.ok(!projected.includes(secretInput), "MCP must not re-echo queued stdin bytes");
  assert.equal(native.results[0].value.text, secretInput, "Native event remains complete");
});

test("failed native tool result keeps diagnostic cause and file path", () => {
  const payload = { call_id: "hidden-failing-call", results: [{ ok: false, value: null,
    error: { source: "tools", operation: "write", type: "io_error",
      message: "Could not write D:/repo/locked.txt", data: [{ path: "D:/repo/locked.txt" }],
      causes: [{ source: "filesystem", operation: "open", type: "permission_denied",
        message: "EACCES: access denied", data: [{ nativeCode: 13 }], causes: [] }] } }] };
  const result = projectRawToolResultText(JSON.stringify(payload));
  assert.match(result, /D:\/repo\/locked\.txt/);
  assert.match(result, /permission_denied|EACCES: access denied/);
  assert.doesNotMatch(result, /hidden-failing-call/);
});

test("unknown MCP tool keeps useful titles and metadata while removing routing fields", () => {
  const input = { call_id: "internal-transport", version: 1, results: [{
    ok: true, error: null, value: {
      title: "A useful document title", url: "https://docs.example.org/result",
      metadata: { width: 1280, height: 720, transportId: "internal-transport-2" },
      sessionId: "internal-session", status: "ready",
    },
  }] };
  const output = projectRawToolResultText(JSON.stringify(input));
  for (const wanted of ["A useful document title", "https://docs.example.org/result",
    '"width": 1280', '"height": 720', '"status": "ready"'])
    assert.ok(output.includes(wanted), `Missing useful MCP data: ${wanted}`);
  for (const unwanted of ["internal-transport", "internal-transport-2", "internal-session"])
    assert.ok(!output.includes(unwanted), `Exposed routing metadata: ${unwanted}`);
});
