import assert from "node:assert/strict";
import { test } from "node:test";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { parse, stringify } from "smol-toml";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { modelMultimodal } from "../dist/model_multimodal.js";
import { listModels, getActiveModel, mapStaticConfig } from "../dist/session_api.public.js";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = resolve(root, "configs/runtimev2.toml");
const sessionDefinitionsPath = resolve(root, "package/tools/src/tool_definitions.json");
const toolDefinitionsPath = resolve(root, "package/tools/src/tool_groups/standard.json");

test("Session V2 and Tool Runtime share one canonical source for each tool group", async () => {
    const runtime = parse(await readFile(runtimePath, "utf8"));
    assert.equal(resolve(dirname(runtimePath), runtime.runtime.tool_definitions.path),
        sessionDefinitionsPath, "Session must read the actual V2 tool definitions");

    const bootstrap = JSON.parse(await readFile(sessionDefinitionsPath, "utf8"));
    assert.deepEqual(bootstrap.map(tool => tool.function.name),
        ["ToolCatalog", "Execute"]);
    const standardPath = resolve(dirname(runtimePath), runtime.runtime.tool_groups.standard.path);
    assert.equal(standardPath, toolDefinitionsPath,
        "Session group must point at the executable tools' one canonical standard file");
    const sessionTools = JSON.parse(await readFile(standardPath, "utf8"));
    const session = new Map(sessionTools.map(item => [item.function.name, item]));
    assert.equal(session.size, sessionTools.length,
        "Standard registry must expose each canonical executable tool exactly once");
    const code = await readFile(resolve(root, "package/tools/src/tool_definitions.ts"), "utf8");
    assert.match(code, /import definitions from "\.\/tool_groups\/standard\.json"/,
        "Typed tools must import the exact group JSON used by Session");
    assert.equal(resolve(dirname(runtimePath), runtime.runtime.tool_groups.computer_use.path),
        resolve(root, "package/tools/src/tool_groups/computer_use.json"));
    assert.equal(resolve(dirname(runtimePath), runtime.runtime.tool_groups.extension.path),
        resolve(root, "package/tools/src/tool_groups/extension.json"));
    const extension = JSON.parse(await readFile(
        resolve(dirname(runtimePath), runtime.runtime.tool_groups.extension.path), "utf8"));
    assert.deepEqual(extension.map(tool => tool.function.name),
        ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"]);
    const image = session.get("view_image");
    assert.ok(image, "view_image must be declared in the standard group");
    const images = image.function.parameters.properties.images;
    assert.equal(images.type, "array");
    assert.equal(images.minItems, 1);
    assert.equal(images.maxItems, 100);
    assert.equal(images.items.minProperties, 1);
    assert.equal(images.items.maxProperties, 1);
    assert.deepEqual(Object.keys(images.items.properties).sort(), ["path", "url"]);
    assert.deepEqual(image.function.parameters.required, ["images"]);
});

test("model.multimodal defaults to [] and accepts image/video/audio declarations", () => {
    assert.deepEqual(modelMultimodal({}, "model.multimodal"), []);
    assert.deepEqual(modelMultimodal({ multimodal: ["image", "video", "audio"] }, "model.multimodal"),
        ["image", "video", "audio"]);
    for (const invalid of [
        "image", ["vidio"], ["image", "image"], ["image", null], ["pdf"], {},
    ]) assert.throws(() => modelMultimodal({ multimodal: invalid }, "model.multimodal"));
});

test("settings.toml declares per-model multimodal array and model summaries expose it", async () => {
    const configured = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"));
    const activeId = configured.active_model;
    const activeSource = configured.model.find(entry => entry.model_id === activeId);
    assert.ok(activeSource, "The configured active model must exist in settings.toml");
    for (const model of configured.model)
        assert.ok(Array.isArray(model.multimodal), model.model_id + " must declare modalities");
    const expectedModalities = activeSource.multimodal;
    const listed = await listModels(runtimePath);
    assert.equal(listed.error, null, JSON.stringify(listed.error));
    const active = await getActiveModel(runtimePath);
    assert.equal(active.error, null, JSON.stringify(active.error));
    assert.deepEqual(active.value.multimodal, expectedModalities);
    assert.deepEqual(listed.value.find(model => model.model_id === activeId)?.multimodal, expectedModalities);
    const mapped = await mapStaticConfig({
        workspace_path: root, runtime_config_path: runtimePath, model_id: activeId,
    });
    assert.equal(mapped.error, null, JSON.stringify(mapped.error));
    assert.deepEqual(mapped.value.model.multimodal, expectedModalities);
    assert.equal(mapped.value.tools.definitions.some(definition =>
        definition.function?.name === "view_image"), false,
    "Standard tools must not be active before LoadTool");
    assert.equal(mapped.value.tools.definitions.some(definition =>
        definition.function?.name.startsWith("Extension")), false,
    "Extension management tools must not be active before LoadTool(extension)");
    assert.deepEqual(mapped.value.tools.groups.extension.map(definition => definition.function.name),
        ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"]);
    assert.equal(mapped.value.tools.groups.standard.filter(definition =>
        definition.function?.name === "view_image").length, expectedModalities.includes("image") ? 1 : 0,
    "Image tools follow the actual configured model's declared modalities");
    const textOnly = await mapStaticConfig({
        workspace_path: root, runtime_config_path: runtimePath,
        model_id: "inception/mercury-2.5-preview",
    });
    assert.equal(textOnly.error, null, JSON.stringify(textOnly.error));
    assert.deepEqual(textOnly.value.model.multimodal, []);
    assert.equal(textOnly.value.tools.groups.standard.some(definition =>
        definition.function?.name === "view_image"), false,
    "Text-only model must not load the view_image tool");
});

test("vision-enabled model receives view_image in the actual Session configuration", async () => {
    // A temporary model configuration enables image without changing the
    // active user's model or reaching an external provider.
    const directory = await mkdtemp(join(tmpdir(), "hh-view-image-config-"));
    try {
        const runtime = parse(await readFile(runtimePath, "utf8"));
        runtime.runtime.tool_definitions.path = sessionDefinitionsPath;
        for (const name of Object.keys(runtime.runtime.tool_groups))
            runtime.runtime.tool_groups[name].path = resolve(dirname(runtimePath), runtime.runtime.tool_groups[name].path);
        await writeFile(join(directory, "runtimev2.toml"), stringify(runtime));

        const settings = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"));
        const model = settings.model.find(item => item.model_id === "inception/mercury-2.5-preview");
        assert.ok(model);
        assert.deepEqual(model.multimodal, []);
        model.multimodal = ["image"];
        await writeFile(join(directory, "settings.toml"), stringify(settings));
        await writeFile(join(directory, "providers.toml"),
            await readFile(resolve(root, "configs/providers.toml"), "utf8"));

        const mapped = await mapStaticConfig({
            workspace_path: root,
            runtime_config_path: join(directory, "runtimev2.toml"),
            model_id: model.model_id,
        });
        assert.equal(mapped.error, null, JSON.stringify(mapped.error));
        assert.deepEqual(mapped.value.model.multimodal, ["image"]);
        assert.equal(mapped.value.tools.groups.standard.filter(item =>
            item.function?.name === "view_image").length, 1,
        "The vision model must be able to load view_image from the standard group");
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
