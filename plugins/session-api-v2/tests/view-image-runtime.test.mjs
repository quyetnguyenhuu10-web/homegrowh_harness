import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "smol-toml";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = join(root, "configs/runtimev2.toml");
const definitionsPath = join(root, "package/tools/src/tool_groups/standard.json");
const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
    "base64",
);

test("configured Tool Runtime recognizes view_image and returns a real binary asset",
    { skip: process.platform !== "win32", timeout: 45000 }, async () => {
        const runtime = parse(await readFile(runtimePath, "utf8"));
        const executable = runtime.runtime.tool_runtime_executable;
        const file = resolve(dirname(runtimePath), executable.path);
        const args = executable.arguments ?? [];
        const definitions = JSON.parse(await readFile(definitionsPath, "utf8"));
        assert.equal(definitions.filter(item => item.function?.name === "view_image").length, 1);

        const workspace = await mkdtemp(join(root, ".hh-viewimage-configured-"));
        try {
            await writeFile(join(workspace, "fixture.png"), png);
            const input = JSON.stringify({
                settings_path: runtimePath,
                tool_definitions: definitions,
                tool_call: {
                    id: "configured-image-smoke", type: "function",
                    function: { name: "view_image", arguments: JSON.stringify({ path: "fixture.png" }) },
                },
            });
            const spawned = spawnSync(file, args, {
                cwd: workspace, input, encoding: "utf8", timeout: 30000, windowsHide: true,
            });
            assert.equal(spawned.error, undefined, String(spawned.error?.message));
            assert.equal(spawned.status, 0, spawned.stderr);
            const result = JSON.parse(spawned.stdout);
            // Tool Runtime now preserves a real multimodal content array rather
            // than flattening the input_image part into an old JSON envelope.
            assert.equal(result.result.role, "tool");
            assert.equal(result.result.tool_call_id, "configured-image-smoke");
            assert.ok(Array.isArray(result.result.content));
            const textPart = result.result.content.find(part => part.type === "input_text");
            const imagePart = result.result.content.find(part => part.type === "input_image");
            assert.ok(textPart && imagePart, "Both metadata and image must reach Session");
            const asset = JSON.parse(textPart.text);
            assert.equal(asset.kind, "image_asset");
            assert.equal(asset.sha256, createHash("sha256").update(png).digest("hex"));
            assert.equal(asset.size_bytes, png.length);
            assert.ok(imagePart.image_url.startsWith("data:image/png;base64,"));
            assert.deepEqual(Buffer.from(imagePart.image_url.split(",", 2)[1], "base64"), png);
        } finally {
            await rm(workspace, { recursive: true, force: true });
        }
    });
