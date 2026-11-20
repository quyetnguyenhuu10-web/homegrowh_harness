/** Independent Plugin Service process owned by the Chat Workspace CLI app.
 * The reusable Plugin Loader never imports Message Hub, runs a process, or
 * knows the Host's request mailbox. One Public composition creates one real
 * resident registry and the original capability dispatch lifecycle. */
import { resolve } from "node:path";
import { deserialize, serialize } from "node:v8";
import { HubChannel } from "@hh/message-hub/channel";
import { is_hh_error, normalize_error } from "@hh/error-contract";
import { PluginRegistry, createPluginService } from "@hh/plugin";
import { SERVICE_READY_ADDRESS, SERVICE_REQUEST_ADDRESS, type ServiceResponse,
  type ServiceReady, type ServiceRequest, type ServiceResult } from "@hh/plugin/protocol";
function isRequest(input: unknown): input is ServiceRequest {
    if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
    if (!("id" in input) || typeof input.id !== "string" || !input.id
        || !("reply_address" in input) || typeof input.reply_address !== "string" || !input.reply_address
        || !("method" in input)) return false;
    if (input.method === "resolve") return "capability" in input
        && typeof input.capability === "string" && input.capability.length > 0
        && (!("version" in input) || input.version === undefined
            || typeof input.version === "string" && input.version.length > 0);
    if (input.method !== "invoke") return false;
    if (!("instance_id" in input) || typeof input.instance_id !== "string" || !input.instance_id
        || !("generation" in input) || typeof input.generation !== "number"
        || !Number.isSafeInteger(input.generation) || input.generation < 1
        || !("capability" in input) || typeof input.capability !== "string" || !input.capability
        || !("name" in input) || typeof input.name !== "string" || !input.name) return false;
    if (!("input" in input) || typeof input.input !== "object" || input.input === null
        || Array.isArray(input.input) || "args" in input) return false;
    const prototype: unknown = Object.getPrototypeOf(input.input);
    return prototype === null || prototype === Object.prototype;
}

export async function runPluginService(): Promise<void> {
    const endpoint = process.env.HH_PLUGIN_HUB_ENDPOINT;
    const executable = process.env.HH_PLUGIN_HUB_EXECUTABLE;
    if (!endpoint || !executable) throw {
        source: "plugin_service", operation: "startup", type: "validation_error",
        message: "Message Hub endpoint or executable is missing", data: [], causes: [],
    };
    const hub = await HubChannel.connect(endpoint, executable);
    let handle: string;
    try {
        handle = await hub.register(SERVICE_REQUEST_ADDRESS);
        const pluginDirectory = process.env.HH_PLUGIN_DIRECTORY
            ?? resolve(import.meta.dirname, "../../..");
        const errorPort = { normalize_error, is_hh_error };
        const loaded = await createPluginService(pluginDirectory,
          new PluginRegistry(errorPort), errorPort);
        if (loaded.error !== null) {
            await hub.send(SERVICE_READY_ADDRESS, serialize({
                type: "ready", ok: false, error: loaded.error,
            } satisfies ServiceReady));
            throw loaded.error;
        }
        await hub.send(SERVICE_READY_ADDRESS, serialize({ type: "ready", ok: true } satisfies ServiceReady));
        const onSignal = () => { hub.close(); process.exit(0); };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        for (;;) {
            const packet = await hub.receive(handle);
            if (packet.kind === "receipt") continue;
            // Concurrent dispatch allows a blocking stream event and a cancellation
            // command to progress independently through one service mailbox.
            void (async () => {
                let replyAddress = "";
                let id = "";
                let requestContext: Record<string, unknown> = {};
                let responseBytes = 0;
                try {
                    const raw: unknown = deserialize(Buffer.from(packet.payload));
                    if (typeof raw === "object" && raw !== null) {
                        if ("reply_address" in raw && typeof raw.reply_address === "string") replyAddress = raw.reply_address;
                        if ("id" in raw && typeof raw.id === "string") id = raw.id;
                    }
                    if (isRequest(raw)) requestContext = { method: raw.method, capability: raw.capability,
                        ...(raw.method === "invoke" ? { name: raw.name, instance_id: raw.instance_id } : {}) };
                    const result: ServiceResult<unknown> = isRequest(raw)
                        ? await loaded.value.dispatch(raw)
                        : { value: null, error: {
                            source: "plugin_service", operation: "decode_request", type: "protocol_error",
                            message: "Invalid Plugin Service request", data: [], causes: [],
                        } };
                    if (replyAddress) {
                        const response = serialize({ id, result } satisfies ServiceResponse);
                        responseBytes = response.length;
                        await hub.send(replyAddress, response);
                    }
                } catch (cause) {
                    const root = normalize_error(cause, { source: "plugin_service", operation: "dispatch" });
                    const error = { source: "plugin_service", operation: "dispatch", type: "dependency_error",
                        message: "Plugin response could not be delivered",
                        data: [{ rpc_id: id, ...requestContext, response_bytes: responseBytes }], causes: [root] };
                    if (replyAddress) {
                        try {
                            await hub.send(replyAddress, serialize({
                                id, result: { value: null, error },
                            } satisfies ServiceResponse));
                            return;
                        } catch (deliveryCause) {
                            error.causes.push(normalize_error(deliveryCause, {
                                source: "plugin_service", operation: "dispatch_error_delivery",
                            }));
                        }
                    }
                    process.stderr.write(JSON.stringify(error) + "\n");
                }
            })();
        }
    } finally {
        hub.close();
    }
}

// Run the canonical service protocol only when Bun launches this child entry.
if (import.meta.main) await runPluginService();
