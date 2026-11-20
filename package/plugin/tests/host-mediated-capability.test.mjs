import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { discoverCapabilityPlugins, createPluginService } from "../dist/service/service.js";
import { is_hh_error, normalize_error } from "../../error_contract/error.mjs";
const errorPort = { is_hh_error, normalize_error };

const manifest = (id, provides, requires) => ({
  id, version: "1.0.0", capabilities: { provides, ...(requires ? { requires } : {}) },
  apis: provides.flatMap(x => x.apis).map((name, index) => ({
    id: index + 1, name, input: true, output: true,
  })),
});
const provided = (capability, apis, routing) => ({
  capability, apis, ...(routing ? { routing } : {}),
});

async function withManifests(manifests, run) {
  const directory = await mkdtemp(path.join(tmpdir(), "hh-host-capability-"));
  try {
    for (const plugin of manifests) {
      const pluginDir = path.join(directory, plugin.id);
      await mkdir(pluginDir);
      await writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify(plugin));
    }
    return await run(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

test("host-routed capability permits multiple declared owners but is never resolved as a service", async () => {
  await withManifests([
    manifest("alpha", [provided("models.register", ["register"], "host"),
      provided("panels.buttons", ["add_button"], "host"),
      provided("alpha.health", ["health"])]),
    manifest("beta", [provided("models.register", ["register"], "host")]),
  ], async directory => {
    const discovery = await discoverCapabilityPlugins(directory, errorPort);
    assert.equal(discovery.error, null);
    assert.deepEqual(discovery.value.hostProviders.get("models.register").map(x => x.owner.id),
      ["alpha", "beta"]);
    assert.deepEqual(discovery.value.hostProviders.get("panels.buttons").map(x => x.owner.id),
      ["alpha"], "host routing must work without special-casing a capability name");
    assert.equal(discovery.value.providers.has("models.register"), false);
    assert.equal(discovery.value.providers.has("panels.buttons"), false);
    assert.equal(discovery.value.providers.get("alpha.health").owner.id, "alpha");

    const registry = { async load(manifestPath) {
      const raw = JSON.parse(await readFile(manifestPath, "utf8"));
      return { error: null, value: { apis: raw.apis.map(api => ({
        ...api, async invoke() { return { value: api.name, error: null }; },
      })) } };
    } };
    const service = await createPluginService(directory, registry, errorPort);
    assert.equal(service.error, null);
    const host = await service.value.dispatch({ method: "resolve", capability: "models.register" });
    assert.equal(host.error.message, "Capability is host-mediated");
    assert.deepEqual(host.error.data[0].providers, ["alpha", "beta"]);
    const hostSingle = await service.value.dispatch({ method: "resolve", capability: "panels.buttons" });
    assert.equal(hostSingle.error.message, "Capability is host-mediated");

    const health = await service.value.dispatch({ method: "resolve", capability: "alpha.health" });
    assert.equal(health.error, null);
    assert.deepEqual(health.value.apis.map(x => x.name), ["health"]);
    const leaked = await service.value.dispatch({ method: "invoke",
      instance_id: health.value.instance_id, generation: health.value.generation,
      capability: "alpha.health", name: "register", input: {} });
    assert.equal(leaked.error.message, "API is not provided by this capability");
  });
});

test("discovery rejects conflicting routing and dependencies on host-only capabilities", async () => {
  const alpha = manifest("alpha", [provided("models.register", ["register"], "host")]);
  await withManifests([alpha, manifest("beta", [provided("models.register", ["register"])])],
    async directory => {
      const found = await discoverCapabilityPlugins(directory, errorPort);
      assert.equal(found.error.message, "Capability has conflicting routing");
    });
  await withManifests([alpha, manifest("consumer", [provided("consumer.read", ["read"])],
    [{ capability: "models.register" }])], async directory => {
    const found = await discoverCapabilityPlugins(directory, errorPort);
    assert.equal(found.error.message, "Required capability is host-mediated");
  });
});
