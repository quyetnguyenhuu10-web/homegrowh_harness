import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// Run against the deployed multi-call dispatcher by default, or use
// --standalone while homegrowth_harness.exe is locked by an active runtime.
const root = resolve(process.cwd(), "../..");
const standalone = process.argv.includes("--standalone");
const executable = standalone
  ? join(root, "build", "Debug", "tool_runtime.exe")
  : join(root, "executable", "homegrowth_harness.exe");
const settings = join(root, "configs", "runtimev2.toml");
const definitions = JSON.parse(await readFile(join(root, "package", "tools", "src", "tool_groups", "standard.json"), "utf8"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const sha256 = createHash("sha256").update(png).digest("hex");
const workspace = await mkdtemp(join(root, ".hh-image-native-"));
try {
  await writeFile(join(workspace, "picture.png"), png);
  const result = spawnSync(executable, standalone ? [] : ["--", "tool_runtime"], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 60_000,
    input: JSON.stringify({
      tool_call: {
        id: "native-image", type: "function", function: {
          name: "view_image", arguments: JSON.stringify({
            images: Array.from({ length: 100 }, () => ({ path: "picture.png" })),
          }),
        },
      },
      settings_path: settings,
      tool_definitions: definitions,
    }),
  });
  assert.equal(result.error, undefined, String(result.error?.message ?? ""));
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.result.tool_call_id, "native-image");
  const parts = output.result.content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts.length, 101);
  assert.equal(parts[0].type, "input_text");
  assert.equal(parts[1].type, "input_image");
  assert.equal(parts[100].type, "input_image");
  const value: Record<string, unknown> = JSON.parse(parts[0].text);
  assert.equal(value.value, undefined, "Native normalization must not add a second value envelope");
  assert.equal(value.relative_path, undefined);
  assert.deepEqual(value, { images: Array.from({ length: 100 }, (_, index) => ({
    index, path: "picture.png", mime_type: "image/png", width: 1, height: 1,
  })) });
  assert.ok(!parts[0].text.includes(sha256), "Hash metadata is not useful model text");
  assert.equal(parts[1].image_url, "data:image/png;base64," + png.toString("base64"));
  for (const part of parts.slice(1)) assert.equal(part.image_url, parts[1].image_url);
  console.log("Native view_image: dispatcher -> Node worker -> in-row image snapshot passed");
} finally {
  await rm(workspace, { recursive: true, force: true });
}
