import { createInterface, type Interface } from "node:readline";
import type { Readable } from "node:stream";
import { normalize_error } from "@hh/error-contract";
import type { HHError } from "@hh/error-contract";

type ToolIdentity = { turn_id: number | bigint; tool_index: number | bigint };

/** The CLI is the caller that sends one explicit IPC permit per approval. */
export class ToolApprovalGate {
    readonly #automatic: boolean;
    readonly #input: Readable;
    readonly #display: (value: unknown) => void;
    readonly #changed: () => void;
    #reader: Interface | null = null;
    #current: ToolIdentity | null = null;
    #approved = false;
    #closed = false;
    #failure: HHError | null = null;

    constructor(input: Readable, automatic: boolean, display: (value: unknown) => void, changed: () => void = () => {}) {
        this.#input = input;
        this.#automatic = automatic;
        this.#display = display;
        this.#changed = changed;
    }

    ready(turnId: number | bigint, toolIndex: number | bigint): boolean {
        if (this.#automatic) return true;
        if (this.#reader === null) {
            this.#reader = createInterface({ input: this.#input, terminal: false });
            this.#reader.on("line", line => {
                if (this.#current !== null && line.trim().toLowerCase() === "approve") {
                    this.#approved = true;
                    this.#changed();
                }
            });
            this.#reader.on("close", () => { this.#closed = true; this.#changed(); });
            this.#reader.on("error", error => {
                this.#failure = normalize_error(error, { source: "session_runtime_cli", operation: "approve_tool" });
                this.#changed();
            });
        }
        if (this.#current?.turn_id !== turnId || this.#current.tool_index !== toolIndex) {
            this.#current = { turn_id: turnId, tool_index: toolIndex };
            this.#approved = false;
            this.#display({ ...this.#current, message: "Gõ approve rồi Enter để chạy tool này. Model vẫn tiếp tục stream." });
        }
        if (this.#approved) {
            this.#current = null;
            this.#approved = false;
            return true;
        }
        if (this.#failure !== null) throw this.#failure;
        if (this.#closed || this.#input.readableEnded || this.#input.destroyed) {
            const error: HHError = { source: "session_runtime_cli", operation: "approve_tool", type: "state_error",
                message: "Approval input closed while a tool was waiting", data: [this.#current], causes: [] };
            throw error;
        }
        return false;
    }

    close(): void {
        this.#reader?.close();
        this.#reader = null;
        this.#current = null;
        this.#input.pause();
    }
}
