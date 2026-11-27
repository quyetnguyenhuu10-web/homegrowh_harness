import type { HHError } from "@hh/error-contract";
import type { RuntimeActivity } from "./activity.ts";

export type SessionState = "request" | "streaming" | "finished" | "closed";
export type CommandResult = {
    command_id: number | bigint;
    state: SessionState | "unregistered";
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
    config: Record<string, unknown>,
    apply: boolean,
    activity: RuntimeActivity,
    approvals: { ready: (turnId: number | bigint, toolIndex: number | bigint) => boolean },
): Promise<void> {
    let state = (await command("register_session", config, apply)).state;
    while (state !== "finished") {
        switch (state) {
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
    const closed = await command("close");
    if (closed.state !== "closed") {
        const error: HHError = { source: "session_runtime_cli", operation: "close", type: "state_error",
            message: "Close returned an unexpected state", data: [{ state: closed.state }], causes: [] };
        throw error;
    }
}
