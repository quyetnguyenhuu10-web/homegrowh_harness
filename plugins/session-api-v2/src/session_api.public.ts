import type { Plugin, PluginRequest } from "@hh/plugin";
import {
    cancelSession, closeSession, declareRequest, registerSession,
    startRequest, requestStatus, approveTool, completeRequest,
    type CommandId, type SessionCommand,
    type SessionConfig, type UInt64, isUInt64,
} from "./commands.js";
import { setCredential } from "./credential.public.js";
import { failure, makeError, normalizeError, success, type HHError, type Result } from "./error.shared_leaf.js";
import { parseEvent } from "./events.js";
import {
    closeRuntime, executeRuntimeCommand, openRuntime, receiveRuntime, sendRuntime,
    streamRuntimeError, streamRuntimeEvent, streamRuntimeEventJson,
    openPersistentRuntime, releasePersistentRuntime, validatePersistentRegistration,
    recordPersistentCommandId, recordPersistentSessionState,
} from "./runtime.public.js";
import { sessionCurrentFromText, type SessionCurrent } from "./session_current.js";
import { buildSessionConfig, getActiveModel, listModels, mapStaticConfig, setActiveModel,
    type BuildSessionConfigInput, type MapStaticConfigInput, type StaticSessionConfig } from "./static_config.public.js";

export type { HHError, Result } from "./error.shared_leaf.js";
export type { SessionConfig, StreamingRequestStatus } from "./commands.js";
export type { SessionCurrent } from "./session_current.js";
export type { BuildSessionConfigInput, MapStaticConfigInput, StaticSessionConfig } from "./static_config.public.js";

const Api = {
    register: 1, declareRequest: 2, close: 8, openRuntime: 9,
    send: 10, receive: 11, closeRuntime: 12, parseEvent: 13,
    streamEvent: 14, getError: 15, streamError: 16, setCredential: 17,
    startRequest: 18, requestStatus: 19, approveTool: 20, completeRequest: 21,
    mapStaticConfig: 22,
    listModels: 23,
    setActiveModel: 24,
    getActiveModel: 25,
    buildSessionConfig: 26,
    streamEventJson: 27,
    sessionCurrentFromText: 28, cancelSession: 29,
    openPersistentRuntime: 31, releasePersistentRuntime: 32,
} as const;

const errors: HHError[] = [];

type CommandInput = { runtime_id: UInt64; command_id: CommandId };
type RegisterInput = CommandInput & { config: SessionConfig };
type TurnInput = CommandInput & { turn_id: UInt64 };
type ApproveInput = TurnInput & {
    tool_index: UInt64;
};
type RuntimeInput = { runtime_id: UInt64 };
type SendInput = RuntimeInput & { message: unknown };
type ParseEventInput = { raw: unknown };
type OpenRuntimeInput = { settings_path: string };
type SetCredentialInput = {
    settings_path: string;
    credential_signature: string;
    raw_api_key: string;
};

function isApproveInput(value: Record<string, unknown>): value is ApproveInput {
    return isUInt64(value.runtime_id) && isUInt64(value.command_id)
        && isUInt64(value.turn_id) && value.turn_id !== 0 && value.turn_id !== 0n
        && isUInt64(value.tool_index);
}

function inputObject(request: PluginRequest): Result<Record<string, unknown>> {
    if (typeof request.input !== "object" || request.input === null || Array.isArray(request.input)) {
        return failure(makeError("invoke", "validation_error", "API input must be an object",
            [{ api_id: request.api, input: request.input }]));
    }
    return success(request.input as Record<string, unknown>);
}

async function execute(input: CommandInput, prepared: Result<SessionCommand>): Promise<Result<unknown>> {
    if (prepared.error === null) recordPersistentCommandId(input.runtime_id, input.command_id);
    if (prepared.error !== null) return failure(prepared.error);
    const result = await executeRuntimeCommand(input.runtime_id, input.command_id, prepared.value);
    if (result.error === null) {
        if (prepared.value[1] === 1)
            recordPersistentSessionState(input.runtime_id, true,
                (input as RegisterInput).config?.runtime?.workspace_path);
        if (prepared.value[1] === 8 || prepared.value[1] === 13)
            recordPersistentSessionState(input.runtime_id, false);
    }
    return result;
}

async function invokeApi(request: PluginRequest): Promise<Result<unknown>> {
    if (!Object.values(Api).some((apiId) => apiId === request.api)) {
        return failure(makeError("invoke", "validation_error", "Session API is unsupported", [{ api_id: request.api }]));
    }
    const parsedInput = inputObject(request);
    if (parsedInput.error !== null) return failure(parsedInput.error);
    const input = parsedInput.value;
    switch (request.api) {
        case Api.register: {
            const command = input as RegisterInput;
            const validated = validatePersistentRegistration(command.runtime_id,
                command.config?.conversation?.terminal_owner_id,
                command.config?.runtime?.workspace_path,
                command.config?.runtime?.runtime_path);
            if (validated.error !== null) return validated;
            return execute(command, registerSession(command.command_id, command.config));
        }
        case Api.declareRequest: {
            const command = input as CommandInput;
            return execute(command, declareRequest(command.command_id));
        }
        case Api.close: {
            const command = input as CommandInput;
            return execute(command, closeSession(command.command_id));
        }
        case Api.cancelSession: {
            if (!isUInt64(input.runtime_id) || !isUInt64(input.command_id)) {
                return failure(makeError("cancel_session", "validation_error",
                    "runtime_id and command_id must be uint64"));
            }
            const prepared = cancelSession(input.command_id);
            if (prepared.error !== null) return failure(prepared.error);
            // Do NOT await command_finished: the native IPC reader signals
            // cancellation immediately, even if its executor is in a tool.
            const sent = await sendRuntime(input.runtime_id, prepared.value);
            if (sent.error === null) recordPersistentCommandId(input.runtime_id, input.command_id);
            return sent.error === null
                ? success({ command_id: prepared.value[0], submitted: true })
                : failure(sent.error);
        }
        case Api.startRequest: {
            const command = input as CommandInput;
            return execute(command, startRequest(command.command_id));
        }
        case Api.requestStatus: {
            const command = input as CommandInput;
            return execute(command, requestStatus(command.command_id));
        }
        case Api.approveTool: {
            if (!isApproveInput(input)) return failure(makeError("approve_tool", "validation_error",
                "approve_tool requires runtime_id, command_id, turn_id and tool_index as uint64"));
            const command = input;
            return execute(command, approveTool(command.command_id, command.turn_id,
                command.tool_index));
        }
        case Api.completeRequest: {
            const command = input as TurnInput;
            return execute(command, completeRequest(command.command_id, command.turn_id));
        }
        case Api.openRuntime:
            return openRuntime((input as OpenRuntimeInput).settings_path);
        case Api.openPersistentRuntime:
            return openPersistentRuntime(String(input.settings_path ?? ""), String(input.terminal_owner_id ?? ""));
        case Api.releasePersistentRuntime:
            return releasePersistentRuntime((input as RuntimeInput).runtime_id);
        case Api.send: {
            const send = input as SendInput;
            return sendRuntime(send.runtime_id, send.message);
        }
        case Api.receive:
            return receiveRuntime((input as RuntimeInput).runtime_id);
        case Api.closeRuntime:
            return closeRuntime((input as RuntimeInput).runtime_id);
        case Api.parseEvent:
            return parseEvent((input as ParseEventInput).raw);
        case Api.streamEvent:
            return streamRuntimeEvent((input as RuntimeInput).runtime_id);
        case Api.streamEventJson:
            return streamRuntimeEventJson((input as RuntimeInput).runtime_id);
        case Api.streamError:
            return streamRuntimeError((input as RuntimeInput).runtime_id);
        case Api.setCredential: {
            const credential = input as SetCredentialInput;
            return setCredential(
                credential.settings_path,
                credential.credential_signature,
                credential.raw_api_key,
            );
        }
        case Api.mapStaticConfig:
            return mapStaticConfig(input as MapStaticConfigInput) as Promise<Result<StaticSessionConfig>>;
        case Api.listModels:
            return listModels(String(input.runtime_config_path));
        case Api.setActiveModel:
            if (input.reasoning_effort !== null && typeof input.reasoning_effort !== "string") {
                return failure(makeError("set_active_model", "validation_error",
                    "reasoning_effort must be a non-empty string or null"));
            }
            return setActiveModel(
                String(input.runtime_config_path), String(input.model_id),
                input.reasoning_effort,
            );
        case Api.getActiveModel:
            return getActiveModel(String(input.runtime_config_path));
        case Api.buildSessionConfig:
            return buildSessionConfig(input as BuildSessionConfigInput);
        case Api.sessionCurrentFromText:
            return sessionCurrentFromText(input.text) as Result<SessionCurrent>;
        default:
            return failure(makeError("invoke", "validation_error", "Session API is unsupported", [{ api_id: request.api }]));
    }
}

async function invoke(request: PluginRequest): Promise<Result<unknown> | HHError[]> {
    let result: Result<unknown>;
    try {
        if (request.api === Api.getError) return errors.splice(0);
        result = await invokeApi(request);
    } catch (error) {
        result = failure(normalizeError(error, "invoke", "validation_error"));
    }
    if (result.error !== null) errors.push(result.error);
    return result;
}

export const plugin = { invoke } satisfies Plugin;
