import { failure, makeError, success, type Result } from "./error.shared_leaf.js";
import { isUInt64, type UInt64 } from "./uint64.shared_leaf.js";
export { isUInt64 } from "./uint64.shared_leaf.js";
export type { UInt64 } from "./uint64.shared_leaf.js";

export type CommandId = UInt64;

export type StreamingRequestStatus = {
    turn_id: UInt64;
    model_finished: boolean;
    tools_seen: UInt64;
    tools_completed: UInt64;
    next_tool: { tool_index: UInt64; tool_call: unknown; ready: boolean } | null;
    context_usage: UInt64;
    context_limit: UInt64;
    checkpoint_exact: boolean;
};

export type SessionConfigV2 = {
    model: {
        id: string; url: string; credential_signature: string; reasoning_effort?: string;
        /** Model feature declarations; only image execution is implemented for now. */
        multimodal?: Array<"image" | "video" | "audio">;
    };
    protocol: { registry_path: string; include_thinking_in_history?: boolean };
    conversation: {
        history: unknown[]; current: unknown; compaction_prompt: string;
        context_prompt?: string;
        // Trusted Host conversation identifier, never a model tool argument.
        terminal_owner_id?: string;
        conversation_db_path?: string;
    };
    tools: { definitions: unknown[]; groups?: Record<string, unknown[]>; result_timeout_ms: number };
    context: { limit_tokens: UInt64; compact_threshold_tokens: UInt64 };
    runtime: {
        workspace_path: string;
        runtime_path: string;
        session_timeout_ms: number;
    };
};

export type SessionConfig = SessionConfigV2;

type SessionConfigWireV2 = Omit<SessionConfigV2, "context"> & {
    context: { limit_tokens: bigint; compact_threshold_tokens: bigint };
};

type SessionConfigWire = SessionConfigWireV2;

export type SessionCommand =
    | readonly [bigint, 1, SessionConfigWire]
    | readonly [bigint, 2]
    | readonly [bigint, 8]
    | readonly [bigint, 9]
    | readonly [bigint, 10]
    | readonly [bigint, 11, { turn_id: bigint; tool_index: bigint }]
    | readonly [bigint, 12, { turn_id: bigint }]
    | readonly [bigint, 13];

export function uint64(value: UInt64, operation = "uint64", field = "value", positive = false): Result<bigint> {
    if (!isUInt64(value) || (positive && value === (typeof value === "bigint" ? 0n : 0))) {
        return failure(makeError(operation, "validation_error",
            positive ? "Value must be a positive uint64" : "Value must be a uint64",
            [{ field, value: typeof value === "bigint" ? value.toString() : value }]));
    }
    return success(typeof value === "bigint" ? value : BigInt(value));
}

function invalid(field: string, value: unknown, message: string): Result<never> {
    return failure(makeError("register_session", "validation_error", message, [{ field, value: value ?? null }]));
}

function validPath(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

export function registerSession(commandId: CommandId, config: SessionConfig): Result<SessionCommand> {
    const id = uint64(commandId, "register_session", "command_id", true);
    if (id.error !== null) return failure(id.error);
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
        return invalid("config", config, "config must be a SessionConfig object");
    }
    if (!("model" in config))
        return invalid("model", undefined, "Session V2 requires grouped config");
    if (!config.model || typeof config.model.id !== "string" || !config.model.id
        || typeof config.model.url !== "string" || !config.model.url
        || typeof config.model.credential_signature !== "string" || !config.model.credential_signature)
        return invalid("model", config.model, "model requires id, url and credential_signature");
    if (config.model.reasoning_effort !== undefined
        && (typeof config.model.reasoning_effort !== "string" || !config.model.reasoning_effort))
        return invalid("reasoning_effort", config.model.reasoning_effort, "reasoning_effort must be a nonempty string");
    if (config.model.multimodal !== undefined
        && (!Array.isArray(config.model.multimodal)
        || config.model.multimodal.some(item => !["image", "video", "audio"].includes(item))
        || new Set(config.model.multimodal).size !== config.model.multimodal.length))
        return invalid("model.multimodal", config.model.multimodal,
            "multimodal must be a unique list containing only image, video or audio");
    if (!config.protocol || !validPath(config.protocol.registry_path))
        return invalid("protocol.registry_path", config.protocol, "protocol.registry_path must be a path");
    if (config.protocol.include_thinking_in_history !== undefined
        && typeof config.protocol.include_thinking_in_history !== "boolean")
        return invalid("protocol.include_thinking_in_history",
            config.protocol.include_thinking_in_history, "include_thinking_in_history must be a boolean");
    if (!config.conversation || !Array.isArray(config.conversation.history)
        || typeof config.conversation.current !== "object" || config.conversation.current === null
        || Array.isArray(config.conversation.current))
        return invalid("conversation", config.conversation, "conversation history/current is invalid");
    if (config.conversation.terminal_owner_id !== undefined
        && (typeof config.conversation.terminal_owner_id !== "string"
        || config.conversation.terminal_owner_id.length < 1
        || config.conversation.terminal_owner_id.length > 160
        || /[\x00-\x1f]/.test(config.conversation.terminal_owner_id)))
        return invalid("conversation.terminal_owner_id", config.conversation.terminal_owner_id,
            "terminal_owner_id must be a nonempty trusted conversation identifier");
    if (config.conversation.conversation_db_path !== undefined
        && (typeof config.conversation.conversation_db_path !== "string"
        || !config.conversation.conversation_db_path
        || !/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(config.conversation.conversation_db_path)
        || config.conversation.conversation_db_path.includes("\0")))
        return invalid("conversation.conversation_db_path", config.conversation.conversation_db_path,
            "conversation_db_path must be a trusted absolute Windows path");
    if (!config.tools || !Array.isArray(config.tools.definitions)
        || !Number.isInteger(config.tools.result_timeout_ms)
        || (config.tools.result_timeout_ms !== -1 && config.tools.result_timeout_ms <= 0))
        return invalid("tools", config.tools, "tools definitions/timeout is invalid");
    if (config.tools.groups !== undefined
        && (typeof config.tools.groups !== "object" || config.tools.groups === null
        || Array.isArray(config.tools.groups)
        || Object.entries(config.tools.groups).some(([name, definitions]) =>
            !/^[a-z][a-z0-9_]*$/.test(name) || !Array.isArray(definitions))))
        return invalid("tools.groups", config.tools.groups, "Tool groups must map names to definitions arrays");
    if (!config.runtime || !validPath(config.runtime.workspace_path)
        || !validPath(config.runtime.runtime_path))
        return invalid("runtime", config.runtime, "runtime configuration is invalid");
    const limit = uint64(config.context?.limit_tokens, "register_session", "context.limit_tokens", true);
    if (limit.error !== null) return failure(limit.error);
    const threshold = uint64(config.context?.compact_threshold_tokens, "register_session", "context.compact_threshold_tokens");
    if (threshold.error !== null) return failure(threshold.error);
    return success([id.value, 1, {
        ...config,
        context: { limit_tokens: limit.value, compact_threshold_tokens: threshold.value },
    }]);
}

function command(commandId: CommandId, kind: 2 | 8 | 9 | 10 | 13, operation: string): Result<SessionCommand> {
    const id = uint64(commandId, operation, "command_id", true);
    return id.error === null ? success([id.value, kind]) : failure(id.error);
}

export function declareRequest(id: CommandId): Result<SessionCommand> { return command(id, 2, "declare_request"); }
export function closeSession(id: CommandId): Result<SessionCommand> { return command(id, 8, "close"); }
export function cancelSession(id: CommandId): Result<SessionCommand> { return command(id, 13, "cancel_session"); }
export function startRequest(id: CommandId): Result<SessionCommand> { return command(id, 9, "start_request"); }
export function requestStatus(id: CommandId): Result<SessionCommand> { return command(id, 10, "request_status"); }

export function approveTool(id: CommandId, turnId: UInt64, toolIndex: UInt64): Result<SessionCommand> {
    const commandId = uint64(id, "approve_tool", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "approve_tool", "turn_id", true);
    if (turn.error !== null) return failure(turn.error);
    const index = uint64(toolIndex, "approve_tool", "tool_index");
    if (index.error !== null) return failure(index.error);
    return success([commandId.value, 11, {
        turn_id: turn.value, tool_index: index.value,
    }]);
}

export function completeRequest(id: CommandId, turnId: UInt64): Result<SessionCommand> {
    const commandId = uint64(id, "complete_request", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "complete_request", "turn_id", true);
    return turn.error === null ? success([commandId.value, 12, { turn_id: turn.value }]) : failure(turn.error);
}
