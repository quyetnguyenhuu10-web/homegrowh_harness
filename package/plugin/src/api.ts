import { QueueStorage } from "./queue_storage.shared_leaf.js";
import type { Plugin, PluginRequest } from "./plugin.js";
import { makeError } from "./error.shared_leaf.js";

const Api = { getError: 1 } as const;
// All entries originate from makeError and already satisfy the six-field contract.
const errors = new QueueStorage<ReturnType<typeof makeError>>();

async function invoke(request: PluginRequest): Promise<unknown> {
    if (request.api === Api.getError) {
        return errors.drain();
    }

    const error = errors.push(makeError("invoke", "protocol_error",
        "Unsupported plugin API", [{ code: "api_not_found", apiId: request.api }]));
    throw error;
}

export const plugin: Plugin = { invoke };
