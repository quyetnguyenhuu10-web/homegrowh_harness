/**
 * Direct Node.js API for the native Session V2 process and model configuration.
 * The caller owns request sequencing and session policy.  This module owns only
 * its explicit native command operations and the persistent runtime leases.
 */
import {
    cancelSession as prepareCancelSession,
    closeSession as prepareCloseSession,
    runtimeTerminals as prepareRuntimeTerminals,
    setRuntimeContext as prepareSetRuntimeContext,
    declareRequest as prepareDeclareRequest,
    registerSession as prepareRegisterSession,
    startRequest as prepareStartRequest,
    requestStatus as prepareRequestStatus,
    approveTool as prepareApproveTool,
    externalToolResult as prepareExternalToolResult,
    grantSandboxWrite as prepareGrantSandboxWrite,
    completeRequest as prepareCompleteRequest,
    enqueueUserMessage as prepareEnqueueUserMessage,
    isUInt64,
    type SessionCommand, type SessionConfig, type UInt64,
} from "./commands.js";
import { setCredential } from "./credential.public.js";
import { failure, makeError, normalizeError, success, type Result } from "./error.shared_leaf.js";
import { parseEvent } from "./events.js";
import {
    closeRuntime, executeRuntimeCommand, openRuntime, receiveRuntime, sendRuntime,
    streamRuntimeError, streamRuntimeEvent, streamRuntimeEventJson,
    openPersistentRuntime, releasePersistentRuntime, validatePersistentRegistration,
    recordPersistentCommandId, recordPersistentSessionState,
} from "./runtime.public.js";
import { sessionCurrentFromText } from "./session_current.js";
import {
    buildSessionConfig, getActiveModel, listModels, mapStaticConfig, setActiveModel,
    type BuildSessionConfigInput, type MapStaticConfigInput,
} from "./static_config.public.js";

export type { HHError, Result } from "./error.shared_leaf.js";
export type { SessionConfig, StreamingRequestStatus, UInt64 } from "./commands.js";
export type { SessionCurrent } from "./session_current.js";
export type { BuildSessionConfigInput, MapStaticConfigInput, StaticSessionConfig,
    ModelSummary } from "./static_config.public.js";
export type { CommandResult, RuntimeCloseResult } from "./runtime.public.js";

async function execute(
    runtimeId: UInt64, commandId: UInt64, prepared: Result<SessionCommand>,
    sessionState?: { open: boolean; workspacePath?: string },
) {
    if (prepared.error !== null) return failure(prepared.error);
    recordPersistentCommandId(runtimeId, commandId);
    const result = await executeRuntimeCommand(runtimeId, commandId, prepared.value);
    if (result.error === null && sessionState) {
        recordPersistentSessionState(runtimeId, sessionState.open, sessionState.workspacePath);
    }
    return result;
}

/** Native Session command operations. The arguments are ordinary typed values. */
export const sessionRuntime = {
    openRuntime,
    openPersistentRuntime,
    releasePersistentRuntime,
    closeRuntime,
    sendRuntime,
    receiveRuntime,
    streamRuntimeEvent,
    streamRuntimeEventJson,
    streamRuntimeError,
    executeRuntimeCommand,
    parseEvent,
    invoke: invokeSessionRuntime,

    registerSession(runtimeId: UInt64, commandId: UInt64, config: SessionConfig) {
        const validated = validatePersistentRegistration(runtimeId,
            config?.conversation?.terminal_owner_id,
            config?.runtime?.workspace_path,
            config?.runtime?.runtime_path);
        if (validated.error !== null) return Promise.resolve(failure(validated.error));
        return execute(runtimeId, commandId, prepareRegisterSession(commandId, config),
            { open: true, workspacePath: config?.runtime?.workspace_path });
    },
    runtimeTerminals(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareRuntimeTerminals(commandId));
    },
    setRuntimeContext(runtimeId: UInt64, commandId: UInt64, context: string) {
        return execute(runtimeId, commandId, prepareSetRuntimeContext(commandId, context));
    },
    declareRequest(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareDeclareRequest(commandId));
    },
    closeSession(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareCloseSession(commandId), { open: false });
    },
    startRequest(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareStartRequest(commandId));
    },
    requestStatus(runtimeId: UInt64, commandId: UInt64) {
        return execute(runtimeId, commandId, prepareRequestStatus(commandId));
    },
    enqueueUserMessage(runtimeId: UInt64, commandId: UInt64, inputId: string, content: string) {
        return execute(runtimeId, commandId, prepareEnqueueUserMessage(commandId, inputId, content));
    },
    approveTool(runtimeId: UInt64, commandId: UInt64, turnId: UInt64, toolIndex: UInt64) {
        if (!isUInt64(runtimeId) || !isUInt64(commandId) || !isUInt64(turnId)
            || !isUInt64(toolIndex) || turnId === 0 || turnId === 0n) {
            return Promise.resolve(failure(makeError("approve_tool", "validation_error",
                "approve_tool requires runtime_id, command_id, turn_id and tool_index as uint64")));
        }
        return execute(runtimeId, commandId, prepareApproveTool(commandId, turnId, toolIndex));
    },
    externalToolResult(runtimeId: UInt64, commandId: UInt64, turnId: UInt64, toolIndex: UInt64,
        toolCallId: string, toolName: string, result: { value: unknown; error: unknown }) {
        return execute(runtimeId, commandId,
            prepareExternalToolResult(commandId, turnId, toolIndex, toolCallId, toolName, result));
    },
    grantSandboxWrite(runtimeId: UInt64, commandId: UInt64, path: string) {
        if (!isUInt64(runtimeId) || !isUInt64(commandId))
            return Promise.resolve(failure(makeError("grant_sandbox_write", "validation_error",
                "runtime_id and command_id must be uint64")));
        return execute(runtimeId, commandId, prepareGrantSandboxWrite(commandId, path));
    },
    completeRequest(runtimeId: UInt64, commandId: UInt64, turnId: UInt64) {
        return execute(runtimeId, commandId, prepareCompleteRequest(commandId, turnId));
    },
    async cancelSession(runtimeId: UInt64, commandId: UInt64) {
        if (!isUInt64(runtimeId) || !isUInt64(commandId)) {
            return failure(makeError("cancel_session", "validation_error",
                "runtime_id and command_id must be uint64"));
        }
        const prepared = prepareCancelSession(commandId);
        if (prepared.error !== null) return failure(prepared.error);
        // Cancellation sends immediately. Waiting for command_finished would
        // deadlock if the native executor is currently blocked inside a tool.
        const sent = await sendRuntime(runtimeId, prepared.value);
        if (sent.error !== null) return failure(sent.error);
        recordPersistentCommandId(runtimeId, commandId);
        return success({ command_id: prepared.value[0], submitted: true });
    },
};

/** Pure/configuration model operations, independent of the native process. */
export const sessionModel = {
    listModels,
    setActiveModel,
    getActiveModel,
    mapStaticConfig,
    buildSessionConfig,
    sessionCurrentFromText,
    setCredential,
    invoke: invokeSessionModel,
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasRuntimeId(value: Record<string, unknown>): value is Record<string, unknown> & { runtime_id: UInt64 } {
    return isUInt64(value.runtime_id);
}

function hasCommandId(value: Record<string, unknown>): value is Record<string, unknown> & {
    runtime_id: UInt64; command_id: UInt64;
} {
    return hasRuntimeId(value) && isUInt64(value.command_id);
}

function isSessionConfig(value: unknown): value is SessionConfig {
    if (!isRecord(value) || !isRecord(value.model) || !isRecord(value.protocol)
        || !isRecord(value.conversation) || !isRecord(value.tools)
        || !isRecord(value.context) || !isRecord(value.runtime)) return false;
    const { model, protocol, conversation, tools, context, runtime } = value;
    return typeof model.id === "string" && typeof model.url === "string"
        && typeof model.credential_signature === "string"
        && typeof protocol.registry_path === "string"
        && Array.isArray(conversation.history) && isRecord(conversation.current)
        && typeof conversation.compaction_prompt === "string"
        && Array.isArray(tools.definitions) && typeof tools.result_timeout_ms === "number"
        && isUInt64(context.limit_tokens) && isUInt64(context.compact_threshold_tokens)
        && typeof runtime.workspace_path === "string" && typeof runtime.runtime_path === "string"
        && typeof runtime.session_timeout_ms === "number"
        && (runtime.workspace_read_only === undefined || typeof runtime.workspace_read_only === "boolean")
        && (runtime.host_loopback === undefined || typeof runtime.host_loopback === "boolean");
}

function isMapInput(value: unknown): value is MapStaticConfigInput {
    return isRecord(value) && typeof value.workspace_path === "string"
        && typeof value.runtime_config_path === "string"
        && typeof value.model_id === "string"
        && (value.model_override === undefined || isRecord(value.model_override));
}

function isBuildInput(value: unknown): value is BuildSessionConfigInput {
    return isRecord(value) && typeof value.workspace_path === "string"
        && typeof value.runtime_config_path === "string"
        && typeof value.model_id === "string"
        && Array.isArray(value.history)
        && isRecord(value.session_current)
        && (value.terminal_owner_id === undefined || typeof value.terminal_owner_id === "string")
        && (value.conversation_db_path === undefined || typeof value.conversation_db_path === "string");
}

function invalidInput(operation: string, message: string): Result<never> {
    return failure(makeError(operation, "validation_error", message));
}

/**
 * Named direct calls for consumers composing multiple libraries through one
 * Chat Workspace facade. The names/inputs match the former RPC capabilities,
 * but calls stay in-process and return the library's ordinary Result envelope.
 */
export async function invokeSessionRuntime(name: string, input: unknown): Promise<Result<unknown>> {
    if (!isRecord(input)) {
        return failure(makeError("invoke_session_runtime", "validation_error",
            "API input must be an object", [{ name, input }]));
    }
    const args = input;
    try {
        switch (name) {
            case "register_session":
                if (!hasCommandId(args) || !isSessionConfig(args.config))
                    return invalidInput(name, "register_session requires uint64 IDs and a SessionConfig object");
                return await sessionRuntime.registerSession(args.runtime_id, args.command_id, args.config);
            case "runtime_terminals":
                if (!hasCommandId(args)) return invalidInput(name, "runtime_id and command_id must be uint64");
                return await sessionRuntime.runtimeTerminals(args.runtime_id, args.command_id);
            case "set_runtime_context":
                if (!hasCommandId(args) || typeof args.runtime_context !== "string")
                    return invalidInput(name, "set_runtime_context requires uint64 IDs and runtime_context string");
                return await sessionRuntime.setRuntimeContext(args.runtime_id, args.command_id, args.runtime_context);
            case "declare_request":
            case "close":
            case "cancel_session":
            case "start_request":
            case "request_status":
                if (!hasCommandId(args))
                    return invalidInput(name, "runtime_id and command_id must be uint64");
                if (name === "declare_request")
                    return await sessionRuntime.declareRequest(args.runtime_id, args.command_id);
                if (name === "close")
                    return await sessionRuntime.closeSession(args.runtime_id, args.command_id);
                if (name === "cancel_session")
                    return await sessionRuntime.cancelSession(args.runtime_id, args.command_id);
                if (name === "start_request")
                    return await sessionRuntime.startRequest(args.runtime_id, args.command_id);
                return await sessionRuntime.requestStatus(args.runtime_id, args.command_id);
            case "approve_tool":
                if (!hasCommandId(args) || !isUInt64(args.turn_id) || !isUInt64(args.tool_index))
                    return invalidInput(name, "approve_tool requires uint64 runtime_id, command_id, turn_id and tool_index");
                return await sessionRuntime.approveTool(args.runtime_id, args.command_id, args.turn_id, args.tool_index);
            case "enqueue_user_message":
                if (!hasCommandId(args) || typeof args.input_id !== "string" || typeof args.content !== "string")
                    return invalidInput(name,
                        "enqueue_user_message requires runtime_id, command_id, input_id and content");
                return await sessionRuntime.enqueueUserMessage(args.runtime_id, args.command_id,
                    args.input_id, args.content);
            case "external_tool_result":
                if (!hasCommandId(args) || !isUInt64(args.turn_id) || !isUInt64(args.tool_index)
                    || typeof args.tool_call_id !== "string" || typeof args.tool_name !== "string"
                    || !isRecord(args.result) || !Object.hasOwn(args.result, "value")
                    || !Object.hasOwn(args.result, "error"))
                    return invalidInput(name, "external_tool_result requires uint64 IDs and correlated tool result");
                return await sessionRuntime.externalToolResult(args.runtime_id, args.command_id,
                    args.turn_id, args.tool_index, args.tool_call_id, args.tool_name,
                    { value: args.result.value, error: args.result.error });
            case "grant_sandbox_write":
                if (!hasCommandId(args) || typeof args.path !== "string" || !args.path.trim())
                    return invalidInput(name, "grant_sandbox_write requires runtime_id, command_id and path");
                return await sessionRuntime.grantSandboxWrite(args.runtime_id, args.command_id, args.path);
            case "complete_request":
                if (!hasCommandId(args) || !isUInt64(args.turn_id))
                    return invalidInput(name, "complete_request requires uint64 runtime_id, command_id and turn_id");
                return await sessionRuntime.completeRequest(args.runtime_id, args.command_id, args.turn_id);
            case "open_runtime":
                if (typeof args.settings_path !== "string")
                    return invalidInput(name, "settings_path must be a string");
                return await openRuntime(args.settings_path);
            case "open_persistent_runtime":
                if (typeof args.settings_path !== "string" || typeof args.terminal_owner_id !== "string")
                    return invalidInput(name, "settings_path and terminal_owner_id must be strings");
                return await openPersistentRuntime(args.settings_path, args.terminal_owner_id);
            case "release_persistent_runtime":
            case "close_runtime":
            case "receive":
            case "stream_event":
            case "stream_event_json":
            case "stream_error":
            case "send":
                if (!hasRuntimeId(args))
                    return invalidInput(name, "runtime_id must be uint64");
                if (name === "release_persistent_runtime") return releasePersistentRuntime(args.runtime_id);
                if (name === "close_runtime") return await closeRuntime(args.runtime_id);
                if (name === "receive") return await receiveRuntime(args.runtime_id);
                if (name === "stream_event") return await streamRuntimeEvent(args.runtime_id);
                if (name === "stream_event_json") return await streamRuntimeEventJson(args.runtime_id);
                if (name === "stream_error") return streamRuntimeError(args.runtime_id);
                return await sendRuntime(args.runtime_id, args.message);
            case "parse_event":
                return parseEvent(args.raw);
            case "set_credential":
                if (typeof args.settings_path !== "string"
                    || typeof args.credential_signature !== "string"
                    || typeof args.raw_api_key !== "string")
                    return invalidInput(name, "Credential requires string settings_path, credential_signature and raw_api_key");
                return await setCredential(args.settings_path, args.credential_signature, args.raw_api_key);
            case "map_static_config":
                if (!isMapInput(args)) return invalidInput(name, "Missing static configuration fields");
                return await mapStaticConfig(args);
            case "build_session_config":
                if (!isBuildInput(args)) return invalidInput(name, "Missing Session configuration fields");
                return await buildSessionConfig(args);
            case "session_current_from_text":
                return sessionCurrentFromText(args.text);
            default:
                return failure(makeError("invoke_session_runtime", "validation_error",
                    "Unsupported Session Runtime operation", [{ name }]));
        }
    } catch (error) {
        return failure(normalizeError(error, "invoke_session_runtime", "validation_error", [{ name }]));
    }
}

export async function invokeSessionModel(name: string, input: unknown): Promise<Result<unknown>> {
    if (!isRecord(input)) {
        return failure(makeError("invoke_session_model", "validation_error",
            "API input must be an object", [{ name, input }]));
    }
    const args = input;
    try {
        switch (name) {
            case "list_models":
                if (typeof args.runtime_config_path !== "string")
                    return invalidInput(name, "runtime_config_path must be a string");
                return await listModels(args.runtime_config_path);
            case "get_active_model":
                if (typeof args.runtime_config_path !== "string")
                    return invalidInput(name, "runtime_config_path must be a string");
                return await getActiveModel(args.runtime_config_path);
            case "set_active_model":
                if (args.reasoning_effort !== null && typeof args.reasoning_effort !== "string") {
                    return failure(makeError("set_active_model", "validation_error",
                        "reasoning_effort must be a non-empty string or null"));
                }
                if (typeof args.runtime_config_path !== "string" || typeof args.model_id !== "string")
                    return invalidInput(name, "runtime_config_path and model_id must be strings");
                return await setActiveModel(args.runtime_config_path, args.model_id, args.reasoning_effort);
            default:
                return failure(makeError("invoke_session_model", "validation_error",
                    "Unsupported Session Model operation", [{ name }]));
        }
    } catch (error) {
        return failure(normalizeError(error, "invoke_session_model", "validation_error", [{ name }]));
    }
}
