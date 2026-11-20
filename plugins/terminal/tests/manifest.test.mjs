import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
const require = createRequire(import.meta.url);
const { parse } = require("smol-toml");
const Ajv2020 = require("ajv/dist/2020.js");
const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = () => json("../plugin.json");
const declaration = () => parse(readFileSync(new URL("../extension.toml", import.meta.url), "utf8"));

test("terminal manifest satisfies the canonical plugin schema", () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(json("../../../package/plugin/src/plugin.schema.json"));
  assert.equal(validate(manifest()), true, JSON.stringify(validate.errors));
});

test("dynamic terminal package keeps catalog, manifest, capability and runtime identity aligned", () => {
  const document = declaration(); const m = manifest();
  assert.equal(document.version, 1); assert.equal(document.extension.length, 1);
  const e = document.extension[0];
  assert.equal(e.id, "terminal"); assert.equal(m.id, e.id);
  assert.equal(e.capability, "panel.terminal"); assert.equal(e.view, "right.panel");
  assert.equal(e.logic, "process"); assert.equal(e.process_order, "serial");
  assert.equal(e.process_entry, m.execution.entry.replace(/^\.\//, ""));
  assert.equal(m.lifecycle.scope, "host"); assert.ok(m.execution.runtimes.includes("node"));
  assert.equal(e.script, "embedded.js"); assert.equal(e.style, "embedded.css");
  // X closes only its keyed Host tab; navigation still parks the view.
  assert.equal(e.switch_lifecycle, "dispose");
  assert.equal(e.tab_mode, "independent");
  assert.equal(json("../package.json").scripts.build.length > 0, true);
  assert.equal(m.capabilities.provides.filter(p => p.capability === e.capability).length, 1);
});

test("panel lifecycle APIs are uniquely declared and explicitly allowed by terminal capability", () => {
  const m = manifest();
  assert.equal(new Set(m.apis.map(a => a.id)).size, m.apis.length);
  assert.equal(new Set(m.apis.map(a => a.name)).size, m.apis.length);
  const capability = m.capabilities.provides.find(p => p.capability === "panel.terminal");
  for (const name of ["get_error", "describe", "open", "close", "uninstall"]) {
    const api = m.apis.find(a => a.name === name);
    assert.ok(api, "Missing " + name); assert.ok(capability.apis.includes(name), "Not allowed: " + name);
    assert.equal(api.input.type, "object");
  }
  const errorApi = m.apis.find(a => a.name === "get_error");
  assert.deepEqual(errorApi.input.required, []);
  assert.equal(errorApi.input.additionalProperties, false);
  assert.deepEqual(errorApi.input.properties, {});
  assert.equal(errorApi.output.type, "array");
  const open = m.apis.find(a => a.name === "open");
  for (const key of ["instanceId", "rendererOrigin"]) assert.ok(open.input.required.includes(key));
  assert.ok(m.apis.find(a => a.name === "close").input.required.includes("instanceId"));
  assert.equal(m.apis.find(a => a.name === "uninstall").output.type, "object");
});
