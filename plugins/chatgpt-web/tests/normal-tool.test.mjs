import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createMcpHandler } from "../src/mcp-stdio.mjs";
import { createNormalToolExecutor } from "../src/normal-tool.mjs";

const host = fileURLToPath(new URL("../../../package/tools/dist/src/_runtime/tool_host.js", import.meta.url));
const built = existsSync(host);
const token = "hhcos_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi";
const read = { reads: [{ filePath: "plugins/chatgpt-web/package.json", limit: 5 }] };
const req = (id, name, args) => ({ jsonrpc: "2.0", id,
  method: "tools/call", params: { name, arguments: args } });

test("normal keeps the existing hh_read schema and returns only model-facing text", { skip: !built }, async () => {
  let harnessCalls = 0;
  const handle = createMcpHandler({ invokeNormalTool: createNormalToolExecutor(),
    invokeTool: async () => { harnessCalls++; throw new Error("should not use Session V2"); } });
  const listed = await handle(req(1, "harness_call", { turn_token: "normal",
    tool_name: "__catalog__", arguments: { names: ["read"] } }));
  assert.equal(listed.result.isError, undefined);
  const result = await handle(req(2, "hh_read", { turn_token: "normal", arguments: read }));
  assert.equal(result.result.isError, undefined);
  assert.match(result.result.content[0].text, /<path>.*package\.json<\/path>/);
  assert.match(result.result.content[0].text, /"name": "@hh\/chatgpt-web"/);
  assert.doesNotMatch(result.result.content[0].text, /"modelText":|"results":/);
  assert.equal(harnessCalls, 0);
});

test("normal via harness_call routes to the same executor; write and Session tools deny by default", { skip: !built }, async () => {
  const handle = createMcpHandler({ invokeNormalTool: createNormalToolExecutor(),
    invokeTool: async () => { throw new Error("must not forward normal to Harness"); } });
  const readResult = await handle(req(1, "harness_call", {
    turn_token: "normal", tool_name: "read", arguments: read,
  }));
  assert.match(readResult.result.content[0].text, /<content>/);
  const writeResult = await handle(req(2, "hh_write", { turn_token: "normal", arguments: {
    writes: [{ filePath: "plugins/chatgpt-web/tests/should-not-create.txt", content: "x" }],
  } }));
  assert.equal(writeResult.result.isError, true);
  assert.match(writeResult.result.content[0].text, /writes are disabled/);
  const terminalResult = await handle(req(3, "harness_call", { turn_token: "normal",
    tool_name: "TerminalRun", arguments: { commands: ["echo blocked"] } }));
  assert.equal(terminalResult.result.isError, true);
  assert.match(terminalResult.result.content[0].text, /Session-owned runtime/);
});

test("live turn_tokens still use the Session relay; wrong tokens fail", async () => {
  let received;
  const handle = createMcpHandler({ definitions: [{ name: "read", parameters: {
    type: "object", properties: { reads: { type: "array" } }, required: ["reads"] },
  }], invokeTool: async args => { received = args;
    return { content: [{ type: "text", text: "native-result" }] }; },
  invokeNormalTool: async () => { throw new Error("wrong route"); } });
  const actual = await handle(req(1, "hh_read", { turn_token: token, arguments: read }));
  assert.equal(actual.result.content[0].text, "native-result");
  assert.equal(received.turn_token, token);
  const invalid = await handle(req(2, "hh_read", { turn_token: "bad-token", arguments: read }));
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /live Harness turn_token/);
});

test("normal file reads outside the workspace fail under Node filesystem permissions", { skip: !built }, async () => {
  const result = await createNormalToolExecutor()({ tool_name: "read", arguments: {
    reads: [{ filePath: join(tmpdir(), "not-in-the-harness-workspace.txt") }],
  } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /restricted|permission/i);
});

test("explicit normal write opt-in is limited to workspace and returns plain model text", { skip: !built }, async () => {
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const temp = mkdtempSync(join(repository, "plugins", "chatgpt-web", "tests", ".normal-write-"));
  try {
    const relativeFile = relative(repository, join(temp, "sample.txt"));
    const execute = createNormalToolExecutor({ allowWrite: true });
    const written = await execute({ tool_name: "write", arguments: {
      writes: [{ filePath: relativeFile, content: "normal mode\n" }],
    } });
    assert.equal(written.isError, undefined);
    assert.match(written.content[0].text, /Wrote file successfully/);
    assert.equal(readFileSync(join(temp, "sample.txt"), "utf8"), "normal mode\n");
    const outside = await execute({ tool_name: "write", arguments: {
      writes: [{ filePath: join(tmpdir(), "normal-mcp-must-not-create.txt"), content: "outside" }],
    } });
    assert.equal(outside.isError, true);
    assert.match(outside.content[0].text, /restricted|permission/i);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
