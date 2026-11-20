import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";

// Execute the real leaf, replacing only its OS/native module boundary. No shell,
// process or listener is created by this suite, including on non-Windows hosts.
function fixture(overrides = {}) {
  const calls = [];
  const callbacks = {};
  const microtasks = [];
  const native = {
    pid: 111, cols: 80, rows: 24,
    _agent: { _innerPid: 222, _getConsoleProcessList: async () => [222],
      _conoutSocketWorker: { dispose: () => calls.push(["conout.dispose"]) } },
    onData(fn) { callbacks.data = fn; return { dispose: () => calls.push(["data.dispose"]) }; },
    onExit(fn) { callbacks.exit = fn; return { dispose: () => calls.push(["exit.dispose"]) }; },
    write(data) { calls.push(["write", data]); },
    resize(cols, rows) { this.cols = cols; this.rows = rows; calls.push(["resize", cols, rows]); },
    pause() { calls.push(["pause"]); }, resume() { calls.push(["resume"]); },
    kill() { calls.push(["pty.kill"]); if (overrides.killError) throw overrides.killError; },
  };
  if (overrides.agent !== undefined) Reflect.set(native, "_agent", overrides.agent);
  const modules = {
    "node:child_process": { spawnSync(command, args) {
      calls.push([command, ...args]);
      if (command === "where.exe") return overrides.lookup ?? { status: 0, stdout: "C:\\PowerShell\\pwsh.exe\r\n" };
      if (command === "taskkill.exe") return overrides.taskkill ?? { status: 0, stdout: "", stderr: "" };
      throw Error("Unexpected OS command " + command);
    } },
    "node:fs": { existsSync: () => true },
    "node:module": { createRequire: () => name => {
      if (name.endsWith("/lib/index.js")) return { spawn(...args) { calls.push(["spawn", ...args]); return native; } };
      if (name.endsWith("/package.json")) return { version: overrides.version ?? "1.1.0" };
      throw Error("Unexpected dependency " + name);
    } },
  };
  let code = stripTypeScriptTypes(readFileSync(new URL("../src/pty_session.ts", import.meta.url), "utf8"));
  code = code.replace(/import \{ spawnSync \} from "node:child_process";/, 'const { spawnSync } = modules["node:child_process"];')
    .replace(/import \* as fs from "node:fs";/, 'const fs = modules["node:fs"];')
    .replace(/import \{ createRequire \} from "node:module";/, 'const { createRequire } = modules["node:module"];')
    .replace(/import \* as ptyImport from "node-pty";/, 'const ptyImport = modules["node:module"].createRequire()("../third_party/node-pty/lib/index.js");')
    .replace(/import nodePtyPackageMetadata from "node-pty\/package\.json" with \{ type: "json" \};/, 'const nodePtyPackageMetadata = modules["node:module"].createRequire()("../third_party/node-pty/package.json");')
    .replaceAll("import.meta.url", '"file:///test/pty_session.ts"')
    .replace("export class TerminalSession", "class TerminalSession");
  const TerminalSession = runInNewContext(code + "\nTerminalSession", {
    modules, queueMicrotask: fn => microtasks.push(fn),
    process: { platform: overrides.platform ?? "win32", env: {}, kill(pid, signal) {
      calls.push(["process.kill", pid, signal]);
      if (overrides.dead) throw Object.assign(Error("gone"), { code: "ESRCH" });
    } },
  }, { filename: "pty_session.test-isolated.js" });
  const received = [];
  const options = { cwd: "D:\\workspace", cols: 80, rows: 24,
    onData: data => received.push(["data", data]), onExit: event => received.push(["exit", event]) };
  return { TerminalSession, native, calls, callbacks, received, options,
    create: () => new TerminalSession(options), flush: () => microtasks.splice(0).forEach(fn => fn()) };
}

test("PowerShell starts with ConPTY, explicit geometry and normalized environment", () => {
  const f = fixture();
  const session = new f.TerminalSession({ ...f.options, env: { TEXT: "yes", NUMBER: 4, OMIT: undefined } });
  assert.equal(session.state, "running");
  assert.equal(session.processId, 111);
  const spawn = f.calls.find(call => call[0] === "spawn");
  assert.equal(spawn[1], "C:\\PowerShell\\pwsh.exe");
  assert.deepEqual(Array.from(spawn[2]), ["-NoLogo"]);
  assert.equal(spawn[3].useConpty, true);
  assert.equal(spawn[3].name, "xterm-256color");
  assert.equal(spawn[3].cwd, f.options.cwd);
  assert.deepEqual({ ...spawn[3].env }, { TEXT: "yes", NUMBER: "4" });
  f.callbacks.data("\u001b[31mhello\rworld");
  assert.deepEqual(f.received, [["data", "\u001b[31mhello\rworld"]]);
});

test("invalid geometry fails before spawning any process", () => {
  for (const value of [0, -1, 1.5, NaN, Infinity, "80"]) {
    const f = fixture();
    assert.throws(() => new f.TerminalSession({ ...f.options, cols: value }), /positive integer/);
    assert.equal(f.calls.length, 0);
    assert.throws(() => new f.TerminalSession({ ...f.options, rows: value }), /positive integer/);
    assert.equal(f.calls.length, 0);
  }
});

test("input, resize and backpressure forward only while running", () => {
  const f = fixture(); const session = f.create();
  session.write("echo hi\r"); session.resize(100, 35); session.pause(); session.resume();
  assert.equal(session.cols, 100); assert.equal(session.rows, 35);
  assert.deepEqual(f.calls.slice(-4), [["write", "echo hi\r"], ["resize", 100, 35], ["pause"], ["resume"]]);
  assert.throws(() => session.resize(0, 24), /positive integer/);
  session.kill(); const count = f.calls.length;
  session.write("ignored"); session.resize(80, 24); session.pause(); session.resume(); session.kill(); session.dispose();
  assert.equal(session.state, "terminating"); assert.equal(f.calls.length, count);
});

test("Windows close kills the shell inner PID tree, not the PTY/conhost PID", () => {
  const f = fixture(); const session = f.create();
  const agent = Reflect.get(f.native, "_agent");
  const original = Reflect.get(agent, "_getConsoleProcessList");
  session.dispose();
  assert.deepEqual(f.calls.find(call => call[0] === "taskkill.exe"), ["taskkill.exe", "/PID", "222", "/T", "/F"]);
  assert.equal(Reflect.get(agent, "_getConsoleProcessList"), original);
  assert.equal(f.calls.filter(call => call[0] === "pty.kill").length, 1);
  assert.equal(f.calls.filter(call => call[0] === "conout.dispose").length, 1);
});

test("native exit preserves exit status then disposes subscriptions in a microtask", () => {
  const f = fixture(); const session = f.create();
  f.callbacks.exit({ exitCode: 23, signal: 9 });
  assert.equal(session.state, "exited");
  assert.equal(f.received[0][1].exitCode, 23); assert.equal(f.received[0][1].signal, 9);
  assert.equal(f.calls.some(call => call[0] === "data.dispose"), false);
  f.flush();
  assert.equal(f.calls.filter(call => call[0] === "data.dispose").length, 1);
  assert.equal(f.calls.filter(call => call[0] === "exit.dispose").length, 1);
  session.dispose();
  assert.equal(f.calls.some(call => call[0] === "taskkill.exe"), false);
});

test("taskkill launch errors retain the original cause and restore running state", () => {
  const cause = Object.assign(Error("taskkill access denied"), { code: "EACCES" });
  const f = fixture({ taskkill: { error: cause } }); const session = f.create();
  assert.throws(() => session.kill(), error => error.cause === cause);
  assert.equal(session.state, "running");
  assert.equal(f.calls.some(call => call[0] === "pty.kill"), false);
});

test("failed taskkill is not success while shell remains alive", () => {
  const f = fixture({ taskkill: { status: 5, stdout: "out", stderr: "denied" } }); const session = f.create();
  assert.throws(() => session.kill(), /status 5.*stdout: out.*stderr: denied/s);
  assert.equal(session.state, "running");
  assert.equal(f.calls.some(call => call[0] === "pty.kill"), false);
});

test("already-dead shell permits final native resource cleanup", () => {
  const f = fixture({ taskkill: { status: 128 }, dead: true }); const session = f.create();
  session.kill(); assert.equal(session.state, "terminating");
  assert.equal(f.calls.filter(call => call[0] === "pty.kill").length, 1);
});

test("PTY kill failure restores the Windows console hook and state", () => {
  const cause = Error("native close failed"); const f = fixture({ killError: cause }); const session = f.create();
  const agent = Reflect.get(f.native, "_agent");
  const original = Reflect.get(agent, "_getConsoleProcessList");
  assert.throws(() => session.kill(), error => error === cause);
  assert.equal(session.state, "running");
  assert.equal(Reflect.get(agent, "_getConsoleProcessList"), original);
  assert.equal(f.calls.filter(call => call[0] === "conout.dispose").length, 1);
});

test("unsupported version fails before spawn; missing Windows private contract cleans up startup", () => {
  const version = fixture({ version: "1.2.0" });
  assert.throws(() => version.create(), /Unsupported node-pty/);
  assert.equal(version.calls.some(call => call[0] === "spawn"), false);
  const internals = fixture({ agent: {} });
  assert.throws(() => internals.create(), /Windows lifecycle contract/);
  assert.equal(internals.calls.filter(call => call[0] === "pty.kill").length, 1);
});

test("missing PowerShell and lookup errors never fall back to another shell", () => {
  const cause = Error("where failed");
  const f = fixture({ lookup: { error: cause } });
  assert.throws(() => f.create(), error => error.cause === cause);
  const missing = fixture({ lookup: { status: 1, stdout: "" } });
  assert.throws(() => missing.create(), /PowerShell 7/);
  assert.equal(f.calls.some(call => call[0] === "spawn"), false);
  assert.equal(missing.calls.some(call => call[0] === "spawn"), false);
});


test("startup and cleanup failures remain independent, without masking the startup root", () => {
  const cleanup = Error("native close failed");
  const f = fixture({ agent: {}, killError: cleanup });
  assert.throws(() => f.create(), error => {
    assert.match(error.message, /startup and cleanup failed/);
    assert.match(error.cause.message, /Windows lifecycle contract/);
    assert.deepEqual(Array.from(error.errors), [cleanup]);
    return true;
  });
});

test("environment objects are rejected before spawning instead of stringified opaquely", () => {
  const f = fixture();
  assert.throws(() => new f.TerminalSession({ ...f.options, env: { BAD: {} } }), /must be a scalar/);
  assert.equal(f.calls.some(call => call[0] === "spawn"), false);
});
