import { resolve } from "node:path";
import { deserialize, serialize } from "node:v8";
import { normalize_error } from "./error.js";
import { PluginRegistry } from "./loader/registry.js";
import type { PluginHandle } from "./plugin.js";
import type { HHError, PluginResult } from "./result.js";

type HubPacket = { kind: "data" | "receipt"; payload: Uint8Array; status: string; message_id: string };
type HubPort = {
    register(address: string): Promise<string>;
    receive(handle: string): Promise<HubPacket>;
    send(address: string, payload: Uint8Array, reply_address?: string): Promise<string>;
    close(): void;
};
type HubConstructor = { connect(endpoint: string, executable: string): Promise<HubPort> };

export type PluginHubRequest = {
    id: string;
    manifest: string;
    method: "load" | "call" | "invoke";
    name?: string;
    args?: unknown[];
    reply_address: string;
};
export type PluginHubResponse = {
    id: string;
    result: PluginResult<unknown>;
};
export type PluginHubReady =
    | { type: "ready"; ok: true }
    | { type: "ready"; ok: false; error: HHError };

function isRequest(value: unknown): value is PluginHubRequest {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    if (!("id" in value) || !("manifest" in value) || !("method" in value)
        || !("reply_address" in value)) return false;
    return typeof value.id === "string" && value.id.length > 0
        && typeof value.manifest === "string" && value.manifest.length > 0
        && (value.method === "load" || value.method === "call" || value.method === "invoke")
        && typeof value.reply_address === "string" && value.reply_address.length > 0
        && (value.method === "load" || ("name" in value && typeof value.name === "string"
            && "args" in value && Array.isArray(value.args)));
}

function isHubModule(value: unknown): value is { HubChannel: HubConstructor } {
    return typeof value === "object" && value !== null && "HubChannel" in value
        && typeof value.HubChannel === "function"
        && "connect" in value.HubChannel && typeof value.HubChannel.connect === "function";
}

/** One resident Loader registry per service, with stable handles across multiple clients. */
export function createPluginHubDispatcher(registry: Pick<PluginRegistry, "load"> = new PluginRegistry()) {
    const handles = new Map<string, Promise<PluginResult<PluginHandle>>>();
    const load = (manifest: string): Promise<PluginResult<PluginHandle>> => {
        const path = resolve(manifest);
        let result = handles.get(path);
        if (result === undefined) {
            result = registry.load(path).then((loaded) => {
                if (loaded.error !== null) handles.delete(path); // Allow retry after failed load.
                return loaded;
            }).catch((error: unknown) => {
                handles.delete(path);
                throw error;
            });
            handles.set(path, result);
        }
        return result;
    };
    return async (request: PluginHubRequest): Promise<PluginResult<unknown>> => {
        const loaded = await load(request.manifest);
        if (loaded.error !== null) return loaded;
        const handle = loaded.value;
        if (request.method === "load") {
            return { error: null, value: {
                manifest: handle.manifest,
                apis: handle.apis.map((api) => ({
                    id: api.id, name: api.name, input: api.input, output: api.output,
                })),
            } };
        }
        const name = request.name ?? "";
        if (request.method === "call") return handle.call(name, ...(request.args ?? []));
        const api = handle.apis.find((candidate) => candidate.name === name);
        if (api === undefined) {
            return { value: null, error: {
                source: "plugin_loader", operation: "api_resolve", type: "protocol_error",
                message: "Plugin API was not found",
                data: [{ pluginId: handle.manifest.id, code: "api_not_found", value: name }], causes: [],
            } };
        }
        return api.invoke(request.args?.[0]);
    };
}

export async function runPluginHubService(): Promise<void> {
    const endpoint = process.env.HH_PLUGIN_HUB_ENDPOINT;
    const executable = process.env.HH_PLUGIN_HUB_EXECUTABLE;
    const address = process.env.HH_PLUGIN_HUB_SERVICE_ADDRESS ?? "plugin.registry.requests";
    if (!endpoint || !executable) throw new Error("Plugin Hub endpoint or executable is not configured");

    // Runtime import avoids a compile-time dependency from Loader's own TypeScript
    // project into lib/message_hub. The protocol and implementation are shared.
    const hubModulePath = "../../../lib/message_hub/ts/hub-channel.ts";
    const hubModule: unknown = await import(hubModulePath);
    if (!isHubModule(hubModule)) throw new Error("Shared Message Hub client was not exported");
    const { HubChannel } = hubModule;
    const hub = await HubChannel.connect(endpoint, executable);
    const dispatch = createPluginHubDispatcher();
    let handle: string;
    try {
        handle = await hub.register(address);
        await hub.send("host.plugin.ready", serialize({ type: "ready", ok: true } satisfies PluginHubReady));
    } catch (cause) {
        const error = normalize_error(cause, { source: "plugin_hub_service", operation: "startup" });
        try { await hub.send("host.plugin.ready", serialize({
            type: "ready", ok: false, error,
        } satisfies PluginHubReady)); } catch { /* Parent observes service process exit. */ }
        hub.close();
        throw error;
    }

    const onSignal = () => { hub.close(); process.exit(0); };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    try {
        for (;;) {
            const packet = await hub.receive(handle);
            if (packet.kind === "receipt") {
                if (packet.status !== "accepted" && packet.status !== "delivered") {
                    process.stderr.write(`Plugin Hub delivery status: ${packet.status}, id: ${packet.message_id}\n`);
                }
                continue;
            }
            // The receive loop must NEVER await a business operation: a pending
            // stream_event must not prevent cancel_session on another request.
            void (async () => {
                let replyAddress = "";
                let id = "";
                try {
                    const raw: unknown = deserialize(packet.payload);
                    if (!isRequest(raw)) throw new Error("Invalid Plugin Hub request envelope");
                    replyAddress = raw.reply_address;
                    id = raw.id;
                    let result: PluginResult<unknown>;
                    try { result = await dispatch(raw); }
                    catch (cause) {
                        result = { value: null, error: normalize_error(cause, {
                            source: "plugin_hub_service", operation: raw.method,
                        }) };
                    }
                    await hub.send(replyAddress, serialize({ id, result } satisfies PluginHubResponse));
                } catch (cause) {
                    const error = normalize_error(cause, {
                        source: "plugin_hub_service", operation: "dispatch",
                    });
                    if (replyAddress && id) {
                        try {
                            await hub.send(replyAddress, serialize({
                                id, result: { value: null, error },
                            } satisfies PluginHubResponse));
                            return;
                        } catch { /* Broken caller mailbox; report original failure below. */ }
                    }
                    process.stderr.write(`Plugin Hub request failed: ${error.message}\n`);
                }
            })();
        }
    } finally {
        hub.close();
    }
}

if (import.meta.main) {
    await runPluginHubService();
}
