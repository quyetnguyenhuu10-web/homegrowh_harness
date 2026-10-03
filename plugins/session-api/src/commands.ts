import { failure, makeError, normalizeError, success, type Result } from "./error.js";

export type UInt64 = number | bigint;
export type CommandId = UInt64;
export type SandboxRegistryMode = "refresh" | "reconcile";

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

export type SandboxConfig = {
    read_only: string[];
    read_write: string[];
    network: "none" | "internet_client";
};

export type WorkspaceConfig = {
    path: string;
    filesystem_access: "read_only" | "read_write";
    network_access: "none" | "internet_client";
    registry_mode: SandboxRegistryMode;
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
    sandbox_config: SandboxConfig;
};

export type SessionRuntimeConfig = {
    sessions: SessionConfig[];
    workspaces: WorkspaceConfig[];
};

export type RegisteredSessions = {
    sessions: Array<{ session_id: UInt64; state: "registering" }>;
};

type SessionConfigWire = Omit<SessionConfig, "context_limit" | "compact_threshold"> & {
    context_limit: bigint;
    compact_threshold: bigint;
};

type SessionRuntimeConfigWire = Omit<SessionRuntimeConfig, "sessions"> & {
    sessions: SessionConfigWire[];
};

export type SessionCommand =
    | readonly [bigint, 1, SessionRuntimeConfigWire]
    | readonly [bigint, 2, { session_id: bigint }]
    | readonly [bigint, 8]
    | readonly [bigint, 9, { session_id: bigint }]
    | readonly [bigint, 10, { session_id: bigint }]
    | readonly [bigint, 11, { session_id: bigint; turn_id: bigint; tool_index: bigint }]
    | readonly [bigint, 12, { session_id: bigint; turn_id: bigint }];

const maxUInt64 = (1n << 64n) - 1n;

export function isUInt64(value: unknown): value is UInt64 {
    return (typeof value === "bigint" && value >= 0n && value <= maxUInt64)
        || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

export function uint64(
    value: UInt64,
    operation = "uint64",
    field = "value",
    positive = false,
): Result<bigint> {
    if (!isUInt64(value) || (positive && value === (typeof value === "bigint" ? 0n : 0))) {
        return failure(makeError(operation, "validation_error",
            positive ? "Value must be a positive uint64" : "Value must be a uint64",
            [{ field, value: typeof value === "bigint" ? value.toString() : value }]));
    }
    try {
        return success(typeof value === "bigint" ? value : BigInt(value));
    } catch (error) {
        return failure(normalizeError(error, operation, "validation_error", [{ field, value }]));
    }
}

function invalidRegistration(field: string, value: unknown, message: string): Result<never> {
    return failure(makeError("register_session", "validation_error", message, [{ field, value: value ?? null }]));
}

export function registerSession(commandId: CommandId, config: SessionRuntimeConfig): Result<SessionCommand> {
    const id = uint64(commandId, "register_session", "command_id", true);
    if (id.error !== null) return failure(id.error);
    try {
        if (typeof config !== "object" || config === null || Array.isArray(config)) {
            return invalidRegistration("config", config, "config must be a SessionRuntimeConfig object");
        }
        if (!Array.isArray(config.sessions) || config.sessions.length === 0) {
            return invalidRegistration("sessions", config.sessions, "sessions must be a non-empty array");
        }
        if (!Array.isArray(config.workspaces)) {
            return invalidRegistration("workspaces", config.workspaces, "workspaces must be an array");
        }
        const sessions: SessionConfigWire[] = [];
        for (const [index, session] of config.sessions.entries()) {
            const field = `sessions[${index}]`;
            if (typeof session !== "object" || session === null || Array.isArray(session)) {
                return invalidRegistration(field, session, "SessionConfig must be an object");
            }
            for (const legacyField of ["workspace_registry_mode", "refresh_workspace", "config", "requested_permissions"]) {
                if (Object.hasOwn(session, legacyField)) {
                    return invalidRegistration(`${field}.${legacyField}`, (session as unknown as Record<string, unknown>)[legacyField],
                        "SessionConfig declares requested permissions in sandbox_config; registry mode belongs in workspaces");
                }
            }
            const requested = session.sandbox_config;
            if (typeof requested !== "object" || requested === null || Array.isArray(requested)) {
                return invalidRegistration(`${field}.sandbox_config`, requested, "sandbox_config must declare requested permissions");
            }
            for (const permission of ["read_only", "read_write"] as const) {
                if (!Array.isArray(requested[permission]) || requested[permission].some(path =>
                    typeof path !== "string" || path.length === 0 || path.includes("\0"))) {
                    return invalidRegistration(`${field}.sandbox_config.${permission}`, requested[permission],
                        "Requested filesystem permissions must contain non-empty paths");
                }
            }
            if (requested.network !== "none" && requested.network !== "internet_client") {
                return invalidRegistration(`${field}.sandbox_config.network`, requested.network,
                    "Requested network must be none or internet_client");
            }
            const contextLimit = uint64(session.context_limit, "register_session", `${field}.context_limit`, true);
            if (contextLimit.error !== null) return failure(contextLimit.error);
            const compactThreshold = uint64(session.compact_threshold, "register_session", `${field}.compact_threshold`);
            if (compactThreshold.error !== null) return failure(compactThreshold.error);
            sessions.push({ ...session, context_limit: contextLimit.value, compact_threshold: compactThreshold.value,
                sandbox_config: { read_only: [...requested.read_only], read_write: [...requested.read_write], network: requested.network } });
        }
        const workspaces: WorkspaceConfig[] = [];
        for (const [index, workspace] of config.workspaces.entries()) {
            const field = `workspaces[${index}]`;
            if (typeof workspace !== "object" || workspace === null || Array.isArray(workspace)) {
                return invalidRegistration(field, workspace, "WorkspaceConfig must be an object");
            }
            if (typeof workspace.path !== "string" || workspace.path.length === 0 || workspace.path.includes("\0")) {
                return invalidRegistration(`${field}.path`, workspace.path, "Workspace path must be a non-empty path");
            }
            for (const legacyField of ["access", "filesystem", "network"]) {
                if (Object.hasOwn(workspace, legacyField)) return invalidRegistration(`${field}.${legacyField}`,
                    (workspace as unknown as Record<string, unknown>)[legacyField], "WorkspaceConfig uses filesystem_access and network_access");
            }
            if (workspace.filesystem_access !== "read_only" && workspace.filesystem_access !== "read_write") {
                return invalidRegistration(`${field}.filesystem_access`, workspace.filesystem_access, "Workspace filesystem_access must be read_only or read_write");
            }
            if (workspace.network_access !== "none" && workspace.network_access !== "internet_client") {
                return invalidRegistration(`${field}.network_access`, workspace.network_access, "Workspace network_access must be none or internet_client");
            }
            if (workspace.registry_mode !== "refresh" && workspace.registry_mode !== "reconcile") {
                return invalidRegistration(`${field}.registry_mode`, workspace.registry_mode, "registry_mode must be refresh or reconcile");
            }
            workspaces.push({ path: workspace.path, filesystem_access: workspace.filesystem_access, network_access: workspace.network_access,
                registry_mode: workspace.registry_mode });
        }
        return success([id.value, 1, { sessions, workspaces }]);
    } catch (error) {
        return failure(normalizeError(error, "register_session", "validation_error"));
    }
}

function command(commandId: CommandId, sessionId: UInt64, kind: 2 | 9 | 10, operation: string): Result<SessionCommand> {
    const id = uint64(commandId, operation, "command_id", true);
    if (id.error !== null) return failure(id.error);
    const session = uint64(sessionId, operation, "session_id");
    return session.error === null ? success([id.value, kind, { session_id: session.value }]) : failure(session.error);
}

export function declareRequest(id: CommandId, sessionId: UInt64): Result<SessionCommand> { return command(id, sessionId, 2, "declare_request"); }
export function closeSession(id: CommandId): Result<SessionCommand> {
    const commandId = uint64(id, "close", "command_id", true);
    return commandId.error === null ? success([commandId.value, 8]) : failure(commandId.error);
}
export function startRequest(id: CommandId, sessionId: UInt64): Result<SessionCommand> { return command(id, sessionId, 9, "start_request"); }
export function requestStatus(id: CommandId, sessionId: UInt64): Result<SessionCommand> { return command(id, sessionId, 10, "request_status"); }

export function approveTool(id: CommandId, sessionId: UInt64, turnId: UInt64, toolIndex: UInt64): Result<SessionCommand> {
    const commandId = uint64(id, "approve_tool", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const session = uint64(sessionId, "approve_tool", "session_id");
    if (session.error !== null) return failure(session.error);
    const turn = uint64(turnId, "approve_tool", "turn_id", true);
    if (turn.error !== null) return failure(turn.error);
    const index = uint64(toolIndex, "approve_tool", "tool_index");
    return index.error === null
        ? success([commandId.value, 11, { session_id: session.value, turn_id: turn.value, tool_index: index.value }])
        : failure(index.error);
}

export function completeRequest(id: CommandId, sessionId: UInt64, turnId: UInt64): Result<SessionCommand> {
    const commandId = uint64(id, "complete_request", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const session = uint64(sessionId, "complete_request", "session_id");
    if (session.error !== null) return failure(session.error);
    const turn = uint64(turnId, "complete_request", "turn_id", true);
    return turn.error === null ? success([commandId.value, 12, { session_id: session.value, turn_id: turn.value }]) : failure(turn.error);
}
