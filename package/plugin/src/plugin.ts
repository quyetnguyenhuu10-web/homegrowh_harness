import type { PluginResult } from "./result.contract.js";

export type PluginReference = readonly [
    type: string,
    value: string,
];

export type PluginFilesystemPermission = {
    target: string;
    access: "read_only" | "read_write";
};

export type PluginSandbox = {
    enabled: boolean;
    filesystem: PluginFilesystemPermission[];
    network: "none" | "internet_client";
};

export type PluginExecution = {
    mode: "module";
    runtimes: Array<"node" | "bun" | "electron">;
    entry: string;
};

export type PluginLifecycle = {
    scope: "host" | "session" | "invocation";
};

export type JsonSchema = boolean | Record<string, unknown>;

export type PluginApi = {
    id: number;
    name: string;
    input: JsonSchema;
    output: JsonSchema;
};

export type PluginCapability = {
    capability: string;
    version?: string;
};

export type PluginProvidedCapability = PluginCapability & {
    /** Explicit allowlist of plugin API names exposed through this capability. */
    apis: string[];
    /** Host-mediated capabilities are declared, but never resolved by Plugin Service. */
    routing?: "plugin_service" | "host";
};

export type PluginCapabilities = {
    provides: PluginProvidedCapability[];
    requires?: PluginCapability[];
};

export type PluginManifest = {
    id: string;
    version: string;
    api_version: number;
    execution: PluginExecution;
    lifecycle: PluginLifecycle;
    sandbox: PluginSandbox;
    references: PluginReference[];
    capabilities?: PluginCapabilities;
    apis: PluginApi[];
    data: unknown;
};

export type PluginRequest = {
    api: number;
    input?: unknown;
};

export interface Plugin {
    invoke(request: PluginRequest): unknown;
}

export type PluginModule = {
    plugin: Plugin;
};

export interface PluginApiHandle {
    readonly id: number;
    readonly name: string;
    readonly input: JsonSchema;
    readonly output: JsonSchema;

    invoke(input: unknown): Promise<PluginResult<unknown>>;
}

export interface PluginHandle {
    readonly manifest: PluginManifest;
    readonly apis: readonly PluginApiHandle[];

    call(name: string, ...args: unknown[]): Promise<PluginResult<unknown>>;
}
