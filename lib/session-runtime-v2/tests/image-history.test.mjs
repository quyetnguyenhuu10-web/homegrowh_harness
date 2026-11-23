import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { parse } from "smol-toml";
import { buildSessionConfig } from "../dist/session_api.public.js";
import { isImageTool, projectImageHistory } from "../dist/image_history.js";

const root = resolve(import.meta.dirname, "../../..");
const runtime = resolve(root, "configs/runtimev2.toml");
const image = [{ type: "input_text", text: "metadata" },
    { type: "input_image", image_url: "data:image/png;base64,AAAA" }];

function call(id, name) {
    return { id, type: "function", function: { name, arguments: "{}" } };
}

function tool(id, content) {
    return { role: "tool", tool_call_id: id, content };
}

function current(messages = []) {
    return { model_id: "fixture", messages };
}

test("image tool names are exact, and do not hide non-image window tools", () => {
    assert.equal(isImageTool("view_image"), true);
    assert.equal(isImageTool("ComputerScreenshotWindow"), true);
    for (const name of ["ComputerGetWindow", "ComputerScanWindows", "ComputerListElements", "Read", null])
        assert.equal(isImageTool(name), false);
});

test("text model drops both image calls and their results while keeping unrelated calls", () => {
    const original = [
        { role: "user", content: "inspect" },
        { role: "assistant", content: "Working", tool_calls: [
            call("image-1", "view_image"), call("text-1", "Read"),
            call("image-2", "ComputerScreenshotWindow"), call("text-2", "ComputerGetWindow"),
        ] },
        tool("text-1", "file contents"),
        tool("image-1", image),
        tool("image-2", JSON.stringify({ tool: "ComputerScreenshotWindow", results: [], content_parts: image })),
        tool("text-2", "window bounds"),
    ];
    const snapshot = structuredClone(original);
    const projected = projectImageHistory(original, current(), false);
    assert.deepEqual(projected.history.map(row => row.role), ["user", "assistant", "tool", "tool"]);
    assert.deepEqual(projected.history[1].tool_calls.map(row => row.id), ["text-1", "text-2"]);
    assert.deepEqual(projected.history.filter(row => row.role === "tool").map(row => row.tool_call_id),
        ["text-1", "text-2"]);
    assert.deepEqual(original, snapshot, "Database-owned canonical rows must remain unchanged");
    assert.deepEqual(projectImageHistory(original, current(), true).history, original,
        "Vision-enabled models must receive the original full history");
});

test("tool call and result are correlated across history/current, including image payload in an unknown tool", () => {
    const history = [{ role: "assistant", tool_calls: [
        call("screenshot", "ComputerScreenshotWindow"), call("ordinary", "Read"),
        call("other-image", "CustomScreenshot"),
    ] }];
    const sessionCurrent = current([
        tool("ordinary", "ordinary text"),
        tool("screenshot", "error returned without image bytes"),
        tool("other-image", image),
    ]);
    const projected = projectImageHistory(history, sessionCurrent, false);
    assert.deepEqual(projected.history[0].tool_calls.map(row => row.id), ["ordinary"]);
    assert.deepEqual(projected.current.messages.map(row => row.tool_call_id), ["ordinary"]);
    assert.equal(sessionCurrent.messages.length, 3, "Original current session must not be mutated");
});

test("pure image-call assistant row is removed; text, other tool calls and ordinary content remain", () => {
    const history = [
        { role: "assistant", tool_calls: [call("image-1", "view_image")] },
        tool("image-1", "file metadata"),
        { role: "assistant", content: "Done", tool_calls: [call("image-2", "ComputerScreenshotWindow")] },
        tool("image-2", JSON.stringify({ tool: "ComputerScreenshotWindow", results: [] })),
        { role: "assistant", content: "Screenshot descriptions are ordinary text." },
        tool("orphan", image),
    ];
    assert.deepEqual(projectImageHistory(history, current(), false).history, [
        { role: "assistant", content: "Done" },
        { role: "assistant", content: "Screenshot descriptions are ordinary text." },
    ]);
});

test("generated assistant images retain origin for vision models and disappear from text-only replay", () => {
    const source = [
        { role: "user", content: "Generate a picture" },
        { role: "assistant", content: [{ type: "input_image", image_url: "hhasset:" + "a".repeat(64) + ".png" }] },
        { role: "assistant", response_item: { type: "image_generation_call", id: "ig_1", result: "aW1hZ2U=" } },
        { role: "assistant", content: [{ type: "input_text", text: "A diagram" },
            { type: "input_image", image_url: "hhasset:" + "b".repeat(64) + ".png" }] },
        { role: "assistant", content: "Explanation" },
    ];
    const snapshot = structuredClone(source);
    assert.deepEqual(projectImageHistory(source, current(), false).history, [
        source[0], { role: "assistant", content: [{ type: "input_text", text: "A diagram" }] }, source[4],
    ]);
    assert.deepEqual(projectImageHistory(source, current(), true).history, source);
    assert.deepEqual(source, snapshot, "Model-image filtering must not mutate canonical rows");
});

test("build_session_config applies image policy only for text-only model and hides image tools", async () => {
    const history = [
        { role: "assistant", tool_calls: [call("i", "ComputerScreenshotWindow"), call("t", "Read")] },
        tool("i", image), tool("t", "text"),
    ];
    const base = { workspace_path: root, runtime_config_path: runtime,
        history, session_current: current([{ role: "user", content: "Continue" }]) };
    const textOnly = await buildSessionConfig({ ...base, model_id: "inception/mercury-2.5-preview" });
    assert.equal(textOnly.error, null, JSON.stringify(textOnly.error));
    assert.deepEqual(textOnly.value.conversation.history[0].tool_calls.map(row => row.id), ["t"]);
    assert.deepEqual(textOnly.value.conversation.history.filter(row => row.role === "tool").map(row => row.tool_call_id), ["t"]);
    const names = textOnly.value.tools.groups.computer_use.map(row => row.function.name);
    assert.equal(names.includes("ComputerScreenshotWindow"), false);
    assert.equal(names.includes("ComputerGetWindow"), true);
    assert.equal(textOnly.value.tools.groups.standard.some(row => row.function.name === "view_image"), false);
    assert.deepEqual(history[0].tool_calls.map(row => row.id), ["i", "t"]);

    const settings = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"));
    // The test may supply a vision capability without changing the user's
    // actual text-only settings.toml or assuming Codex is installed.
    const visionModel = settings.model.find(model => model.multimodal?.includes("image"))
        ?? { ...settings.model.find(model => model.model_id === settings.active_model), multimodal: ["image"] };
    assert.ok(visionModel.model_id, "Fixture requires a registered model descriptor");
    const vision = await buildSessionConfig({ ...base, model_id: visionModel.model_id,
        model_override: visionModel });
    assert.equal(vision.error, null, JSON.stringify(vision.error));
    assert.deepEqual(vision.value.conversation.history, history,
        "Vision-enabled models must receive the original image call/result pairs");
    assert.equal(vision.value.tools.groups.computer_use.some(row =>
        row.function.name === "ComputerScreenshotWindow"), true);
});
