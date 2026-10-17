import assert from "node:assert/strict";
import { TERMINAL_TOOL_NAMES } from "../src/terminal/index.js";
import { toolDefinition } from "../src/tool_definitions.js";

const publicImport = "@hh/tools";
const tools = await import(publicImport);

assert.deepEqual(
  Object.keys(tools).sort(),
  [
    "Shell",
    "TerminalKill",
    "TerminalList",
    "TerminalManager",
    "TerminalRun",
    "TerminalWrite",
    "edit_file",
    "glob",
    "grep",
    "read",
    "todowrite",
    "view_image",
    "web",
    "write",
  ],
);

assert.equal(tools.read.definition.function.name, "read");
assert.equal(tools.view_image.definition.function.name, "view_image");
assert.equal(tools.write.definition.function.name, "write");
assert.equal(tools.edit_file.definition.function.name, "edit_file");
assert.equal(tools.Shell.definition.function.name, "Shell");
assert.equal(tools.TerminalRun.definition.function.name, "TerminalRun");
assert.equal("TerminalRead" in tools, false);
assert.deepEqual(tools.TerminalRun.definition.function.parameters.required, ["command"]);
assert.deepEqual(tools.TerminalWrite.definition.function.parameters.required, ["terminalId", "command"]);
assert.deepEqual(tools.TerminalManager.definition.function.parameters.required, ["terminalId"]);
const terminalNames: readonly string[] = TERMINAL_TOOL_NAMES;
assert.equal(terminalNames.includes("TerminalRead"), false);
assert.throws(() => toolDefinition("TerminalRead"), /Tool definition not found/);
assert.equal(tools.TerminalRun.definition.function.parameters.properties.stopBefore, undefined);
assert.equal(tools.TerminalWrite.definition.function.parameters.properties.stopBefore?.type, "boolean");
assert.equal(tools.TerminalWrite.definition.function.strict, false);
assert.equal("TerminalClose" in tools, false);
assert.equal(terminalNames.includes("TerminalClose"), false);
assert.throws(() => toolDefinition("TerminalClose"), /Tool definition not found/);
assert.equal(tools.TerminalList.definition.function.name, "TerminalList");
assert.deepEqual(tools.TerminalList.definition.function.parameters.required, []);
assert.deepEqual(tools.TerminalList.definition.function.parameters.properties, {});
const standalone = JSON.parse((await tools.TerminalRun({
  id: "terminal-standalone", type: "function",
  function: { name: "TerminalRun", arguments: { command: "echo ready" } },
}, { repositoryPath: process.cwd() })).content) as {
  ok: boolean;
  error: { source: string; type: string; data: unknown[]; causes: unknown[] };
};
assert.equal(standalone.ok, false);
assert.equal(standalone.error.source, "TerminalRun");
assert.equal(standalone.error.type, "missing_session");
assert.deepEqual(standalone.error.data, []);
assert.deepEqual(standalone.error.causes, []);

const privateImport = "@hh/tools/registry";

await assert.rejects(
  import(privateImport),
  (error: unknown) =>
    error instanceof Error &&
    "code" in error &&
    error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
);
