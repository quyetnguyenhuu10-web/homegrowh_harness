import { normalize_error, type HHError } from "@hh/plugin-loader";
import type { UInt64 } from "../../plugins/session-api/src/commands.ts";

type Waiter = { resolve: () => void; reject: (error: HHError) => void };

/** Remember changes that arrive while an IPC snapshot is in flight. */
export class RuntimeActivity {
    readonly #sessionId: string | null;
    #version = 0;
    #failure: HHError | null = null;
    readonly #waiters = new Set<Waiter>();

    constructor(sessionId?: UInt64) {
        this.#sessionId = sessionId === undefined ? null : String(sessionId);
    }

    get version(): number { return this.#version; }

    notify(): void {
        ++this.#version;
        for (const waiter of this.#waiters) waiter.resolve();
        this.#waiters.clear();
    }

    event(event: { source?: unknown; type?: unknown; references?: unknown }): void {
        if (this.#sessionId !== null && (!Array.isArray(event.references)
            || !event.references.some(reference => typeof reference === "object" && reference !== null
                && reference.type === "session_id" && reference.value === this.#sessionId))) return;
        if (event.source === "sessions" && (event.type === "tool_ready"
            || event.type === "request_finished" || event.type === "request_failed")) this.notify();
    }

    fail(error: unknown): void {
        this.#failure ??= normalize_error(error, { source: "session_runtime_cli", operation: "wait_runtime" });
        for (const waiter of this.#waiters) waiter.reject(this.#failure);
        this.#waiters.clear();
    }

    close(): void {
        this.fail({ source: "session_runtime_cli", operation: "wait_runtime", type: "state_error",
            message: "Runtime event stream closed", data: [], causes: [] });
    }

    wait(version: number): Promise<void> {
        if (this.#failure !== null) return Promise.reject(this.#failure);
        if (version !== this.#version) return Promise.resolve();
        return new Promise((resolve, reject) => { this.#waiters.add({ resolve, reject }); });
    }
}
