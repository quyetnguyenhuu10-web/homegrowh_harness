import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { ServiceResult } from "../protocol.js";
import type { PluginCapabilities, PluginCapability } from "../index.js";
import { normalize_error } from "@hh/error-contract";

export type DiscoveredPlugin = {
    id: string;
    version: string;
    manifestPath: string;
    capabilities: PluginCapabilities;
};

export type CapabilityProvider = {
    owner: DiscoveredPlugin;
    version: string;
};

export type Discovery = {
    /** Dependencies appear before their consumers. */
    plugins: DiscoveredPlugin[];
    /** Unambiguous capabilities that can be resolved by Plugin Service. */
    providers: Map<string, CapabilityProvider>;
    /** Host-routed permissions may have several owners and are not service-resolvable. */
    hostProviders: Map<string, CapabilityProvider[]>;
};

function error(operation: string, type: string, message: string, detail: unknown): ServiceResult<never> {
    return { value: null, error: {
        source: "plugin_service", operation, type, message, data: [detail], causes: [],
    } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCapability(value: unknown): value is PluginCapability {
    return isRecord(value) && Object.keys(value).every((key) => key === "capability" || key === "version")
        && typeof value.capability === "string" && value.capability.length > 0
        && (value.version === undefined || (typeof value.version === "string" && value.version.length > 0));
}

function isProvidedCapability(value: unknown): value is PluginCapabilities["provides"][number] {
    return isRecord(value)
        && Object.keys(value).every((key) => key === "capability" || key === "version" || key === "apis" || key === "routing")
        && typeof value.capability === "string" && value.capability.length > 0
        && (value.version === undefined || (typeof value.version === "string" && value.version.length > 0))
        && (value.routing === undefined || value.routing === "plugin_service" || value.routing === "host")
        && Array.isArray(value.apis) && value.apis.length > 0
        && value.apis.every((api: unknown) => typeof api === "string" && api.length > 0)
        && new Set(value.apis).size === value.apis.length;
}

function isCapabilities(value: unknown): value is PluginCapabilities {
    return isRecord(value)
        && Object.keys(value).every((key) => key === "provides" || key === "requires")
        && Array.isArray(value.provides) && value.provides.length > 0
        && value.provides.every(isProvidedCapability)
        && (value.requires === undefined || (Array.isArray(value.requires) && value.requires.every(isCapability)));
}

function validateApiMappings(
    candidate: Record<string, unknown>, capabilities: PluginCapabilities, manifestPath: string,
): ServiceResult<null> {
    if (!Array.isArray(candidate.apis) || !candidate.apis.every(api =>
        isRecord(api) && typeof api.name === "string" && api.name.length > 0)) {
        return error("capability_validate", "validation_error",
            "Plugin APIs must be declared before capability mapping", { manifestPath });
    }
    const declared: string[] = [];
    for (const api of candidate.apis) {
        if (isRecord(api) && typeof api.name === "string") declared.push(api.name);
    }
    if (new Set(declared).size !== declared.length) {
        return error("capability_validate", "validation_error",
            "Plugin API names must be unique", { manifestPath });
    }
    const valid = new Set(declared);
    const owner = new Map<string, string>();
    for (const provided of capabilities.provides) {
        for (const name of provided.apis) {
            if (!valid.has(name)) {
                return error("capability_validate", "validation_error",
                    "Capability refers to undeclared API",
                    { manifestPath, capability: provided.capability, name });
            }
            const existing = owner.get(name);
            if (existing !== undefined) {
                return error("capability_validate", "validation_error",
                    "Plugin API is assigned to more than one capability",
                    { manifestPath, name, capabilities: [existing, provided.capability] });
            }
            owner.set(name, provided.capability);
        }
    }
    const unassigned = declared.filter(name => !owner.has(name));
    if (unassigned.length > 0) {
        return error("capability_validate", "validation_error",
            "Plugin APIs must be assigned to a capability",
            { manifestPath, unassigned });
    }
    return { value: null, error: null };
}

/**
 * Read manifest metadata before importing implementations. Resolve each dependency
 * from a single provider; reject missing/ambiguous/version-conflicting bindings and cycles.
 */
export async function discoverCapabilityPlugins(directory: string): Promise<ServiceResult<Discovery>> {
    const plugins: DiscoveredPlugin[] = [];
    let manifestPath = directory;
    try {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            manifestPath = path.join(directory, entry.name, "plugin.json");
            let raw: string;
            try {
                raw = await readFile(manifestPath, "utf8");
            } catch (cause) {
                if (isRecord(cause) && cause.code === "ENOENT") continue;
                throw cause;
            }
            let candidate: unknown;
            try {
                candidate = JSON.parse(raw);
            } catch (cause) {
                return { value: null, error: {
                    source: "plugin_service", operation: "manifest_parse", type: "protocol_error",
                    message: "Plugin manifest is not valid JSON",
                    data: [{ manifestPath }],
                    causes: [normalize_error(cause, { source: "plugin_service", operation: "json_parse" })],
                } };
            }
            if (!isRecord(candidate) || candidate.capabilities === undefined) continue;
            if (typeof candidate.id !== "string" || candidate.id.length === 0
                || typeof candidate.version !== "string" || candidate.version.length === 0
                || !isCapabilities(candidate.capabilities)) {
                return error("capability_validate", "validation_error",
                    "Plugin capabilities manifest is invalid", { manifestPath });
            }
            const mapping = validateApiMappings(candidate, candidate.capabilities, manifestPath);
            if (mapping.error !== null) return mapping;
            plugins.push({
                id: candidate.id, version: candidate.version,
                manifestPath, capabilities: candidate.capabilities,
            });
        }
    } catch (cause) {
        return { value: null, error: {
            source: "plugin_service", operation: "discover", type: "dependency_error",
            message: "Plugin manifest discovery failed",
            data: [{ directory, manifestPath }],
            causes: [normalize_error(cause, { source: "plugin_service", operation: "manifest_read" })],
        } };
    }

    const ids = new Set<string>();
    const providers = new Map<string, CapabilityProvider>();
    const hostProviders = new Map<string, CapabilityProvider[]>();
    for (const plugin of plugins) {
        if (ids.has(plugin.id)) {
            return error("capability_validate", "protocol_error", "Duplicate plugin ID",
                { plugin_id: plugin.id, manifestPath: plugin.manifestPath });
        }
        ids.add(plugin.id);
        for (const provided of plugin.capabilities.provides) {
            const provider = { owner: plugin, version: provided.version ?? plugin.version };
            const host = hostProviders.get(provided.capability);
            const singleton = providers.get(provided.capability);
            if (provided.routing === "host") {
                if (singleton) {
                    return error("capability_validate", "protocol_error", "Capability has conflicting routing",
                        { capability: provided.capability, providers: [singleton.owner.id, plugin.id] });
                }
                if (host) host.push(provider);
                else hostProviders.set(provided.capability, [provider]);
                continue;
            }
            if (host) {
                return error("capability_validate", "protocol_error", "Capability has conflicting routing",
                    { capability: provided.capability, providers: [...host.map(item => item.owner.id), plugin.id] });
            }
            if (singleton) {
                return error("capability_validate", "protocol_error", "Capability has multiple providers",
                    { capability: provided.capability, providers: [singleton.owner.id, plugin.id] });
            }
            providers.set(provided.capability, provider);
        }
    }

    const ordered: DiscoveredPlugin[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const chain: string[] = [];
    const validate = (plugin: DiscoveredPlugin): ServiceResult<null> => {
        if (visited.has(plugin.id)) return { value: null, error: null };
        if (visiting.has(plugin.id)) {
            return error("dependency_validate", "dependency_error", "Plugin dependency cycle",
                { cycle: [...chain.slice(chain.indexOf(plugin.id)), plugin.id] });
        }
        visiting.add(plugin.id);
        chain.push(plugin.id);
        for (const required of plugin.capabilities.requires ?? []) {
            const host = hostProviders.get(required.capability);
            if (host) {
                return error("dependency_validate", "dependency_error",
                    "Required capability is host-mediated",
                    { plugin_id: plugin.id, capability: required.capability,
                        providers: host.map(provider => provider.owner.id) });
            }
            const provider = providers.get(required.capability);
            if (!provider) {
                return error("dependency_validate", "dependency_error", "Required capability is missing",
                    { plugin_id: plugin.id, capability: required.capability, version: required.version });
            }
            if (required.version !== undefined && required.version !== provider.version) {
                return error("dependency_validate", "dependency_error", "Required capability version conflicts",
                    { plugin_id: plugin.id, capability: required.capability,
                        required_version: required.version, provider_version: provider.version,
                        provider_id: provider.owner.id });
            }
            const dependency = validate(provider.owner);
            if (dependency.error !== null) return dependency;
        }
        chain.pop();
        visiting.delete(plugin.id);
        visited.add(plugin.id);
        ordered.push(plugin);
        return { value: null, error: null };
    };
    for (const plugin of plugins) {
        const checked = validate(plugin);
        if (checked.error !== null) return checked;
    }
    return { value: { plugins: ordered, providers, hostProviders }, error: null };
}
