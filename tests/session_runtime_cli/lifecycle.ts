import { normalize_error } from "@hh/error-contract";
import type { HHError } from "@hh/error-contract";
import type { Result } from "../../lib/session-runtime-v2/src/index.ts";

/** Observe streams immediately, then close the runtime before draining them. */
export async function runWithStreams<T>(
    streams: readonly Promise<void>[],
    run: () => Promise<void>,
    close: () => Promise<T>,
): Promise<Result<T>> {
    const observed = Promise.allSettled(streams);
    const errors: HHError[] = [];
    const remember = (error: unknown): void => {
        const original = normalize_error(error, {
            source: "session_runtime_cli", operation: "run_runtime",
        });
        if (!errors.includes(original)) errors.push(original);
    };
    let value: T | null = null;
    try {
        await run();
    } catch (error) {
        remember(error);
    }
    try {
        value = await close();
    } catch (error) {
        remember(error);
    }
    for (const result of await observed) {
        if (result.status === "rejected") remember(result.reason);
    }
    if (errors.length === 0) return { value: value as T, error: null };
    return {
        value: null,
        error: errors.length === 1 ? errors[0]! : {
            source: "session_runtime_cli", operation: "run_runtime",
            type: "dependency_error", message: "Runtime operations failed",
            data: [], causes: errors,
        },
    };
}
