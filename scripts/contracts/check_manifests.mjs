import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(new URL("../../package.json", import.meta.url));
const Ajv2020 = require("ajv/dist/2020").default;

export function checkManifests(root = DEFAULT_ROOT) {
  const violations = [];
  const schema = JSON.parse(fs.readFileSync(path.join(root, "package/plugin_loader/src/plugin.schema.json"), "utf8"));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(schema);
  const apiValidator = new Ajv2020({ strict: true, allErrors: true });
  const uint64Max = (1n << 64n) - 1n;
  apiValidator.addKeyword({
    keyword: "x-hh-type", schemaType: "string",
    metaSchema: { enum: ["uint64", "uint64-positive"] },
    validate(kind, value) {
      const integer = typeof value === "bigint" ? value
        : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
      return integer !== null && integer >= 0n && integer <= uint64Max
        && (kind === "uint64" || integer > 0n);
    },
  });
  const manifests = [];
  for (const family of ["plugins", "package"]) {
    const directory = path.join(root, family);
    if (!fs.existsSync(directory)) continue;
    for (const subdir of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!subdir.isDirectory()) continue;
      const file = path.join(directory, subdir.name, "plugin.json");
      if (fs.existsSync(file)) manifests.push(file);
    }
  }
  const ids = new Map();
  for (const file of manifests) {
    const rel = path.relative(root, file).replaceAll("\\", "/");
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (e) {
      violations.push({ code: "INVALID_JSON", file: rel, detail: e.message });
      continue;
    }
    if (!validate(manifest)) {
      for (const error of validate.errors ?? []) {
        violations.push({ code: "MANIFEST_SCHEMA", file: rel, detail: `${error.instancePath || "/"} ${error.message}` });
      }
      continue;
    }
    if (ids.has(manifest.id)) {
      violations.push({ code: "DUPLICATE_PLUGIN_ID", file: rel, detail: `${manifest.id} already used by ${ids.get(manifest.id)}` });
    }
    ids.set(manifest.id, rel);
    const apiIds = new Set();
    const apiNames = new Set();
    for (const api of manifest.apis) {
      if (!Number.isSafeInteger(api.id) || apiIds.has(api.id))
        violations.push({ code: "INVALID_API_ID", file: rel, detail: String(api.id) });
      if (apiNames.has(api.name))
        violations.push({ code: "DUPLICATE_API_NAME", file: rel, detail: api.name });
      apiIds.add(api.id);
      apiNames.add(api.name);
      for (const direction of ["input", "output"]) {
        try { apiValidator.compile(api[direction]); }
        catch (e) {
          violations.push({ code: "INVALID_API_SCHEMA", file: rel,
            detail: `${api.name}.${direction}: ${e.message}` });
        }
      }
    }
    const getError = manifest.apis.find((api) => api.name === "get_error");
    if (!getError || getError.input?.type !== "object"
      || getError.input.additionalProperties !== false
      || !Array.isArray(getError.input.required) || getError.input.required.length !== 0
      || !getError.input.properties || Object.keys(getError.input.properties).length !== 0
      || getError.output?.type !== "array") {
      violations.push({ code: "GET_ERROR_CONTRACT", file: rel, detail: "Expected empty input object and output array" });
    }
    const pluginDir = path.dirname(file);
    const entry = path.resolve(pluginDir, manifest.execution.entry);
    if (entry !== pluginDir && !entry.startsWith(pluginDir + path.sep)) {
      violations.push({ code: "PLUGIN_ENTRY_ESCAPE", file: rel, detail: manifest.execution.entry });
    } else {
      const relative = path.relative(pluginDir, entry);
      const srcEquivalent = path.join(pluginDir, "src", path.basename(relative).replace(/\.js$/, ".ts"));
      // The repo may be checked before build; validate its source counterpart.
      if (!fs.existsSync(entry) && !fs.existsSync(srcEquivalent)) {
        violations.push({ code: "PLUGIN_ENTRY_MISSING", file: rel, detail: `${manifest.execution.entry} (or ${path.relative(pluginDir, srcEquivalent)})` });
      }
    }
  }
  return { checked: manifests.length, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, violations } = checkManifests(process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT);
  for (const v of violations) console.error(`FAIL ${v.code}: ${v.file}: ${v.detail}`);
  console.log(`manifest contracts: ${checked} manifests, ${violations.length} violation(s)`);
  if (violations.length) process.exitCode = 1;
}
