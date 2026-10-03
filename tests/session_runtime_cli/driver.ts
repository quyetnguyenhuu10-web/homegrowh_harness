import { normalize_error, type HHError } from "@hh/plugin-loader";
import type { RuntimeActivity } from "./activity.ts";
import type { SessionRuntimeConfig, UInt64 } from "../../plugins/session-api/src/commands.ts";
import type { RegistrationOutcome } from "./readiness.ts";

export type SessionState = "request" | "streaming" | "finished" | "closed";
export type CommandResult = {
    command_id: number | bigint;
    session_id?: UInt64;
    state: SessionState | "unregistered" | "registering";
    result: unknown;
};
export type RequestStatus = {
    turn_id: number | bigint;
    model_finished: boolean;
    tools_seen: number;
    tools_completed: number;
    next_tool: { tool_index: number | bigint; ready: boolean; tool_call: unknown } | null;
};
export type SessionCommand = (name: string, ...args: unknown[]) => Promise<CommandResult>;

/** An IPC caller waits for Session notifications and explicitly permits each head. */
export async function driveSession(
    command: SessionCommand,
    initialState: string,
    activity: RuntimeActivity,
    approvals: { ready: (turnId: number | bigint, toolIndex: number | bigint) => boolean },
): Promise<void> {
    let state = initialState;
    while (state !== "finished") {
        switch (state) {
            case "registering":
            case "request":
                await command("declare_request");
                state = (await command("start_request")).state;
                break;
            case "streaming": {
                const version = activity.version;
                const status = (await command("request_status")).result as RequestStatus;
                if (status.next_tool?.ready && approvals.ready(status.turn_id, status.next_tool.tool_index)) {
                    await command("approve_tool", status.turn_id, status.next_tool.tool_index);
                } else if (status.model_finished && status.tools_completed === status.tools_seen) {
                    state = (await command("complete_request", status.turn_id)).state;
                } else {
                    await activity.wait(version);
                }
                break;
            }
            default: {
                const error: HHError = { source: "session_runtime_cli", operation: "run_session", type: "state_error",
                    message: "Runtime entered an unexpected state", data: [{ state }], causes: [] };
                throw error;
            }
        }
    }
}

/** Register a batch once, target each Session explicitly, then close the batch. */
export async function driveRuntime(
    command: SessionCommand,
    config: SessionRuntimeConfig,
    run: (sessionId: UInt64, initialState: string, command: SessionCommand) => Promise<void>,
    nextRegistration: () => Promise<RegistrationOutcome>,
): Promise<void> {
    const registered = await command("register_session", config);
    const result = registered.result as { sessions?: Array<{ session_id: UInt64; state: string }> } | null;
    if (registered.state !== "registering" || !Array.isArray(result?.sessions)
        || result.sessions.length !== config.sessions.length
        || result.sessions.some((session, index) => session === null || typeof session !== "object"
            || (session.session_id !== index && session.session_id !== BigInt(index)) || session.state !== "registering")) {
        throw { source: "session_runtime_cli", operation: "register_session", type: "protocol_error",
            message: "Runtime registration returned an invalid session batch",
            data: [{ response: registered }], causes: [] } satisfies HHError;
    }
    const errors: HHError[] = [];
    try {
        for (let index = 0; index < result.sessions.length; ++index) {
            const outcome = await nextRegistration();
            if (outcome.error !== null) {
                errors.push(outcome.error);
                continue;
            }
            const selected: SessionCommand = (name, ...args) => command(name, outcome.session_id, ...args);
            try { await run(outcome.session_id, outcome.state, selected); }
            catch (error) { errors.push(normalize_error(error, { source: "session_runtime_cli", operation: "run_session" })); }
        }
    } catch (error) {
        errors.push(normalize_error(error, { source: "session_runtime_cli", operation: "wait_registration" }));
    }
    try {
        const closed = await command("close");
        if (closed.state !== "closed") {
            throw { source: "session_runtime_cli", operation: "close", type: "state_error",
                message: "Close returned an unexpected state", data: [{ state: closed.state }], causes: [] } satisfies HHError;
        }
    } catch (error) {
        errors.push(normalize_error(error, { source: "session_runtime_cli", operation: "close" }));
    }
    const failures = [...new Set(errors)];
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
        throw { source: "session_runtime_cli", operation: "run_runtime", type: "dependency_error",
            message: "Runtime sessions encountered multiple failures", data: [], causes: failures } satisfies HHError;
    }
}
