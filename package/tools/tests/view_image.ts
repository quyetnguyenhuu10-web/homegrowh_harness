import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { inspectImage } from "../src/image_asset/inspect.js";
import { isPublicIPv4, requirePublicHttpsUrl } from "../src/image_asset/fetch_remote.js";
import { executeViewImageToolCall } from "../src/_runtime/tool_host_operation.view_image.support_public.js";
import { runOpenAITypeScriptTool } from "../src/_shared/openai_typescript_tool.js";
import { decodeToolHostResponse } from "../src/_shared/tool_host_response.js";
import { createDefaultToolRegistry } from "../src/registry/index.js";
import { isHHError } from "../src/_shared/tool_error.shared_leaf.js";
import type { OpenAIFunctionToolCall } from "../src/_shared/openai_executable_tool.js";

function call(args: Record<string, unknown>): OpenAIFunctionToolCall {
  return { id: "image-test", type: "function", function: { name: "view_image", arguments: args } };
}

// Genuine 1x1 PNG. Persist image bytes in the ordinary tool result, not a file.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const hash = createHash("sha256").update(png).digest("hex");
const metadata = { images: [
  { index: 0, path: "source/image.png", mime_type: "image/png", width: 1, height: 1 },
] };
const expectedContent = [
  { type: "input_text", text: JSON.stringify(metadata) },
  { type: "input_image", image_url: "data:image/png;base64," + png.toString("base64") },
];
const hostResult = { ok: true, result: { role: "tool", tool_call_id: "image-test", content: expectedContent },
  readFiles: ["source/image.png"] };
assert.deepEqual(decodeToolHostResponse(JSON.stringify(hostResult), "image-test"), hostResult);
assert.deepEqual(decodeToolHostResponse(JSON.stringify({
  ...hostResult, result: { ...hostResult.result, content: "ordinary tool text" },
}), "image-test"), { ...hostResult, result: { ...hostResult.result, content: "ordinary tool text" } });
for (const badContent of [
  [{ type: "input_image", image_url: 10 }],
  [{ type: "input_image", image_url: "not-an-image" }],
  [{ type: "input_text", text: null }],
  [{ type: "other", text: "invalid" }],
  [null],
  [],
  {},
]) {
  assert.throws(() => decodeToolHostResponse(JSON.stringify({
    ...hostResult, result: { ...hostResult.result, content: badContent },
  }), "image-test"), /Tool host result correlation mismatch/);
}
assert.throws(() => decodeToolHostResponse(JSON.stringify({
  ...hostResult, result: { ...hostResult.result, tool_call_id: "different-call" },
}), "image-test"), /Tool host result correlation mismatch/);
assert.throws(() => decodeToolHostResponse(JSON.stringify({
  ...hostResult, readFiles: [123],
}), "image-test"), /Invalid tool host success response/);
assert.deepEqual(inspectImage(png), {
  mimeType: "image/png", extension: "png", width: 1, height: 1,
});
assert.throws(() => inspectImage(png, "image/jpeg"), (error: unknown) => isHHError(error) && error.type === "validation_error");
assert.throws(() => inspectImage(Buffer.from("just some text")), (error: unknown) => isHHError(error) && error.type === "validation_error");
assert.throws(() => inspectImage(Buffer.alloc(10 * 1024 * 1024 + 1)), (error: unknown) => isHHError(error) && error.type === "validation_error");
const hugePng = Buffer.from(png);
hugePng.writeUInt32BE(12000, 16);
assert.throws(() => inspectImage(hugePng), (error: unknown) => isHHError(error) && error.type === "validation_error");

for (const address of ["0.0.0.0", "10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.1.1",
  "192.168.1.1", "100.64.1.1", "198.19.0.1", "192.0.2.1", "203.0.113.5", "224.0.0.1", "::1"]) {
  assert.equal(isPublicIPv4(address), false, address);
}
assert.equal(isPublicIPv4("1.1.1.1"), true);
for (const address of ["http://example.com/a.png", "https://localhost/a.png", "https://127.0.0.1/a.png",
  "https://169.254.169.254/latest/meta-data/", "https://[::1]/a.png", "https://example.com:8443/a.png",
  "https://user:password@example.com/a.png"]) {
  assert.throws(() => requirePublicHttpsUrl(address), (error: unknown) => isHHError(error) && error.type === "validation_error", address);
}
assert.equal(requirePublicHttpsUrl("https://example.com/a.png").protocol, "https:");

const workspace = await mkdtemp(join(process.cwd(), ".hh-image-test-"));
try {
  await mkdir(join(workspace, "source"));
  await writeFile(join(workspace, "source", "image.png"), png);
  const direct = await executeViewImageToolCall(call({ images: [{ path: "source/image.png" }] }), { repositoryPath: workspace });
  assert.equal(direct.tool_call_id, "image-test");
  assert.deepEqual(direct.content, expectedContent);
  assert.ok(!JSON.stringify(direct.content[0]).includes(png.toString("base64")),
    "Image bytes must appear only in input_image");
  assert.equal(Buffer.from(((direct.content as typeof expectedContent)[1] as {image_url:string}).image_url.split(",")[1]!, "base64").equals(png), true);
  const duplicates = await Promise.all(Array.from({ length: 4 }, () =>
    executeViewImageToolCall(call({ images: [{ path: "source/image.png" }] }), { repositoryPath: workspace })));
  assert.deepEqual(duplicates.map(result => result.content),
    [expectedContent, expectedContent, expectedContent, expectedContent]);
  const absolutePath = resolve(workspace, "source", "image.png");
  const absolute = await executeViewImageToolCall(
    call({ images: [{ path: absolutePath }] }), { repositoryPath: workspace });
  assert.deepEqual(absolute.content, [
    { type: "input_text", text: JSON.stringify({ images: [{ ...metadata.images[0], path: absolutePath }] }) },
    expectedContent[1],
  ]);

  const multi = await executeViewImageToolCall(call({ images: [
    { path: "source/image.png" }, { path: absolutePath }, { path: "source/image.png" },
  ] }), { repositoryPath: workspace });
  assert.equal(multi.content.length, 4, "One metadata part plus each image in order");
  assert.deepEqual(JSON.parse((multi.content[0] as {text: string}).text), { images: [
    metadata.images[0], { ...metadata.images[0], index: 1, path: absolutePath },
    { ...metadata.images[0], index: 2 },
  ] });
  assert.deepEqual(multi.content.slice(1), [expectedContent[1], expectedContent[1], expectedContent[1]]);

  const hundred = await executeViewImageToolCall(call({
    images: Array.from({ length: 100 }, () => ({ path: "source/image.png" })),
  }), { repositoryPath: workspace });
  assert.equal(hundred.content.length, 101);
  assert.equal(JSON.parse((hundred.content[0] as {text: string}).text).images.length, 100);

  const inChild = await runOpenAITypeScriptTool({ toolHostUrl: new URL("../src/_runtime/tool_host_operation.public.js", import.meta.url),
    toolName: "view_image", toolCall: call({ images: [{ path: "source/image.png" }] }),
    context: { repositoryPath: workspace },
  });
  assert.deepEqual(inChild.content, expectedContent);

  const registry = createDefaultToolRegistry();
  assert.equal(registry.definitions().filter((def) => def.function.name === "view_image").length, 1);
  const schema = registry.definitions().find((def) => def.function.name === "view_image")?.function.parameters;
  assert.deepEqual(schema?.required, ["images"]);
  assert.equal((schema?.properties as Record<string, { maxItems?: number }> | undefined)?.images?.maxItems, 100);

  for (const args of [{}, { path: "source/image.png" }, { image: { path: "source/image.png" } },
    { images: [] }, { images: Array.from({ length: 101 }, () => ({ path: "source/image.png" })) },
    { images: [{ path: "source/image.png", url: "https://example.com/a.png" }] },
    { images: [{ path: "" }] }, { images: ["source/image.png"] },
    { images: [{ url: "https://127.0.0.1/a.png" }] }]) {
    await assert.rejects(() => executeViewImageToolCall(call(args), { repositoryPath: workspace }),
      (error: unknown) => isHHError(error) && (error.type === "validation_error"
        || error.causes.some(cause => cause.type === "validation_error")));
  }

  await assert.rejects(() => executeViewImageToolCall(call({ images: [
    { path: "source/image.png" }, { path: "missing.png" },
  ] }), { repositoryPath: workspace }), (error: unknown) =>
    isHHError(error) && error.source === "view_image"
    && (error.data[0] as { index?: number } | undefined)?.index === 1
    && error.message.length > 0);

  const failedChild = await runOpenAITypeScriptTool({ toolHostUrl: new URL("../src/_runtime/tool_host_operation.public.js", import.meta.url),
    toolName: "view_image", toolCall: call({ images: [{ url: "https://127.0.0.1/a.png" }] }),
    context: { repositoryPath: workspace },
  });
  assert.equal(typeof failedChild.content, "string");
  const errorPayload = JSON.parse(failedChild.content as string);
  assert.equal(errorPayload.ok, false);
  assert.equal(errorPayload.error.type, "validation_error");
  assert.deepEqual(Object.keys(errorPayload.error).sort(), ["causes", "data", "message", "operation", "source", "type"]);

  await rm(join(workspace, "source", "image.png"));
  assert.deepEqual(direct.content, expectedContent);
  await assert.rejects(() => readFile(join(workspace, ".homegrowh", "assets", `${hash}.png`)),
    (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT");
} finally {
  await rm(workspace, { recursive: true, force: true });
}

console.log("view_image: in-row Base64 snapshot without disk assets, URL validation and IPC passed");
