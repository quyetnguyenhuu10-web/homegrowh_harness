import { readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { parse } from "smol-toml";

import type {
    SessionConfig,
    SessionConfigV2,
} from "./commands.js";
import { failure, makeError, normalizeError, success, type Result } from "./error.shared_leaf.js";
import { projectThinkingCurrent, projectThinkingHistory } from "./history_policy.js";
import { isImageTool, projectImageHistory } from "./image_history.js";
import { modelMultimodal, type ModelModality } from "./model_multimodal.js";

type ObjectValue = Record<string, unknown>;
export type StaticSessionConfig =
    Omit<SessionConfigV2, "conversation"> & {
        conversation: Omit<SessionConfigV2["conversation"], "history" | "current">;
    };

export type MapStaticConfigInput = {
    workspace_path: string;
    runtime_config_path: string;
    model_id: string;
    /** Trusted, caller-owned model from a live extension. Never persisted to settings.toml. */
    model_override?: Record<string, unknown>;
};

export type BuildSessionConfigInput = MapStaticConfigInput & {
    history: unknown[];
    session_current: unknown;
    // Trusted Host conversation identity. This is never derived from model
    // content and is used only to retain Terminal ownership across Sends.
    terminal_owner_id?: string;
    conversation_db_path?: string;
};

export type ModelSummary = {
    provider: string;
    model_id: string;
    name: string;
    credential_signature: string;
    context_limit: number;
    reasoning_efforts: string[];
    reasoning_effort?: string;
    multimodal: ModelModality[];
};


function modelEfforts(model: ObjectValue, field: string): string[] {
    if (model.reasoning_efforts === undefined) return [];
    if (!Array.isArray(model.reasoning_efforts)) throw new Error(field + " must be a string array");
    const efforts = model.reasoning_efforts.map((item, index) =>
        stringValue(item, field + "[" + index + "]"));
    if (new Set(efforts).size !== efforts.length) throw new Error(field + " must not contain duplicates");
    if (efforts.length && model.reasoning_effort !== undefined
        && !efforts.includes(stringValue(model.reasoning_effort, "model.reasoning_effort"))) {
        throw new Error("model.reasoning_effort must be included in reasoning_efforts");
    }
    return efforts;
}

function isObjectValue(value: unknown): value is ObjectValue {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectValue(value: unknown, field: string): ObjectValue {
    if (!isObjectValue(value)) {
        throw new Error(`${field} must be an object`);
    }
    return value;
}

function stringValue(value: unknown, field: string, allowEmpty = false): string {
    if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
        throw new Error(`${field} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
    }
    return value;
}

function booleanValue(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
    return value;
}

function integerValue(value: unknown, field: string, allowMinusOne = false): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value))
        throw new Error(`${field} must be an integer`);
    const result = value;
    if (allowMinusOne ? result !== -1 && result <= 0 : result < 0) {
        throw new Error(`${field} has an invalid value`);
    }
    return result;
}

function positiveInteger(value: unknown, field: string): number {
    const result = integerValue(value, field);
    if (result <= 0) throw new Error(`${field} must be positive`);
    return result;
}

function transportForUrl(value: unknown): string {
    const url = new URL(stringValue(value, "model.active_endpoint"));
    const parsed: unknown = JSON.parse(readFileSync(
        resolve(import.meta.dirname, "../../../configs/model_protocol.json"), "utf8",
    ));
    const registry = objectValue(parsed, "protocol registry");
    if (!Array.isArray(registry.routes)) throw new Error("protocol registry routes must be an array");
    const matches = registry.routes
        .map((entry, index) => objectValue(entry, `protocol.routes[${index}]`))
        .filter(route => route.url
            ? route.url === url.href
            : route.host === url.hostname && typeof route.suffix === "string"
                && url.pathname.endsWith(route.suffix),
    );
    if (matches.length !== 1) throw new Error("model.active_endpoint must resolve exactly one protocol route");
    const protocols = objectValue(registry.protocols, "protocols");
    const protocolKey = stringValue(matches[0].protocol, "protocol route key");
    const transport = objectValue(protocols[protocolKey], "selected protocol").transport_provider;
    return stringValue(transport, "protocol.transport_provider");
}

function configuredPath(configFile: string, value: unknown, field: string): string {
    const configured = stringValue(value, field);
    if (isAbsolute(configured) || /^[A-Za-z]:[\\/]/.test(configured) || configured.startsWith("\\\\")) {
        return configured;
    }
    return resolve(dirname(configFile), configured);
}

function activeModel(settings: ObjectValue, selectedModelId: string): {
    credential_signature: string;
    url: string;
    reasoning_effort?: string;
    include_thinking_in_history: boolean;
    model_id: string;
    context_limit: number;
    compact_threshold: number;
    compaction_prompt_path: string;
    multimodal: ModelModality[];
} {
    const activeId = stringValue(selectedModelId, "model_id");
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    const matches = settings.model
        .map((value, index) => objectValue(value, `model[${index}]`))
        .filter((model) => model.model_id === activeId);
    if (matches.length === 0) throw new Error(`active_model was not found: ${activeId}`);
    if (matches.length > 1) throw new Error(`active_model is duplicated: ${activeId}`);
    const model = matches[0];
    return {
        credential_signature: stringValue(model.credential_id, "model.credential_id"),
        url: stringValue(model.active_endpoint, "model.active_endpoint"),
        ...(model.reasoning_effort === undefined || model.reasoning_effort === null
            ? {} : { reasoning_effort: stringValue(model.reasoning_effort, "model.reasoning_effort") }),
        include_thinking_in_history: model.include_thinking_in_history === undefined
            ? true : booleanValue(model.include_thinking_in_history, "model.include_thinking_in_history"),
        model_id: stringValue(model.model_id, "model.model_id"),
        context_limit: positiveInteger(model.context_limit, "model.context_limit"),
        compact_threshold: integerValue(model.compact_threshold, "model.compact_threshold"),
        compaction_prompt_path: stringValue(model.compaction_prompt_path, "model.compaction_prompt_path"),
        multimodal: modelMultimodal(model, "model.multimodal"),
    };
}

export async function getActiveModel(runtimeConfigPath: string): Promise<Result<ModelSummary>> {
    const operation = "get_active_model";
    try {
        const { settings } = await settingsFromRuntime(runtimeConfigPath);
        const activeId = stringValue(settings.active_model, "active_model");
        const matches = modelSummaries(settings).filter((model) => model.model_id === activeId);
        if (matches.length === 0) {
            return failure(makeError(operation, "configuration_error", `active_model was not found: ${activeId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: activeId },
            ]));
        }
        if (matches.length > 1) {
            return failure(makeError(operation, "configuration_error", `active_model is duplicated: ${activeId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: activeId },
            ]));
        }
        return success(matches[0]);
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [
            { runtime_config_path: resolve(runtimeConfigPath) },
        ]));
    }
}

function modelSummaries(settings: ObjectValue): ModelSummary[] {
    if (!Array.isArray(settings.model)) throw new Error("model must be an array of tables");
    return settings.model.map((value, index) => {
        const model = objectValue(value, `model[${index}]`);
        return {
            // HH-V2-LEGACY-20261010: display/DB metadata only; no provider
            // selector is forwarded to the new SessionConfig.
            provider: transportForUrl(model.active_endpoint),
            model_id: stringValue(model.model_id, `model[${index}].model_id`),
            name: stringValue(model.name, `model[${index}].name`),
            credential_signature: stringValue(model.credential_id, `model[${index}].credential_id`),
            context_limit: positiveInteger(model.context_limit, `model[${index}].context_limit`),
            reasoning_efforts: modelEfforts(model, `model[${index}].reasoning_efforts`),
            multimodal: modelMultimodal(model, `model[${index}].multimodal`),
            ...(model.reasoning_effort === undefined ? {}
                : { reasoning_effort: stringValue(model.reasoning_effort, `model[${index}].reasoning_effort`) }),
        };
    });
}

async function settingsFromRuntime(runtimeConfigPath: string): Promise<{ settings: ObjectValue; settingsPath: string }> {
    const runtimePath = resolve(runtimeConfigPath);
    const runtimeSource = parse(await readFile(runtimePath, "utf8")) as ObjectValue;
    if (runtimeSource.version !== 2) throw new Error("Only runtimev2.toml is supported");
    const settingsPath = join(dirname(runtimePath), "settings.toml");
    return { settings: parse(await readFile(settingsPath, "utf8")), settingsPath };
}

export async function listModels(runtimeConfigPath: string): Promise<Result<ModelSummary[]>> {
    const operation = "list_models";
    try {
        const { settings } = await settingsFromRuntime(runtimeConfigPath);
        return success(modelSummaries(settings));
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{ runtime_config_path: resolve(runtimeConfigPath) }]));
    }
}

export async function setActiveModel(
    runtimeConfigPath: string, modelId: string, reasoningEffort: string | null,
): Promise<Result<true>> {
    const operation = "set_active_model";
    try {
        if (typeof modelId !== "string" || modelId.length === 0) {
            return failure(makeError(operation, "validation_error", "model_id must be a non-empty string"));
        }
        if (reasoningEffort !== null
            && (typeof reasoningEffort !== "string" || reasoningEffort.length === 0)) {
            return failure(makeError(operation, "validation_error", "reasoning_effort must be a non-empty string or null"));
        }
        const { settings, settingsPath } = await settingsFromRuntime(runtimeConfigPath);
        const models = modelSummaries(settings);
        const modelIndex = models.findIndex((model) => model.model_id === modelId);
        if (modelIndex < 0) {
            return failure(makeError(operation, "configuration_error", `model was not found: ${modelId}`, [
                { runtime_config_path: resolve(runtimeConfigPath), model_id: modelId },
            ]));
        }
        if (models.filter((model) => model.model_id === modelId).length !== 1) {
            return failure(makeError(operation, "configuration_error", `model_id is duplicated: ${modelId}`));
        }
        if (reasoningEffort !== null && !models[modelIndex]?.reasoning_efforts.includes(reasoningEffort)) {
            return failure(makeError(operation, "validation_error", "reasoning_effort is not supported by model", [
                { model_id: modelId, reasoning_effort: reasoningEffort },
            ]));
        }

        const source = await readFile(settingsPath, "utf8");
        const pattern = /^([ \t]*active_model[ \t]*=[ \t]*)("(?:\\.|[^"\r\n])*")([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
        if (!pattern.test(source)) {
            return failure(makeError(operation, "configuration_error", "active_model is missing from settings", [
                { settings_path: settingsPath },
            ]));
        }
        let changed = source;
        if (reasoningEffort !== null) {
            // Keep source edits limited to the selected model table (TOML is not reserialized).
            const headers = [...source.matchAll(/^[ \t]*\[\[model\]\][ \t]*(?:#[^\r\n]*)?(?=\r?$)/gm)];
            if (headers.length !== models.length) {
                return failure(makeError(operation, "configuration_error", "model tables do not match settings", [
                    { settings_path: settingsPath },
                ]));
            }
            const start = headers[modelIndex]?.index;
            if (start === undefined) {
                return failure(makeError(operation, "configuration_error", "selected model table is missing", [
                    { settings_path: settingsPath, model_id: modelId },
                ]));
            }
            const end = headers[modelIndex + 1]?.index ?? source.length;
            let section = source.slice(start, end);
            const effortLine = /^([ \t]*reasoning_effort[ \t]*=[ \t]*)(?:"(?:\\.|[^"\r\n])*"|'[^'\r\n]*')([ \t]*(?:#[^\r\n]*)?)(?=\r?$)/m;
            if (effortLine.test(section)) {
                section = section.replace(effortLine, (_match, prefix: string, suffix: string) =>
                    `${prefix}${JSON.stringify(reasoningEffort)}${suffix}`);
            } else {
                const firstLineEnd = section.indexOf("\n");
                if (firstLineEnd < 0) {
                    return failure(makeError(operation, "configuration_error", "invalid model table", [
                        { settings_path: settingsPath, model_id: modelId },
                    ]));
                }
                const newline = source.includes("\r\n") ? "\r\n" : "\n";
                section = section.slice(0, firstLineEnd + 1)
                    + `reasoning_effort = ${JSON.stringify(reasoningEffort)}${newline}`
                    + section.slice(firstLineEnd + 1);
            }
            changed = source.slice(0, start) + section + source.slice(end);
        }
        changed = changed.replace(pattern, (_match, prefix: string, _old: string, suffix: string) =>
            `${prefix}${JSON.stringify(modelId)}${suffix}`);
        if (changed !== source) await writeFile(settingsPath, changed, "utf8");
        return success(true);
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [
            { runtime_config_path: resolve(runtimeConfigPath), model_id: modelId },
        ]));
    }
}

export async function mapStaticConfig(input: MapStaticConfigInput): Promise<Result<StaticSessionConfig>> {
    const operation = "map_static_config";
    if (
        typeof input.workspace_path !== "string"
        || input.workspace_path.length === 0
        || input.workspace_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "workspace_path must be a non-empty path"));
    }
    if (
        typeof input.runtime_config_path !== "string"
        || input.runtime_config_path.length === 0
        || input.runtime_config_path.includes("\0")
    ) {
        return failure(makeError(operation, "validation_error", "runtime_config_path must be a non-empty path"));
    }
    if (typeof input.model_id !== "string" || input.model_id.length === 0) {
        return failure(makeError(operation, "validation_error", "model_id must be a non-empty string"));
    }

    const runtimeConfigPath = resolve(input.runtime_config_path);
    try {
        const runtimeSource = parse(await readFile(runtimeConfigPath, "utf8")) as ObjectValue;
        if (runtimeSource.version !== 2) throw new Error("Only runtimev2.toml is supported");
        const runtime = objectValue(runtimeSource.runtime, "runtime");
        const { settings, settingsPath } = await settingsFromRuntime(runtimeConfigPath);
        const model = input.model_override === undefined
            ? activeModel(settings, input.model_id)
            : activeModel({ model: [input.model_override] }, input.model_id);

        // SESSION_V2: tool definitions are declared by the independent V2
        // runtime policy, never inherited from settings.toml's V1 location.
        const definitionsEntry = objectValue(
            objectValue(runtimeSource.runtime, "runtime").tool_definitions,
            "runtime.tool_definitions",
        );
        const toolDefinitionsPath = configuredPath(
            runtimeConfigPath, definitionsEntry.path, "runtime.tool_definitions.path",
        );
        const compactionPromptPath = configuredPath(
            settingsPath,
            model.compaction_prompt_path,
            "model.compaction_prompt_path",
        );
        const [toolDefinitionsText, compactionPrompt] = await Promise.all([
            readFile(toolDefinitionsPath, "utf8"),
            readFile(compactionPromptPath, "utf8"),
        ]);
        const toolDefinitions: unknown = JSON.parse(toolDefinitionsText);
        if (!Array.isArray(toolDefinitions)) {
            throw new Error("tool_definitions_path must contain a JSON array");
        }
        // A text-only model must not see a tool whose success requires image
        // input. The native Session still validates image refs at its boundary.
        const visibleDefinitions = model.multimodal.includes("image")
            ? toolDefinitions
            : toolDefinitions.filter((entry) => {
                const definition = objectValue(entry, "tool definition");
                const functionDefinition = objectValue(definition.function, "tool.function");
                return !isImageTool(functionDefinition.name);
            });
        const configuredGroups = runtime.tool_groups === undefined
            ? {} : objectValue(runtime.tool_groups, "runtime.tool_groups");
        const groups: Record<string, unknown[]> = {};
        const allNames = new Set<string>();
        const validateDefinitions = (entries: unknown[], location: string): void => {
            for (const [index, item] of entries.entries()) {
                const fn = objectValue(objectValue(item, `${location}[${index}]`).function, "function");
                const name = stringValue(fn.name, "function.name");
                objectValue(fn.parameters, "function.parameters");
                if (allNames.has(name)) throw new Error(`Duplicate tool definition: ${name}`);
                allNames.add(name);
            }
        };
        validateDefinitions(visibleDefinitions, "tools.definitions");
        for (const [groupName, groupEntry] of Object.entries(configuredGroups)) {
            if (!/^[a-z][a-z0-9_]*$/.test(groupName)) throw new Error(`Invalid tool group: ${groupName}`);
            const entry = objectValue(groupEntry, `runtime.tool_groups.${groupName}`);
            const path = configuredPath(runtimeConfigPath, entry.path, `runtime.tool_groups.${groupName}.path`);
            const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
            if (!Array.isArray(parsed)) throw new Error(`Tool group must be an array: ${groupName}`);
            const visible = model.multimodal.includes("image") ? parsed : parsed.filter((item) =>
                !isImageTool(objectValue(objectValue(item, "tool definition").function, "tool.function").name));
            validateDefinitions(visible, `tools.groups.${groupName}`);
            groups[groupName] = visible;
        }

        return success({
            model: {
                id: model.model_id, url: model.url,
                credential_signature: model.credential_signature,
                multimodal: model.multimodal,
                ...(model.reasoning_effort ? { reasoning_effort: model.reasoning_effort } : {}),
            },
            protocol: {
                registry_path: resolve(import.meta.dirname, "../../../configs/model_protocol.json"),
                include_thinking_in_history: model.include_thinking_in_history,
            },
            conversation: { compaction_prompt: compactionPrompt },
            tools: {
                definitions: visibleDefinitions,
                groups,
                result_timeout_ms: integerValue(runtime.tool_result_timeout_ms, "runtime.tool_result_timeout_ms", true),
            },
            context: {
                limit_tokens: model.context_limit, compact_threshold_tokens: model.compact_threshold,
            },
            runtime: {
                workspace_path: input.workspace_path, runtime_path: runtimeConfigPath,
                session_timeout_ms: integerValue(runtime.session_timeout_ms, "runtime.session_timeout_ms", true),
            },
        });
    } catch (error) {
        return failure(normalizeError(error, operation, "configuration_error", [{
            runtime_config_path: runtimeConfigPath,
            workspace_path: input.workspace_path,
        }]));
    }
}

export async function buildSessionConfig(input: BuildSessionConfigInput): Promise<Result<SessionConfig>> {
    const operation = "build_session_config";
    if (!Array.isArray(input.history)) {
        return failure(makeError(operation, "validation_error", "history must be an array"));
    }
    if (typeof input.session_current !== "object" || input.session_current === null || Array.isArray(input.session_current)) {
        return failure(makeError(operation, "validation_error", "session_current must be an object"));
    }
    if (input.terminal_owner_id !== undefined
        && (typeof input.terminal_owner_id !== "string"
        || input.terminal_owner_id.length < 1
        || input.terminal_owner_id.length > 160
        || input.terminal_owner_id.split("").some(character => character.charCodeAt(0) < 32))) {
        return failure(makeError(operation, "validation_error",
            "terminal_owner_id must be a nonempty trusted conversation identifier"));
    }
    if (input.conversation_db_path !== undefined
        && (typeof input.conversation_db_path !== "string"
        || !isAbsolute(input.conversation_db_path)
        || input.conversation_db_path.includes("\0"))) {
        return failure(makeError(operation, "validation_error",
            "conversation_db_path must be an absolute path from the trusted Host"));
    }
    const mapped = await mapStaticConfig(input);
    if (mapped.error !== null) return failure(mapped.error);
    const includeThinking = mapped.value.protocol.include_thinking_in_history ?? true;
    const projected = projectImageHistory(
        projectThinkingHistory(input.history, includeThinking),
        projectThinkingCurrent(objectValue(input.session_current, "session_current"), includeThinking),
        mapped.value.model.multimodal?.includes("image") ?? false,
    );
    return success({
        ...mapped.value,
        conversation: {
            ...mapped.value.conversation,
            history: projected.history,
            current: projected.current,
            ...(input.terminal_owner_id === undefined
                ? {}
                : { terminal_owner_id: input.terminal_owner_id }),
            ...(input.conversation_db_path === undefined
                ? {}
                : { conversation_db_path: input.conversation_db_path }),
        },
    });
}
