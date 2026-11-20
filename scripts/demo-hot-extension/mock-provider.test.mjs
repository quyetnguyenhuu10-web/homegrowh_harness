import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startMockProvider, MODEL_ID, CALL_IDS, EXTENSION_ID,
  chooseStep, completedTools } from "./mock-provider.mjs";

const tools = (...names) => names.map(name => ({ type: "function", name, parameters: {} }));
const output = (stage, value) => ({
  type: "function_call_output", call_id: CALL_IDS[stage], output: value
});
const complete = {
  load: "status: loaded",
  write: "<path>plugins/agent-demo-spark/plugin.json</path>\nWrote file successfully.",
  list: "ExtensionList\nextensions: 3\n",
  deploy: "ExtensionDeploy\nextensionId: agent-demo-spark\npublished: true\ninstalled: true\n",
  open: "ExtensionOpen\nextensionId: agent-demo-spark\nopened: true\n"
};
function history(...stages) {
  return stages.map(stage => output(stage, complete[stage]));
}
async function sse(url, input, available) {
  const response = await fetch(url, { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL_ID, stream: true,
      input: [{ role: "user", content: "Tạo Agent Spark" }, ...input], tools: available }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const bytes = await response.text();
  assert.ok(bytes.endsWith("data: [DONE]\n\n"));
  const events = bytes.split("\n\n")
    .filter(packet => packet.includes("data: {"))
    .map(packet => JSON.parse(packet.slice(packet.indexOf("data: ") + 6)));
  assert.ok(events.some(item => item.type === "response.completed"));
  const result = events.find(item => item.type === "response.completed").response;
  assert.equal(result.status, "completed");
  assert.ok(result.usage.total_tokens > 0);
  const tool = result.output.find(item => item.type === "function_call");
  if (tool) {
    const deltas = events.filter(item => item.type === "response.function_call_arguments.delta");
    assert.equal(deltas.map(item => item.delta).join(""), tool.arguments);
    assert.equal(events.find(item => item.type === "response.function_call_arguments.done").arguments,
      tool.arguments);
    return { result, tool, args: JSON.parse(tool.arguments) };
  }
  return { result, tool: null, args: null };
}

test("script requires real correlated results and does not skip stages", () => {
  assert.equal(chooseStep([], tools("LoadTool", "ExtensionList")).stage, "load");
  assert.equal(chooseStep(history("load"), tools("write", "ExtensionList")).stage, "write");
  assert.equal(chooseStep(history("load", "write"), tools("ExtensionList")).stage, "list");
  assert.equal(chooseStep(history("write", "list"), tools("ExtensionDeploy")).stage, "deploy");
  assert.equal(chooseStep(history("write", "list", "deploy"), tools("ExtensionOpen")).stage, "open");
  assert.equal(chooseStep(history("write", "list", "deploy", "open"), []).stage, "done");
  assert.equal(chooseStep(history("load"), tools("LoadTool")).stage, "error");
  assert.equal(chooseStep([output("write", "<error>Access denied</error>")], tools("ExtensionList")).stage, "error");
  assert.equal(completedTools([{ type: "function_call_output", call_id: "foreign", output: "ok" }]).size, 0);
});

test("real HTTP Responses SSE delivers valid native tool frames and complete source arguments", async () => {
  const server = await startMockProvider({ port: 0, delayMs: 0, chunkChars: 64 });
  try {
    let packet = await sse(server.url, [], tools("LoadTool", "ExtensionDeploy"));
    assert.equal(packet.tool.name, "LoadTool");
    assert.deepEqual(packet.args, { group: "standard" });

    packet = await sse(server.url, history("load"), tools("write", "ExtensionList"));
    assert.equal(packet.tool.name, "write");
    assert.equal(packet.tool.call_id, CALL_IDS.write);
    assert.equal(packet.args.writes.length, 8);
    assert.ok(packet.args.writes.every(item =>
      item.filePath.startsWith("plugins/" + EXTENSION_ID + "/")));
    const manifest = packet.args.writes.find(item => item.filePath.endsWith("/plugin.json"));
    assert.equal(JSON.parse(manifest.content).id, EXTENSION_ID);
    assert.ok(packet.args.writes.some(item =>
      item.filePath.endsWith("/src/panel/embedded.ts") && item.content.includes("hostViewRegistry.register")));

    packet = await sse(server.url, history("write"), tools("ExtensionList"));
    assert.equal(packet.tool.name, "ExtensionList");
    packet = await sse(server.url, history("write", "list"), tools("ExtensionDeploy"));
    assert.equal(packet.tool.name, "ExtensionDeploy");
    assert.deepEqual(packet.args, { extensionId: EXTENSION_ID, install: true });
    packet = await sse(server.url, history("write", "list", "deploy"), tools("ExtensionOpen"));
    assert.equal(packet.tool.name, "ExtensionOpen");
    packet = await sse(server.url, history("write", "list", "deploy", "open"), []);
    assert.equal(packet.tool, null);
    assert.match(packet.result.output[0].content[0].text, /Host xác nhận publish và install/);
    assert.equal(server.stats().toolCalls, 5);
    assert.equal(server.stats().requests, 6);
  } finally {
    await server.close();
  }
});

test("generated extension source builds, serves its UI, and releases its Host-owned panel", async () => {
  const folder = await mkdtemp(join(tmpdir(), "hh-agent-spark-test-"));
  const template = fileURLToPath(new URL("./extension-template/", import.meta.url));
  try {
    await cp(template, folder, { recursive: true });
    const installedManifest = JSON.parse(await readFile(join(folder, "plugin.json"), "utf8"));
    assert.equal(installedManifest.id, EXTENSION_ID);
    const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
      cwd: folder, encoding: "utf8", windowsHide: true
    });
    assert.equal(build.status, 0, build.stderr);
    const { plugin } = await import(pathToFileURL(join(folder, installedManifest.execution.entry)).href);
    assert.deepEqual(await plugin.invoke({ api: 2 }), { pluginId: EXTENSION_ID, entry: "panel.html" });
    const input = { instanceId: "agent-demo-test", rendererOrigin: "http://127.0.0.1:5180" };
    const opened = await plugin.invoke({ api: 3, input });
    assert.equal(opened.ready, true, JSON.stringify(opened));
    try {
      assert.equal((await fetch(opened.url)).status, 200);
      const prefix = opened.url.slice(0, opened.url.lastIndexOf("/") + 1);
      const javascript = await fetch(prefix + "embedded.js");
      const stylesheet = await fetch(prefix + "embedded.css");
      assert.equal(javascript.status, 200);
      assert.equal(stylesheet.status, 200);
      assert.match(await javascript.text(), /hostViewRegistry.register/);
      assert.match(await stylesheet.text(), /\.spark-demo/);
    } finally {
      assert.deepEqual(await plugin.invoke({ api: 4, input }), { closed: true });
    }
    assert.deepEqual(await plugin.invoke({ api: 4, input }), { closed: true });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
