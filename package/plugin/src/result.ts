import type { HHError, PluginErrorInput, PluginResult, Result } from "./result.contract.js";
import { failure as makeFailure, success as makeSuccess } from "./result.shared_leaf.js";
import { requireErrorPort } from "./error.shared_leaf.js";
import type { ErrorContext, ErrorPort } from "./error_port.contract.js";
import { QueueStorage } from "./queue_storage.shared_leaf.js";
export type { HHError, Result, PluginErrorInput, PluginErrorSource, PluginLoaderError, PluginLoaderOperation, PluginResult } from "./result.contract.js";

// Public signatures remain pinned to the HHError Result contract. These refer
// to the same runtime functions used inside independent Loader operations.
export const success: <T>(value: T) => PluginResult<T> = makeSuccess;
export const failure: (error: HHError) => Result<never> = makeFailure;

/** Read one operation's error without copying or consuming it. */
export function get_error(input: PluginErrorInput): HHError | null {
    return input.result.error;
}

// Result owns the published error collector and immutable Result access.
// State storage stays in the independent FIFO shared primitive; no second
// normalizer or transport/error policy is instantiated by this public API.
export class PluginErrorQueue {
    readonly #errors = new QueueStorage<HHError>();
    readonly #context: ErrorContext;
    readonly #errorPort: ErrorPort;

    constructor(errorPort: ErrorPort, context: ErrorContext = { source: "plugin_loader", operation: "invoke" }) {
        this.#errorPort = requireErrorPort(errorPort);
        this.#context = context;
    }

    push(error: unknown, context: Partial<ErrorContext> = {}): HHError {
        const normalized = this.#errorPort.normalize_error(error, { ...this.#context, ...context });
        return this.#errors.push(normalized);
    }

    drain(): HHError[] {
        return this.#errors.drain();
    }

    get size(): number {
        return this.#errors.size;
    }
}
