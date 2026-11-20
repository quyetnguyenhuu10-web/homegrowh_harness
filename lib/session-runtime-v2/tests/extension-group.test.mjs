import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { parse } from "smol-toml";
import { mapStaticConfig } from "../dist/session_api.public.js";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = resolve(root, "configs/runtimev2.toml");

test("the active model exposes extension management only via LoadTool(extension)", async () => {
    const settings = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"));
    const mapped = await mapStaticConfig({
        workspace_path: root,
        runtime_config_path: runtimePath,
        model_id: settings.active_model,
    });
    assert.equal(mapped.error, null, JSON.stringify(mapped.error));
    const base = mapped.value.tools.definitions;
    const groups = mapped.value.tools.groups;
    const names = entries => entries.map(entry => entry.function.name);
    assert.deepEqual(names(base), ["RequestWorkspaceAccess", "LoadTool", "ListMcp", "LoadMcp"]);
    assert.deepEqual(names(groups.extension), ["ExtensionDeploy", "ExtensionList", "ExtensionOpen"]);
    assert.ok(names(groups.standard).every(name => !name.startsWith("Extension")));
    assert.ok(names(groups.computer_use).every(name => !name.startsWith("Extension")));
    assert.ok(base.find(tool => tool.function.name === "LoadTool")
        .function.parameters.properties.group.enum.includes("extension"));
    const all = [...names(base), ...Object.values(groups).flatMap(names)];
    assert.equal(new Set(all).size, all.length, "a tool may belong to only one group");
});
