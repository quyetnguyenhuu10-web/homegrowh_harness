import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  processFailure,
  type ProcessRunResult,
} from "../src/_runtime/process_runner.shared_leaf.js";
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
  [resolve(sourceRoot, "_runtime", "process_runner.shared_leaf.ts")],
  "Only the shared process runner may import node:child_process",
);

const editFilePublic = await readFile(
  resolve(sourceRoot, "edit_file", "edit_file.public.ts"),
  "utf8",
);
assert.match(
  editFilePublic,
  /runOpenAIExecutableTool/,
  "edit_file must execute through the executable adapter",
);

const todowritePublic = await readFile(
  resolve(sourceRoot, "todowrite", "todowrite.public.ts"),
  "utf8",
);
assert.match(
  todowritePublic,
  /runOpenAITypeScriptTool/,
  "todowrite must execute through the TypeScript process adapter",
);

const toolHost = await readFile(
  resolve(sourceRoot, "_runtime", "tool_host_operation.public.ts"),
  "utf8",
);
assert.match(
  toolHost,
  /runToolHost\(\)/,
  "The actual Public child-process entry must invoke its owned operation",
);
const publicToolHost = toolHost;
assert.match(
  publicToolHost,
  /todowrite.*todowrite\/logic\.js/s,
  "Public tool-host operation must load todowrite logic inside the child process",
);
assert.match(publicToolHost, /Shell.*tool_host_operation\.shell\.support_public\.js/s, "Shell must execute inside the child process");
assert.doesNotMatch(toolHost, /from ["']\.\/tool_host_operation\.public\.js["']/,
  "Executable must not depend on a sibling Public implementation");
const toolHostManifest = JSON.parse(await readFile(
  resolve(sourceRoot, "_runtime", "tool_host_executable.json"), "utf8",
)) as unknown;
assert.deepEqual(toolHostManifest, {
  protocol: 1, runtime: "node", entry: "./tool_host_operation.public.js",
}, "All built-in tool Public owners use the same deployable process entry");
assert.equal((await readdir(resolve(sourceRoot, "_runtime"))).includes("tool_host.ts"), false,
  "The old leaf-to-Public executable wrapper must not be rebuilt");
