import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getShellCommand, ShellResolutionError } from "../src/shell/command.js";
import { executeShellToolCall } from "../src/_runtime/tool_host_operation.shell.support_public.js";
import { tailWithMetadata } from "../src/shell/output.js";
import type { OpenAIFunctionToolCall } from "../src/_shared/openai_executable_tool.js";

const lookup = (available: string[]) => (candidate: string): string | undefined =>
  available.includes(candidate) ? candidate : undefined;

assert.equal(getShellCommand("echo ok", "auto", "win32", {}, lookup(["pwsh.exe", "powershell.exe", "cmd.exe"])).name, "pwsh");
assert.equal(getShellCommand("echo ok", "auto", "win32", {}, lookup(["powershell.exe", "cmd.exe"])).name, "powershell");
const cmd = getShellCommand("echo ok", "auto", "win32", {}, lookup(["cmd.exe"]));
assert.equal(cmd.name, "cmd");
assert.deepEqual(cmd.args, ["/D", "/S", "/C", "echo ok"]);
assert.equal(getShellCommand("echo ok", "powershell", "win32", {}, lookup(["pwsh.exe", "powershell.exe"])).name, "powershell");
assert.equal(getShellCommand('"C:\\Program Files\\tool.exe" -v', "pwsh", "win32", {}, lookup(["pwsh.exe"])).args.at(-1), '& "C:\\Program Files\\tool.exe" -v');
assert.equal(getShellCommand("echo ok", "auto", "linux", {}, lookup(["/bin/bash", "/bin/sh"])).name, "bash");
assert.deepEqual(getShellCommand("echo ok", "auto", "linux", {}, lookup(["/bin/sh"])).args, ["-c", "echo ok"]);
assert.equal(getShellCommand("echo ok", "sh", "linux", {}, lookup(["/bin/bash", "/bin/sh"])).name, "sh");

const attempted: string[] = [];
assert.throws(
  () => getShellCommand("echo ok", "pwsh", "win32", {}, (candidate) => {
    attempted.push(candidate);
    return candidate === "powershell.exe" ? candidate : undefined;
  }),
  (error: unknown) => error instanceof ShellResolutionError
    && error.reason === "not_found"
    && error.requestedShell === "pwsh"
    && error.candidates.length === 2,
);
assert.equal(attempted.includes("powershell.exe"), false, "Explicit pwsh must not fall back to PowerShell");
assert.throws(() => getShellCommand("echo ok", "auto", "linux", {}, lookup([])),
  (error: unknown) => error instanceof ShellResolutionError && error.reason === "not_found" && error.candidates.length === 4);
assert.throws(() => getShellCommand("echo ok", "cmd", "linux", {}, lookup(["/bin/bash"])),
  (error: unknown) => error instanceof ShellResolutionError && error.reason === "unsupported_platform");
assert.throws(() => getShellCommand("echo ok", "auto", "darwin", {}, lookup([])),
  (error: unknown) => error instanceof ShellResolutionError && error.reason === "unsupported_os");

const truncated = tailWithMetadata("first\nsecond\nthird", 2, 100);
assert.deepEqual(truncated, { text: "second\nthird", cut: true });
assert.deepEqual(tailWithMetadata("hello", 20, 100), { text: "hello", cut: false });
assert.equal(Buffer.byteLength(tailWithMetadata("🐙".repeat(20), 10, 11).text), 8);

const workdir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
function call(command: string, id: string = "shell-test", shell?: string): OpenAIFunctionToolCall {
  return { id, type: "function", function: { name: "Shell", arguments: {
    command, description: "Test shell execution", workdir, ...(shell === undefined ? {} : { shell }),
  } } };
}

const success = JSON.parse((await executeShellToolCall(call("echo shell-ok"), { repositoryPath: workdir })).content as string) as {
  output: string;
  metadata: { exitCode: number; shell: string; workdir: string; timedOut: boolean };
};
assert.match(success.output, /shell-ok/);
assert.equal(success.metadata.exitCode, 0);
assert.equal(success.metadata.workdir, workdir);
assert.equal(success.metadata.timedOut, false);
assert.equal(success.metadata.shell, getShellCommand("echo ok").name);

// An external program can emit ANSI bytes even when the selected shell's own
// pipeline suppresses its formatting. Exercise the capture path with real bytes.
const colorResult = JSON.parse((await executeShellToolCall(call("emit ANSI", "ansi"),
  { repositoryPath: workdir },
  () => ({ name: process.platform === "win32" ? "pwsh" : "sh",
    executable: process.execPath,
    args: ["-e", "process.stdout.write('\\x1b[31mRED\\x1b[0m\\n')"],
  }))).content as string) as {
  output: string;
  ansiOutput: string;
  metadata: { terminalOutput: string; output: string };
};
const esc = String.fromCharCode(27);
assert.ok(colorResult.ansiOutput.includes(`${esc}[31mRED${esc}[0m`));
assert.equal(colorResult.output.includes(esc), false);
assert.match(colorResult.output, /RED/);
assert.equal(colorResult.metadata.terminalOutput, colorResult.ansiOutput);
assert.equal(colorResult.metadata.output, colorResult.output);

const selected = getShellCommand("echo selected", "auto").name;
const selectedResult = JSON.parse((await executeShellToolCall(
  call("echo selected-ok", "explicit", selected), { repositoryPath: workdir },
)).content as string) as { metadata: { shell: string; requestedShell: string }; output: string };
assert.equal(selectedResult.metadata.shell, selected);
assert.equal(selectedResult.metadata.requestedShell, selected);
assert.match(selectedResult.output, /selected-ok/);

function assertSelectionError(content: string, reason: string, type: string): void {
  const payload = JSON.parse(content) as { ok: boolean; error: {
    source: string; operation: string; type: string; message: string;
    data: Array<{ reason?: string }>; causes: unknown[];
  } };
  assert.equal(payload.ok, false);
  assert.deepEqual(Object.keys(payload.error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
  assert.equal(payload.error.source, "Shell");
  assert.equal(payload.error.operation, "select_shell");
  assert.equal(payload.error.type, type);
  assert.equal(payload.error.data[0]?.reason, reason);
  assert.deepEqual(payload.error.causes, []);
}

const wrongPlatformShell = process.platform === "win32" ? "bash" : "pwsh";
const unsupported = await executeShellToolCall(
  call("echo should-not-run", "unsupported", wrongPlatformShell), { repositoryPath: workdir },
);
assert.equal(unsupported.role, "tool");
assert.equal(unsupported.tool_call_id, "unsupported");
assertSelectionError(unsupported.content as string, "unsupported_platform", "validation_error");

const invalid = await executeShellToolCall(call("echo ignored", "invalid", "unknown-shell"), { repositoryPath: workdir });
assert.equal(invalid.tool_call_id, "invalid");
assert.equal((JSON.parse(invalid.content as string) as { error: { type: string } }).error.type, "validation_error");

const uninstalled = await executeShellToolCall(
  call("echo should-not-run", "uninstalled", "pwsh"), { repositoryPath: workdir },
  (command, requestedShell) => getShellCommand(command, requestedShell, "win32", {}, lookup([])),
);
assert.equal(uninstalled.tool_call_id, "uninstalled");
assertSelectionError(uninstalled.content as string, "not_found", "dependency_error");

const failureCommand = process.platform === "win32" ? "exit 17" : "exit 17";
const failure = JSON.parse((await executeShellToolCall(call(failureCommand, "nonzero"), { repositoryPath: workdir })).content as string) as {
  metadata: { exitCode: number };
};
assert.equal(failure.metadata.exitCode, 17, "A failed command must not be retried in another shell");

const script = fileURLToPath(new URL("../src/_runtime/tool_host_operation.public.js", import.meta.url));
const response = await new Promise<string>((done, fail) => {
  const child = spawn(process.execPath, [script], { cwd: workdir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const chunks: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  child.once("error", fail);
  child.once("close", (code) => code === 0 ? done(Buffer.concat(chunks).toString("utf8")) : fail(new Error(`worker exit=${code}: ${Buffer.concat(errors).toString("utf8")}`)));
  child.stdin.end(JSON.stringify({
    version: 1, tool: "Shell", toolCall: call("echo worker-ok", "worker"),
    context: { repositoryPath: workdir }, readFiles: [],
  }));
});
const parsed = JSON.parse(response) as { ok: boolean; result: { role: string; content: string } };
assert.equal(parsed.ok, true);
assert.equal(parsed.result.role, "tool");
assert.match((JSON.parse(parsed.result.content as string) as { output: string }).output, /worker-ok/);

const unavailableResponse = await new Promise<string>((done, fail) => {
  const child = spawn(process.execPath, [script], {
    cwd: workdir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.once("error", fail);
  child.once("close", (code) => code === 0 ? done(Buffer.concat(chunks).toString("utf8")) : fail(new Error(`worker exit=${code}`)));
  child.stdin.end(JSON.stringify({
    version: 1, tool: "Shell",
    toolCall: call("echo must-not-run", "missing-worker", wrongPlatformShell),
    context: { repositoryPath: workdir }, readFiles: [],
  }));
});
const workerFailure = JSON.parse(unavailableResponse) as { ok: boolean; result: { role: string; tool_call_id: string; content: string } };
assert.equal(workerFailure.ok, true, "Worker must send the shell error as role=tool, not as a worker crash");
assert.equal(workerFailure.result.tool_call_id, "missing-worker");
assertSelectionError(workerFailure.result.content, "unsupported_platform", "validation_error");

console.log("Shell auto/explicit selection, missing/unsupported error results and worker integration passed");
