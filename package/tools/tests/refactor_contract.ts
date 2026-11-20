import assert from "node:assert/strict";
import { resolve } from "node:path";

import { runOpenAITypeScriptTool } from "../src/_shared/openai_typescript_tool.js";
import { isHHError, toolError } from "../src/_shared/tool_error.shared_leaf.js";
import type { OpenAIFunctionToolCall } from "../src/_shared/openai_executable_tool.js";
import { executeWebToolCall } from "../src/_runtime/tool_host_operation.web.support_public.js";
import { mergeResults } from "../src/web/merge.js";
import type { WebSearchResult } from "../src/web/types.js";
import { ToolRegistry } from "../src/registry/index.js";
import { requireShellDirectory } from "../src/shell/workdir.js";
import { executeWebfetchToolCall } from "../src/_runtime/tool_host_operation.webfetch.support_public.js";

function call(name: string, id: string, args: Record<string, unknown>): OpenAIFunctionToolCall {
  return { type: "function", id, function: { name, arguments: args } };
}

const lowLevel = Object.assign(new Error("native failure"), {
  code: "EACCES", errno: -13, syscall: "open", path: "restricted.txt",
});
const wrapped = toolError(new Error("Failed to open file", { cause: lowLevel }), "read", "execute_tool");
assert.equal(isHHError(wrapped), true);
assert.deepEqual(Object.keys(wrapped).sort(), ["causes", "data", "message", "operation", "source", "type"]);
assert.equal(wrapped.causes.length, 1);
assert.ok(wrapped.causes[0]);
assert.equal((wrapped.causes[0].data[0] as Record<string, unknown>).code, "EACCES");
assert.equal((wrapped.causes[0].data[0] as Record<string, unknown>).path, "restricted.txt");
assert.deepEqual(JSON.parse(JSON.stringify(wrapped)), wrapped, "Native cause survives JSON IPC roundtrip");

// The real worker must forward native failure facts, not stringify them into source_error.
const nonexistent = resolve(process.cwd(), "__hh_tools_missing_refactor_test__");
const result = await runOpenAITypeScriptTool({ toolHostUrl: new URL("../src/_runtime/tool_host_operation.public.js", import.meta.url),
  toolName: "glob",
  toolCall: call("glob", "child-stat-error", { path: nonexistent, pattern: "**/*" }),
  context: { repositoryPath: process.cwd(), conversationId: "test-refactor-boundary" },
});
assert.equal(result.tool_call_id, "child-stat-error");
const payload = JSON.parse(result.content as string) as {
  version: number; tool: string; call_id: string; ok: boolean;
  error: { source: string; operation: string; type: string; data: Array<Record<string, unknown>>; causes: unknown[] };
};
assert.equal(payload.version, 1);
assert.equal(payload.call_id, "child-stat-error");
assert.equal(payload.ok, false);
assert.equal(payload.error.source, "glob");
assert.equal(payload.error.operation, "execute_tool");
assert.equal(payload.error.type, "system_error");
assert.equal(payload.error.data[0]?.code, "ENOENT");
assert.equal(payload.error.data[0]?.path, nonexistent);
assert.ok(Array.isArray(payload.error.causes));

// A leaf owns the explicit Shell workdir check. The public tool can forward
// the exact validation HHError while the worker keeps native stat failures.
await assert.rejects(
  requireShellDirectory(resolve(process.cwd(), "package.json")),
  (error: unknown) => {
    assert.equal(isHHError(error), true);
    assert.equal((error as { operation: string }).operation, "validate_workdir");
    return true;
  },
);
await assert.rejects(
  requireShellDirectory(nonexistent),
  (error: unknown) => {
    const native = toolError(error, "Shell", "validate_workdir");
    assert.equal(native.type, "system_error");
    assert.equal((native.data[0] as Record<string, unknown>).code, "ENOENT");
    return true;
  },
);

// Registry is the sole owner of its registrations. A stale disposer cannot
// remove another registration; unknown tools follow the unified error schema.
const registry = new ToolRegistry();
const unsupported = JSON.parse((await registry.execute(
  call("missing", "unknown-registry-call", {}),
  { repositoryPath: process.cwd() },
)).content as string) as { ok: boolean; error: unknown };
assert.equal(unsupported.ok, false);
assert.ok(isHHError(unsupported.error));
assert.equal(unsupported.error.type, "unsupported_tool");
const definition = {
  type: "function" as const,
  function: { name: "example", description: "Local test tool", parameters: {} },
};
const unregister = registry.register({
  definition,
  execute: async (request) => ({ role: "tool", tool_call_id: request.id, content: "done" }),
});
assert.equal(registry.definitions().length, 1);
const copies = registry.definitions();
copies[0]!.function.name = "mutated";
assert.equal(registry.definitions()[0]?.function.name, "example");
assert.throws(
  () => registry.register({ definition, execute: async (request) =>
    ({ role: "tool", tool_call_id: request.id, content: "different" }) }),
  (error: unknown) => isHHError(error) && error.type === "duplicate_registration",
);
assert.equal((await registry.execute(call("example", "one", {}),
  { repositoryPath: process.cwd() })).content, "done");
unregister();
unregister();
assert.equal(registry.definitions().length, 0);

// Result-merging leaf has no networking, retry or tool-envelope responsibility.
const first: WebSearchResult = { title: "One", url: "https://example.com/path?utm_source=test", snippet: "", engine: "bing" };
const same: WebSearchResult = { title: "One", url: "https://example.com/path", snippet: "", engine: "duckduckgo" };
const second: WebSearchResult = { title: "Two", url: "https://another.example/", snippet: "", engine: "duckduckgo" };
assert.deepEqual(mergeResults([[first], [same, second]], 10), [first, second]);

// A requested auto search may query several engines; *all* independent failures
// remain in AggregateError.errors instead of being concatenated and discarded.
const originalFetch = globalThis.fetch;
const calls: string[] = [];
globalThis.fetch = async (input) => {
  calls.push(String(input));
  throw new Error("network unavailable", { cause: lowLevel });
};
try {
  await assert.rejects(
    executeWebToolCall(call("web", "multi-error", { action: "search", query: "test", engine: "auto" }),
      { repositoryPath: process.cwd() }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 3);
      const tree = toolError(error, "web", "search");
      assert.equal(tree.causes.length, 3);
      assert.equal(tree.causes[0]?.causes[0]?.causes[0]?.message, "native failure");
      return true;
    },
  );
  assert.equal(calls.length, 3);
} finally {
  globalThis.fetch = originalFetch;
}

// Success paths exercise the revised Public -> HTTP leaf -> parser leaf graph,
// without making live network requests.
const visited: string[] = [];
globalThis.fetch = async (input) => {
  const url = String(input);
  visited.push(url);
  if (url.includes("bing.com/search")) {
    return new Response(
      '<html><li class="b_algo"><h2><a href="https://example.com/">A result</a></h2>' +
        '<div class="b_caption"><p>A snippet</p></div></li></html>',
      { status: 200, headers: { "content-type": "text/html" } },
    );
  }
  return new Response(
    '<html><head><title>Article title</title></head><body><article>' +
      '<h1>Heading</h1><p>Hello world</p></article></body></html>',
    { status: 200, headers: { "content-type": "text/html" } },
  );
};
try {
  const searched = JSON.parse((await executeWebToolCall(
    call("web", "search-success", { action: "search", query: "example", engine: "bing" }),
    { repositoryPath: process.cwd() },
  )).content as string) as { action: string; results: Array<{ title: string; url: string }> };
  assert.equal(searched.action, "search");
  assert.deepEqual(searched.results, [{ title: "A result", url: "https://example.com/" ,
    snippet: "A snippet", engine: "bing" }]);
  const fetched = JSON.parse((await executeWebToolCall(
    call("web", "fetch-success", { action: "fetch", url: "https://example.com/article", format: "text" }),
    { repositoryPath: process.cwd() },
  )).content as string) as { action: string; title: string; content: string; mime: string };
  assert.equal(fetched.action, "fetch");
  assert.equal(fetched.title, "Article title");
  assert.match(fetched.content, /Hello world/);
  assert.equal(fetched.mime, "text/html");
  assert.equal(visited.length, 2);
} finally {
  globalThis.fetch = originalFetch;
}

// Webfetch's Public operation now owns formatting selection and composes its
// independent HTTP and HTML leaves without changing response envelopes.
const webfetchPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.endsWith("/large")) {
    return new Response("ignored", {
      headers: { "content-length": String(5 * 1024 * 1024 + 1) },
    });
  }
  if (url.endsWith(".png")) {
    return new Response(webfetchPng, {
      headers: { "content-type": "image/png" },
    });
  }
  return new Response("<html><h1>Hello</h1><p>World</p></html>", {
    headers: { "content-type": "text/html" },
  });
};
try {
  const markdown = JSON.parse((await executeWebfetchToolCall(
    call("webfetch", "legacy-markdown", { url: "https://example.com/article" }),
    { repositoryPath: process.cwd() },
  )).content as string) as { output: string; metadata: { mime: string } };
  assert.match(markdown.output, /# Hello/);
  assert.equal(markdown.metadata.mime, "text/html");

  const image = (await executeWebfetchToolCall(
    call("webfetch", "image-result", { url: "https://example.com/a.png" }),
    { repositoryPath: process.cwd() },
  )).content;
  assert.ok(Array.isArray(image), "Fetched PNG must be provider-visible image parts");
  if (!Array.isArray(image)) throw new Error("Webfetch image result lost its media content");
  assert.equal(image[0]?.type, "input_text");
  assert.equal(image[1]?.type, "input_image");
  if (image[0]?.type !== "input_text" || image[1]?.type !== "input_image")
    throw new Error("Webfetch image result has unexpected content parts");
  assert.deepEqual(JSON.parse(image[0].text), {
    url: "https://example.com/a.png", mime_type: "image/png", width: 1, height: 1,
  });
  assert.equal(image[1].image_url, "data:image/png;base64," + webfetchPng.toString("base64"));
  await assert.rejects(
    executeWebfetchToolCall(
      call("webfetch", "large-response", { url: "https://example.com/large" }),
      { repositoryPath: process.cwd() },
    ),
    /Response too large/,
  );
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Refactor contract: native causes, IPC, web leaf composition and independent failures passed");
