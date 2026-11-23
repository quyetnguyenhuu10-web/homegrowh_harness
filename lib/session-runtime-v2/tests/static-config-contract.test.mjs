import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { sessionModel } from "../dist/index.js";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = resolve(root, "configs/runtimev2.toml");

test("map/build direct APIs share exact runtime schema", async () => {
    const active = await sessionModel.getActiveModel(runtimePath);
    assert.equal(active.error, null, JSON.stringify(active.error));
    const base = { workspace_path: root, runtime_config_path: runtimePath, model_id: active.value.model_id };
    const mapped = await sessionModel.mapStaticConfig(base);
    const built = await sessionModel.buildSessionConfig({ ...base,
        history: [], session_current: { messages: [] },
        conversation_db_path: resolve(root, ".verify-audit/static-contract-fixture"),
    });
    for (const result of [mapped, built]) {
        assert.equal(result.error, null, JSON.stringify(result.error));
        assert.deepEqual(Object.keys(result.value.runtime).sort(),
            ["runtime_path", "session_timeout_ms"].sort());
        assert.deepEqual(result.value.runtime, {
            runtime_path: runtimePath, session_timeout_ms: -1,
        });
        assert.equal("tools" in result.value && Array.isArray(result.value.tools.definitions), true,
            "Trusted Workspace tool catalog is a separate static composition result");
    }
    const missing = await sessionModel.mapStaticConfig({ ...base, model_id: "missing-library-fixture" });
    assert.equal(missing.value, null);
    assert.equal(missing.error.operation, "map_static_config");
    assert.deepEqual(Object.keys(missing.error).sort(),
        ["source", "operation", "type", "message", "data", "causes"].sort());
});
