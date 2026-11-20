import assert from "node:assert/strict";
import { resolve } from "node:path";

import {
  runOpenAIExecutableTool,
  type OpenAIFunctionToolCall,
} from "../src/_shared/openai_executable_tool.js";
import { executeEditFileToolCall } from "../src/edit_file/index.js";
import { edit_file } from "../src/index.js";
import { createDefaultToolRegistry } from "../src/registry/index.js";

const workdir = resolve(process.cwd());
const toolCall: OpenAIFunctionToolCall = {
  id: "call-argv",
  type: "function",
  function: { name: "edit_file", arguments: [{ path: "one" }, { path: "two" }] },
};
const editRequests = [
  { path: "one", old_content: "before 1", new_content: "after 1" },
  { path: "one", old_content: "after 1", new_content: "final 1" },
  { path: "two", old_content: "before 2", new_content: "after 2" },
];
const batchToolCall: OpenAIFunctionToolCall = {
  id: "call-batch", type: "function",
  function: { name: "edit_file", arguments: { edits: editRequests } },
};

// The child sees the native protocol on stdin, argv prefix followed by exactly
// one final --toolcall-stdin, and returns a nested HHError without translation.
const fixture = `
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  const error = {
    source: "fixture", operation: "edit", type: "system_error", message: "native error",
    data: [{ code: 5 }], causes: [{ source: "kernel", operation: "open", type: "system_error",
      message: "access denied", data: [{ code: 5, category: "win32" }], causes: [] }],
  };
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), envelope: JSON.parse(input), error }));
});
`;
const error = {
  source: "fixture", operation: "edit", type: "system_error", message: "native error",
  data: [{ code: 5 }], causes: [{ source: "kernel", operation: "open", type: "system_error",
    message: "access denied", data: [{ code: 5, category: "win32" }], causes: [] }],
};

function parsed(content: string): {
  argv: string[];
  envelope: { version: number; tool: string; call_id: string; arguments: { requests: unknown[] } };
  error: typeof error;
} {
  return JSON.parse(content) as ReturnType<typeof parsed>;
}

const generic = await runOpenAIExecutableTool({
  toolName: "edit_file",
  executableRelativePath: "unused-standalone-executable",
  executableCommand: {
    path: process.execPath,
    arguments: ["-e", fixture, "--", "edit_file", "--toolcall-stdin", "--toolcall-stdin"],
  },
  moduleUrl: import.meta.url,
  toolCall,
  context: { repositoryPath: workdir },
});
assert.equal(generic.tool_call_id, toolCall.id);
const genericResult = parsed(generic.content as string);
assert.deepEqual(genericResult.argv, ["edit_file", "--toolcall-stdin"]);
assert.deepEqual(genericResult.envelope, {
  version: 1,
  tool: "edit_file",
  call_id: toolCall.id,
  arguments: { requests: [{ path: "one" }, { path: "two" }] },
});
assert.deepEqual(genericResult.error, error);

// The shared executable adapter also accepts the unified shell_tool command.
const shell = await runOpenAIExecutableTool({
  toolName: "shell_tool",
  executableRelativePath: "unused-shell-executable",
  executableCommand: {
    path: process.execPath,
    arguments: ["-e", fixture, "--", "shell_tool"],
  },
  moduleUrl: import.meta.url,
  toolCall: {
    id: "shell-argv",
    type: "function",
    function: { name: "shell_tool", arguments: { command: "echo test" } },
  },
  context: { repositoryPath: workdir },
});
assert.equal(shell.tool_call_id, "shell-argv");
assert.deepEqual(parsed(shell.content as string).argv, ["shell_tool", "--toolcall-stdin"]);
assert.equal(parsed(shell.content as string).envelope.call_id, "shell-argv");
assert.equal(parsed(shell.content as string).envelope.tool, "shell_tool");

// Native command mappings override the legacy edit_file command when both exist.
const configured = await executeEditFileToolCall(batchToolCall, {
  repositoryPath: workdir,
  nativeTools: {
    edit_file: { path: process.execPath, arguments: ["-e", fixture, "--", "edit_file"] },
  },
  editFileExecutable: "missing-legacy-executable",
});
assert.deepEqual(parsed(configured.content as string).argv, ["edit_file", "--toolcall-stdin"]);
assert.equal(configured.tool_call_id, batchToolCall.id);
assert.deepEqual(parsed(configured.content as string).envelope.arguments.requests, editRequests);

// The standalone tool, package Public API and registry must enforce the same
// native edit contract and forward the exact ordered batch to the executable.
const nativeContext = {
  repositoryPath: workdir,
  nativeTools: {
    edit_file: { path: process.execPath, arguments: ["-e", fixture, "--", "edit_file"] },
  },
};
const registry = createDefaultToolRegistry();
for (const execute of [
  (call: OpenAIFunctionToolCall) => edit_file(call, nativeContext),
  (call: OpenAIFunctionToolCall) => registry.execute(call, nativeContext),
]) {
  const executed = await execute(batchToolCall);
  assert.deepEqual(parsed(executed.content as string).envelope.arguments.requests, editRequests);
  assert.equal(executed.tool_call_id, batchToolCall.id);
  const invalidCall = { ...batchToolCall, function: { ...batchToolCall.function, arguments: { edits: [] } } };
  const rejected = await execute(invalidCall);
  assert.equal(
    (JSON.parse(rejected.content as string) as { error: { code: string } }).error.code,
    "invalid_arguments",
  );
}

const one = await executeEditFileToolCall({ ...batchToolCall,
  function: { ...batchToolCall.function, arguments: { edits: [editRequests[0]] } },
}, { repositoryPath: workdir, nativeTools: {
  edit_file: { path: process.execPath, arguments: ["-e", fixture, "--", "edit_file"] },
} });
assert.deepEqual(parsed(one.content as string).envelope.arguments.requests, [editRequests[0]]);

for (const argumentsValue of [
  editRequests[0], editRequests, { edits: [] },
  { edits: [{ ...editRequests[0], new_content: 4 }] },
  { edits: [editRequests[0]], path: "old shape" },
]) {
  const rejected = await executeEditFileToolCall({ ...batchToolCall,
    function: { ...batchToolCall.function, arguments: argumentsValue as OpenAIFunctionToolCall["function"]["arguments"] },
  }, { repositoryPath: workdir });
  assert.equal((JSON.parse(rejected.content as string) as { error: { code: string } }).error.code,
    "invalid_arguments");
}

// Path-only remains a valid command: no prefix is prepended to the marker.
// Node rejects the marker as a CLI option, proving this configured executable
// was started and the native tool's existing error envelope was retained.
const pathOnly = await executeEditFileToolCall(batchToolCall, {
  repositoryPath: workdir,
  editFileExecutable: process.execPath,
});
const pathOnlyPayload = JSON.parse(pathOnly.content as string) as {
  call_id: string;
  error: { code: string };
};
assert.equal(pathOnly.tool_call_id, batchToolCall.id);
assert.equal(pathOnlyPayload.call_id, batchToolCall.id);
assert.equal(pathOnlyPayload.error.code, "invalid_executable_output");

const legacy = await executeEditFileToolCall(batchToolCall, {
  repositoryPath: workdir,
  editFileExecutable: { path: process.execPath, arguments: ["-e", fixture, "--", "edit_file"] },
});
assert.deepEqual(parsed(legacy.content as string).argv, ["edit_file", "--toolcall-stdin"]);

const badConfiguration = await executeEditFileToolCall(batchToolCall, {
  repositoryPath: workdir,
  editFileExecutable: { path: "", arguments: [] },
});
assert.equal(badConfiguration.tool_call_id, batchToolCall.id);
assert.equal(
  (JSON.parse(badConfiguration.content as string) as { error: { code: string } }).error.code,
  "invalid_executable_configuration",
);
