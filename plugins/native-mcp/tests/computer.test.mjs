import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ComputerUse, computerWireCodecForTest } from "../src/computer_use.ts";
import { loadConfig, Broker } from "../src/server.public.ts";

const config = loadConfig(resolve(import.meta.dirname, "../config.toml"));
const { cborEncode, cborDecode, frameEncode, frameDecode } = computerWireCodecForTest;

test("CBOR encoding roundtrips real Computer Use command shapes", () => {
  const original = { command_id: 7, tool_call: {
    id: "computer_7", type: "function",
    function: { name: "ComputerScreenshotWindow", arguments: '{"window":"123"}' },
  }, number: -12, on: true, off: false, nil: null, tags: [3, "hello", 1.5] };
  const copy = cborDecode(cborEncode(original));
  assert.deepEqual(JSON.parse(JSON.stringify(copy)), original);
  assert.throws(() => cborDecode(Buffer.from([0x9f])), /Unsupported|Indefinite|Truncated/);
});

test("Message Hub frame codec preserves command headers and binary payload", () => {
  const blob = cborEncode({ message: "xin chào", id: 18 });
  const frame = frameEncode({ requestId: 19, operation: 2,
    address: "computer.endpoint.commands",
    replyAddress: "computer.endpoint.reply.id", payload: blob });
  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  const result = frameDecode(frame.subarray(4));
  assert.equal(result.kind, 1);
  assert.equal(result.operation, 2);
  assert.equal(result.requestId, 19);
  assert.equal(result.address, "computer.endpoint.commands");
  assert.equal(result.replyAddress, "computer.endpoint.reply.id");
  assert.deepEqual(JSON.parse(JSON.stringify(cborDecode(result.payload))),
    { message: "xin chào", id: 18 });
});

function fakeResident() {
  let started = 0, cancelled = 0, names = [];
  const spawnFn = (file, argv) => {
    started++;
    assert.equal(file, config.computerExecutable);
    assert.deepEqual(argv.slice(0, 3), ["--", "computer_use_v2", "--resident-channel"]);
    assert.match(argv[3], /^hh-native-computer-[a-f0-9]{32}$/);
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
      queueMicrotask(() => child.emit("close", 0));
      return true;
    };
    return child;
  };
  class Hub {
    async connect() { return; }
    async sendTool(packet) {
      const name = packet.tool_call.function.name;
      names.push(name);
      const val = name === "ComputerRegisterSession" ? { active: true }
        : name === "ComputerCancelSession" ? { active: false }
          : name === "ComputerScanWindows" ? []
            : { width: 1, height: 1, mime: "image/png" };
      if (name === "ComputerCancelSession") cancelled++;
      const envelope = { version: 1, tool: name, call_id: packet.tool_call.id,
        results: [{ ok: true, value: val, error: null }] };
      const content = name === "ComputerScreenshotWindow" ?
        [{ type: "input_text", text: JSON.stringify(envelope) },
          { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" }]
        : JSON.stringify(envelope);
      return { command_id: packet.command_id, tool_call: packet.tool_call,
        result: { role: "tool", tool_call_id: packet.tool_call.id, content } };
    }
    close() {}
  }
  return { spawnFn, hubFactory: () => new Hub(), get started() { return started; },
    get names() { return names; }, get cancelled() { return cancelled; } };
}

test("Computer Use resident is inactive until Register, then all tools use the same native owner", async () => {
  const fake = fakeResident();
  const computer = new ComputerUse(config, fake);
  await assert.rejects(() => computer.execute("ComputerScanWindows", {}), /ComputerRegisterSession/);
  assert.equal(fake.started, 0);
  const opened = await computer.execute("ComputerRegisterSession", {});
  assert.deepEqual(JSON.parse(opened.content[0].text), { active: true });
  assert.equal(fake.started, 1);
  const windows = await computer.execute("ComputerScanWindows", { visible_only: true });
  assert.deepEqual(JSON.parse(windows.content[0].text), []);
  const picture = await computer.execute("ComputerScreenshotWindow", { window: "123" });
  assert.equal(picture.content[1].type, "image");
  assert.equal(picture.content[1].mimeType, "image/png");
  assert.equal(picture.content[1].data, "aGVsbG8=");
  assert.equal(fake.started, 1, "all calls must share one resident, no per-tool processes");
  assert.deepEqual(fake.names, ["ComputerRegisterSession", "ComputerScanWindows",
    "ComputerScreenshotWindow"]);
  const closed = await computer.execute("ComputerCancelSession", {});
  assert.deepEqual(JSON.parse(closed.content[0].text), { active: false });
  assert.equal(fake.cancelled, 1);
  await assert.rejects(() => computer.execute("ComputerScanWindows", {}), /ComputerRegisterSession/);
});

test("concurrent MCP calls share one resident and preserve registration order", async () => {
  const fake = fakeResident();
  const computer = new ComputerUse(config, fake);
  const results = await Promise.all([
    computer.execute("ComputerRegisterSession", {}),
    computer.execute("ComputerScanWindows", { visible_only: true }),
    computer.execute("ComputerCancelSession", {}),
  ]);
  assert.equal(results.length, 3);
  assert.equal(fake.started, 1);
  assert.equal(fake.cancelled, 1);
  assert.deepEqual(fake.names, ["ComputerRegisterSession",
    "ComputerScanWindows", "ComputerCancelSession"]);
});

test("actual native Message Hub returns a correlated inactive-session error",
  { skip: process.platform !== "win32" || !existsSync(config.computerExecutable)
    ? "Requires the built Windows Computer Use resident" : false },
  async () => {
    const computer = new ComputerUse({ ...config, timeoutMs: 8000 });
    try {
      await computer.open(); // No graphical overlay or desktop input without Register.
      await assert.rejects(
        () => computer.request("ComputerScanWindows", { visible_only: true }),
        error => {
          assert.deepEqual(Object.keys(error).sort(),
            ["source", "operation", "type", "message", "data", "causes"].sort());
          assert.equal(error.source, "computer_use_v2");
          assert.equal(error.type, "session_inactive");
          return true;
        });
    } finally { computer.closeNow(); }
  });

test("actual graphical session registers, scans, cancels and releases its owner",
  { skip: process.env.HH_NATIVE_MCP_COMPUTER_GUI_TEST !== "1"
    ? "Opt-in: temporarily shows the Windows Computer Use overlay and cursor" : false },
  async () => {
    const computer = new ComputerUse({ ...config, timeoutMs: 15000 });
    try {
      const registered = await computer.execute("ComputerRegisterSession", {});
      assert.deepEqual(JSON.parse(registered.content[0].text), { active: true });
      const scanned = await computer.execute("ComputerScanWindows", { visible_only: true });
      assert.ok(Array.isArray(JSON.parse(scanned.content[0].text)));
      const cancelled = await computer.execute("ComputerCancelSession", {});
      assert.deepEqual(JSON.parse(cancelled.content[0].text), { active: false });
    } finally { await computer.close(); }
  });

test("broker Execute dispatches Computer Use via one native group but advertises only two MCP tools", async () => {
  const fake = fakeResident();
  const broker = new Broker(config);
  broker.computer = new ComputerUse(config, fake);
  try {
    const catalog = await broker.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.deepEqual(catalog.result.tools.map(x => x.name), ["ToolCatalog", "Execute"]);
    const results = await broker.execute({ calls: [
      { id: "register", tool: "ComputerRegisterSession", data: {} },
      { id: "scan", tool: "ComputerScanWindows", data: { visible_only: true } },
      { id: "cancel", tool: "ComputerCancelSession", data: {} },
    ] });
    const packet = results.structuredContent;
    assert.equal(packet.results.length, 3);
    assert.deepEqual(packet.results.map(x => x.ok), [true, true, true]);
    assert.equal(fake.started, 1);
    assert.equal(fake.cancelled, 1);
  } finally { broker.close(); }
});
