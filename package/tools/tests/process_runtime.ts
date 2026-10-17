import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  processFailure,
  type ProcessRunResult,
} from "../src/_runtime/process_runner.js";
import {
  errorPayload,
  toolResult,
} from "../src/_shared/openai_executable_tool.js";

const timeoutResult: ProcessRunResult = {
  code: 1460,
  stdout: "",
  stderr: "",
  timedOut: true,
  terminated: true,
};

const failure = processFailure(timeoutResult);
assert.ok(failure);
assert.equal(failure.code, "process_timeout");

const message = toolResult(
  "call-timeout",
  errorPayload("read", "call-timeout", failure.code, failure.message),
);
const content = JSON.parse(message.content as string) as {
  ok: boolean;
  error: {
    code: string;
  };
};

assert.equal(content.ok, false);
assert.equal(content.error.code, "process_timeout");

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sourceRoot = join(packageRoot, "src");
const childProcessImports: string[] = [];

async function inspectDirectory(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await inspectDirectory(path);
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const source = await readFile(path, "utf8");
    if (source.includes('"node:child_process"') || source.includes("'node:child_process'")) {
      childProcessImports.push(path);
    }
  }
}

await inspectDirectory(sourceRoot);
assert.deepEqual(
  childProcessImports.map((path) => resolve(path)),
  [resolve(sourceRoot, "_runtime", "process_runner.ts")],
  "Only process_runner.ts may import node:child_process",
);

const editFileIndex = await readFile(
  resolve(sourceRoot, "edit_file", "index.ts"),
  "utf8",
);
assert.match(
  editFileIndex,
  /runOpenAIExecutableTool/,
  "edit_file must execute through the executable adapter",
);

const todowriteIndex = await readFile(
  resolve(sourceRoot, "todowrite", "index.ts"),
  "utf8",
);
assert.match(
  todowriteIndex,
  /runOpenAITypeScriptTool/,
  "todowrite must execute through the TypeScript process adapter",
);

const toolHost = await readFile(
  resolve(sourceRoot, "_runtime", "tool_host.ts"),
  "utf8",
);
assert.match(
  toolHost,
  /todowrite.*todowrite\/logic\.js/s,
  "tool_host must load todowrite logic inside the child process",
);
assert.match(toolHost, /Shell.*shell\/logic\.js/s, "Shell must execute inside the child process");
