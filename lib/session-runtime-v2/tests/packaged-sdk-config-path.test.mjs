import assert from "node:assert/strict";
import { test } from "node:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../../..");
const runtimeConfigPath = join(root, "configs/runtimev2.toml");
const registryPath = join(root, "configs/model_protocol.json");

test("installed Session SDK reads the caller's protocol registry, independently of package location", async () => {
    const staging = await mkdtemp(join(import.meta.dirname, ".sdk-config-path-"));
    const previousDesktopRoot = process.env.HH_DESKTOP_ROOT;
    try {
        // Put the compiled library under a separate application's node_modules.
        // Its dependency resolution still reaches this library's node_modules,
        // while its own module directory is deliberately unrelated to configs/.
        const packageDir = join(staging, "app/node_modules/@hh/session-runtime-v2");
        await mkdir(packageDir, { recursive: true });
        await cp(new URL("../dist/", import.meta.url), join(packageDir, "dist"), { recursive: true });
        await writeFile(join(packageDir, "package.json"), JSON.stringify({
            name: "@hh/session-runtime-v2", type: "module",
        }));
        // A host application's root must not redirect the registry for a
        // caller that has already supplied an explicit runtime config path.
        process.env.HH_DESKTOP_ROOT = staging;
        const source = pathToFileURL(join(packageDir, "dist/session_api.public.js")).href;
        const { getActiveModel, listModels, mapStaticConfig } = await import(source);

        const listed = await listModels(runtimeConfigPath);
        assert.equal(listed.error, null, JSON.stringify(listed.error));
        assert.ok(listed.value.length > 0);
        const active = await getActiveModel(runtimeConfigPath);
        assert.equal(active.error, null, JSON.stringify(active.error));
        assert.ok(listed.value.some(model => model.model_id === active.value.model_id));

        const mapped = await mapStaticConfig({
            workspace_path: root,
            runtime_config_path: runtimeConfigPath,
            model_id: active.value.model_id,
        });
        assert.equal(mapped.error, null, JSON.stringify(mapped.error));
        assert.equal(mapped.value.protocol.registry_path, registryPath);
    } finally {
        if (previousDesktopRoot === undefined) delete process.env.HH_DESKTOP_ROOT;
        else process.env.HH_DESKTOP_ROOT = previousDesktopRoot;
        await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
});
