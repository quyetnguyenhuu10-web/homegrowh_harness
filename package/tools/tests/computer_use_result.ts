import assert from "node:assert/strict";

import { computerUseToolResult } from "@hh/tools/computer_use_result";
import { decodeToolHostResponse } from "../src/_shared/tool_host_response.js";
import type { OpenAIFunctionToolCall } from "../src/_shared/tool_types.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);
const call = (kind: string, mode?: string): OpenAIFunctionToolCall => ({
  id: "computer-call-123", type: "function", function: {
    name: "ComputerUse", arguments: { kind, ...(mode && { mode }), target_id: "target-1" },
  },
});
const window = {
  window_id: "w1", title: "Fixture", pid: 100, process_token: "fixture",
  bounds: { x: 0, y: 0, width: 500, height: 400 }, visible: true,
};
const observed = {
  observation_id: "observe-1", target_id: "target-1",
  window, elements: [{ name: "Save" }], truncated: false,
  image: { mime: "image/png" as const, bytes: new Uint8Array(png) },
};

for (const mode of ["screenshot", "both"]) {
  const result = computerUseToolResult(call("observe", mode), { value: observed, error: null });
  assert.equal(result.tool_call_id, "computer-call-123");
  assert.equal(result.role, "tool");
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content.length, 2);
  const [metaPart, imagePart] = result.content;
  assert.equal(metaPart?.type, "input_text");
  assert.equal(imagePart?.type, "input_image");
  if (metaPart?.type !== "input_text" || imagePart?.type !== "input_image") {
    throw new Error("Multimodal image content was not constructed");
  }
  const meta = JSON.parse(metaPart.text);
  assert.equal(meta.observation_id, "observe-1");
  assert.equal(meta.target_id, "target-1");
  assert.deepEqual(meta.window, window);
  assert.deepEqual(meta.elements, [{ name: "Save" }]);
  assert.deepEqual(meta.image, {
    mime_type: "image/png", width: 1, height: 1,
  });
  assert.ok(!metaPart.text.includes("\"bytes\""), "Binary payload must not leak into text");
  assert.equal(imagePart.image_url, "data:image/png;base64," + png.toString("base64"));
  assert.deepEqual(Buffer.from(imagePart.image_url.split(",")[1]!, "base64"), png);
  // The exact existing Tool Runtime content contract accepts the result.
  const decoded = decodeToolHostResponse(JSON.stringify({
    ok: true, result, readFiles: [],
  }), result.tool_call_id);
  assert.equal(decoded.ok, true);
  if (!decoded.ok) throw new Error("ComputerUse image content was rejected");
  assert.deepEqual(decoded.result, result);
  assert.deepEqual(observed.image.bytes, new Uint8Array(png), "Do not mutate worker bytes");
}

// Native screenshot buffers may be views into a larger transfer allocation.
// Only the occupied view bytes belong in the provider's input_image.
const backing = new Uint8Array(png.length + 16);
backing.fill(0xa5);
backing.set(png, 7);
const view = backing.subarray(7, 7 + png.length);
const offsetScreenshot = computerUseToolResult(call("observe", "screenshot"), {
  value: { ...observed, image: { mime: "image/png", bytes: view } }, error: null,
});
assert.ok(Array.isArray(offsetScreenshot.content));
const offsetImage = offsetScreenshot.content[1];
assert.equal(offsetImage?.type, "input_image");
if (offsetImage?.type === "input_image") {
  assert.deepEqual(Buffer.from(offsetImage.image_url.split(",")[1]!, "base64"), png);
}
assert.equal(backing[0], 0xa5, "Adapter must not mutate native backing memory");

const uia = computerUseToolResult(call("observe", "uia"), {
  value: { observation_id: "observe-2", target_id: "target-1", window, elements: [] },
  error: null,
});
assert.equal(typeof uia.content, "string");
assert.equal(JSON.parse(uia.content as string).observation_id, "observe-2");

const noImage = computerUseToolResult(call("observe", "screenshot"), {
  value: { observation_id: "observe-3", target_id: "target-1", window }, error: null,
});
assert.equal(JSON.parse(noImage.content as string).error.type, "protocol_error");

const invalid = computerUseToolResult(call("observe", "screenshot"), {
  value: { ...observed, image: { mime: "image/png", bytes: Uint8Array.from([137, 80, 78, 71]) } },
  error: null,
});
const invalidContent = JSON.parse(invalid.content as string);
assert.equal(invalidContent.ok, false);
assert.equal(invalidContent.error.source, "computer_use");
assert.equal(invalidContent.error.causes[0].source, "view_image");
assert.equal(invalidContent.error.causes[0].type, "validation_error");

const huge = computerUseToolResult(call("observe", "screenshot"), {
  value: { ...observed, image: { mime: "image/png", bytes: new Uint8Array(10 * 1024 * 1024 + 1) } },
  error: null,
});
assert.equal(JSON.parse(huge.content as string).error.causes[0].type, "validation_error");

const nativeError = {
  source: "computer_use_broker", operation: "observe", type: "dependency_error",
  message: "Native failed", data: [{ window_id: "w1" }],
  causes: [{
    source: "win32", operation: "PrintWindow", type: "system_error",
    message: "Access denied", data: [{ code: 5 }], causes: [],
  }],
};
const errorResult = computerUseToolResult(call("observe", "screenshot"), {
  value: null, error: nativeError,
});
assert.deepEqual(JSON.parse(errorResult.content as string), { ok: false, error: nativeError });

const missingCallId = call("observe", "both");
missingCallId.id = "";
assert.throws(() => computerUseToolResult(missingCallId, {
  value: observed, error: null,
}), /original call ID/);
const wrongTool = call("observe", "both");
wrongTool.function.name = "read";
assert.equal(JSON.parse(computerUseToolResult(wrongTool, { value: observed, error: null })
  .content as string).error.type, "protocol_error");
console.log("ComputerUse tool result: PNG multimodal, metadata, errors, correlation PASS");
