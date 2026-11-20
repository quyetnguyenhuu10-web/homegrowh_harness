import assert from "node:assert/strict";
import { TERMINAL_TOOL_NAMES } from "../src/terminal/index.js";
import { toolDefinition } from "../src/tool_definitions.js";
import { readFileSync } from "node:fs";

const publicImport = "@hh/tools";
const tools = await import(publicImport);

assert.deepEqual(
  Object.keys(tools).sort(),
  [
    "Shell",
    "TerminalInput",
    "TerminalKill",
    "TerminalList",
    "TerminalManager",
    "TerminalRun",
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
const writeParameters = tools.write.definition.function.parameters;
assert.deepEqual(writeParameters.required, ["writes"]);
assert.deepEqual(Object.keys(writeParameters.properties), ["writes"]);
assert.equal(writeParameters.properties.writes.type, "array");
assert.equal(writeParameters.properties.writes.minItems, 1);
assert.equal(writeParameters.properties.writes.maxItems, 20);
assert.deepEqual(writeParameters.properties.writes.items.required, ["filePath", "content"]);
assert.equal(tools.edit_file.definition.function.name, "edit_file");
const editParameters = tools.edit_file.definition.function.parameters;
assert.deepEqual(editParameters.required, ["edits"]);
assert.deepEqual(Object.keys(editParameters.properties), ["edits"]);
assert.equal(editParameters.properties.edits.type, "array");
assert.equal(editParameters.properties.edits.minItems, 1);
assert.deepEqual(editParameters.properties.edits.items.required, ["path", "old_content", "new_content"]);
assert.equal(tools.Shell.definition.function.name, "Shell");
const registered = JSON.parse(readFileSync(new URL("../src/tool_groups/standard.json", import.meta.url), "utf8")) as
  { function: { name: string } }[];
assert(!registered.some(tool => tool.function.name === "Shell"),
  "Shell remains available as an executor but is not registered in standard");
assert.throws(() => toolDefinition("Shell"), /Tool definition not found/);
assert.equal(tools.TerminalRun.definition.function.name, "TerminalRun");
assert.equal("TerminalRead" in tools, false);
assert.deepEqual(tools.TerminalRun.definition.function.parameters.required, ["commands"]);
assert.deepEqual(tools.TerminalRun.definition.function.parameters.properties.commands, {
  type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 32,
  description: tools.TerminalRun.definition.function.parameters.properties.commands.description,
});
assert.equal(tools.TerminalRun.definition.function.parameters.properties.sandbox?.type, "boolean");
assert.match(tools.TerminalRun.definition.function.parameters.properties.sandbox?.description ?? "", /approved by the user/i);
assert.deepEqual(tools.TerminalInput.definition.function.parameters.required, ["terminalId", "text"]);
assert.equal(tools.TerminalInput.definition.function.parameters.properties.text?.minLength, 1);
assert.equal(tools.TerminalInput.definition.function.parameters.properties.text?.maxLength, 65536);
assert.equal(tools.TerminalInput.definition.function.parameters.properties.commandId, undefined);
assert.deepEqual(tools.TerminalManager.definition.function.parameters.required, undefined);
const terminalNames: readonly string[] = TERMINAL_TOOL_NAMES;
assert.equal(terminalNames.includes("TerminalRead"), false);
assert.throws(() => toolDefinition("TerminalRead"), /Tool definition not found/);
assert.equal(tools.TerminalRun.definition.function.parameters.properties.stopBefore, undefined);
assert.equal(tools.TerminalInput.definition.function.parameters.properties.stopBefore, undefined);
const delay = tools.TerminalRun.definition.function.parameters.properties.yield_time_ms;
assert.equal(delay?.type, "integer");
assert.equal(delay?.minimum, 0);
assert.equal(delay?.maximum, 300000);
assert.match(delay?.description ?? "", /pty=false/i,
  "Model-facing yield_time_ms must say that pipes ignore the argument");
assert.match(delay?.description ?? "", /420000/,
  "Model-facing pipe mode must advertise its fixed seven-minute ceiling");
assert.equal(tools.TerminalInput.definition.function.strict, false);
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
