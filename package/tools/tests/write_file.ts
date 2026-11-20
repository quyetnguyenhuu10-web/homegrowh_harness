import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { executeWriteFileToolCall, writeFileToolDefinition } from "../src/write_file/index.js";
import type { OpenAIFunctionToolCall } from "../src/_shared/tool_types.js";

const schema = writeFileToolDefinition.function.parameters as {
  required: string[];
  properties: { writes: { items: { required: string[] } } };
};
assert.deepEqual(schema.required, ["writes"]);
assert.deepEqual(Object.keys(schema.properties), ["writes"]);
assert.deepEqual(schema.properties.writes.items.required, ["filePath", "content"]);

const cwd = resolve(process.cwd());
const directory = await mkdtemp(join(cwd, "write-batch-test-"));
const context = { repositoryPath: cwd, conversationId: "write-batch-regression" };
function call(args: OpenAIFunctionToolCall["function"]["arguments"]): OpenAIFunctionToolCall {
  return { id: "write-batch-call", type: "function", function: { name: "write", arguments: args } };
}
async function run(args: OpenAIFunctionToolCall["function"]["arguments"]) {
  return JSON.parse((await executeWriteFileToolCall(call(args), context)).content as string) as {
    ok?: boolean;
    modelText?: string;
    results?: { filePath: string; ok: boolean; metadata?: { exists: boolean };
      error?: { message: string } }[];
    error?: unknown;
  };
}
try {
  const first = join(directory, "first.txt");
  const second = join(directory, "sub", "second.txt");
  const existing = join(directory, "unread.txt");
  await writeFile(existing, "original");

  // One edit remains a one-element batch, and empty content is valid.
  const single = await run({ writes: [{ filePath: first, content: "" }] });
  assert.equal(single.ok, true);
  assert.equal(single.results?.length, 1);
  assert.equal(await readFile(first, "utf8"), "");
  assert.equal(single.modelText, `<path>${first}</path>\nWrote file successfully.`);

  // Pre-existing files overwrite directly without a read call. A failing
  // entry (directory rather than file) does not stop later writes.
  const partial = await run({ writes: [
    { filePath: first, content: "first" },
    { filePath: existing, content: "OVERWRITTEN WITHOUT READ" },
    { filePath: directory, content: "cannot write to a directory" },
    { filePath: first, content: "final" },
    { filePath: second, content: "line 1\nline 2" },
  ] });
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.results?.map(item => [item.filePath, item.ok]), [
    [first, true], [existing, true], [directory, false], [first, true], [second, true],
  ]);
  assert.match(partial.results![2]!.error!.message, /Path is a directory/);
  assert.equal(await readFile(existing, "utf8"), "OVERWRITTEN WITHOUT READ");
  assert.equal(await readFile(first, "utf8"), "final");
  assert.equal(await readFile(second, "utf8"), "line 1\nline 2");
  assert.match(partial.modelText!, /<error>Path is a directory/);
  assert.equal(partial.modelText!.split("\n\n").length, 5);
  assert(partial.modelText!.indexOf(`<path>${existing}</path>`) <
    partial.modelText!.lastIndexOf(`<path>${first}</path>`));

  // Preserve the old file's line endings without pre-reading through the tool.
  await writeFile(existing, "old\r\ncontent\r\n");
  const authorized = await run({ writes: [{ filePath: existing, content: "new\ncontent\n" }] });
  assert.equal(authorized.ok, true);
  assert.equal(authorized.results?.[0]?.metadata?.exists, true);
  assert.equal(await readFile(existing, "utf8"), "new\r\ncontent\r\n");

  // Reject the old flat schema and malformed entries before any file is touched.
  for (const invalid of [
    { filePath: first, content: "old shape" }, { writes: [] },
    { writes: [{ filePath: first, content: "bad" }], filePath: first },
    { writes: [{ filePath: first, content: 4 }] },
    { writes: [{ filePath: "", content: "bad" }] },
    { writes: [{ filePath: first, content: "bad", extra: true }] },
    { writes: Array.from({ length: 21 }, () => ({ filePath: first, content: "bad" })) },
  ]) {
    const response = await run(invalid);
    assert.equal(response.ok, false, `Invalid call unexpectedly passed: ${JSON.stringify(invalid)}`);
    assert.equal(response.results?.length ?? 0, 0);
  }
  assert.equal(await readFile(first, "utf8"), "final");
} finally {
  await rm(directory, { recursive: true, force: true });
}
