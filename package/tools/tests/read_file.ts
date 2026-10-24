import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { executeReadFileToolCall } from "../src/read_file/index.js";
import { readFileToolDefinition } from "../src/read_file/index.js";
import { readFilesFor } from "../src/_shared/read_state.js";
import type { OpenAIFunctionToolCall } from "../src/_shared/tool_types.js";

const schema = readFileToolDefinition.function.parameters as {
  required: string[];
  properties: Record<string, unknown>;
};
assert.deepEqual(schema.required, ["reads"]);
assert.deepEqual(Object.keys(schema.properties), ["reads"]);

const cwd = resolve(process.cwd());
const directory = await mkdtemp(join(cwd, "read-batch-test-"));
const conversationId = "read-batch-regression";

function call(argumentsValue: OpenAIFunctionToolCall["function"]["arguments"]): OpenAIFunctionToolCall {
  return { id: "read-batch-call", type: "function",
    function: { name: "read", arguments: argumentsValue } };
}

function payload(content: string): Record<string, unknown> {
  return JSON.parse(content) as Record<string, unknown>;
}

try {
  const filePath = join(directory, "alpha.txt");
  const secondPath = join(directory, "beta.txt");
  const missingPath = join(directory, "missing.txt");
  const binaryPath = join(directory, "binary.bin");
  const folder = join(directory, "subdir");
  await writeFile(filePath, "first\nsecond\nthird\n");
  await writeFile(secondPath, "beta\n");
  await writeFile(binaryPath, Buffer.from([0, 1, 2, 3]));
  await mkdir(folder);
  await writeFile(join(folder, "item.txt"), "inside\n");

  const context = { repositoryPath: cwd, conversationId };
  const single = payload((await executeReadFileToolCall(call({
    reads: [{ filePath, offset: 2, limit: 1 }],
  }), context)).content as string);
  assert.equal(single.ok, true);
  const singleResults = single.results as Array<{
    filePath: string; ok: boolean; output: string; metadata: { truncated: boolean };
  }>;
  assert.equal(singleResults.length, 1);
  assert.equal(singleResults[0]?.filePath, filePath);
  assert.match(singleResults[0]!.output, /2: second/);
  assert.doesNotMatch(singleResults[0]!.output, /1: first/);
  assert.equal(singleResults[0]?.metadata.truncated, true);
  assert.equal(single.modelText, singleResults[0]!.output,
    "A one-file batch must have identical plain text to the original read result");

  const mixed = payload((await executeReadFileToolCall(call({ reads: [
    { filePath: secondPath },
    { filePath, offset: 1, limit: 2 },
    { filePath: folder },
    { filePath: missingPath },
    { filePath: binaryPath },
    { filePath, offset: 50 },
  ] }), context)).content as string);
  assert.equal(mixed.ok, false);
  const results = mixed.results as Array<{
    filePath: string; ok: boolean; output?: string; error?: { message: string };
  }>;
  assert.equal(results.length, 6);
  assert.deepEqual(results.map(item => item.filePath),
    [secondPath, filePath, folder, missingPath, binaryPath, filePath]);
  assert.deepEqual(results.map(item => item.ok), [true, true, true, false, false, false]);
  assert.match(results[0]!.output!, /1: beta/);
  assert.match(results[1]!.output!, /2: second/);
  assert.match(results[2]!.output!, /item\.txt/);
  assert.match(results[3]!.error!.message, /ENOENT/);
  assert.match(results[4]!.error!.message, /binary/i);
  assert.match(results[5]!.error!.message, /out of range/);
  const modelText = mixed.modelText as string;
  assert.equal(typeof modelText, "string");
  assert(modelText.indexOf("1: beta") < modelText.indexOf("1: first"));
  assert(modelText.includes(`<path>${missingPath}</path>\n<error>`));
  assert(modelText.includes(`<path>${binaryPath}</path>\n<error>`));
  assert(modelText.includes("\n\n"));
  assert(readFilesFor(conversationId).includes(filePath));
  assert(readFilesFor(conversationId).includes(secondPath));
  assert(!readFilesFor(conversationId).includes(missingPath));
  assert(!readFilesFor(conversationId).includes(binaryPath));

  // A standalone filePath is no longer supported, even for a single read.
  for (const rejected of [
    { filePath },
    { reads: [] },
    { reads: [{ filePath }], filePath },
    { reads: [{ filePath, offset: 0 }] },
    { reads: [{ filePath, limit: -1 }] },
    { reads: [{ filePath, extra: true }] },
    { reads: [{ filePath: "" }] },
    { reads: Array.from({ length: 21 }, () => ({ filePath })) },
  ]) {
    const response = payload((await executeReadFileToolCall(call(rejected), context)).content as string);
    assert.equal(response.ok, false, `Expected invalid arguments to fail: ${JSON.stringify(rejected)}`);
    assert(!("results" in response) ||
      Array.isArray(response.results) && response.results.length === 0,
    "Invalid batch must not execute any entries");
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
