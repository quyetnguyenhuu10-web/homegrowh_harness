import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, Broker } from "../src/server.public.ts";

const root = resolve(import.meta.dirname, "..");
const config = loadConfig(join(root, "config.toml"));

test("standalone configuration and exactly two published tools", async () => {
  assert.ok(config.workspace.endsWith("homegrowh_harness"));
  assert.equal(config.permissions.mode, "workspace_rw_ask");
  const broker = new Broker(config);
  const response = await broker.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(response.result.tools.map(x => x.name), ["ToolCatalog", "Execute"]);
  assert.deepEqual(Object.keys(broker.groups).sort(), ["computer_use", "standard"]);
  assert.ok(!broker.native.has("ExtensionDeploy"));
  const groups = broker.catalog({ action: "list_native" });
  assert.deepEqual(groups.groups.map(x => x.group).sort(), ["computer_use", "standard"]);
  assert.equal(broker.permissionsSnapshot().filesystem_access, "read_write");
  broker.close();
});

test("native account_sandbox executes file read and maintains per-call results", async () => {
  assert.ok(existsSync(config.nativeRunner), "Build native-mcp-runner.exe first");
  const broker = new Broker(config);
  const output = await broker.execute({ calls: [
    { id: "a", tool: "read", data: { reads: [
      { filePath: "plugins/native-mcp/package.json", limit: 7 },
    ] } },
    { id: "b", tool: "SessionPermissions", data: {} },
  ] });
  const parsed = output.structuredContent;
  assert.equal(parsed.results.length, 2);
  assert.equal(parsed.results[0].ok, true, JSON.stringify(parsed.results[0]));
  assert.match(parsed.results[0].value.content[0].text, /@hh\/native-mcp/);
  assert.equal(parsed.results[1].ok, true);
  assert.match(output.content[0].text, /active_repository/);
  broker.close();
});

test("TerminalRun pipe captures child stdout through native PSEC", async () => {
  const broker = new Broker(config);
  try {
    const result = await broker.execute({ calls: [{
      id: "pipe", tool: "TerminalRun", data: {
        commands: ["echo HH_NATIVE_MCP_PIPE_CAPTURE"], shell: "cmd", pty: false,
      },
    }] });
    const execution = result.structuredContent.results[0];
    assert.equal(execution.ok, true, JSON.stringify(execution));
    const command = JSON.parse(execution.value.content[0].text).commands[0];
    assert.equal(command.status, "exited", JSON.stringify(command));
    assert.equal(command.exitCode, 0);
    assert.match(command.stdout, /HH_NATIVE_MCP_PIPE_CAPTURE/);
  } finally { await broker.close(); }
});

test("native ConPTY starts, captures output, and acknowledges TerminalKill",
  { skip: process.env.HH_NATIVE_MCP_PTY_TEST !== "1"
    ? "Opt-in: starts a sandboxed interactive PowerShell and uses a trusted terminal launcher"
    : false },
  async () => {
    const broker = new Broker(config);
    try {
      const launched = await broker.execute({ calls: [{
        id: "run", tool: "TerminalRun", data: {
          commands: ["Write-Output HH_NATIVE_MCP_PTY"], shell: "powershell", pty: true,
        },
      }] });
      const outcome = launched.structuredContent.results[0];
      assert.equal(outcome.ok, true, JSON.stringify(outcome));
      const terminal = JSON.parse(outcome.value.content[0].text).commands[0];
      assert.equal(terminal.status, "running", JSON.stringify(terminal));
      await new Promise(done => setTimeout(done, 700));
      const inspected = await broker.execute({ calls: [{
        id: "manager", tool: "TerminalManager", data: { terminalId: terminal.terminalId },
      }] });
      const snapshot = JSON.parse(inspected.structuredContent
        .results[0].value.content[0].text).terminals[0];
      assert.match(snapshot.output, /HH_NATIVE_MCP_PTY/);
      const stopped = await broker.execute({ calls: [{
        id: "kill", tool: "TerminalKill", data: { terminalId: terminal.terminalId },
      }] });
      const acknowledgement = JSON.parse(stopped.structuredContent
        .results[0].value.content[0].text);
      assert.equal(acknowledgement.status, "kill_acknowledged");
    } finally { await broker.close(); }
  });

test("view_image returns real MCP image block without provider/model checks", async () => {
  const folder = mkdtempSync(join(root, "tests", ".image-"));
  try {
    // Valid PNG chunks/CRC including terminal IEND; the tool validates the full file.
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=", "base64");
    const filename = join(folder, "fixture.png");
    writeFileSync(filename, image);
    const broker = new Broker(config);
    const output = await broker.execute({ calls: [{ id: "img", tool: "view_image",
      data: { images: [{ path: filename }] } }] });
    const parsed = output.structuredContent;
    assert.equal(parsed.results[0].ok, true, JSON.stringify(parsed.results[0]));
    assert.equal(output.content[1].type, "image");
    assert.equal(output.content[1].mimeType, "image/png");
    assert.ok(output.content[1].data.length > 20);
    assert.doesNotMatch(output.content[0].text, /data:image\/png;base64/);
    assert.match(output.content[0].text, /^\[img\] view_image\n/);
    assert.doesNotMatch(JSON.stringify(output.structuredContent), /data:image\/png;base64/);
    broker.close();
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("downstream MCP loaded via TOML-style config is namespaced and callable", async () => {
  const echo = { id: "fixture", type: "stdio", connected: true,
    command: config.node, args: [join(root, "tests", "fixtures", "echo-mcp.mjs")],
    cwd: config.workspace, env: {}, timeoutMs: 30000, name: "Fixture",
    protocolVersion: "2025-11-25" };
  const broker = new Broker({ ...config, downstream: new Map([["fixture", echo]]) });
  try {
    const connected = await broker.start();
    assert.deepEqual(connected.map(x => x.connected), [true], JSON.stringify(connected));
    const catalog = broker.catalog({ action: "mcp", servers: ["fixture"] });
    assert.equal(catalog.servers[0].definitions[0].name, "mcp__fixture__echo");
    const output = await broker.execute({ calls: [
      { id: "relay", tool: "mcp__fixture__echo", data: { text: "harness-mcp" } },
    ] });
    const parsed = output.structuredContent;
    assert.equal(parsed.results[0].ok, true, JSON.stringify(parsed.results[0]));
    assert.equal(parsed.results[0].value.content[0].text, "harness-mcp");
  } finally { broker.close(); }
});
