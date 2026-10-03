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

export type SessionConfig = {
    credential_signature: string;
    history: unknown[];
    session_current: unknown;
    tool_definitions: unknown[];
    provider: string;
    endpoint: string;
    model_id: string;
    context_limit: UInt64;
    compact_threshold: UInt64;
    tool_result_timeout_ms: number;
    session_timeout_ms: number;
    compaction_prompt: string;
    workspace_path: string;
    settings_path: string;
    filesystem_access: FilesystemAccess;
    network_access: NetworkAccess;
    workspace_registry_mode: SandboxRegistryMode;
};

type SessionConfigWire = Omit<SessionConfig, "context_limit" | "compact_threshold"> & {
    context_limit: bigint;
    compact_threshold: bigint;
    apply: boolean;
};

export type SessionCommand =
    | readonly [bigint, 1, SessionConfigWire]
    | readonly [bigint, 2]
    | readonly [bigint, 8]
    | readonly [bigint, 9]
    | readonly [bigint, 10]
    | readonly [bigint, 11, { turn_id: bigint; tool_index: bigint }]
    | readonly [bigint, 12, { turn_id: bigint }];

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
    if (!validPath(config.workspace_path)) return invalid("workspace_path", config.workspace_path, "workspace_path must be a non-empty path");
    if (!validPath(config.settings_path)) return invalid("settings_path", config.settings_path, "settings_path must be a non-empty path");
    if (config.filesystem_access !== "none" && config.filesystem_access !== "read_only" && config.filesystem_access !== "read_write") {
        return invalid("filesystem_access", config.filesystem_access, "filesystem_access must be none, read_only or read_write");
    }
    if (config.network_access !== "none" && config.network_access !== "internet_client") {
        return invalid("network_access", config.network_access, "network_access must be none or internet_client");
    }
    if (config.workspace_registry_mode !== "refresh" && config.workspace_registry_mode !== "reconcile") {
        return invalid("workspace_registry_mode", config.workspace_registry_mode, "workspace_registry_mode must be refresh or reconcile");
    }
    const contextLimit = uint64(config.context_limit, "register_session", "context_limit", true);
    if (contextLimit.error !== null) return failure(contextLimit.error);
    const compactThreshold = uint64(config.compact_threshold, "register_session", "compact_threshold");
    if (compactThreshold.error !== null) return failure(compactThreshold.error);
    return success([id.value, 1, {
        ...config,
        context_limit: contextLimit.value,
        compact_threshold: compactThreshold.value,
        apply,
    }]);
}

function command(commandId: CommandId, kind: 2 | 8 | 9 | 10, operation: string): Result<SessionCommand> {
    const id = uint64(commandId, operation, "command_id", true);
    return id.error === null ? success([id.value, kind]) : failure(id.error);
}

export function declareRequest(id: CommandId): Result<SessionCommand> { return command(id, 2, "declare_request"); }
export function closeSession(id: CommandId): Result<SessionCommand> { return command(id, 8, "close"); }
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
