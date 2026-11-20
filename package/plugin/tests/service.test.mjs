import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverCapabilityPlugins, createPluginService } from "../dist/service/service.js";
import { is_hh_error, normalize_error } from "../../error_contract/error.mjs";
const errorPort = { is_hh_error, normalize_error };

const operation = (capability, ...apis) => ({ capability, apis });
const plugin = (id, provides, requires = []) => ({
    id, version: "1.0.0",
    apis: [...new Set(provides.flatMap(x => x.apis))].map((name, index) => ({
        id: index + 1, name, input: true, output: true,
    })),
    capabilities: { provides, requires },
});
const dependency = (capability, version) => ({ capability, ...(version ? { version } : {}) });

async function fixture(manifests, run) {
    const root = await mkdtemp(path.join(tmpdir(), "hh-plugin-service-"));
    try {
        for (const [index, item] of manifests.entries()) {
            const dir = path.join(root, String(index));
            await mkdir(dir);
            await writeFile(path.join(dir, "plugin.json"), JSON.stringify(item));
        }
        return await run(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

const error = (source, operationName) => ({
    source, operation: operationName, type: "dependency_error",
    message: "Original plugin error", data: [{ id: 11n, code: "E_FAIL" }],
    causes: [{
        source: "native", operation: "read", type: "system_error",
        message: "Native failure", data: [{ code: 5 }], causes: [],
    }],
});

const request = (fields) => ({ id: "request-1", reply_address: "test.mailbox", ...fields });
const issued = async (service, capability) => {
    const result = await service.dispatch(request({ method: "resolve", capability }));
    assert.equal(result.error, null);
    return result.value;
};
const invoke = (descriptor, name, input = {}) => request({
    method: "invoke", instance_id: descriptor.instance_id,
    generation: descriptor.generation, capability: descriptor.capability, name, input,
});

test("discovery sorts dependencies before consumers", async () => {
    await fixture([
        plugin("consumer", [operation("api.consumer", "consume")], [dependency("api.provider")]),
        plugin("provider", [operation("api.provider", "provide")]),
    ], async root => {
        const result = await discoverCapabilityPlugins(root, errorPort);
        assert.equal(result.error, null);
        assert.deepEqual(result.value.plugins.map(item => item.id), ["provider", "consumer"]);
    });
});

test("discovery rejects missing, cyclic, ambiguous and version-conflicting providers", async () => {
    const cases = [
        [[plugin("a", [operation("a", "a")], [dependency("missing")])], "Required capability is missing"],
        [[
            plugin("a", [operation("a", "a")], [dependency("b")]),
            plugin("b", [operation("b", "b")], [dependency("a")]),
        ], "Plugin dependency cycle"],
        [[
            plugin("a", [{ ...operation("a", "a"), version: "2" }]),
            plugin("b", [operation("b", "b")], [dependency("a", "1")]),
        ], "Required capability version conflicts"],
        [[
            plugin("a", [operation("duplicate", "a")]),
            plugin("b", [operation("duplicate", "b")]),
        ], "Capability has multiple providers"],
    ];
    for (const [manifests, message] of cases) {
        await fixture(manifests, async root => {
            const found = await discoverCapabilityPlugins(root, errorPort);
            assert.equal(found.error?.message, message);
            assert.deepEqual(Object.keys(found.error).sort(),
                ["source", "operation", "type", "message", "data", "causes"].sort());
        });
    }
});

test("discovery verifies declared API mapping is complete and uniquely owned", async () => {
    const valid = plugin("a", [operation("model", "list"), operation("runtime", "run")]);
    const cases = [
        [{ ...valid, capabilities: { provides: [operation("model", "missing")] } },
            "Capability refers to undeclared API"],
        [{ ...valid, capabilities: { provides: [operation("model", "list", "list")] } },
            "Plugin capabilities manifest is invalid"],
        [{ ...valid, capabilities: { provides: [operation("model", "list"), operation("runtime", "list", "run")] } },
            "Plugin API is assigned to more than one capability"],
        [{ ...valid, capabilities: { provides: [operation("model", "list")] } },
            "Plugin APIs must be assigned to a capability"],
        [{ ...valid, capabilities: { provides: [dependency("model")] } },
            "Plugin capabilities manifest is invalid"],
    ];
    for (const [manifest, message] of cases) {
        await fixture([manifest], async root => {
            const result = await discoverCapabilityPlugins(root, errorPort);
            assert.equal(result.error?.message, message);
        });
    }
});

test("capability-bound handles prevent cross-capability operation leakage", async () => {
    await fixture([plugin("session", [
        operation("session.model", "list_models"),
        operation("session.runtime", "open_runtime", "get_error"),
    ])], async root => {
        let loadCount = 0;
        const actual = [];
        const handle = {
            apis: ["list_models", "open_runtime", "get_error"].map((name, index) => ({
                id: index + 1, name, input: true, output: true,
                async invoke(input) {
                    actual.push({ name, input });
                    return { value: { value: { name, input }, error: null }, error: null };
                },
            })),
        };
        const opened = await createPluginService(root, {
            async load() { loadCount++; return { value: handle, error: null }; },
        }, errorPort);
        assert.equal(opened.error, null);
        const service = opened.value;
        const model = await issued(service, "session.model");
        const runtime = await issued(service, "session.runtime");
        assert.equal(loadCount, 1, "Loader plugin must be instantiated once");
        assert.notEqual(model.instance_id, runtime.instance_id, "Each capability gets its own opaque handle");
        assert.deepEqual(model.apis.map(x => x.name), ["list_models"]);
        assert.deepEqual(runtime.apis.map(x => x.name), ["open_runtime", "get_error"]);
        const versionConflict = await service.dispatch(request({
            method: "resolve", capability: "session.model", version: "2.0.0",
        }));
        assert.equal(versionConflict.error?.data[0].code, "version_mismatch");
        assert.deepEqual(await service.dispatch(invoke(model, "list_models", { filter: "A" })),
            { value: { name: "list_models", input: { filter: "A" } }, error: null });
        const blocked = await service.dispatch(invoke(model, "open_runtime"));
        assert.equal(blocked.error?.data[0].code, "api_not_allowed");
        const forgedCapability = await service.dispatch({ ...invoke(model, "open_runtime"), capability: "session.runtime" });
        assert.equal(forgedCapability.error?.data[0].code, "capability_mismatch");
        const stale = await service.dispatch({ ...invoke(model, "list_models"), generation: 2 });
        assert.equal(stale.error?.data[0].code, "stale_handle");
        const wrongInstance = await service.dispatch({ ...invoke(runtime, "open_runtime"), instance_id: "unknown" });
        assert.equal(wrongInstance.error?.data[0].code, "stale_handle");
        for (const input of [null, 1, "invalid", [], new Date(), new Map()]) {
            const rejected = await service.dispatch({ ...invoke(runtime, "open_runtime"), input });
            assert.equal(rejected.error?.data[0].code, "invalid_input");
        }
        assert.deepEqual(actual, [{ name: "list_models", input: { filter: "A" } }],
            "No blocked operation may reach the plugin");
    });
});

test("invoke flattens strict plugin Result and preserves native errors and domain objects", async () => {
    await fixture([plugin("p", [operation("p", "good", "bad", "loader_failure", "malformed", "get_error", "domain")])], async root => {
        const original = error("provider", "request");
        const outer = error("plugin_loader", "output_validate");
        const responses = {
            good: { value: { value: { ok: true }, error: null }, error: null },
            bad: { value: { value: null, error: original }, error: null },
            loader_failure: { value: null, error: outer },
            malformed: { value: { value: null, error: "not_hh_error" }, error: null },
            get_error: { value: [original], error: null },
            domain: { value: { value: "domain", error: null, extra: true }, error: null },
        };
        const handle = { apis: Object.keys(responses).map((name, id) => ({
            id, name, input: true, output: true,
            async invoke() { return responses[name]; },
        })) };
        const opened = await createPluginService(root, { async load() {
            return { value: handle, error: null };
        } }, errorPort);
        assert.equal(opened.error, null);
        const cap = await issued(opened.value, "p");
        assert.deepEqual(await opened.value.dispatch(invoke(cap, "good")), { value: { ok: true }, error: null });
        const pluginFailed = await opened.value.dispatch(invoke(cap, "bad"));
        assert.equal(pluginFailed.error, original);
        assert.deepEqual(pluginFailed.error.causes, original.causes);
        assert.equal(pluginFailed.error.data[0].id, 11n);
        const loaderFailed = await opened.value.dispatch(invoke(cap, "loader_failure"));
        assert.equal(loaderFailed.error, outer);
        const malformed = await opened.value.dispatch(invoke(cap, "malformed"));
        assert.equal(malformed.error?.type, "protocol_error");
        const getError = await opened.value.dispatch(invoke(cap, "get_error"));
        assert.deepEqual(getError, { value: [original], error: null });
        const domain = await opened.value.dispatch(invoke(cap, "domain"));
        assert.deepEqual(domain, { value: { value: "domain", error: null, extra: true }, error: null });
    });
});

test("remaining plugin manifests exclude direct Session and Conversation Store libraries", async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const found = await discoverCapabilityPlugins(path.join(repoRoot, "plugins"), errorPort);
    assert.equal(found.error, null);
    assert.equal(found.value.providers.has("workspace.chat"), true);
    assert.equal(found.value.providers.has("session.model"), false,
        "Session model is a library, not a discoverable Plugin Service provider");
    assert.equal(found.value.providers.has("session.runtime"), false,
        "Session runtime is a library, not a discoverable Plugin Service provider");
    assert.equal(found.value.providers.has("database.events"), false,
        "Conversation Store is a library, not a discoverable Plugin Service provider");
});
