import { test } from "node:test";
import assert from "node:assert/strict";
import { formatResult, renderMcp, forTool, forExecute, withoutImageBytes } from
  "../src/model_text.shared_leaf.ts";
import { loadConfig, Broker } from "../src/server.public.ts";
import { resolve } from "node:path";

const config = loadConfig(resolve(import.meta.dirname, "../config.toml"));

test("native modelText wins for every tool, including MCP aliases", () => {
  const payload = { results: [{ ok: true, error: null,
    value: { modelText: "a\nb", output: "not the model text" } }] };
  for (const name of ["read", "write", "edit_file", "web", "TerminalRun",
    "TerminalManager", "todowrite", "SessionPermissions", "ComputerScanWindows",
    "unknown_non_mcp", "mcp_external"])
    assert.equal(forTool(name, payload), "a\nb", name);
  assert.equal(forTool("mcp_external", { modelText: "direct native" }), "direct native");
  assert.equal(forTool("read", { status: "error", error: {
    source: "sandbox", operation: "read", type: "failure", message: "denied",
    data: [], causes: [],
  } }).includes("message: denied"), true);
});

test("MCP XML uses separate exact text boundaries and never reparses nested JSON", () => {
  const inner = JSON.stringify({ ok: true, content: "embedded" });
  assert.equal(renderMcp({ content: [{ type: "text", text: inner }], isError: false }),
    "<mcp_result>\n  <content>\n" + inner + "\n  </content>\n" +
    "  <isError>\nfalse\n  </isError>\n</mcp_result>\n");
  assert.equal(renderMcp({ results: [{ ok: true, error: null, value: {
    content: [{ type: "text", text: "alpha" }, { type: "text", text: "beta" }],
  } }] }),
  "<mcp_result>\n  <ok>\ntrue\n  </ok>\n  <content>\n" +
  "    <item index=\"0\">\nalpha\n    </item>\n" +
  "    <item index=\"1\">\nbeta\n    </item>\n" +
  "  </content>\n</mcp_result>\n");
});

test("MCP XML escapes malicious closing tags, preserves CRLF and trailing newlines", () => {
  const file = "Configuration file\n{\"speed\":120}\n</content> & <robot>\nfinish";
  assert.equal(renderMcp({ content: [{ type: "text", text: file }], isError: false }),
    "<mcp_result>\n  <content>\nConfiguration file\n{\"speed\":120}\n" +
    "&lt;/content&gt; &amp; &lt;robot&gt;\nfinish\n  </content>\n" +
    "  <isError>\nfalse\n  </isError>\n</mcp_result>\n");
  assert.equal(renderMcp({ content: [{ type: "text", text: "line one\r\nline two" }] }),
    "<mcp_result>\n  <content>\nline one&#13;\nline two\n  </content>\n</mcp_result>\n");
  assert.equal(renderMcp({ content: [{ type: "text", text: "line\n" }] }),
    "<mcp_result>\n  <content>\nline\n  </content>\n</mcp_result>\n");
  assert.equal(renderMcp({ "invalid key": "plain", "x&y": "A&B" }),
    "<mcp_result>\n  <field name=\"invalid key\">\nplain\n  </field>\n" +
    "  <field name=\"x&amp;y\">\nA&amp;B\n  </field>\n</mcp_result>\n");
});

test("MCP XML preserves scalars, empty containers, indexes and error metadata", () => {
  const result = renderMcp({ emptyArray: [], emptyObject: {}, nullField: null,
    count: 12, enabled: true, items: ["text", 7, false] });
  for (const fragment of ["<count>\n12\n  </count>", "<enabled>\ntrue\n  </enabled>",
    "<nullField>\nnull\n  </nullField>", "<emptyArray>\n  </emptyArray>",
    "<emptyObject>\n  </emptyObject>", "<item index=\"0\">\ntext\n    </item>",
    "<item index=\"1\">\n7\n    </item>", "<item index=\"2\">\nfalse\n    </item>"])
    assert.ok(result.includes(fragment), fragment);
  const error = renderMcp({ status: "error", error: {
    source: "sandbox", operation: "write", type: "permission_denied",
    message: "Access denied", data: [{ path: "D:/blocked" }], causes: [],
  } });
  assert.match(error, /<source>\nsandbox\n/);
  assert.match(error, /Access denied/);
  assert.match(error, /D:\/blocked/);
});

test("base64 media never enters MCP model text but metadata stays structured", () => {
  const result = { content: [{ type: "text", text: "metadata" },
    { type: "image", mimeType: "image/png", data: "private-image-bytes" }],
    isError: false, metadata: { captured: true } };
  const projection = forTool("mcp__example__scan", result);
  assert.match(projection, /metadata/);
  assert.match(projection, /\[image attachment\]/);
  assert.doesNotMatch(projection, /private-image-bytes/);
  assert.match(projection, /<captured>\ntrue\n/);
  const raw = JSON.stringify(result);
  const safe = withoutImageBytes(result);
  assert.deepEqual(safe.content[1], { type: "image", mimeType: "image/png", bytes: 14 });
  assert.ok(JSON.stringify(result).includes("private-image-bytes"), "preserves original input");
  assert.equal(JSON.stringify(result), raw);
  assert.doesNotMatch(JSON.stringify(safe), /private-image-bytes/);
});

test("native mixed success/error batch uses original error modelText and six-field causes", () => {
  const error = { source: "tool_runtime", operation: "write", type: "partial_failure",
    message: "One file failed", data: [{ modelText: "wrote one\nfailed two" }],
    causes: [{ source: "sandbox", operation: "write_file", type: "access_denied",
      message: "Access denied", data: [{ path: "D:/blocked" }], causes: [] }] };
  assert.equal(formatResult({ results: [{ ok: true, value: { modelText: "first" }, error: null },
    { ok: false, value: null, error }] }), "result 1:\nfirst\n\nresult 2:\nwrote one\nfailed two");
  const text = forExecute([
    { id: "a", tool: "read", value: { content: [{ type: "text", text: "line 1\nline 2" }] }, error: null },
    { id: "b", tool: "write", value: null, error },
  ]);
  assert.equal(text, "[a] read\nline 1\nline 2\n\n[b] write\nwrote one\nfailed two");
  const withoutNativeText = forExecute([{ id: "err", tool: "write", value: null,
    error: { ...error, data: [{ path: "D:/blocked" }] } }]);
  assert.match(withoutNativeText, /source: tool_runtime/);
  assert.match(withoutNativeText, /cause:\nsource: sandbox/);
  assert.match(withoutNativeText, /D:\/blocked/);
});

test("ToolCatalog fork includes full definitions; MCP Execute text keeps id/order", async () => {
  assert.equal(forTool("ToolCatalog", { definitions: [{ name: "read" }] }),
    "ToolCatalog\nFull result and tool schemas (JSON):\n" +
    "{\n  \"definitions\": [\n    {\n      \"name\": \"read\"\n    }\n  ]\n}\n");
  const broker = new Broker(config);
  try {
    const catalog = await broker.handle({ jsonrpc: "2.0", id: 1,
      method: "tools/call", params: { name: "ToolCatalog", arguments: { action: "list_mcp" } } });
    assert.match(catalog.result.content[0].text, /^ToolCatalog\nFull result/);
    assert.deepEqual(catalog.result.structuredContent, { servers: [] });
    const result = await broker.execute({ calls: [
      { id: "1", tool: "SessionPermissions", data: {} },
      { id: "2", tool: "TerminalList", data: {} },
    ] });
    assert.match(result.content[0].text, /^\[1\] SessionPermissions\n/);
    assert.match(result.content[0].text, /\n\n\[2\] TerminalList\n/);
    assert.deepEqual(result.structuredContent.results.map(item => item.id), ["1", "2"]);
    assert.equal(result.structuredContent.modelText, result.content[0].text);
  } finally { await broker.close(); }
});
