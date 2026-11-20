import { failure, makeError, success } from "./error.shared_leaf.js";
import type { Result } from "./error.contract.js";
import { isUInt64 } from "./uint64.shared_leaf.js";
import type { UInt64 } from "./uint64.contract.js";
import type { CommandId, SessionConfig, SessionCommand } from "./commands.contract.js";

export { isUInt64 } from "./uint64.shared_leaf.js";
export type { UInt64 } from "./uint64.contract.js";

export type { CommandId } from "./commands.contract.js";

export type { StreamingRequestStatus } from "./commands.contract.js";

export type { SessionConfigV2 } from "./commands.contract.js";

export type { SessionConfig } from "./commands.contract.js";





export type { SessionCommand } from "./commands.contract.js";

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
    if (typeof config.model.provider_id !== "string" || !config.model.provider_id
        || typeof config.model.protocol_id !== "string" || !config.model.protocol_id
        || config.model.transport_id !== "http_sse")
        return invalid("model", config.model, "model requires provider_id, protocol_id and supported transport_id");
    if (config.model.reasoning_effort !== undefined
        && (typeof config.model.reasoning_effort !== "string" || !config.model.reasoning_effort))
        return invalid("reasoning_effort", config.model.reasoning_effort, "reasoning_effort must be a nonempty string");
    if (config.model.transcript !== undefined && typeof config.model.transcript !== "boolean")
        return invalid("model.transcript", config.model.transcript, "transcript must be a boolean");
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
        || config.conversation.terminal_owner_id.split("").some(character => character.charCodeAt(0) < 32)))
        return invalid("conversation.terminal_owner_id", config.conversation.terminal_owner_id,
            "terminal_owner_id must be a nonempty trusted conversation identifier");
    if (config.conversation.conversation_db_path !== undefined
        && (typeof config.conversation.conversation_db_path !== "string"
        || !config.conversation.conversation_db_path
        || !/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(config.conversation.conversation_db_path)
        || config.conversation.conversation_db_path.includes("\0")))
        return invalid("conversation.conversation_db_path", config.conversation.conversation_db_path,
            "conversation_db_path must be a trusted absolute Windows path");
    if ((config.conversation.mcp_endpoint === undefined) !== (config.conversation.mcp_address === undefined)
        || (config.conversation.mcp_endpoint !== undefined && (!validPath(config.conversation.mcp_endpoint)
            || !validPath(config.conversation.mcp_address) || config.conversation.mcp_address.length > 128)))
        return invalid("conversation.mcp", undefined, "MCP endpoint and address must be provided together");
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
    if (config.runtime.filesystem_permissions !== undefined
        && (!Array.isArray(config.runtime.filesystem_permissions)
        || config.runtime.filesystem_permissions.some(entry => !entry || typeof entry !== "object"
            || Array.isArray(entry) || Object.keys(entry).sort().join(",") !== "access,path"
            || !validPath(entry.path)
            || !((/^[a-zA-Z]:/.test(entry.path) && (entry.path[2] === "\\" || entry.path[2] === "/"))
                || entry.path.startsWith("\\\\"))
            || (entry.access !== "read_only" && entry.access !== "read_write"))))
        return invalid("runtime.filesystem_permissions", config.runtime.filesystem_permissions,
            "filesystem_permissions must contain absolute directory paths and read_only/read_write modes");
    if (config.runtime.host_loopback !== undefined && typeof config.runtime.host_loopback !== "boolean")
        return invalid("runtime.host_loopback", config.runtime.host_loopback,
            "host_loopback must be a boolean");
    const limit = uint64(config.context?.limit_tokens, "register_session", "context.limit_tokens", true);
    if (limit.error !== null) return failure(limit.error);
    const threshold = uint64(config.context?.compact_threshold_tokens, "register_session", "context.compact_threshold_tokens");
    if (threshold.error !== null) return failure(threshold.error);
    const previous = config.context?.previous_request_context_usage === undefined
        ? null : uint64(config.context.previous_request_context_usage,
            "register_session", "context.previous_request_context_usage");
    if (previous?.error) return failure(previous.error);
    const previousCount = config.context?.previous_history_message_count === undefined
        ? null : uint64(config.context.previous_history_message_count,
            "register_session", "context.previous_history_message_count");
    if (previousCount?.error) return failure(previousCount.error);
    const fingerprint = config.context?.previous_history_fingerprint;
    if ((previous === null) !== (previousCount === null)
        || (previous === null) !== (fingerprint === undefined)
        || (fingerprint !== undefined && (typeof fingerprint !== "string"
            || !/^[a-f0-9]{64}$/.test(fingerprint))))
        return invalid("context.previous_history_fingerprint", fingerprint,
            "Previous usage requires count and SHA-256 model-facing history fingerprint");
    return success([id.value, 1, {
        ...config,
        context: { limit_tokens: limit.value, compact_threshold_tokens: threshold.value,
            ...(previous === null ? {} : {
                previous_request_context_usage: previous.value,
                previous_history_message_count: previousCount!.value,
                previous_history_fingerprint: fingerprint,
            }) },
    }]);
}

function command(commandId: CommandId, kind: 2 | 8 | 9 | 10 | 13 | 20 | 21, operation: string): Result<SessionCommand> {
    const id = uint64(commandId, operation, "command_id", true);
    return id.error === null ? success([id.value, kind]) : failure(id.error);
}

export function declareRequest(id: CommandId): Result<SessionCommand> { return command(id, 2, "declare_request"); }
export function closeSession(id: CommandId): Result<SessionCommand> { return command(id, 8, "close"); }
export function cancelSession(id: CommandId): Result<SessionCommand> { return command(id, 13, "cancel_session"); }
export function pauseSession(id: CommandId): Result<SessionCommand> { return command(id, 20, "pause_session"); }
export function resumeSession(id: CommandId): Result<SessionCommand> { return command(id, 21, "resume_session"); }
export function startRequest(id: CommandId): Result<SessionCommand> { return command(id, 9, "start_request"); }
/** Retries the exact failed native turn. The caller decides whether and when. */
export function retryRequest(id: CommandId, failedTurnId: UInt64, originTurnId: UInt64,
    attempt: number, maximum: number): Result<SessionCommand> {
    const commandId = uint64(id, "retry_request", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(failedTurnId, "retry_request", "failed_turn_id", true);
    if (turn.error !== null) return failure(turn.error);
    const origin = uint64(originTurnId, "retry_request", "origin_turn_id", true);
    if (origin.error !== null) return failure(origin.error);
    if (!Number.isSafeInteger(attempt) || !Number.isSafeInteger(maximum)
        || maximum < 1 || maximum > 100 || attempt < 1 || attempt > maximum)
        return failure(makeError("retry_request", "validation_error", "Invalid retry attempt or maximum"));
    return success([commandId.value, 22, {
        failed_turn_id: turn.value, origin_turn_id: origin.value, attempt, maximum,
    }]);
}
export function requestStatus(id: CommandId): Result<SessionCommand> { return command(id, 10, "request_status"); }

/** Send an intervention to the native Session mailbox, NOT a new Send and
 * NOT a cancellation. Native accepts this opcode at reader priority even
 * while a tool is executing. The receipt only means queued, never that the
 * next provider Request accepted it; wait for native Session EventPort proof.
 */
export function enqueueUserMessage(id: CommandId, inputId: string, content: string): Result<SessionCommand> {
    const commandId = uint64(id, "enqueue_user_message", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    if (typeof inputId !== "string" || !inputId || Buffer.byteLength(inputId, "utf8") > 256 || inputId.includes("\0")
        || typeof content !== "string" || !content || Buffer.byteLength(content, "utf8") > 65536
        || content.includes("\0")) {
        return failure(makeError("enqueue_user_message", "validation_error",
            "input_id and content must be nonempty bounded strings without NUL"));
    }
    return success([commandId.value, 18, { input_id: inputId, content }]);
}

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

export function approveTools(id: CommandId, turnId: UInt64, indices: UInt64[]): Result<SessionCommand> {
    const commandId = uint64(id, "approve_tools", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "approve_tools", "turn_id", true);
    if (turn.error !== null) return failure(turn.error);
    if (!Array.isArray(indices) || indices.length === 0 || indices.length > 64)
        return failure(makeError("approve_tools", "validation_error", "Expected 1..64 tool indices"));
    const toolIndices: bigint[] = [];
    let last: bigint | null = null;
    for (const index of indices) {
        const valid = uint64(index, "approve_tools", "tool_index");
        if (valid.error !== null) return failure(valid.error);
        if (last !== null && valid.value <= last)
            return failure(makeError("approve_tools", "validation_error", "Tool indices must be strictly increasing"));
        toolIndices.push(valid.value);
        last = valid.value;
    }
    return success([commandId.value, 19, { turn_id: turn.value, tool_indices: toolIndices }]);
}

/** A trusted Host approval for one ready TerminalRun or a subset of Execute's
 * sandbox:false children. An empty child list means a direct TerminalRun.
 * Native rechecks the exact ready call and consumes this grant once. */
export function grantTerminalUnsandboxed(id: CommandId, turnId: UInt64,
    toolIndex: UInt64, childIndices: UInt64[]): Result<SessionCommand> {
    const commandId = uint64(id, "grant_terminal_unsandboxed", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "grant_terminal_unsandboxed", "turn_id", true);
    if (turn.error !== null) return failure(turn.error);
    const index = uint64(toolIndex, "grant_terminal_unsandboxed", "tool_index");
    if (index.error !== null) return failure(index.error);
    if (!Array.isArray(childIndices) || childIndices.length > 64)
        return failure(makeError("grant_terminal_unsandboxed", "validation_error",
            "child_indices must be an array of at most 64 unique uint64 indices"));
    const children: bigint[] = [];
    const seen = new Set<bigint>();
    for (const child of childIndices) {
        const converted = uint64(child, "grant_terminal_unsandboxed", "child_index");
        if (converted.error !== null) return failure(converted.error);
        if (seen.has(converted.value))
            return failure(makeError("grant_terminal_unsandboxed", "validation_error",
                "child_indices must be distinct"));
        seen.add(converted.value);
        children.push(converted.value);
    }
    return success([commandId.value, 23, {
        turn_id: turn.value, tool_index: index.value, child_indices: children,
    }]);
}

/** Trusted external result staging; only the native Session pairs it with
 * an already-ready provider tool call upon approve_tool. This is never a
 * provider message written by a renderer or by the model itself.
 */
export function externalToolResult(id: CommandId, turnId: UInt64, toolIndex: UInt64,
    callId: string, name: string, result: { value: unknown; error: unknown }): Result<SessionCommand> {
    const commandId = uint64(id, "external_tool_result", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "external_tool_result", "turn_id", true);
    if (turn.error !== null) return failure(turn.error);
    const index = uint64(toolIndex, "external_tool_result", "tool_index");
    if (index.error !== null) return failure(index.error);
    if (typeof callId !== "string" || !callId
        // Execute is the provider-facing parent of Extension* child calls.
        // The native Session checks that this exact ready Execute contains
        // extension children before it accepts the staged Host result.
        || !["ExtensionDeploy", "ExtensionList", "ExtensionOpen", "Execute"].includes(name)
        || !result || typeof result !== "object" || Array.isArray(result)
        || !Object.hasOwn(result, "value") || !Object.hasOwn(result, "error")
        || ((result.value === null) === (result.error === null))) {
        return failure(makeError("external_tool_result", "validation_error",
            "Exact Extension*/Execute call identity and a valid Result envelope are required"));
    }
    return success([commandId.value, 17, {
        turn_id: turn.value, tool_index: index.value,
        tool_call_id: callId, tool_name: name,
        result: { value: result.value, error: result.error },
    }]);
}

/** Invoke Session's pre-existing native dynamic write grant; never carries
 * the model's tool ID/index (the host alone is responsible for user consent). */
export function grantSandboxWrite(id: CommandId, path: string): Result<SessionCommand> {
    const commandId = uint64(id, "grant_sandbox_write", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    if (typeof path !== "string" || !path.trim() || path.includes("\0"))
        return failure(makeError("grant_sandbox_write", "validation_error",
            "A nonempty filesystem path without NUL is required"));
    return success([commandId.value, 14, { path }]);
}

export function completeRequest(id: CommandId, turnId: UInt64): Result<SessionCommand> {
    const commandId = uint64(id, "complete_request", "command_id", true);
    if (commandId.error !== null) return failure(commandId.error);
    const turn = uint64(turnId, "complete_request", "turn_id", true);
    return turn.error === null ? success([commandId.value, 12, { turn_id: turn.value }]) : failure(turn.error);
}
