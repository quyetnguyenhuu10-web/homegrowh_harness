import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { executeSetupCommand, promptHidden, usage } from "../src/setup-cli.mjs";
import { promptPasteDialog } from "../src/paste-dialog.mjs";
import { readSecretFromClipboard } from "../src/clipboard-secret.mjs";

// Build fake keys at runtime so source scanning does not flag test fixtures.
const fakeKey = suffix => ["sk", suffix].join("-");

function capture() {
  let value = "";
  return { write(part) { value += String(part); }, get value() { return value; } };
}

test("manual CLI takes Tunnel ID, privately requests API key, and delegates full connection to the same setup pipeline as the UI", async () => {
  const output = capture();
  const tunnelId = "tunnel_" + "b".repeat(32);
  const secret = fakeKey("example-never-log-this-test-value");
  let request = null;
  let prompt = "";
  await executeSetupCommand(["connect", tunnelId], {
    platform: "linux",
    output,
    askSecret: async value => { prompt = value; return secret; },
    connect: async input => {
      request = input;
      return { connected: true, unchanged: false, message: "Connected" };
    },
  });
  assert.deepEqual(request, { tunnelId, apiKey: secret });
  assert.match(prompt, /API key/);
  assert.match(output.value, /ĐÃ KẾT NỐI/);
  assert.ok(!output.value.includes(secret), "API key must never reach stdout");
});

test("interactive API-key entry suppresses pasted secret characters from terminal output", async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = capture();
  const secret = "sk-secret-should-stay-hidden";
  const answer = promptHidden("API key: ", { input, output });
  setImmediate(() => input.write(secret + "\r"));
  const value = await answer;
  input.end();
  assert.equal(value, secret);
  assert.equal(output.value, "API key: \n");
});

test("Windows paste dialog transfers only masked GUI input over a private pipe", async () => {
  const secret = fakeKey("test-pasted-secret-not-for-logs");
  let called;
  const fakeSpawn = (program, args, options) => {
    called = { program, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    queueMicrotask(() => {
      child.stdout.write(Buffer.from(secret, "utf8").toString("base64") + "\r\n");
      child.emit("close", 0);
    });
    return child;
  };
  assert.equal(await promptPasteDialog({
    spawnProcess: fakeSpawn, platform: "win32",
  }), secret);
  assert.equal(called.program, "powershell.exe");
  assert.deepEqual(called.options.stdio, ["ignore", "pipe", "ignore"]);
  assert.ok(!JSON.stringify(called).includes(secret),
    "API key must never appear in process command arguments");
  const script = Buffer.from(called.args.at(-1), "base64").toString("utf16le");
  assert.match(script, /UseSystemPasswordChar\s*=\s*\$true/);
  assert.match(script, /\$form\.TopMost\s*=\s*\$true/);
  assert.match(script, /\$form\.Add_Shown\(/);
  assert.match(script, /Clipboard.*GetText\(/);
  assert.match(script, /ShowDialog\(/);
  assert.ok(!script.includes(secret), "dialog source must not contain secret values");
});

test("GUI cancellation does not leak a pasted key or fall back to visible stdin", async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    queueMicrotask(() => child.emit("close", 12));
    return child;
  };
  await assert.rejects(promptPasteDialog({
    spawnProcess: fakeSpawn, platform: "win32",
  }), /Đã hủy nhập API key/);
  assert.throws(() => promptPasteDialog({ platform: "linux" }), /chỉ hỗ trợ Windows/);
});

test("CLI --paste-dialog connects using a masked Windows GUI without requesting terminal input", async () => {
  const output = capture();
  const secret = "sk-test-secret-from-gui";
  const tunnelId = "tunnel_" + "c".repeat(32);
  let called = 0, forwarded;
  await executeSetupCommand(["connect", tunnelId, "--paste-dialog"], {
    platform: "win32",
    output,
    askSecret() { throw Error("Cannot request stdin in paste dialog mode"); },
    askPasteDialog() { called++; return secret; },
    async connect(args) { forwarded = args; return { connected: true, message: "Connected" }; },
  });
  assert.equal(called, 1);
  assert.deepEqual(forwarded, { tunnelId, apiKey: secret });
  assert.ok(!output.value.includes(secret), "CLI must not echo pasted secrets");
  assert.match(output.value, /hộp thoại Windows/);
  assert.match(usage, /--paste-dialog/);
});

test("Windows connect opens the paste dialog by default; explicit terminal mode opts out", async () => {
  const tunnelId = "tunnel_" + "d".repeat(32);
  const output = capture();
  let guiCalls = 0, terminalCalls = 0;
  const options = {
    platform: "win32", output,
    askPasteDialog() { guiCalls++; return "sk-test-gui-only"; },
    askSecret() { terminalCalls++; return "sk-test-terminal-only"; },
    async connect() { return { connected: true, message: "Connected" }; },
  };
  await executeSetupCommand(["connect", tunnelId], options);
  assert.equal(guiCalls, 1);
  assert.equal(terminalCalls, 0);
  await executeSetupCommand(["connect", tunnelId, "--terminal-input"], options);
  assert.equal(guiCalls, 1);
  assert.equal(terminalCalls, 1);
});

test("Windows clipboard option connects without GUI, echo, or command-line secret", async () => {
  const tunnelId = "tunnel_" + "e".repeat(32);
  const secret = "sk-secret-from-private-clipboard";
  const output = capture();
  let captured, clipboardRead = 0;
  await executeSetupCommand(["connect", tunnelId, "--from-clipboard"], {
    platform: "win32", output,
    askSecret() { throw Error("Clipboard mode must not read stdin"); },
    askPasteDialog() { throw Error("Clipboard mode must not open GUI"); },
    readClipboard() { clipboardRead++; return secret; },
    async connect(value) {
      captured = value;
      return { connected: true, message: "Connected" };
    },
  });
  assert.equal(clipboardRead, 1);
  assert.deepEqual(captured, { tunnelId, apiKey: secret });
  assert.ok(!output.value.includes(secret));
  assert.match(output.value, /clipboard/);
  await assert.rejects(executeSetupCommand(["connect", tunnelId, "--from-clipboard"], {
    platform: "linux", output, readClipboard() {
      throw Error("Must reject unsupported platform before reading clipboard");
    },
  }), /chỉ hỗ trợ Windows/);
});

test("clipboard PowerShell reads only on explicit mode and returns through a private pipe", async () => {
  const secret = fakeKey("secret-copy-only-for-private-pipe");
  let called;
  const fakeSpawn = (program, args, options) => {
    called = { program, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    queueMicrotask(() => {
      child.stdout.write(Buffer.from(secret).toString("base64") + "\n");
      child.emit("close", 0);
    });
    return child;
  };
  assert.equal(await readSecretFromClipboard({
    spawnProcess: fakeSpawn, platform: "win32",
  }), secret);
  assert.equal(called.program, "powershell.exe");
  assert.deepEqual(called.options.stdio, ["ignore", "pipe", "ignore"]);
  assert.ok(!JSON.stringify(called).includes(secret));
  const script = Buffer.from(called.args.at(-1), "base64").toString("utf16le");
  assert.match(script, /Clipboard.*GetText\(/);
  assert.match(script, /Clipboard.*ContainsText\(/);
  assert.ok(!script.includes(secret));
});

test("CLI supports existing secrets with an empty key and does not re-prompt in status/disconnect", async () => {
  const output = capture();
  const tunnelId = "tunnel_" + "a".repeat(32);
  let forwarded;
  await executeSetupCommand(["connect", tunnelId], {
    platform: "linux",
    output,
    askSecret: async () => "",
    connect: async request => {
      forwarded = request;
      return { connected: true, unchanged: true, message: "Already connected" };
    },
  });
  assert.equal(forwarded.apiKey, "");
  const commands = capture();
  await executeSetupCommand(["status"], {
    output: commands,
    askSecret: () => { throw Error("Status must never request a secret"); },
    status: async () => ({ connected: true, hasKey: true }),
  });
  assert.match(commands.value, /hh\/chatgpt_web/);
  let disconnected = 0;
  await executeSetupCommand(["disconnect"], {
    output: commands,
    disconnect: async () => { disconnected++; return { message: "Disconnected" }; },
  });
  assert.equal(disconnected, 1);
});

test("manual CLI rejects invalid IDs without prompting for API key or connecting", async () => {
  let secretAsked = false, connected = false;
  await assert.rejects(executeSetupCommand(["connect", "not-a-tunnel"], {
    output: capture(),
    askSecret: async () => { secretAsked = true; return "secret"; },
    connect: async () => { connected = true; },
  }), /Tunnel ID/);
  assert.equal(secretAsked, false);
  assert.equal(connected, false);
  assert.match(usage, /connect TUNNEL_ID/);
});

test("real CLI --help prints safe command syntax without accessing secrets or tunnel state", () => {
  const result = spawnSync(process.execPath,
    [new URL("../src/setup-cli.mjs", import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:\/)/, ""),
      "--help"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /connect TUNNEL_ID/);
  assert.match(result.stdout, /hh\/chatgpt_web/);
  assert.ok(!result.stdout.includes("sk-"));
});
