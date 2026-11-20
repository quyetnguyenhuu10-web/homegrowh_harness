import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import { listModels, mapStaticConfig } from "../dist/session_api.public.js";

const root = resolve(import.meta.dirname, "../../..");
const runtime_config_path = join(root, "configs/runtimev2.toml");
const common = { workspace_path: root, runtime_config_path };

test("every static model resolves provider and protocol by IDs and retains own credential and URL", async () => {
    const configured = parse(await readFile(join(root, "configs/settings.toml"), "utf8"));
    const providers = parse(await readFile(join(root, "configs/providers.toml"), "utf8")).provider;
    const protocols = JSON.parse(await readFile(join(root, "configs/model_protocol.json"), "utf8")).protocols;
    const listed = await listModels(runtime_config_path);
    assert.equal(listed.error, null, JSON.stringify(listed.error));
    for (const model of configured.model) {
        const transport = providers.find(item => item.id === model.provider_id)?.transport;
        assert.equal(transport, "http_sse");
        assert.ok(protocols[model.protocol_id], model.model_id);
        const mapped = await mapStaticConfig({ ...common, model_id: model.model_id });
        assert.equal(mapped.error, null, JSON.stringify(mapped.error));
        assert.equal(mapped.value.model.url, model.active_endpoint);
        assert.equal(mapped.value.model.credential_signature, model.credential_id);
        assert.equal(mapped.value.model.provider_id, model.provider_id);
        assert.equal(mapped.value.model.protocol_id, model.protocol_id);
        assert.equal(mapped.value.model.transport_id, "http_sse");
    }
});

test("extension model uses its own provider/transport and explicit protocol without URL matching", async () => {
    const model_override = {
        model_id: "fixture/unrelated-endpoint", name: "Fixture",
        provider_id: "fixture", protocol_id: "mock_responses", transport_id: "http_sse",
        active_endpoint: "https://different-host.invalid/not-a-responses-suffix",
        credential_id: "fixture/secret", include_thinking_in_history: true,
        transcript: false, reasoning_efforts: [], context_limit: 10000, compact_threshold: 8000,
        compaction_prompt_path: join(root, "COMPACTION.md"),
    };
    const mapped = await mapStaticConfig({
        ...common, model_id: model_override.model_id, model_override,
    });
    assert.equal(mapped.error, null, JSON.stringify(mapped.error));
    assert.equal(mapped.value.model.url, model_override.active_endpoint);
    assert.equal(mapped.value.model.credential_signature, model_override.credential_id);
    assert.equal(mapped.value.model.protocol_id, "mock_responses");
    for (const bad of [
        { protocol_id: "not_declared" },
        { transport_id: "websocket" },
        { provider_id: "" },
    ]) {
        const invalid = await mapStaticConfig({
            ...common, model_id: model_override.model_id, model_override: { ...model_override, ...bad },
        });
        assert.equal(invalid.value, null, JSON.stringify(bad));
        assert.equal(invalid.error.operation, "map_static_config");
    }
});
