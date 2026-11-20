import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { ValidateFunction } from "ajv";
import manifestSchema from "../plugin.schema.json" with { type: "json" };
import { createValidator } from "./schema.shared_leaf.js";
import path from "node:path";
import type { JsonSchema, Plugin, PluginApi, PluginApiHandle, PluginHandle, PluginManifest } from "../plugin.js";
import { captureError, makeError, requireErrorPort } from "../error.shared_leaf.js";
import type { ErrorPort } from "../error_port.contract.js";
import { failure, success } from "../result.shared_leaf.js";
import type { PluginResult } from "../result.contract.js";
import type { PluginLoaderOperation } from "../result.contract.js";

import type { PluginLoadAllResult } from "../loader.contract.js";
export type { PluginLoadAllResult } from "../loader.contract.js";

// These records are internal to one registry operation and have no consumers
// outside the owner that validates manifests, loads modules and creates handles.
type LoadedApi = {
    descriptor: PluginApi;
    validateInput: ValidateFunction;
    validateOutput: ValidateFunction;
};

type LoadedPlugin = {
    manifest: PluginManifest;
    plugin: Plugin;
    apis: Map<number, LoadedApi>;
    errorPort: ErrorPort;
};

/** Invoking a validated API is exclusively the responsibility of its handle;
 * this single implementation used to live in a separate one-consumer leaf. */
async function invokeLoadedApi(
    loaded: LoadedPlugin,
    api: LoadedApi,
    input: unknown,
): Promise<PluginResult<unknown>> {
    let operation: PluginLoaderOperation = "input_validate";
    const context = { pluginId: loaded.manifest.id, apiId: api.descriptor.id };
    const { is_hh_error, normalize_error } = loaded.errorPort;
    try {
        if (!api.validateInput(input)) {
            return failure(makeError(operation, "validation_error", "Plugin input validation failed",
                [{ ...context, direction: "input", schema_errors: structuredClone(api.validateInput.errors) }]));
        }

        operation = "invoke";
        let output = await loaded.plugin.invoke({ api: api.descriptor.id, input });
        operation = "output_validate";
        if (api.descriptor.name === "get_error" && Array.isArray(output) && !output.every(is_hh_error)) {
            output = output.map((error) => normalize_error(error, {
                source: loaded.manifest.id, operation: "invoke", data: [context],
            }));
        }
        if (!api.validateOutput(output)) {
            return failure(makeError(operation, "validation_error", "Plugin output validation failed",
                [{ ...context, direction: "output", schema_errors: structuredClone(api.validateOutput.errors) }]));
        }
        return success(output);
    } catch (cause) {
        return failure(captureError(loaded.errorPort, operation, cause, context));
    }
}

function requiredArguments(api: LoadedApi): readonly string[] | null {
    const input = api.descriptor.input;
    if (
        typeof input !== "object"
        || input === null
        || !Array.isArray(input.required)
        || !input.required.every((name) => typeof name === "string")
    ) {
        return null;
    }
    return input.required;
}

function mapArguments(
    loaded: LoadedPlugin,
    api: LoadedApi,
    args: readonly unknown[],
): PluginResult<Record<string, unknown>> {
    const required = requiredArguments(api);
    const context = {
        pluginId: loaded.manifest.id,
        apiId: api.descriptor.id,
    };

    if (required === null) {
        return failure(makeError("argument_map", "protocol_error", "Positional argument mapping is unavailable",
            [{ ...context, code: "positional_mapping_unavailable" }]));
    }

    if (required.length !== args.length) {
        return failure(makeError("argument_map", "protocol_error", "Argument count does not match the API",
            [{ ...context,
                code: "argument_count_mismatch",
                expected: required.length,
                actual: args.length,
            }]));
    }

    const input: Record<string, unknown> = {};
    for (let i = 0; i < required.length; ++i) {
        input[required[i]] = args[i];
    }
    return { value: input, error: null };
}

class PluginApiHandleImpl implements PluginApiHandle {
    readonly #loaded: LoadedPlugin;
    readonly #api: LoadedApi;

    constructor(loaded: LoadedPlugin, api: LoadedApi) {
        this.#loaded = loaded;
        this.#api = api;
    }

    get id(): number { return this.#api.descriptor.id; }
    get name(): string { return this.#api.descriptor.name; }
    get input(): JsonSchema { return structuredClone(this.#api.descriptor.input); }
    get output(): JsonSchema { return structuredClone(this.#api.descriptor.output); }

    invoke(input: unknown): Promise<PluginResult<unknown>> {
        return invokeLoadedApi(this.#loaded, this.#api, input);
    }
}

export class PluginHandleImpl implements PluginHandle {
    readonly #loaded: LoadedPlugin;
    readonly #apis: readonly PluginApiHandle[];

    constructor(loaded: LoadedPlugin) {
        this.#loaded = loaded;
        this.#apis = Object.freeze(Array.from(
            loaded.apis.values(),
            (api) => new PluginApiHandleImpl(loaded, api),
        ));
    }

    get manifest(): PluginManifest { return structuredClone(this.#loaded.manifest); }
    get apis(): readonly PluginApiHandle[] { return this.#apis; }

    call(name: string, ...args: unknown[]): Promise<PluginResult<unknown>> {
        const api = Array.from(this.#loaded.apis.values()).find(
            (candidate) => candidate.descriptor.name === name,
        );
        if (api === undefined) {
            return Promise.resolve(failure(makeError("api_resolve", "protocol_error", "Plugin API was not found",
                [{ pluginId: this.#loaded.manifest.id, code: "api_not_found", value: name }])));
        }

        const mapped = mapArguments(this.#loaded, api, args);
        if (mapped.error !== null) {
            return Promise.resolve(mapped);
        }
        return invokeLoadedApi(this.#loaded, api, mapped.value);
    }
}

function hasRequiredGetErrorContract(manifest: PluginManifest): boolean {
    const api = manifest.apis.find((candidate) => candidate.name === "get_error");
    if (api === undefined) {
        return false;
    }

    const input = api.input;
    const output = api.output;
    if (
        typeof input !== "object"
        || input === null
        || Array.isArray(input)
        || input.type !== "object"
        || input.additionalProperties !== false
        || !Array.isArray(input.required)
        || input.required.length !== 0
        || typeof input.properties !== "object"
        || input.properties === null
        || Array.isArray(input.properties)
        || Object.keys(input.properties).length !== 0
    ) {
        return false;
    }

    return (
        typeof output === "object"
        && output !== null
        && !Array.isArray(output)
        && output.type === "array"
        && (output.items === undefined || output.items === true
            || (typeof output.items === "object" && output.items !== null && !Array.isArray(output.items)))
    );
}

export function parseManifest(
    value: unknown, errorPort: ErrorPort, context: Record<string, unknown> = {},
): PluginResult<PluginManifest> {
    errorPort = requireErrorPort(errorPort);
    try {
        const validate = createValidator().compile<PluginManifest>(manifestSchema);
        if (!validate(value)) {
            return failure(makeError("manifest_validate", "validation_error", "Manifest validation failed",
                [{ ...context, schema_errors: structuredClone(validate.errors) }]));
        }

        const ids = new Set<number>();
        const names = new Set<string>();
        for (const [index, api] of value.apis.entries()) {
            const field = "apis[" + index + "]";
            if (!Number.isSafeInteger(api.id)) {
                return failure(makeError("manifest_validate", "validation_error", "API ID is not a safe integer",
                    [{ ...context, pluginId: value.id, apiId: api.id,
                        code: "unsafe_api_id", field: field + ".id", value: api.id }]));
            }
            if (ids.has(api.id) || names.has(api.name)) {
                return failure(makeError("manifest_validate", "validation_error", "Duplicate API identifier",
                    [{ ...context, pluginId: value.id, apiId: api.id,
                        code: ids.has(api.id) ? "duplicate_api_id" : "duplicate_api_name",
                        field: field + (ids.has(api.id) ? ".id" : ".name"),
                        value: ids.has(api.id) ? api.id : api.name,
                    }]));
            }
            ids.add(api.id);
            names.add(api.name);
        }
        if (!value.apis.some((api) => api.name === "get_error")) {
            return failure(makeError("manifest_validate", "protocol_error", "Required API is missing",
                [{ ...context, pluginId: value.id, code: "missing_required_api", value: "get_error" }]));
        }
        if (!hasRequiredGetErrorContract(value)) {
            return failure(makeError("manifest_validate", "protocol_error", "Required API contract is invalid",
                [{ ...context, pluginId: value.id, code: "invalid_required_api_contract", value: "get_error" }]));
        }
        return success(value);
    } catch (cause) {
        return failure(captureError(errorPort, "manifest_validate", cause, context));
    }
}

/** Schema compilation is part of loading one module, including the stage
 * metadata attached to errors when a plugin's API schema cannot compile. */
function compileApis(
    manifest: PluginManifest, errorPort: ErrorPort, context: Record<string, unknown> = {},
): PluginResult<Map<number, LoadedApi>> {
    let apiId: number | undefined;
    let direction: "input" | "output" | undefined;
    try {
        const ajv = createValidator();
        const apis = new Map<number, LoadedApi>();
        for (const api of manifest.apis) {
            apiId = api.id;
            direction = "input";
            const validateInput = ajv.compile(api.input);
            direction = "output";
            const validateOutput = ajv.compile(api.output);
            apis.set(api.id, { descriptor: api, validateInput, validateOutput });
        }
        return success(apis);
    } catch (cause) {
        return failure(captureError(errorPort, "schema_compile", cause, {
            ...context, pluginId: manifest.id,
            ...(apiId === undefined ? {} : { apiId }),
            ...(direction === undefined ? {} : { direction }),
        }));
    }
}

function isPlugin(value: unknown): value is Plugin {
    return typeof value === "object" && value !== null
        && "invoke" in value && typeof value.invoke === "function";
}

/** Loading one plugin module and compiling its APIs share the same error
 * staging and manifest identity, so they are owned by this registry operation. */
async function loadPlugin(
    manifestPath: string,
    supportedApiVersion: number,
    manifestParser: (value: unknown, context: Record<string, unknown>) => PluginResult<PluginManifest>,
    errorPort: ErrorPort,
): Promise<PluginResult<LoadedPlugin>> {
    let operation: PluginLoaderOperation = "manifest_read";
    let pluginId: string | undefined;
    try {
        const raw = await readFile(manifestPath, "utf8");
        operation = "manifest_parse";
        const parsed = manifestParser(JSON.parse(raw), { manifestPath });
        if (parsed.error !== null) {
            return parsed;
        }

        const manifest = parsed.value;
        pluginId = manifest.id;
        if (manifest.api_version !== supportedApiVersion) {
            return failure(makeError("manifest_validate", "protocol_error", "Unsupported plugin API version",
                [{ manifestPath, pluginId,
                    code: "unsupported_api_version",
                    value: manifest.api_version,
                    expected: supportedApiVersion,
                }]));
        }

        operation = "module_resolve";
        const root = path.dirname(path.resolve(manifestPath));
        const entryPath = path.resolve(root, manifest.execution.entry);
        const relativeEntry = path.relative(root, entryPath);
        if (
            relativeEntry === ".."
            || relativeEntry.startsWith(".." + path.sep)
            || path.isAbsolute(relativeEntry)
        ) {
            return failure(makeError(operation, "protocol_error", "Plugin entry is outside its directory",
                [{ manifestPath, pluginId, code: "entry_outside_plugin_directory", entryPath, root }]));
        }

        operation = "module_import";
        const module: unknown = await import(pathToFileURL(entryPath).href);
        operation = "module_validate";
        const plugin = typeof module === "object" && module !== null && "plugin" in module
            ? module.plugin
            : undefined;
        if (!isPlugin(plugin)) {
            return failure(makeError(operation, "protocol_error", "Plugin export is invalid",
                [{ manifestPath, pluginId, code: "invalid_plugin_export", expected: "plugin.invoke(request)" }]));
        }

        const apis = compileApis(manifest, errorPort, { manifestPath });
        if (apis.error !== null) {
            return apis;
        }
        return success({ manifest, plugin, apis: apis.value, errorPort });
    } catch (cause) {
        return failure(captureError(errorPort, operation, cause, {
            manifestPath, ...(pluginId === undefined ? {} : { pluginId }),
        }));
    }
}

export class PluginRegistry {
    /** Host and resident registry use the same already-owned manifest validator. */
    static parseManifest(value: unknown, errorPort: ErrorPort,
                         context: Record<string, unknown> = {}): PluginResult<PluginManifest> {
        return parseManifest(value, requireErrorPort(errorPort), context);
    }
    readonly #plugins = new Map<string, PluginHandle>();
    readonly #apiVersion: number;
    readonly #errorPort: ErrorPort;

    constructor(errorPort: ErrorPort, apiVersion = 1) {
        this.#errorPort = requireErrorPort(errorPort);
        this.#apiVersion = apiVersion;
    }

    async load(manifestPath: string): Promise<PluginResult<PluginHandle>> {
        const loaded = await loadPlugin(manifestPath, this.#apiVersion,
            (value, context) => parseManifest(value, this.#errorPort, context), this.#errorPort);
        if (loaded.error !== null) {
            return loaded;
        }
        const pluginId = loaded.value.manifest.id;
        try {
            if (this.#plugins.has(pluginId)) {
                return failure(makeError("register", "protocol_error", "Plugin ID is already registered",
                    [{ manifestPath, pluginId, code: "duplicate_plugin_id", value: pluginId }]));
            }
            const handle = new PluginHandleImpl(loaded.value);
            this.#plugins.set(pluginId, handle);
            return success(handle);
        } catch (cause) {
            return failure(captureError(this.#errorPort, "register", cause, { manifestPath, pluginId }));
        }
    }

    async loadAll(rootDirectory: string): Promise<PluginLoadAllResult> {
        const plugins: PluginHandle[] = [];
        let manifestPath = rootDirectory;
        try {
            const entries = await readdir(rootDirectory, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory()) {
                    continue;
                }
                manifestPath = path.join(rootDirectory, entry.name, "plugin.json");
                const result = await this.load(manifestPath);
                if (result.error !== null) {
                    // A directory without a manifest is not a plugin.
                    if (
                        result.error.operation === "manifest_read"
                        && result.error.type === "system_error"
                        && result.error.data.some((item) => typeof item === "object" && item !== null
                            && (item as { code?: unknown }).code === "ENOENT")
                    ) {
                        continue;
                    }
                    return { plugins, error: result.error };
                }
                plugins.push(result.value);
            }
            return { plugins, error: null };
        } catch (cause) {
            return {
                plugins,
                error: captureError(this.#errorPort, "directory_read", cause, { rootDirectory, manifestPath }),
            };
        }
    }

    list(): PluginHandle[] {
        return Array.from(this.#plugins.values());
    }
}

