import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const require = createRequire(new URL("../../package.json", import.meta.url));
let toml;
try { toml = require("smol-toml"); }
catch { toml = createRequire(new URL("../../plugins/session-api/package.json", import.meta.url))("smol-toml"); }
const { parse } = toml;

export function checkConfig(root = DEFAULT_ROOT) {
  const violations = [];
  const settingsPath = path.join(root, "configs/settings.toml");
  const providersPath = path.join(root, "configs/providers.toml");
  const protocolsPath = path.join(root, "configs/model_protocol.json");
  const runtimePath = path.join(root, "configs/runtime.toml");
  const runtimeV2Path = path.join(root, "configs/runtimev2.toml");
  let settings, runtime, providerIds, protocolIds;
  try {
    const providers = parse(fs.readFileSync(providersPath, "utf8")).provider;
    if (!Array.isArray(providers) || !providers.length) throw new Error("Missing provider definitions");
    providerIds = new Set();
    for (const entry of providers) {
      if (typeof entry.id !== "string" || !entry.id
        || entry.transport !== "http_sse" || providerIds.has(entry.id))
        throw new Error("Invalid or duplicate provider; only http_sse is currently implemented");
      providerIds.add(entry.id);
    }
    protocolIds = new Set(Object.keys(JSON.parse(fs.readFileSync(protocolsPath, "utf8")).protocols));
  } catch (e) { violations.push({ code: "INVALID_PROVIDER_REGISTRY", detail: e.message }); }
  try { settings = parse(fs.readFileSync(settingsPath, "utf8")); }
  catch (e) { violations.push({ code: "INVALID_SETTINGS", detail: e.message }); }
  try { runtime = parse(fs.readFileSync(runtimePath, "utf8")); }
  catch (e) { violations.push({ code: "INVALID_RUNTIME", detail: e.message }); }
  try {
    const v2 = parse(fs.readFileSync(runtimeV2Path, "utf8"));
    if (v2.version !== 2) violations.push({ code: "INVALID_RUNTIME_V2_VERSION", detail: "runtimev2.version" });
    const permissions = v2.permissions;
    const roots = permissions?.read_execute_roots;
    // Session V2 has an explicit allow-list of network modes. The selected
    // mode still comes from Host's lease, never this config table.
    if (!permissions || Object.keys(permissions).some((key) =>
      key !== "read_execute_roots" && key !== "network_access")
      || !Array.isArray(roots) || roots.length === 0
      || roots.some((value) => typeof value !== "string" || !value
        || (!path.win32.isAbsolute(value) && !path.posix.isAbsolute(value))))
      violations.push({ code: "INVALID_RUNTIME_V2_ROOTS", detail: "permissions.read_execute_roots" });
    const allowedNetwork = permissions?.network_access;
    if (allowedNetwork !== undefined && (!Array.isArray(allowedNetwork)
      || allowedNetwork.length === 0
      || allowedNetwork.some((value) => value !== "none" && value !== "internet_client")
      || new Set(allowedNetwork).size !== allowedNetwork.length))
      violations.push({ code: "INVALID_RUNTIME_V2_NETWORK", detail: "permissions.network_access" });
    // Native V2 consumes only root policy. An account/runner table would be
    // ignored by this backend, so reject it rather than accepting stale grants.
    if (Object.hasOwn(v2, "sandbox"))
      violations.push({ code: "LEGACY_RUNTIME_V2_SANDBOX", detail: "sandbox" });
    if (v2.sandbox && Object.hasOwn(v2.sandbox, "password"))
      violations.push({ code: "PLAINTEXT_RUNTIME_V2_PASSWORD", detail: "sandbox.password" });
    if (typeof v2.runtime?.tool_runtime_executable?.path !== "string" || !v2.runtime.tool_runtime_executable.path)
      violations.push({ code: "INVALID_RUNTIME_V2_ARTIFACT", detail: "runtime.tool_runtime_executable.path" });
    for (const field of ["registry_mode", "executable_directory", "config_directory", "filesystem_access",
      "network_access", "apply", "traverse_ancestors"]) {
      if (v2.runtime && Object.hasOwn(v2.runtime, field))
        violations.push({ code: "LEGACY_RUNTIME_V2_PERMISSION", detail: `runtime.${field}` });
    }
  }
  catch (e) { violations.push({ code: "INVALID_RUNTIME_V2", detail: e.message }); }
  if (!settings || !runtime) return { checked: 0, violations };
  const models = settings.model;
  if (!Array.isArray(models) || models.length === 0) {
    violations.push({ code: "MODEL_ARRAY_REQUIRED", detail: "settings.model" });
    return { checked: 0, violations };
  }
  const ids = new Set();
  for (const [i, model] of models.entries()) {
    const field = `model[${i}]`;
    for (const required of ["model_id", "active_endpoint", "credential_id", "name", "compaction_prompt_path",
      "provider_id", "protocol_id"]) {
      if (typeof model?.[required] !== "string" || !model[required].trim())
        violations.push({ code: "INVALID_MODEL_FIELD", detail: `${field}.${required}` });
    }
    if (ids.has(model?.model_id)) violations.push({ code: "DUPLICATE_MODEL", detail: String(model.model_id) });
    ids.add(model?.model_id);
    if (providerIds && !providerIds.has(model.provider_id))
      violations.push({ code: "UNKNOWN_PROVIDER", detail: `${field}.provider_id` });
    if (protocolIds && !protocolIds.has(model.protocol_id))
      violations.push({ code: "UNKNOWN_PROTOCOL", detail: `${field}.protocol_id` });
    if (!Number.isSafeInteger(model?.context_limit) || model.context_limit <= 0)
      violations.push({ code: "INVALID_CONTEXT_LIMIT", detail: field });
    if (!Number.isSafeInteger(model?.compact_threshold) || model.compact_threshold <= 0
      || model.compact_threshold > model.context_limit)
      violations.push({ code: "INVALID_COMPACTION_THRESHOLD", detail: field });
    try {
      const url = new URL(model.active_endpoint);
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname) throw new Error("not an HTTP URL");
    }
    catch { violations.push({ code: "INVALID_ENDPOINT", detail: field }); }
    if (model.reasoning_effort !== undefined
      && (typeof model.reasoning_effort !== "string" || model.reasoning_effort.length === 0))
      violations.push({ code: "INVALID_REASONING_EFFORT", detail: field });
    if (model.reasoning_efforts !== undefined) {
      const efforts = model.reasoning_efforts;
      if (!Array.isArray(efforts)
        || efforts.some((effort) => typeof effort !== "string" || effort.length === 0)
        || new Set(efforts).size !== efforts.length
        || (efforts.length > 0 && model.reasoning_effort !== undefined
          && !efforts.includes(model.reasoning_effort))) {
        violations.push({ code: "INVALID_REASONING_EFFORTS", detail: field });
      }
    }
    if (model.multimodal !== undefined) {
      const modalities = model.multimodal;
      if (!Array.isArray(modalities)
        || modalities.some(value => value !== "image" && value !== "video" && value !== "audio")
        || new Set(modalities).size !== modalities.length)
        violations.push({ code: "INVALID_MODEL_MULTIMODAL", detail: field + ".multimodal" });
    }
    if (model.include_thinking_in_history !== undefined
      && typeof model.include_thinking_in_history !== "boolean")
      violations.push({ code: "INVALID_INCLUDE_THINKING_IN_HISTORY", detail: field });
  }
  if (!ids.has(settings.active_model)) violations.push({ code: "ACTIVE_MODEL_MISSING", detail: String(settings.active_model) });
  // Explicitly do NOT require one key per model or that credential_id matches provider.
  // A signature is an opaque key chosen in settings; multiple models may share it.
  const r = runtime.runtime;
  if (!r || !["refresh", "reconcile"].includes(r.registry_mode))
    violations.push({ code: "INVALID_REGISTRY_MODE", detail: "runtime.registry_mode" });
  for (const field of ["tool_result_timeout_ms", "session_timeout_ms"]) {
    if (!Number.isSafeInteger(r?.[field]) || r[field] < -1)
      violations.push({ code: "INVALID_TIMEOUT", detail: `runtime.${field}` });
  }
  if (typeof settings.tool_definitions_path !== "string" || !settings.tool_definitions_path)
    violations.push({ code: "TOOL_DEFINITIONS_REQUIRED", detail: "tool_definitions_path" });
  // Validate paths structurally, but never demand hard-coded D:/ paths on Linux CI.
  for (const file of fs.readdirSync(path.join(root, "configs"))) {
    if (!file.endsWith(".json")) continue;
    try { JSON.parse(fs.readFileSync(path.join(root, "configs", file), "utf8")); }
    catch (error) { violations.push({ code: "INVALID_CONFIG_JSON", detail: `${file}: ${error.message}` }); }
  }
  return { checked: models.length, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, violations } = checkConfig(process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_ROOT);
  for (const v of violations) console.error(`FAIL ${v.code}: ${v.detail}`);
  console.log(`configuration: ${checked} models, ${violations.length} violation(s)`);
  if (violations.length) process.exitCode = 1;
}
