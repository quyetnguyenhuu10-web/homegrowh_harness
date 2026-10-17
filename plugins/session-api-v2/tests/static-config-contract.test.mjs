import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parse } from "smol-toml"
import Ajv2020 from "ajv/dist/2020.js"
import { PluginRegistry } from "@hh/plugin"

const root = resolve(import.meta.dirname, "../../..")
const manifestPath = resolve(root, "plugins/session-api-v2/plugin.json")
const runtimePath = resolve(root, "configs/runtimev2.toml")
const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
const outputRuntime = id => manifest.apis.find(api => api.id === id).output.oneOf[0].properties.value.properties.runtime

test("API 22 and 26 declare the current static runtime contract and reject obsolete permission fields", () => {
  const ajv = new Ajv2020({ allErrors: true })
  for (const id of [22, 26]) {
    const schema = outputRuntime(id)
    assert.deepEqual(schema.required.slice().sort(), ["workspace_path", "runtime_path", "session_timeout_ms"].sort())
    const validate = ajv.compile(schema)
    const valid = { workspace_path: root, runtime_path: runtimePath, session_timeout_ms: -1 }
    assert.equal(validate(valid), true, JSON.stringify(validate.errors))
    for (const field of ["settings_path", "filesystem_access", "network_access", "workspace_registry_mode", "traverse_ancestors"])
      assert.equal(validate({ ...valid, [field]: "obsolete" }), false, `static output cannot invent ${field}`)
    assert.equal(validate({ workspace_path: root, session_timeout_ms: -1 }), false)
  }
})
test("real Plugin Loader validates API 22/26 outputs and preserves model-selection errors", async () => {
  const loaded = await new PluginRegistry().load(manifestPath)
  assert.equal(loaded.error, null, JSON.stringify(loaded.error))
  const settings = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"))
  const base = { workspace_path: root, runtime_config_path: runtimePath, model_id: settings.active_model }
  for (const id of [22, 26]) {
    const input = id === 22 ? base : { ...base, history: [], session_current: { messages: [] },
      terminal_owner_id: "static-contract-fixture", conversation_db_path: resolve(root, ".verify-audit/static-contract-fixture") }
    const result = await loaded.value.apis.find(api => api.id === id).invoke(input)
    assert.equal(result.error, null, JSON.stringify(result.error))
    assert.equal(result.value.error, null, JSON.stringify(result.value.error))
    assert.deepEqual(result.value.value.runtime, { workspace_path: root, runtime_path: runtimePath,
      session_timeout_ms: -1 })
  }
  const missing = await loaded.value.apis.find(api => api.id === 22).invoke({ ...base, model_id: "missing-desktop-contract-fixture" })
  assert.equal(missing.error, null, JSON.stringify(missing.error))
  assert.equal(missing.value.value, null)
  assert.equal(missing.value.error.operation, "map_static_config")
  assert.deepEqual(Object.keys(missing.value.error).sort(), ["source", "operation", "type", "message", "data", "causes"].sort())
})
