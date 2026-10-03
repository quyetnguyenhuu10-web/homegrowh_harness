import { is_hh_error, normalize_error, type HHError } from "@hh/plugin-loader";
import type { UInt64 } from "../../plugins/session-api/src/commands.ts";

export type RegistrationOutcome =
    | { session_id: UInt64; state: "request"; error: null }
    | { session_id: UInt64; state: "registration_failed"; error: HHError };

type Waiter = { resolve: (outcome: RegistrationOutcome) => void; reject: (error: HHError) => void };

/** Preserve registrar outcomes that arrive before command #1 completes. */
export class RuntimeReadiness {
    readonly #sessionCount: number;
    readonly #seen = new Set<number>();
    readonly #outcomes: RegistrationOutcome[] = [];
    readonly #waiters: Waiter[] = [];
    #failure: HHError | null = null;

    constructor(sessionCount: number) {
        this.#sessionCount = sessionCount;
    }

    event(event: { source?: unknown; type?: unknown; data?: unknown }): void {
        if (event.source !== "session_runtime"
            || (event.type !== "session_ready" && event.type !== "session_registration_failed")) return;
        const data = event.data as { session_id: UInt64; state?: string; error?: HHError };
        const index = typeof data?.session_id === "bigint" ? Number(data.session_id) : data?.session_id;
        if (!Number.isSafeInteger(index) || index < 0 || index >= this.#sessionCount || this.#seen.has(index)
            || (event.type === "session_ready" && data.state !== "request")
            || (event.type === "session_registration_failed" && !is_hh_error(data.error))) {
            throw { source: "session_runtime_cli", operation: "wait_registration", type: "protocol_error",
                message: "Registration notification has invalid data or a duplicate session_id",
                data: [{ event, session_count: this.#sessionCount }], causes: [] } satisfies HHError;
        }
        this.#seen.add(index);
        const outcome: RegistrationOutcome = event.type === "session_ready"
            ? { session_id: data.session_id, state: "request", error: null }
            : { session_id: data.session_id, state: "registration_failed", error: data.error! };
        const waiter = this.#waiters.shift();
        if (waiter) waiter.resolve(outcome);
        else this.#outcomes.push(outcome);
    }

    next(): Promise<RegistrationOutcome> {
        if (this.#failure !== null) return Promise.reject(this.#failure);
        const outcome = this.#outcomes.shift();
        if (outcome) return Promise.resolve(outcome);
        return new Promise((resolve, reject) => { this.#waiters.push({ resolve, reject }); });
    }

    fail(error: unknown): void {
        this.#failure ??= normalize_error(error, { source: "session_runtime_cli", operation: "wait_registration" });
        for (const waiter of this.#waiters.splice(0)) waiter.reject(this.#failure);
    }

    close(): void {
        if (this.#seen.size === this.#sessionCount) return;
        this.fail({ source: "session_runtime_cli", operation: "wait_registration", type: "state_error",
            message: "Runtime event stream closed before registration finished",
            data: [{ pending_session_ids: Array.from({ length: this.#sessionCount }, (_, index) => index)
                .filter(index => !this.#seen.has(index)) }], causes: [] } satisfies HHError);
    }

    closeSession(sessionId: UInt64): void {
        const index = typeof sessionId === "bigint" ? Number(sessionId) : sessionId;
        if (Number.isSafeInteger(index) && index >= 0 && index < this.#sessionCount && this.#seen.has(index)) return;
        this.fail({ source: "session_runtime_cli", operation: "wait_registration", type: "state_error",
            message: "Session event stream closed before registration finished",
            data: [{ session_id: sessionId }], causes: [] } satisfies HHError);
    }
}
