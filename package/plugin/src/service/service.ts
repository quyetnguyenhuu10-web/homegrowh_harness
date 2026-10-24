import { randomUUID } from "node:crypto";
import type { PluginApiHandle, PluginHandle } from "../index.js";
import { PluginRegistry } from "../../dist/index.js";
import type {
    ServiceDescriptor, ServiceRequest, ServiceResult,
} from "../protocol.js";
import { discoverCapabilityPlugins } from "./discovery.ts";
import { is_hh_error, normalize_error } from "@hh/error-contract";
import type { HHError } from "@hh/error-contract";

type CapabilityInstance = {
    instance_id: string;
    generation: number;
    capability: string;
    version: string;
    allowed: ReadonlyMap<string, PluginApiHandle>;
};

export type PluginService = {
    dispatch(request: ServiceRequest): Promise<ServiceResult<unknown>>;
};

function failure(
    operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = [],
): ServiceResult<never> {
    return { value: null, error: { source: "plugin_service", operation, type, message, data, causes } };
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
    const prototype: unknown = Object.getPrototypeOf(input);
    return prototype === null || prototype === Object.prototype;
}

function flattenResult(result: ServiceResult<unknown>): ServiceResult<unknown> {
    if (result.error !== null) return result;
    const value = result.value;
    if (typeof value !== "object" || value === null || Array.isArray(value)
        || Object.keys(value).length !== 2
        || !Object.hasOwn(value, "value") || !Object.hasOwn(value, "error")) return result;
    const resultValue = Object.getOwnPropertyDescriptor(value, "value");
    const resultError = Object.getOwnPropertyDescriptor(value, "error");
    if (!resultValue || !resultError || !("value" in resultValue) || !("value" in resultError)) {
        return failure("invoke", "protocol_error", "Plugin returned an invalid Result descriptor");
    }
    const innerValue: unknown = resultValue.value;
    const innerError: unknown = resultError.value;
    if (innerError === null) return { value: innerValue, error: null };
    if (is_hh_error(innerError)) return { value: null, error: innerError };
    return failure("invoke", "protocol_error", "Plugin returned an invalid Result error",
        [{ error: innerError }]);
}

/**
 * Resident Service owns Loader and issues one opaque handle per capability.
 * Several capability handles can point to one loaded plugin, but cannot borrow
 * each other's API permissions, even with an altered client capability field.
 */
export async function createPluginService(
    pluginDirectory: string,
    registry: Pick<PluginRegistry, "load"> = new PluginRegistry(),
): Promise<ServiceResult<PluginService>> {
    const discovered = await discoverCapabilityPlugins(pluginDirectory);
    if (discovered.error !== null) return discovered;
    const instances = new Map<string, CapabilityInstance>();
    const providers = new Map<string, CapabilityInstance>();
    const hostCapabilities = discovered.value.hostProviders;
    for (const plugin of discovered.value.plugins) {
        let loaded: Awaited<ReturnType<PluginRegistry["load"]>>;
        try {
            loaded = await registry.load(plugin.manifestPath);
        } catch (cause) {
            return failure("startup", "dependency_error", "Plugin Loader failed",
                [{ plugin_id: plugin.id }],
                [normalize_error(cause, { source: "plugin_loader", operation: "load" })]);
        }
        if (loaded.error !== null) {
            return failure("startup", "dependency_error", "Plugin failed to load",
                [{ plugin_id: plugin.id }], [loaded.error]);
        }
        const handle: PluginHandle = loaded.value;
        const apis = new Map(handle.apis.map(api => [api.name, api]));
        for (const provided of plugin.capabilities.provides) {
            const allowed = new Map<string, PluginApiHandle>();
            for (const name of provided.apis) {
                const api = apis.get(name);
                if (api === undefined) {
                    return failure("startup", "dependency_error", "Loaded plugin is missing a declared API",
                        [{ plugin_id: plugin.id, capability: provided.capability, name }]);
                }
                allowed.set(name, api);
            }
            const instance: CapabilityInstance = {
                instance_id: randomUUID(), generation: 1,
                capability: provided.capability,
                version: provided.version ?? plugin.version, allowed,
            };
            instances.set(instance.instance_id, instance);
            if (!hostCapabilities.has(instance.capability)) providers.set(instance.capability, instance);
        }
    }
    return { error: null, value: {
        async dispatch(request) {
            if (request.method === "resolve") {
                const host = hostCapabilities.get(request.capability);
                if (host) {
                    return failure("resolve", "dependency_error", "Capability is host-mediated",
                        [{ capability: request.capability,
                            providers: host.map(provider => provider.owner.id) }]);
                }
                const provider = providers.get(request.capability);
                if (provider === undefined) {
                    return failure("resolve", "dependency_error", "Capability is unavailable",
                        [{ capability: request.capability }]);
                }
                if (request.version !== undefined && provider.version !== request.version) {
                    return failure("resolve", "dependency_error", "Capability version conflicts",
                        [{ capability: request.capability, requested_version: request.version,
                            provider_version: provider.version, code: "version_mismatch" }]);
                }
                const descriptor: ServiceDescriptor = {
                    capability: provider.capability,
                    instance_id: provider.instance_id,
                    generation: provider.generation,
                    apis: Array.from(provider.allowed.values(), api => ({
                        id: api.id, name: api.name, input: api.input, output: api.output,
                    })),
                };
                return { value: descriptor, error: null };
            }
            const instance = instances.get(request.instance_id);
            if (instance === undefined || instance.generation !== request.generation) {
                return failure("invoke", "protocol_error", "Unknown or stale plugin instance",
                    [{ instance_id: request.instance_id, generation: request.generation, code: "stale_handle" }]);
            }
            if (instance.capability !== request.capability) {
                return failure("invoke", "protocol_error", "Capability does not match issued handle",
                    [{ instance_id: request.instance_id, capability: request.capability,
                        code: "capability_mismatch" }]);
            }
            const api = instance.allowed.get(request.name);
            if (api === undefined) {
                return failure("invoke", "protocol_error", "API is not provided by this capability",
                    [{ capability: instance.capability, name: request.name, code: "api_not_allowed" }]);
            }
            try {
                if (!isPlainObject(request.input)) {
                    return failure("invoke", "validation_error", "Plugin invoke input must be an object",
                        [{ capability: instance.capability, name: request.name, code: "invalid_input" }]);
                }
                return flattenResult(await api.invoke(request.input));
            } catch (cause) {
                return failure("invoke", "dependency_error", "Plugin API invocation failed",
                    [{ capability: instance.capability, name: request.name }],
                    [normalize_error(cause, { source: "plugin_loader", operation: "invoke" })]);
            }
        },
    } };
}
