import { failure, makeError, success, type Result } from "./error.js";

export type UInt64 = number | bigint;
export type CommandId = UInt64;
export type SandboxRegistryMode = "refresh" | "reconcile";
export type FilesystemAccess = "none" | "read_only" | "read_write";
export type NetworkAccess = "none" | "internet_client";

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
    model: { id: string; url: string; credential_signature: string; reasoning_effort?: string };
    protocol: { registry_path: string; include_thinking_in_history?: boolean };
    conversation: { history: unknown[]; current: unknown; compaction_prompt: string; context_prompt?: string };
    tools: { definitions: unknown[]; result_timeout_ms: number };
    context: { limit_tokens: UInt64; compact_threshold_tokens: UInt64 };
    runtime: {
        workspace_path: string;
        settings_path: string;
        filesystem_access: FilesystemAccess;
        network_access: NetworkAccess;
        workspace_registry_mode: SandboxRegistryMode;
        traverse_ancestors?: boolean;
        session_timeout_ms: number;
    };
};

// HH-V2-LEGACY-20261010: the public plugin registration contract is V2 only.
// The C++ transport-provider adapter is a separate cleanup workstream.
export type SessionConfig = SessionConfigV2;

type SessionConfigWireV2 = Omit<SessionConfigV2, "context" | "runtime"> & {
    context: { limit_tokens: bigint; compact_threshold_tokens: bigint };
    runtime: SessionConfigV2["runtime"] & { apply: boolean };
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

const maxUInt64 = (1n << 64n) - 1n;

export function isUInt64(value: unknown): value is UInt64 {
    return (typeof value === "bigint" && value >= 0n && value <= maxUInt64)
        || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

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

export function registerSession(commandId: CommandId, config: SessionConfig, apply: boolean): Result<SessionCommand> {
    const id = uint64(commandId, "register_session", "command_id", true);
    if (id.error !== null) return failure(id.error);
    if (typeof apply !== "boolean") return invalid("apply", apply, "apply must be a boolean");
    if (typeof config !== "object" || config === null || Array.isArray(config)) {
        return invalid("config", config, "config must be a SessionConfig object");
    }
    // HH-V2-LEGACY-20261010: reject the flat format at the plugin boundary.
    if (!("model" in config))
        return invalid("model", undefined, "V2 model is required; legacy SessionConfig is unsupported");
    if (!config.model || typeof config.model.id !== "string" || !config.model.id
        || typeof config.model.url !== "string" || !config.model.url
        || typeof config.model.credential_signature !== "string" || !config.model.credential_signature)
        return invalid("model", config.model, "model requires id, url and credential_signature");
    if (config.model.reasoning_effort !== undefined
        && (typeof config.model.reasoning_effort !== "string" || !config.model.reasoning_effort))
        return invalid("reasoning_effort", config.model.reasoning_effort, "reasoning_effort must be a nonempty string");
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
    if (!config.tools || !Array.isArray(config.tools.definitions)
        || !Number.isInteger(config.tools.result_timeout_ms)
        || (config.tools.result_timeout_ms !== -1 && config.tools.result_timeout_ms <= 0))
        return invalid("tools", config.tools, "tools definitions/timeout is invalid");
    if (!config.runtime || !validPath(config.runtime.workspace_path)
        || !validPath(config.runtime.settings_path)
        || !["none", "read_only", "read_write"].includes(config.runtime.filesystem_access)
        || !["none", "internet_client"].includes(config.runtime.network_access)
        || !["refresh", "reconcile"].includes(config.runtime.workspace_registry_mode))
        return invalid("runtime", config.runtime, "runtime configuration is invalid");
    if (config.runtime.traverse_ancestors !== undefined
        && typeof config.runtime.traverse_ancestors !== "boolean")
        return invalid("runtime.traverse_ancestors", config.runtime.traverse_ancestors,
            "traverse_ancestors must be a boolean");
    const limit = uint64(config.context?.limit_tokens, "register_session", "context.limit_tokens", true);
    if (limit.error !== null) return failure(limit.error);
    const threshold = uint64(config.context?.compact_threshold_tokens, "register_session", "context.compact_threshold_tokens");
    if (threshold.error !== null) return failure(threshold.error);
    return success([id.value, 1, {
        ...config,
        context: { limit_tokens: limit.value, compact_threshold_tokens: threshold.value },
        runtime: { ...config.runtime, apply },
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
    return index.error === null
        ? success([commandId.value, 11, { turn_id: turn.value, tool_index: index.value }])
        : failure(index.error);
}

export function completeRequest(id: CommandId, turnId: UInt64): Result<SessionCommand> {
    const commandId = uint64(id, "complete_request", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "complete_request", "turn_id", true);
    return turn.error === null ? success([commandId.value, 12, { turn_id: turn.value }]) : failure(turn.error);
}
